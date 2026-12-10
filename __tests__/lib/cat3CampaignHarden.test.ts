/**
 * @jest-environment node
 *
 * Isolated Cat3 hardening: eligibility freshness, campaign confirm (no republish),
 * ledger submission fence vs superseded tokens, digest claim-owned finalization.
 * Uses the suite MongoMemoryServer only — no production DB / Resend / real sends.
 */

import mongoose from 'mongoose';
import Job from '@/models/Job';
import Company from '@/models/Company';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';
import { prepareCat3DigestEmailUnderClaim } from '@/lib/email/prepareCat3CampaignEmail';
import {
  acquireCampaignSubmissionFence,
  claimCampaignLedgerEntry,
  ensureCampaignLedgerEntry,
  markCampaignLedgerSubmitted,
  markCampaignLedgerUncertain,
  renewCampaignLedgerClaim,
} from '@/lib/email/campaignEmailLedger';
import {
  confirmCat3CampaignJob,
  evaluateCat3CampaignConfirmEligibility,
} from '@/lib/jobs/confirmCat3CampaignJob';
import {
  classifyMongoTransactionCapability,
  consumeCampaignDigestConfirmToken,
  createCampaignDigestConfirmToken,
  digestClaimTxnDeps,
  finalizeCampaignDigestConfirmClaim,
  peekCampaignDigestConfirmToken,
  releaseCampaignDigestConfirmClaim,
  renewCampaignDigestConfirmClaim,
} from '@/lib/jobs/campaignDigestConfirmToken';
import { buildCampaignDedupeKey } from '@/lib/jobs/legacyValidityCampaign';
import { LEGACY_VALIDITY_GRACE_END } from '@/lib/jobs/legacyValidityBackfill';
import {
  generateJobConfirmClaimId,
  JOB_CONFIRM_CLAIM_LEASE_MS,
} from '@/lib/jobs/jobConfirmToken';

const recruiterId = new mongoose.Types.ObjectId();
const companyId = new mongoose.Types.ObjectId();
const otherRecruiterId = new mongoose.Types.ObjectId();

async function seedCompany(owner = recruiterId) {
  await Company.create({
    _id: companyId,
    name: 'Owned Co',
    ownerRecruiter: owner,
    city: 'Amsterdam',
    country: 'NL',
  });
}

async function seedEligibleJob(
  overrides: Record<string, unknown> = {},
): Promise<mongoose.Types.ObjectId> {
  const _id = new mongoose.Types.ObjectId();
  await Job.create({
    _id,
    title: 'Legacy Role',
    description: 'd',
    recruiter: recruiterId,
    companyId,
    city: 'Amsterdam',
    country: 'NL',
    type: 'full_time',
    published: true,
    status: 'published',
    datePosted: new Date('2026-08-01T00:00:00.000Z'),
    ...overrides,
  });
  return _id;
}

describe('Cat3 eligibility freshness (production prepare path)', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await CampaignEmailLedger.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('ignores a stale caller now that would keep an already-closed job eligible', async () => {
    const wallNow = new Date();
    // Closed relative to wall clock, but open relative to a stale injected stamp.
    const closedAt = new Date(wallNow.getTime() - 60_000);
    const staleNow = new Date(wallNow.getTime() - 120_000);
    await seedEligibleJob({ closesAt: closedAt });

    const dedupeKey = buildCampaignDedupeKey({
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
    });
    const claimId = 'claim-fresh-1';
    await CampaignEmailLedger.create({
      campaignId: 'legacy-validity-2026-12',
      wave: 'cat3_confirm',
      recruiterId,
      recipientCategory: 'audience_b_cat3',
      dedupeKey,
      status: 'claimed',
      claimId,
      claimExpiresAt: new Date(wallNow.getTime() + 120_000),
      attemptCount: 1,
      jobIds: [],
      budgetHeld: true,
    });

    // Production path: no allowTestClock — even if a caller somehow passed staleNow
    // via a test-only field, without the flag it must not affect eligibility.
    const withoutFlag = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      now: staleNow,
    });
    expect(withoutFlag.ok).toBe(false);
    if (!withoutFlag.ok) {
      expect(withoutFlag.reason).toBe('no_jobs');
    }
    expect(await JobConfirmToken.countDocuments()).toBe(0);

    // Isolated unit helper may still use the injectable clock.
    await CampaignEmailLedger.updateOne(
      { dedupeKey },
      {
        $set: {
          status: 'claimed',
          claimId,
          claimExpiresAt: new Date(wallNow.getTime() + 120_000),
          lastErrorCode: null,
        },
      },
    );
    const withTestClock = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now: staleNow,
    });
    expect(withTestClock.ok).toBe(true);
  });
});

