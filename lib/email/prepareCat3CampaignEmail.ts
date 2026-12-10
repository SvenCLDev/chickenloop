/**
 * Production Cat3 email preparation: fresh eligibility → digest token → render.
 *
 * Preview/synthetic URLs must not be used on this path.
 * Cat3 campaign gates remain enforced by callers (`executePreparedCampaignLedgerSend`).
 *
 * Eligibility always uses server wall-clock time in production. Injectable clocks
 * are limited to isolated unit tests via `allowTestClock` (never set by send path).
 */

import mongoose from 'mongoose';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';
import {
  createCampaignDigestConfirmToken,
  buildCampaignDigestConfirmPageUrl,
} from '@/lib/jobs/campaignDigestConfirmToken';
import { queryCat3EligibleJobsForRecruiter } from '@/lib/jobs/cat3EligibleJobs';
import {
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  type CampaignWave,
} from '@/lib/jobs/legacyValidityCampaign';
import {
  jobValidityCat3CampaignEmail,
  jobValidityCat3ReminderEmail,
  type Cat3CampaignJobLine,
} from '@/lib/email/templates/jobValidityCat3Campaign';
import {
  LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
  LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
} from '@/lib/email/renderLegacyValidityCampaign';
import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import { renewCampaignLedgerClaim } from '@/lib/email/campaignEmailLedger';

function getDashboardUrl(): string {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/$/, '');
  if (siteUrl) return `${siteUrl}/recruiter`;
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, '');
  if (baseUrl) return `${baseUrl}/recruiter`;
  return `${getBaseUrlForAuthEmails()}/recruiter`;
}

export type PreparedCat3EmailContent = {
  subject: string;
  html: string;
  text: string;
  jobIds: string[];
  digestTokenId: string;
  digestConfirmUrl: string;
};

/**
 * Invalidate unused digest tokens previously linked to this ledger row so
 * retries cannot leave conflicting active links without a clear supersede.
 */
async function supersedeUnusedLedgerDigestToken(params: {
  digestTokenId: mongoose.Types.ObjectId | null | undefined;
  now: Date;
}): Promise<void> {
  if (!params.digestTokenId) return;
  await JobConfirmToken.updateOne(
    {
      _id: params.digestTokenId,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      usedAt: null,
      confirmSucceeded: { $ne: true },
    },
    {
      $set: {
        usedAt: params.now,
        confirmSucceeded: false,
        lastErrorCode: 'SUPERSEDED_BY_RETRY',
        lastErrorMessage: 'Superseded by a newer Cat3 prepare attempt',
        claimId: null,
        claimExpiresAt: null,
      },
    },
  );
}

/**
 * Under an active ledger claim: re-verify eligibility, mint a real digest token
 * bound to exactly that set, and render the Cat3 email with the real confirm URL.
 *
 * Does not accept caller job IDs or confirmation URLs.
 * Production path ignores any caller clock — uses `new Date()` for eligibility.
 */
export async function prepareCat3DigestEmailUnderClaim(params: {
  dedupeKey: string;
  claimId: string;
  wave: Extract<CampaignWave, 'cat3_confirm' | 'cat3_reminder'>;
  recruiterId: string;
  recruiterName?: string;
  locale?: string;
  /**
   * Isolated unit-test clock only. Production send path must never set this.
   * When false/omitted, wall-clock `new Date()` is always used for eligibility.
   */
  allowTestClock?: boolean;
  /** Honoured only when `allowTestClock === true`. */
  now?: Date;
}): Promise<
  | { ok: true; content: PreparedCat3EmailContent }
  | {
      ok: false;
      reason: 'claim_mismatch' | 'no_jobs' | 'not_found' | 'token_failed';
      error?: string;
    }
