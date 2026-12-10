/**
 * @jest-environment node
 */

import mongoose from 'mongoose';
import Job from '@/models/Job';
import Company from '@/models/Company';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';
import { prepareCat3DigestEmailUnderClaim } from '@/lib/email/prepareCat3CampaignEmail';
import { buildCampaignDedupeKey } from '@/lib/jobs/legacyValidityCampaign';
import { hashJobConfirmToken } from '@/lib/jobs/jobConfirmToken';

describe('prepareCat3DigestEmailUnderClaim', () => {
  const recruiterId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-10T12:00:00.000Z');
  const dedupeKey = buildCampaignDedupeKey({
    wave: 'cat3_confirm',
    recruiterId: String(recruiterId),
  });
  const claimId = 'claim-prepare-1';

  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await CampaignEmailLedger.deleteMany({});
    await JobConfirmToken.deleteMany({});

    await Company.create({
      _id: companyId,
      name: 'Owned Co',
      ownerRecruiter: recruiterId,
      city: 'Amsterdam',
      country: 'NL',
    });
  });

  async function seedEligibleJob(title = 'Legacy Role') {
    const _id = new mongoose.Types.ObjectId();
    await Job.create({
      _id,
      title,
      description: 'd',
      recruiter: recruiterId,
      companyId,
      city: 'Amsterdam',
      country: 'NL',
      type: 'full_time',
      published: true,
      status: 'published',
      datePosted: new Date('2026-08-01T00:00:00.000Z'),
    });
    return _id;
  }

  async function seedClaimedLedger() {
    await CampaignEmailLedger.create({
      campaignId: 'legacy-validity-2026-12',
      wave: 'cat3_confirm',
      recruiterId,
      recipientCategory: 'audience_b_cat3',
      dedupeKey,
      status: 'claimed',
      claimId,
      claimExpiresAt: new Date(now.getTime() + 60_000),
      attemptCount: 1,
      jobIds: [],
      budgetHeld: true,
      pilotHeld: true,
    });
  }

  it('mints a real digest token and renders Confirm-all with that URL (no synthetic)', async () => {
    const jobA = await seedEligibleJob('Role A');
    const jobB = await seedEligibleJob('Role B');
    await seedClaimedLedger();

    const result = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      recruiterName: 'Alex',
      allowTestClock: true,
      now,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content.digestConfirmUrl).not.toContain('preview-synthetic');
    expect(result.content.html).toContain('Confirm all listed jobs');
    expect(result.content.html).toContain('Role A');
    expect(result.content.html).toContain('Role B');
    expect(result.content.html).not.toContain('Confirm this job');
    expect(result.content.jobIds.sort()).toEqual(
      [String(jobA), String(jobB)].sort(),
    );

    const token = await JobConfirmToken.findById(result.content.digestTokenId).lean();
    expect(token?.purpose).toBe(JOB_CONFIRM_DIGEST_PURPOSE);
    expect((token?.boundJobIds ?? []).map(String).sort()).toEqual(
      [String(jobA), String(jobB)].sort(),
    );
    expect(token?.usedAt).toBeFalsy();

    const pathToken = result.content.digestConfirmUrl.split('/').pop()!;
    expect(token?.tokenHash).toBe(hashJobConfirmToken(pathToken));

    const ledger = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
    expect(String(ledger?.digestTokenId)).toBe(result.content.digestTokenId);
    expect(ledger?.jobIds?.sort()).toEqual([String(jobA), String(jobB)].sort());
  });

  it('returns no_jobs without minting when eligibility is empty', async () => {
    await seedClaimedLedger();
    const result = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_jobs');
    expect(await JobConfirmToken.countDocuments()).toBe(0);
  });

  it('ignores stale ledger jobIds and re-queries Mongo before mint', async () => {
    const real = await seedEligibleJob('Real');
    await CampaignEmailLedger.create({
      campaignId: 'legacy-validity-2026-12',
      wave: 'cat3_confirm',
      recruiterId,
      recipientCategory: 'audience_b_cat3',
      dedupeKey,
      status: 'claimed',
      claimId,
      claimExpiresAt: new Date(now.getTime() + 60_000),
      attemptCount: 1,
      jobIds: [new mongoose.Types.ObjectId().toHexString()], // stale / fake
      budgetHeld: true,
    });

    const result = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content.jobIds).toEqual([String(real)]);
  });

  it('refuses claim mismatch', async () => {
    await seedEligibleJob();
    await seedClaimedLedger();
    const result = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId: 'wrong-claim',
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('claim_mismatch');
  });

  it('includes non-owner poster jobs and consolidates into one digest', async () => {
    const otherOwner = new mongoose.Types.ObjectId();
    const otherCompanyId = new mongoose.Types.ObjectId();
    await Company.create({
      _id: otherCompanyId,
      name: 'Other Co',
      ownerRecruiter: otherOwner,
      city: 'Berlin',
      country: 'DE',
    });
    const jobA = await seedEligibleJob('Owned Co Role');
    const jobB = new mongoose.Types.ObjectId();
    await Job.create({
      _id: jobB,
      title: 'Affiliate Role',
      description: 'd',
      recruiter: recruiterId,
      companyId: otherCompanyId,
      city: 'Berlin',
      country: 'DE',
      type: 'full_time',
      published: true,
      status: 'published',
      datePosted: new Date('2026-08-01T00:00:00.000Z'),
    });
    await seedClaimedLedger();

    const result = await prepareCat3DigestEmailUnderClaim({
      dedupeKey,
      claimId,
      wave: 'cat3_confirm',
      recruiterId: String(recruiterId),
      allowTestClock: true,
      now,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content.jobIds.sort()).toEqual(
      [String(jobA), String(jobB)].sort(),
    );
  });
});