describe('Cat3 campaign confirmation eligibility (no republish)', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('skips jobs that closed / confirmed / unpublished / VT or expiredAt after mint; non-owner company still confirms', async () => {
    const now = new Date();
    const closed = await seedEligibleJob({
      title: 'Closed',
      closesAt: new Date(now.getTime() - 1000),
    });
    const confirmed = await seedEligibleJob({
      title: 'Confirmed',
      lastConfirmedAt: now,
      validThrough: new Date(now.getTime() + 90 * 86400000),
    });
    const unpublished = await seedEligibleJob({
      title: 'Draft',
      published: false,
      status: 'draft',
    });
    const withVt = await seedEligibleJob({
      title: 'HasVT',
      validThrough: new Date(now.getTime() + 86400000),
    });
    const withExpired = await seedEligibleJob({
      title: 'Expired',
      expiredAt: now,
    });
    const movedCompanyId = new mongoose.Types.ObjectId();
    await Company.create({
      _id: movedCompanyId,
      name: 'Moved Co',
      ownerRecruiter: otherRecruiterId,
      city: 'Berlin',
      country: 'DE',
    });
    const nonOwnerCompanyJob = await seedEligibleJob({
      title: 'NonOwnerCompany',
      companyId: movedCompanyId,
    });
    const stillOk = await seedEligibleJob({ title: 'Still OK' });

    const bound = [
      String(closed),
      String(confirmed),
      String(unpublished),
      String(withVt),
      String(withExpired),
      String(nonOwnerCompanyJob),
      String(stillOk),
    ];
    const tokenId = new mongoose.Types.ObjectId().toHexString();

    const closedR = await confirmCat3CampaignJob({
      jobId: String(closed),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(closedR.ok).toBe(false);
    if (!closedR.ok) expect(closedR.reason).toBe('closing_date_passed');

    const confR = await confirmCat3CampaignJob({
      jobId: String(confirmed),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(confR.ok).toBe(false);

    const unpubR = await confirmCat3CampaignJob({
      jobId: String(unpublished),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(unpubR.ok).toBe(false);
    if (!unpubR.ok) expect(unpubR.reason).toBe('unpublished');
    const unpubJob = await Job.findById(unpublished).lean();
    expect(unpubJob?.published).toBe(false);
    expect(unpubJob?.status).toBe('draft');
    expect(unpubJob?.validThrough).toBeFalsy();
    expect(unpubJob?.expiredAt).toBeFalsy();

    const vtR = await confirmCat3CampaignJob({
      jobId: String(withVt),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(vtR.ok).toBe(false);

    const expR = await confirmCat3CampaignJob({
      jobId: String(withExpired),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(expR.ok).toBe(false);

    // Poster-based policy: company owned by someone else is still confirmable.
    const nonOwnerR = await confirmCat3CampaignJob({
      jobId: String(nonOwnerCompanyJob),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(nonOwnerR.ok).toBe(true);
    if (nonOwnerR.ok) {
      expect(nonOwnerR.validThrough).toBeInstanceOf(Date);
    }

    const okR = await confirmCat3CampaignJob({
      jobId: String(stillOk),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(okR.ok).toBe(true);
    if (okR.ok) {
      expect(okR.validThrough).toBeInstanceOf(Date);
    }
    const okJob = await Job.findById(stillOk).lean();
    expect(okJob?.published).toBe(true);
    expect(okJob?.lastEmailConfirmTokenId?.toString()).toBe(tokenId);

    // Same-token retry is idempotent and does not extend again.
    const beforeVt = okJob?.validThrough?.getTime();
    const again = await confirmCat3CampaignJob({
      jobId: String(stillOk),
      recruiterId: String(recruiterId),
      boundJobIds: bound,
      emailConfirmTokenId: tokenId,
      confirmedAt: new Date(now.getTime() + 60_000),
    });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.alreadyAppliedForToken).toBe(true);
    const after = await Job.findById(stillOk).lean();
    expect(after?.validThrough?.getTime()).toBe(beforeVt);
  });

  it('peek hides ineligible job details and marks them non-confirmable', async () => {
    const now = new Date();
    const ok = await seedEligibleJob({ title: 'Visible OK' });
    const hidden = await seedEligibleJob({
      title: 'Secret Draft',
      published: false,
      status: 'draft',
    });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(ok), String(hidden)],
      expiresAt: new Date(now.getTime() + 86400000),
      now,
    });
    const peek = await peekCampaignDigestConfirmToken(minted.rawToken, now);
    expect(peek.status === 'valid' || peek.status === 'partial').toBe(true);
    if (peek.status === 'not_found' || peek.status === 'expired') return;
    const hiddenPeek = peek.jobs.find((j) => j.jobId === String(hidden));
    expect(hiddenPeek?.canConfirm).toBe(false);
    expect(hiddenPeek?.jobTitle).toBe('Unavailable listing');
    expect(hiddenPeek?.skipReason).toBe('unpublished');
    const okPeek = peek.jobs.find((j) => j.jobId === String(ok));
    expect(okPeek?.canConfirm).toBe(true);
    expect(okPeek?.jobTitle).toBe('Visible OK');
  });
});

describe('Cat3 ledger submission fence (concurrent workers)', () => {
  const wave = 'cat3_confirm' as const;

  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await CampaignEmailLedger.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('stale Worker A cannot fence or consume after B reclaims and prepares a new token', async () => {
    await seedEligibleJob();
    const t0 = new Date('2026-12-08T12:00:00.000Z');
    const { entry } = await ensureCampaignLedgerEntry({
      wave,
      recruiterId: String(recruiterId),
      jobIds: [],
    });
    const dedupeKey = entry.dedupeKey;

    const claimA = await claimCampaignLedgerEntry({
      dedupeKey,
      now: t0,
      leaseMs: 5_000,
    });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) return;

    const prepA = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId: claimA.claimId,
      wave,
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now: t0,
    });
    expect(prepA.ok).toBe(true);
    if (!prepA.ok) return;
    const tokenAId = prepA.content.digestTokenId;
    const rawTokenA = prepA.content.digestConfirmUrl.split('/').pop()!;

    // Deterministic lease expiry after prepare renewed the claim (no sleeps).
    const tExpired = new Date(t0.getTime() + 6_000);
    await CampaignEmailLedger.updateOne(
      { dedupeKey, claimId: claimA.claimId },
      { $set: { claimExpiresAt: tExpired } },
    );

    // Worker B reclaims at/after expiry (supersedes token A).
    const claimB = await claimCampaignLedgerEntry({
      dedupeKey,
      now: tExpired,
      leaseMs: 60_000,
    });
    expect(claimB.ok).toBe(true);
    if (!claimB.ok) return;

    const tokenA = await JobConfirmToken.findById(tokenAId).lean();
    expect(tokenA?.usedAt).toBeTruthy();
    expect(tokenA?.confirmSucceeded).toBe(false);
    expect(tokenA?.lastErrorCode).toBe('SUPERSEDED_BY_RECLAIM');

    const prepB = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId: claimB.claimId,
      wave,
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now: tExpired,
    });
    expect(prepB.ok).toBe(true);
    if (!prepB.ok) return;
    const tokenBId = prepB.content.digestTokenId;
    expect(tokenBId).not.toBe(tokenAId);

    // Worker A resumes — cannot acquire fence with superseded token.
    const fenceA = await acquireCampaignSubmissionFence({
      dedupeKey,
      claimId: claimA.claimId,
      digestTokenId: tokenAId,
      now: tExpired,
    });
    expect(fenceA.ok).toBe(false);

    const consumeA = await consumeCampaignDigestConfirmToken(rawTokenA, tExpired);
    expect(consumeA.ok).toBe(false);
    if (!consumeA.ok) {
      expect(consumeA.code).toBe('TOKEN_SUPERSEDED');
    }

    // Worker B can fence with current token.
    const fenceB = await acquireCampaignSubmissionFence({
      dedupeKey,
      claimId: claimB.claimId,
      digestTokenId: tokenBId,
      now: tExpired,
    });
    expect(fenceB.ok).toBe(true);

    const ledger = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
    expect(ledger?.status).toBe('submit_fenced');
    expect(String(ledger?.digestTokenId)).toBe(tokenBId);
    expect(ledger?.claimId).toBe(claimB.claimId);

    // Still only one logical budget slot intent — B reused the row; no second ledger.
    expect(await CampaignEmailLedger.countDocuments({ dedupeKey })).toBe(1);
  });

  it('Worker B cannot reclaim or supersede after A crossed the durable submission fence — even if A lease expires', async () => {
    await seedEligibleJob();
    const t0 = new Date('2026-12-08T15:00:00.000Z');
    const { entry } = await ensureCampaignLedgerEntry({
      wave,
      recruiterId: String(recruiterId),
    });
    const dedupeKey = entry.dedupeKey;

    const claimA = await claimCampaignLedgerEntry({
      dedupeKey,
      now: t0,
      leaseMs: 60_000,
    });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) return;

    const prepA = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId: claimA.claimId,
      wave,
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now: t0,
    });
    expect(prepA.ok).toBe(true);
    if (!prepA.ok) return;
    const tokenAId = prepA.content.digestTokenId;

    const fenceA = await acquireCampaignSubmissionFence({
      dedupeKey,
      claimId: claimA.claimId,
      digestTokenId: tokenAId,
      now: t0,
      leaseMs: 5_000,
    });
    expect(fenceA.ok).toBe(true);

    // Simulated in-flight provider: lease expires while still submit_fenced.
    const tExpired = new Date(t0.getTime() + 10_000);
    await CampaignEmailLedger.updateOne(
      { dedupeKey, claimId: claimA.claimId },
      { $set: { claimExpiresAt: tExpired } },
    );

    const claimB = await claimCampaignLedgerEntry({
      dedupeKey,
      now: tExpired,
      leaseMs: 60_000,
    });
    expect(claimB.ok).toBe(false);
    if (!claimB.ok) {
      expect(claimB.reason).toBe('claimed_by_other');
    }

    const fenceB = await acquireCampaignSubmissionFence({
      dedupeKey,
      claimId: 'other-worker-claim',
      digestTokenId: tokenAId,
      now: tExpired,
    });
    expect(fenceB.ok).toBe(false);

    const tokenStill = await JobConfirmToken.findById(tokenAId).lean();
    expect(tokenStill?.usedAt).toBeFalsy();
    expect(tokenStill?.confirmSucceeded).not.toBe(false);
    expect(tokenStill?.lastErrorCode).not.toBe('SUPERSEDED_BY_RECLAIM');

    // Worker A alone may complete the submission lifecycle after lease expiry.
    const submitted = await markCampaignLedgerSubmitted({
      dedupeKey,
      claimId: claimA.claimId,
      providerMessageId: 're_fence_durable_1',
      utcBudgetDay: '2026-12-08',
      now: tExpired,
    });
    expect(submitted).toBe(true);

    const ledger = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
    expect(ledger?.status).toBe('submitted');
    expect(String(ledger?.digestTokenId)).toBe(tokenAId);
    expect(ledger?.claimId).toBeNull();
  });

  it('expired lease after fence does not allow duplicate uncertain→retry submission by Worker B', async () => {
    await seedEligibleJob();
    const t0 = new Date('2026-12-08T15:30:00.000Z');
    const { entry } = await ensureCampaignLedgerEntry({
      wave,
      recruiterId: String(recruiterId),
    });
    const dedupeKey = entry.dedupeKey;

    const claimA = await claimCampaignLedgerEntry({
      dedupeKey,
      now: t0,
      leaseMs: 60_000,
    });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) return;

    const prepA = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId: claimA.claimId,
      wave,
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now: t0,
    });
    expect(prepA.ok).toBe(true);
    if (!prepA.ok) return;

    expect(
      (
        await acquireCampaignSubmissionFence({
          dedupeKey,
          claimId: claimA.claimId,
          digestTokenId: prepA.content.digestTokenId,
          now: t0,
        })
      ).ok,
    ).toBe(true);

    const tExpired = new Date(t0.getTime() + 120_000);
    await CampaignEmailLedger.updateOne(
      { dedupeKey },
      { $set: { claimExpiresAt: tExpired } },
    );

    expect(
      (
        await claimCampaignLedgerEntry({
          dedupeKey,
          now: tExpired,
        })
      ).ok,
    ).toBe(false);

    const uncertain = await markCampaignLedgerUncertain({
      dedupeKey,
      claimId: claimA.claimId,
      errorMessage: 'Provider outcome uncertain after fence',
      now: tExpired,
    });
    expect(uncertain).toBe(true);

    const reclaimAfterUncertain = await claimCampaignLedgerEntry({
      dedupeKey,
      now: new Date(tExpired.getTime() + 1_000),
    });
    expect(reclaimAfterUncertain.ok).toBe(false);
    if (!reclaimAfterUncertain.ok) {
      expect(reclaimAfterUncertain.reason).toBe('already_sent');
    }

    const ledger = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
    expect(ledger?.status).toBe('uncertain');
    expect(String(ledger?.digestTokenId)).toBe(prepA.content.digestTokenId);
  });

  it('renewClaim fails after lease expiry so prepare cannot link under a stale claim', async () => {
    await seedEligibleJob();
    const t0 = new Date('2026-12-08T16:00:00.000Z');
    const { entry } = await ensureCampaignLedgerEntry({
      wave,
      recruiterId: String(recruiterId),
    });
    const claimA = await claimCampaignLedgerEntry({
      dedupeKey: entry.dedupeKey,
      now: t0,
      leaseMs: 1_000,
    });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) return;

    const renew = await renewCampaignLedgerClaim({
      dedupeKey: entry.dedupeKey,
      claimId: claimA.claimId,
      now: new Date(t0.getTime() + 2_000),
    });
    expect(renew.ok).toBe(false);
  });
});