> {
  // Production: always wall-clock. Isolated tests may inject a clock via
  // allowTestClock (never set by executePreparedCampaignLedgerSend).
  const wallNow = new Date();
  const now =
    params.allowTestClock === true && params.now instanceof Date
      ? params.now
      : wallNow;

  const renewed = await renewCampaignLedgerClaim({
    dedupeKey: params.dedupeKey,
    claimId: params.claimId,
    now,
  });
  if (!renewed.ok) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  const entry = await CampaignEmailLedger.findOne({
    dedupeKey: params.dedupeKey,
    claimId: params.claimId,
    status: 'claimed',
  });
  if (!entry) {
    return { ok: false, reason: 'claim_mismatch' };
  }
  if (String(entry.recruiterId) !== params.recruiterId) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  // Fresh query again immediately before mint (race after snapshot).
  const eligible = await queryCat3EligibleJobsForRecruiter({
    recruiterId: params.recruiterId,
    now,
  });
  const jobIds = eligible.map((j) => j.jobId);

  if (jobIds.length === 0) {
    await CampaignEmailLedger.updateOne(
      {
        dedupeKey: params.dedupeKey,
        claimId: params.claimId,
        status: 'claimed',
      },
      {
        $set: {
          jobIds: [],
          eligibilitySnapshotAt: now,
          lastErrorCode: 'NO_OUTSTANDING_JOBS',
          lastErrorMessage: 'No eligible Cat3 jobs at mint time',
        },
      },
    );
    return { ok: false, reason: 'no_jobs' };
  }

  // Persist snapshotted IDs under claim before mint (claim still required).
  const snapped = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: 'claimed',
      claimExpiresAt: { $gt: now },
    },
    {
      $set: {
        jobIds,
        eligibilitySnapshotAt: now,
      },
    },
    { new: true },
  );
  if (!snapped) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  await supersedeUnusedLedgerDigestToken({
    digestTokenId: snapped.digestTokenId,
    now,
  });

  let minted: { rawToken: string; expiresAt: Date; tokenId: string };
  try {
    minted = await createCampaignDigestConfirmToken({
      recruiterId: params.recruiterId,
      jobIds,
      expiresAt: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
      now,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Digest token creation failed';
    return { ok: false, reason: 'token_failed', error: message };
  }

  const linked = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: 'claimed',
      claimExpiresAt: { $gt: now },
    },
    {
      $set: {
        digestTokenId: new mongoose.Types.ObjectId(minted.tokenId),
      },
    },
    { new: true },
  );
  if (!linked) {
    // Lost claim after mint — mark token superseded; do not send.
    await JobConfirmToken.updateOne(
      { _id: minted.tokenId, usedAt: null },
      {
        $set: {
          usedAt: now,
          confirmSucceeded: false,
          lastErrorCode: 'CLAIM_LOST_AFTER_MINT',
          lastErrorMessage: 'Ledger claim lost after digest mint',
        },
      },
    );
    return { ok: false, reason: 'claim_mismatch' };
  }

  const locale = params.locale ?? 'en';
  const digestConfirmUrl = buildCampaignDigestConfirmPageUrl(
    minted.rawToken,
    locale,
  );
  const jobs: Cat3CampaignJobLine[] = eligible.map((j) => ({
    jobId: j.jobId,
    jobTitle: j.jobTitle,
  }));

  const rendered =
    params.wave === 'cat3_reminder'
      ? jobValidityCat3ReminderEmail({
          recruiterName: params.recruiterName,
          jobs,
          digestConfirmUrl,
          lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
          expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
          dashboardUrl: getDashboardUrl(),
        })
      : jobValidityCat3CampaignEmail({
          recruiterName: params.recruiterName,
          jobs,
          digestConfirmUrl,
          lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
          expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
          dashboardUrl: getDashboardUrl(),
        });

  // Fail closed: never ship synthetic preview URLs.
  if (
    digestConfirmUrl.includes('preview-synthetic') ||
    rendered.html.includes('preview-synthetic')
  ) {
    return {
      ok: false,
      reason: 'token_failed',
      error: 'Refusing to render Cat3 email with synthetic confirm URL',
    };
  }

  return {
    ok: true,
    content: {
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      jobIds,
      digestTokenId: minted.tokenId,
      digestConfirmUrl,
    },
  };
}