describe('Digest token claim-owned finalization', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('stops the boundJobIds loop immediately when claim is lost mid-consume; B resumes safely', async () => {
    const t0 = new Date('2026-12-08T17:00:00.000Z');
    const job1 = await seedEligibleJob({ title: 'Job 1' });
    const job2 = await seedEligibleJob({ title: 'Job 2' });
    const job3 = await seedEligibleJob({ title: 'Job 3' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2), String(job3)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    let workerBClaimId: string | null = null;

    const resultA = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
      beforeEachJob: async ({ index, tokenId, claimId }) => {
        if (index !== 1) return;
        // After job1 will have been confirmed on prior iteration; expire A and let B reclaim.
        const stolen = generateJobConfirmClaimId();
        workerBClaimId = stolen;
        const expiredAt = new Date(t0.getTime() - 1);
        await JobConfirmToken.updateOne(
          { _id: tokenId, claimId },
          {
            $set: {
              claimId: stolen,
              claimExpiresAt: new Date(t0.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
            },
          },
        );
        // Ensure A's original lease is gone (stolen claim is active).
        const tok = await JobConfirmToken.findById(tokenId).lean();
        expect(tok?.claimId).toBe(stolen);
        expect(expiredAt.getTime()).toBeLessThan(t0.getTime());
      },
    });

    expect(resultA.ok).toBe(false);
    if (resultA.ok) return;
    expect(resultA.code).toBe('CLAIM_LOST');
    expect(resultA.confirmedJobIds).toEqual([String(job1)]);

    const mid1 = await Job.findById(job1).lean();
    const mid2 = await Job.findById(job2).lean();
    const mid3 = await Job.findById(job3).lean();
    expect(mid1?.validThrough).toBeTruthy();
    expect(mid2?.validThrough).toBeFalsy();
    expect(mid3?.validThrough).toBeFalsy();
    const vt1 = mid1!.validThrough!.getTime();

    // Only current claim owner can finalize — clear B's simulated claim so B's consume can proceed.
    expect(workerBClaimId).toBeTruthy();
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId, claimId: workerBClaimId },
      {
        $set: {
          claimId: null,
          claimExpiresAt: null,
        },
      },
    );

    const resumeAt = new Date(t0.getTime() + 1_000);
    const resultB = await consumeCampaignDigestConfirmToken(
      minted.rawToken,
      resumeAt,
      { getNow: () => resumeAt },
    );
    expect(resultB.ok).toBe(true);
    if (!resultB.ok) return;
    expect(resultB.confirmedJobIds.sort()).toEqual(
      [String(job1), String(job2), String(job3)].sort(),
    );

    const after1 = await Job.findById(job1).lean();
    expect(after1?.validThrough?.getTime()).toBe(vt1);
    expect(after1?.lastEmailConfirmTokenId?.toString()).toBe(minted.tokenId);

    const after2 = await Job.findById(job2).lean();
    const after3 = await Job.findById(job3).lean();
    expect(after2?.validThrough).toBeTruthy();
    expect(after3?.validThrough).toBeTruthy();
    expect(after2?.lastEmailConfirmTokenId?.toString()).toBe(minted.tokenId);
    expect(after3?.lastEmailConfirmTokenId?.toString()).toBe(minted.tokenId);

    const tokenFinal = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tokenFinal?.usedAt).toBeTruthy();
    expect(tokenFinal?.confirmSucceeded).toBe(true);
    expect(tokenFinal?.claimId).toBeNull();
  });

  it('reports CLAIM_LOST when final completion matches zero docs; retry does not re-extend', async () => {
    const now = new Date();
    const jobId = await seedEligibleJob({ title: 'Confirm Me' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(now.getTime() + 86400000),
      now,
    });

    // Simulate: claim acquired, jobs confirmed, then claim stolen before usedAt.
    const claimId = 'lost-claim-1';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId,
          claimExpiresAt: new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
        },
      },
    );

    const confirmed = await confirmCat3CampaignJob({
      jobId: String(jobId),
      recruiterId: String(recruiterId),
      boundJobIds: [String(jobId)],
      emailConfirmTokenId: minted.tokenId,
      confirmedAt: now,
    });
    expect(confirmed.ok).toBe(true);

    // Another worker reclaims the token claim (expire + new claim).
    const stolenClaim = 'stolen-claim-2';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId: stolenClaim,
          claimExpiresAt: new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
        },
      },
    );

    const completed = await JobConfirmToken.findOneAndUpdate(
      {
        _id: minted.tokenId,
        claimId, // original worker
        usedAt: null,
        purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      },
      {
        $set: {
          usedAt: now,
          confirmSucceeded: true,
          claimId: null,
          claimExpiresAt: null,
        },
      },
      { new: true },
    );
    expect(completed).toBeNull();

    const jobAfter = await Job.findById(jobId).lean();
    const vt = jobAfter?.validThrough?.getTime();
    expect(vt).toBeTruthy();

    // Retry via consume: token still unused; same-token job confirm is idempotent.
    // First release stolen claim so consume can proceed.
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      { $set: { claimId: null, claimExpiresAt: null } },
    );

    const retry = await consumeCampaignDigestConfirmToken(
      minted.rawToken,
      new Date(now.getTime() + 1_000),
    );
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.confirmedJobIds).toEqual([String(jobId)]);
    }
    const jobRetry = await Job.findById(jobId).lean();
    expect(jobRetry?.validThrough?.getTime()).toBe(vt);

    const tokenFinal = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tokenFinal?.usedAt).toBeTruthy();
    expect(tokenFinal?.confirmSucceeded).toBe(true);
  });

  it('consume returns CLAIM_LOST when claim expires mid-confirmation before finalization', async () => {
    const now = new Date();
    const jobA = await seedEligibleJob({ title: 'A' });
    const jobB = await seedEligibleJob({ title: 'B' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobA), String(jobB)],
      expiresAt: new Date(now.getTime() + 86400000),
      now,
    });

    // Manually drive: claim, confirm A, expire claim, attempt finalization.
    const claimId = 'mid-claim';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId,
          claimExpiresAt: new Date(now.getTime() - 1),
        },
      },
    );

    await confirmCat3CampaignJob({
      jobId: String(jobA),
      recruiterId: String(recruiterId),
      boundJobIds: [String(jobA), String(jobB)],
      emailConfirmTokenId: minted.tokenId,
      confirmedAt: now,
    });

    // Steal claim to simulate another worker reclaiming after expiry.
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId, claimExpiresAt: { $lte: now } },
      {
        $set: {
          claimId: 'other-worker',
          claimExpiresAt: new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
        },
      },
    );

    const finalized = await finalizeCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId,
      now,
    });
    expect(finalized.ok).toBe(false);

    // usedAt must only be written by the current claim owner.
    const token = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(token?.usedAt).toBeFalsy();
    expect(token?.claimId).toBe('other-worker');

    const jobADoc = await Job.findById(jobA).lean();
    expect(jobADoc?.validThrough).toBeTruthy();
    const jobBDoc = await Job.findById(jobB).lean();
    expect(jobBDoc?.validThrough).toBeFalsy();
  });
});

describe('Digest claim clock freshness + expiry fencing', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('Test A: stale request timestamp cannot renew an expired claim via consume tick', async () => {
    const requestNow = new Date('2026-12-08T18:00:00.000Z');
    const job1 = await seedEligibleJob({ title: 'A1' });
    const job2 = await seedEligibleJob({ title: 'A2' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2)],
      expiresAt: new Date(requestNow.getTime() + 86400000),
      now: requestNow,
    });

    // Short lease at claim time; consume starts with requestNow but tick advances.
    let clock = requestNow;
    const result = await consumeCampaignDigestConfirmToken(
      minted.rawToken,
      requestNow,
      {
        getNow: () => clock,
        beforeEachJob: async ({ index, tokenId, claimId }) => {
          if (index !== 1) return;
          // Advance beyond the lease that was set from requestNow at claim/renew of job1.
          const tok = await JobConfirmToken.findById(tokenId).lean();
          const expires = tok?.claimExpiresAt;
          expect(expires).toBeTruthy();
          clock = new Date((expires as Date).getTime() + 1);
          // Keep original requestNow unchanged as the consume() argument.
          expect(requestNow.getTime()).toBeLessThan(clock.getTime());
          void claimId;
        },
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('CLAIM_LOST');
    expect(result.confirmedJobIds).toEqual([String(job1)]);
    expect((await Job.findById(job2).lean())?.validThrough).toBeFalsy();

    // Direct renew with advanced clock also fails and does not extend.
    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    const claimId = tok?.claimId;
    const leaseBefore = tok?.claimExpiresAt?.getTime();
    expect(claimId).toBeTruthy();
    const renewed = await renewCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId: String(claimId),
      now: clock,
    });
    expect(renewed.ok).toBe(false);
    const tokAfter = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tokAfter?.claimExpiresAt?.getTime()).toBe(leaseBefore);
  });

  it('Test B: expired claim cannot finalize', async () => {
    const t0 = new Date('2026-12-08T18:20:00.000Z');
    const jobId = await seedEligibleJob();
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });
    const claimId = 'claim-b';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId,
          claimExpiresAt: new Date(t0.getTime() + 2_000),
        },
      },
    );
    const confirmed = await confirmCat3CampaignJob({
      jobId: String(jobId),
      recruiterId: String(recruiterId),
      boundJobIds: [String(jobId)],
      emailConfirmTokenId: minted.tokenId,
      confirmedAt: t0,
    });
    expect(confirmed.ok).toBe(true);

    const afterExpiry = new Date(t0.getTime() + 3_000);
    const finalized = await finalizeCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId,
      now: afterExpiry,
    });
    expect(finalized.ok).toBe(false);

    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tok?.usedAt).toBeFalsy();
    expect(tok?.confirmSucceeded).not.toBe(true);
    expect(tok?.claimId).toBe(claimId);

    const job = await Job.findById(jobId).lean();
    expect(job?.validThrough).toBeTruthy();
  });

  it('Test C: expired claim cannot release; other worker claim untouched', async () => {
    const t0 = new Date('2026-12-08T18:30:00.000Z');
    const jobId = await seedEligibleJob();
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });
    const claimA = 'claim-c-a';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId: claimA,
          claimExpiresAt: new Date(t0.getTime() + 1_000),
        },
      },
    );

    const afterExpiry = new Date(t0.getTime() + 2_000);
    const claimB = 'claim-c-b';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId: claimB,
          claimExpiresAt: new Date(afterExpiry.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
        },
      },
    );

    const released = await releaseCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId: claimA,
      now: afterExpiry,
      lastErrorCode: 'NO_CONFIRMABLE_JOBS',
    });
    expect(released.ok).toBe(false);

    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tok?.claimId).toBe(claimB);
    expect(tok?.claimExpiresAt).toBeTruthy();
  });

  it('Test D: finalization after successful renewal succeeds', async () => {
    const t0 = new Date('2026-12-08T18:40:00.000Z');
    const jobId = await seedEligibleJob();
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });
    const claimId = 'claim-d';
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId },
      {
        $set: {
          claimId,
          claimExpiresAt: new Date(t0.getTime() + 1_000),
        },
      },
    );

    const renewed = await renewCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId,
      now: t0,
    });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;

    await confirmCat3CampaignJob({
      jobId: String(jobId),
      recruiterId: String(recruiterId),
      boundJobIds: [String(jobId)],
      emailConfirmTokenId: minted.tokenId,
      confirmedAt: t0,
    });

    const finalized = await finalizeCampaignDigestConfirmClaim({
      tokenId: minted.tokenId,
      claimId,
      now: t0,
    });
    expect(finalized.ok).toBe(true);

    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tok?.usedAt?.getTime()).toBe(t0.getTime());
    expect(tok?.confirmSucceeded).toBe(true);
    expect(tok?.claimId).toBeNull();
    expect(tok?.claimExpiresAt).toBeNull();
  });

  it('Test E: consume-loop ownership loss via advanced clock + B reclaim', async () => {
    const t0 = new Date('2026-12-08T18:50:00.000Z');
    const job1 = await seedEligibleJob({ title: 'E1' });
    const job2 = await seedEligibleJob({ title: 'E2' });
    const job3 = await seedEligibleJob({ title: 'E3' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2), String(job3)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    let clock = t0;
    let workerBClaim: string | null = null;

    const resultA = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => clock,
      beforeEachJob: async ({ index, tokenId, claimId }) => {
        if (index !== 1) return;
        // Advance beyond A's lease, then B reclaims.
        clock = new Date(t0.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS + 1_000);
        const stolen = generateJobConfirmClaimId();
        workerBClaim = stolen;
        await JobConfirmToken.updateOne(
          { _id: tokenId },
          {
            $set: {
              claimId: stolen,
              claimExpiresAt: new Date(clock.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
            },
          },
        );
        void claimId;
      },
    });

    expect(resultA.ok).toBe(false);
    if (resultA.ok) return;
    expect(resultA.code).toBe('CLAIM_LOST');
    expect(resultA.confirmedJobIds).toEqual([String(job1)]);

    const vt1 = (await Job.findById(job1).lean())?.validThrough?.getTime();
    expect(vt1).toBeTruthy();
    expect((await Job.findById(job2).lean())?.validThrough).toBeFalsy();

    expect(workerBClaim).toBeTruthy();
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId, claimId: workerBClaim },
      { $set: { claimId: null, claimExpiresAt: null } },
    );

    const resumeAt = new Date(clock.getTime() + 1);
    const resultB = await consumeCampaignDigestConfirmToken(
      minted.rawToken,
      resumeAt,
      { getNow: () => resumeAt },
    );
    expect(resultB.ok).toBe(true);
    if (!resultB.ok) return;
    expect((await Job.findById(job1).lean())?.validThrough?.getTime()).toBe(vt1);
    expect((await Job.findById(job2).lean())?.validThrough).toBeTruthy();
    expect((await Job.findById(job3).lean())?.validThrough).toBeTruthy();
  });

  it('Test F: claim-ID change between renewals — stale worker rejected', async () => {
    const t0 = new Date('2026-12-08T19:00:00.000Z');
    const job1 = await seedEligibleJob({ title: 'F1' });
    const job2 = await seedEligibleJob({ title: 'F2' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const resultA = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
      afterRenewBeforeJobUpdate: async ({ index, tokenId, claimId }) => {
        if (index !== 1) return;
        // Ownership changes after A's successful renew, before Job update.
        await JobConfirmToken.updateOne(
          { _id: tokenId, claimId },
          {
            $set: {
              claimId: generateJobConfirmClaimId(),
              claimExpiresAt: new Date(t0.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
            },
          },
        );
      },
    });

    expect(resultA.ok).toBe(false);
    if (resultA.ok) return;
    expect(resultA.code).toBe('CLAIM_LOST');
    expect(resultA.confirmedJobIds).toEqual([String(job1)]);
    expect((await Job.findById(job2).lean())?.validThrough).toBeFalsy();
    expect((await Job.findById(job2).lean())?.lastEmailConfirmTokenId).toBeFalsy();
  });

  it('Test G: same-owner lease expiry — fresh getNow after barrier rejects renewal', async () => {
    const t0 = new Date('2026-12-08T19:10:00.000Z');
    const job1 = await seedEligibleJob({ title: 'G1' });
    const job2 = await seedEligibleJob({ title: 'G2' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    let clock = t0;
    let claimIdUnchanged: string | null = null;

    const resultA = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => clock,
      afterRenewBeforeJobUpdate: async ({ index, tokenId, claimId }) => {
        if (index !== 1) return;
        claimIdUnchanged = claimId;
        const tok = await JobConfirmToken.findById(tokenId).lean();
        expect(tok?.claimId).toBe(claimId);
        const expiresAt = tok?.claimExpiresAt;
        expect(expiresAt).toBeInstanceOf(Date);
        // Advance past lease; do NOT change claim ID/owner.
        clock = new Date((expiresAt as Date).getTime() + 1);
        const still = await JobConfirmToken.findById(tokenId).lean();
        expect(still?.claimId).toBe(claimId);
      },
    });

    expect(resultA.ok).toBe(false);
    if (resultA.ok) return;
    expect(resultA.code).toBe('CLAIM_LOST');
    expect(resultA.confirmedJobIds).toEqual([String(job1)]);
    expect(claimIdUnchanged).toBeTruthy();

    const job2Doc = await Job.findById(job2).lean();
    expect(job2Doc?.validThrough).toBeFalsy();
    expect(job2Doc?.lastConfirmedAt).toBeFalsy();
    expect(job2Doc?.lastEmailConfirmTokenId).toBeFalsy();

    // Claim id still the same owner (expired), not superseded by another worker.
    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tok?.claimId).toBe(claimIdUnchanged);
    expect(tok?.usedAt).toBeFalsy();
  });
});

describe('Digest claim transaction vs fallback routing', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
    jest.restoreAllMocks();
  });

  afterEach(() => {
    digestClaimTxnDeps.omitSessionOnWrites = false;
    jest.restoreAllMocks();
  });

  it('known standalone topology uses non-transactional fallback (no startSession)', async () => {
    // MongoMemoryServer is standalone — positively classified as unsupported.
    expect(classifyMongoTransactionCapability()).toBe('unsupported');

    const startSessionSpy = jest.spyOn(digestClaimTxnDeps, 'startSession');
    const t0 = new Date('2026-12-08T20:00:00.000Z');
    const jobId = await seedEligibleJob({ title: 'Standalone' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(true);
    expect(startSessionSpy).not.toHaveBeenCalled();
  });

  it('supported topology uses transactional path (withTransaction)', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');
    digestClaimTxnDeps.omitSessionOnWrites = true;

    const endSession = jest.fn().mockResolvedValue(undefined);
    const withTransaction = jest.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    const mockSession = {
      endSession,
      withTransaction,
    } as unknown as mongoose.ClientSession;
    const startSessionSpy = jest
      .spyOn(digestClaimTxnDeps, 'startSession')
      .mockResolvedValue(mockSession);

    const t0 = new Date('2026-12-08T20:10:00.000Z');
    const jobId = await seedEligibleJob({ title: 'Txn Path' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    try {
      const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
        getNow: () => t0,
      });
      expect(result.ok).toBe(true);
      expect(startSessionSpy).toHaveBeenCalled();
      expect(withTransaction).toHaveBeenCalled();
      expect(endSession).toHaveBeenCalled();
      expect((await Job.findById(jobId).lean())?.validThrough).toBeTruthy();
    } finally {
      digestClaimTxnDeps.omitSessionOnWrites = false;
    }
  });

  it('unexpected startSession failure does not invoke fallback confirmation', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');
    const startSessionSpy = jest
      .spyOn(digestClaimTxnDeps, 'startSession')
      .mockRejectedValue(new Error('unexpected session failure'));

    const t0 = new Date('2026-12-08T20:20:00.000Z');
    const jobId = await seedEligibleJob({ title: 'Session Boom' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    }
    expect(startSessionSpy).toHaveBeenCalled();
    // Fallback would have confirmed the job without a session.
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
    expect((await Job.findById(jobId).lean())?.lastEmailConfirmTokenId).toBeFalsy();
  });

  it('claim loss on transactional path does not invoke fallback confirmation', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');
    digestClaimTxnDeps.omitSessionOnWrites = true;

    const endSession = jest.fn().mockResolvedValue(undefined);
    const withTransaction = jest.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    const startSessionSpy = jest
      .spyOn(digestClaimTxnDeps, 'startSession')
      .mockResolvedValue({
        endSession,
        withTransaction,
      } as unknown as mongoose.ClientSession);

    const t0 = new Date('2026-12-08T20:30:00.000Z');
    const job1 = await seedEligibleJob({ title: 'CL1' });
    const job2 = await seedEligibleJob({ title: 'CL2' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    try {
      const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
        getNow: () => t0,
        afterRenewBeforeJobUpdate: async ({ index, tokenId, claimId }) => {
          if (index !== 1) return;
          await JobConfirmToken.updateOne(
            { _id: tokenId, claimId },
            {
              $set: {
                claimId: generateJobConfirmClaimId(),
                claimExpiresAt: new Date(t0.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
              },
            },
          );
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('CLAIM_LOST');
      expect(withTransaction).toHaveBeenCalled();
      expect(startSessionSpy).toHaveBeenCalled();
      expect(result.confirmedJobIds).toEqual([String(job1)]);
      expect((await Job.findById(job2).lean())?.validThrough).toBeFalsy();
      expect((await Job.findById(job2).lean())?.lastEmailConfirmTokenId).toBeFalsy();
      expect(endSession).toHaveBeenCalled();
    } finally {
      digestClaimTxnDeps.omitSessionOnWrites = false;
    }
  });

  it('unexpected transaction execution errors do not invoke fallback or repeat Job confirm', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');

    const endSession = jest.fn().mockResolvedValue(undefined);
    const withTransaction = jest
      .fn()
      .mockRejectedValue(new Error('unexpected txn failure'));
    jest.spyOn(digestClaimTxnDeps, 'startSession').mockResolvedValue({
      endSession,
      withTransaction,
    } as unknown as mongoose.ClientSession);

    const t0 = new Date('2026-12-08T20:40:00.000Z');
    const jobId = await seedEligibleJob({ title: 'Txn Boom' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalled();
    // Fallback would confirm the job; fail-closed must leave it untouched.
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
    expect((await Job.findById(jobId).lean())?.lastEmailConfirmTokenId).toBeFalsy();
  });

  it('digestClaimLost from withTransaction returns CLAIM_LOST without fallback', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');

    const endSession = jest.fn().mockResolvedValue(undefined);
    const lost = new Error('DIGEST_CLAIM_LOST_ABORT') as Error & {
      digestClaimLost: boolean;
    };
    lost.digestClaimLost = true;
    const withTransaction = jest.fn().mockRejectedValue(lost);
    jest.spyOn(digestClaimTxnDeps, 'startSession').mockResolvedValue({
      endSession,
      withTransaction,
    } as unknown as mongoose.ClientSession);

    const t0 = new Date('2026-12-08T20:50:00.000Z');
    const jobId = await seedEligibleJob({ title: 'Abort' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CLAIM_LOST');
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalled();
    // Fail closed: no standalone re-confirm / finalize.
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
    const tok = await JobConfirmToken.findById(minted.tokenId).lean();
    expect(tok?.usedAt).toBeFalsy();
    expect(tok?.confirmSucceeded).not.toBe(true);
  });
});

describe('Transaction capability three-state classification (H–N)', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
    digestClaimTxnDeps.omitSessionOnWrites = false;
    jest.restoreAllMocks();
  });

  afterEach(() => {
    digestClaimTxnDeps.omitSessionOnWrites = false;
    jest.restoreAllMocks();
  });

  it('classifies topology types into supported / unsupported / unknown', () => {
    expect(classifyMongoTransactionCapability('Single')).toBe('unsupported');
    expect(classifyMongoTransactionCapability('ReplicaSetWithPrimary')).toBe(
      'supported',
    );
    expect(classifyMongoTransactionCapability('ReplicaSetNoPrimary')).toBe(
      'supported',
    );
    expect(classifyMongoTransactionCapability('Sharded')).toBe('supported');
    expect(classifyMongoTransactionCapability('LoadBalanced')).toBe('supported');
    expect(classifyMongoTransactionCapability('SomeFutureTopology')).toBe(
      'unknown',
    );
  });

  it('Test H — known standalone (Single): unsupported → fallback, no session', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'readTopologyType')
      .mockReturnValue('Single');
    expect(digestClaimTxnDeps.classifyTransactionCapability()).toBe(
      'unsupported',
    );

    const startSessionSpy = jest.spyOn(digestClaimTxnDeps, 'startSession');
    const t0 = new Date('2026-12-08T21:00:00.000Z');
    const jobId = await seedEligibleJob({ title: 'H-Single' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(true);
    expect(startSessionSpy).not.toHaveBeenCalled();
    expect((await Job.findById(jobId).lean())?.validThrough).toBeTruthy();
  });

  it('Test I — ReplicaSetWithPrimary: supported → transactional path, no fallback', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'readTopologyType')
      .mockReturnValue('ReplicaSetWithPrimary');
    expect(digestClaimTxnDeps.classifyTransactionCapability()).toBe('supported');

    digestClaimTxnDeps.omitSessionOnWrites = true;
    const endSession = jest.fn().mockResolvedValue(undefined);
    const withTransaction = jest.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    const startSessionSpy = jest
      .spyOn(digestClaimTxnDeps, 'startSession')
      .mockResolvedValue({
        endSession,
        withTransaction,
      } as unknown as mongoose.ClientSession);

    const t0 = new Date('2026-12-08T21:10:00.000Z');
    const jobId = await seedEligibleJob({ title: 'I-RS' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(true);
    expect(startSessionSpy).toHaveBeenCalled();
    expect(withTransaction).toHaveBeenCalled();
    expect(endSession).toHaveBeenCalled();
  });

  it('Test J — unrecognized topology: unknown → no session, no fallback, no Job confirm', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'readTopologyType')
      .mockReturnValue('CompletelyUnknownTopology');
    expect(digestClaimTxnDeps.classifyTransactionCapability()).toBe('unknown');

    const startSessionSpy = jest.spyOn(digestClaimTxnDeps, 'startSession');
    const t0 = new Date('2026-12-08T21:20:00.000Z');
    const jobId = await seedEligibleJob({ title: 'J-Unknown' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    expect(startSessionSpy).not.toHaveBeenCalled();
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
    expect((await Job.findById(jobId).lean())?.lastEmailConfirmTokenId).toBeFalsy();
  });

  it('Test K — missing topology description: unknown → fail closed', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'readTopologyType')
      .mockReturnValue(undefined);
    expect(digestClaimTxnDeps.classifyTransactionCapability()).toBe('unknown');

    const startSessionSpy = jest.spyOn(digestClaimTxnDeps, 'startSession');
    const t0 = new Date('2026-12-08T21:30:00.000Z');
    const jobId = await seedEligibleJob({ title: 'K-Missing' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    expect(startSessionSpy).not.toHaveBeenCalled();
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
  });

  it('Test L — topology lookup throws: unknown → fail closed', async () => {
    jest.spyOn(digestClaimTxnDeps, 'readTopologyType').mockImplementation(() => {
      throw new Error('topology inspection failed');
    });
    expect(digestClaimTxnDeps.classifyTransactionCapability()).toBe('unknown');

    const startSessionSpy = jest.spyOn(digestClaimTxnDeps, 'startSession');
    const t0 = new Date('2026-12-08T21:40:00.000Z');
    const jobId = await seedEligibleJob({ title: 'L-Throw' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    expect(startSessionSpy).not.toHaveBeenCalled();
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
  });

  it('Test M — claim loss on supported topology remains fail closed (no fallback)', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');
    digestClaimTxnDeps.omitSessionOnWrites = true;

    const endSession = jest.fn().mockResolvedValue(undefined);
    const withTransaction = jest.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    jest.spyOn(digestClaimTxnDeps, 'startSession').mockResolvedValue({
      endSession,
      withTransaction,
    } as unknown as mongoose.ClientSession);

    const t0 = new Date('2026-12-08T21:50:00.000Z');
    const job1 = await seedEligibleJob({ title: 'M1' });
    const job2 = await seedEligibleJob({ title: 'M2' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(job1), String(job2)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
      afterRenewBeforeJobUpdate: async ({ index, tokenId, claimId }) => {
        if (index !== 1) return;
        await JobConfirmToken.updateOne(
          { _id: tokenId, claimId },
          {
            $set: {
              claimId: generateJobConfirmClaimId(),
              claimExpiresAt: new Date(t0.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
            },
          },
        );
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CLAIM_LOST');
    expect(withTransaction).toHaveBeenCalled();
    expect(result.confirmedJobIds).toEqual([String(job1)]);
    expect((await Job.findById(job2).lean())?.validThrough).toBeFalsy();
  });

  it('Test N — unexpected startSession failure on supported topology: no fallback', async () => {
    jest
      .spyOn(digestClaimTxnDeps, 'classifyTransactionCapability')
      .mockReturnValue('supported');
    jest
      .spyOn(digestClaimTxnDeps, 'startSession')
      .mockRejectedValue(new Error('session unavailable'));

    const t0 = new Date('2026-12-08T22:00:00.000Z');
    const jobId = await seedEligibleJob({ title: 'N-Session' });
    const minted = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobId)],
      expiresAt: new Date(t0.getTime() + 86400000),
      now: t0,
    });

    const result = await consumeCampaignDigestConfirmToken(minted.rawToken, t0, {
      getNow: () => t0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DIGEST_CONFIRM_ERROR');
    expect((await Job.findById(jobId).lean())?.validThrough).toBeFalsy();
  });
});

describe('Cat3 confirm CAS for backfilled grace-end jobs', () => {
  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await JobConfirmToken.deleteMany({});
    await seedCompany();
  });

  it('confirms a State B grace-end job and overwrites validThrough via confirmation', async () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const jobId = await seedEligibleJob({
      title: 'Grace End',
      validThrough: LEGACY_VALIDITY_GRACE_END,
    });
    const tokenId = new mongoose.Types.ObjectId().toHexString();
    const result = await confirmCat3CampaignJob({
      jobId: String(jobId),
      recruiterId: String(recruiterId),
      boundJobIds: [String(jobId)],
      emailConfirmTokenId: tokenId,
      confirmedAt: now,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.validThrough.getTime()).not.toBe(
        LEGACY_VALIDITY_GRACE_END.getTime(),
      );
      expect(result.lastConfirmedAt.getTime()).toBe(now.getTime());
    }
    const after = await Job.findById(jobId).lean();
    expect(after?.lastConfirmedAt?.getTime()).toBe(now.getTime());
    expect(after?.validThrough?.getTime()).not.toBe(
      LEGACY_VALIDITY_GRACE_END.getTime(),
    );
  });
});

describe('evaluateCat3CampaignConfirmEligibility pure checks', () => {
  it('accepts State A absent validThrough and State B exact grace end', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const jobId = new mongoose.Types.ObjectId().toHexString();
    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: true,
          status: 'published',
          validThrough: null,
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).eligible,
    ).toBe(true);

    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: true,
          status: 'published',
          validThrough: LEGACY_VALIDITY_GRACE_END,
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).eligible,
    ).toBe(true);
  });

  it('rejects non-grace populated validThrough and grace-end + confirmation', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const jobId = new mongoose.Types.ObjectId().toHexString();
    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: true,
          status: 'published',
          validThrough: new Date('2027-01-01T00:00:00.000Z'),
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).reason,
    ).toBe('has_valid_through');

    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: true,
          status: 'published',
          validThrough: LEGACY_VALIDITY_GRACE_END,
          lastConfirmedAt: now,
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).reason,
    ).toBe('already_confirmed');
  });

  it('rejects unpublished and closed jobs', () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    const jobId = new mongoose.Types.ObjectId().toHexString();
    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: false,
          status: 'draft',
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).reason,
    ).toBe('unpublished');

    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          published: true,
          status: 'published',
          closesAt: new Date(now.getTime() - 1),
          title: 'X',
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).reason,
    ).toBe('closing_date_passed');
  });

  it('rejects recruiter mismatch and accepts non-owner company shape', () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    const jobId = new mongoose.Types.ObjectId().toHexString();
    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(otherRecruiterId),
          published: true,
          status: 'published',
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).reason,
    ).toBe('not_owned');

    expect(
      evaluateCat3CampaignConfirmEligibility({
        job: {
          _id: jobId,
          recruiter: String(recruiterId),
          companyId: new mongoose.Types.ObjectId().toHexString(),
          published: true,
          status: 'published',
        },
        recruiterId: String(recruiterId),
        boundJobIds: [jobId],
        now,
      }).eligible,
    ).toBe(true);
  });
});
