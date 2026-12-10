/**
 * Phase 3C.4.2 — Safe campaign email rendering (preview / dry-run).
 * Uses synthetic confirm URLs only. Never creates tokens or sends mail.
 */

import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import { jobValidityPolicyAnnouncementEmail } from '@/lib/email/templates/jobValidityPolicyAnnouncement';
import {
  jobValidityCat3CampaignEmail,
  jobValidityCat3ReminderEmail,
  type Cat3CampaignJobLine,
} from '@/lib/email/templates/jobValidityCat3Campaign';
import {
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  LEGACY_VALIDITY_GRACE_END,
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
  type CampaignRecruiterBucket,
  type CampaignWave,
  type PlannedCampaignMessage,
  getLegacyValidityCampaignEmailCategory,
} from '@/lib/jobs/legacyValidityCampaign';

/** Human-facing last confirmation day. */
export const LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL =
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL;

/** Human-facing “expire from” calendar date (matches GRACE_END calendar day UTC). */
export const LEGACY_VALIDITY_EXPIRY_FROM_LABEL = '24 December 2026';

function getDashboardUrl(): string {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/$/, '');
  if (siteUrl) return `${siteUrl}/recruiter`;
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, '');
  if (baseUrl) return `${baseUrl}/recruiter`;
  return `${getBaseUrlForAuthEmails()}/recruiter`;
}

/**
 * Synthetic preview token path — clearly not a real confirm token.
 * Must never be written to JobConfirmToken or sent in a live campaign.
 */
export function buildSyntheticConfirmUrl(jobId: string, locale = 'en'): string {
  const base = getBaseUrlForAuthEmails();
  return `${base}/${locale}/jobs/confirm/preview-synthetic-${jobId}`;
}

/** Synthetic digest confirm URL for preview/dry-run (not a real token). */
export function buildSyntheticDigestConfirmUrl(
  recruiterId: string,
  locale = 'en',
): string {
  const base = getBaseUrlForAuthEmails();
  return `${base}/${locale}/jobs/confirm/preview-synthetic-digest-${recruiterId}`;
}

export type RenderedCampaignEmail = {
  wave: CampaignWave;
  recruiterId: string;
  recipientCategory: 'audience_a_cat2_only' | 'audience_b_cat3';
  emailCategory: string;
  subject: string;
  html: string;
  text: string;
  jobIds: string[];
  confirmUrlStructure: string;
  digestConfirmUrl: string | null;
  jobLines: Array<{ jobId: string; jobTitle: string }>;
  lastConfirmationDayLabel: string | null;
  expiryFromLabel: string | null;
  cat3ValidThroughUtc: string | null;
  absoluteTokenExpiresAtUtc: string | null;
};

function titleForJob(
  jobId: string,
  titleByJobId?: Map<string, string> | Record<string, string>,
): string {
  if (!titleByJobId) return `Job ${jobId.slice(-6)}`;
  if (titleByJobId instanceof Map) {
    return titleByJobId.get(jobId) ?? `Job ${jobId.slice(-6)}`;
  }
  return titleByJobId[jobId] ?? `Job ${jobId.slice(-6)}`;
}

export function renderCampaignMessagePreview(params: {
  message: PlannedCampaignMessage;
  bucket?: CampaignRecruiterBucket;
  recruiterName?: string;
  titleByJobId?: Map<string, string> | Record<string, string>;
  locale?: string;
}): RenderedCampaignEmail {
  const { message } = params;
  const dashboardUrl = getDashboardUrl();
  const locale = params.locale ?? 'en';
  const emailCategory = getLegacyValidityCampaignEmailCategory(message.wave);

  if (message.wave === 'announcement') {
    const email = jobValidityPolicyAnnouncementEmail({
      recruiterName: params.recruiterName,
      dashboardUrl,
    });
    return {
      wave: message.wave,
      recruiterId: message.recruiterId,
      recipientCategory: 'audience_a_cat2_only',
      emailCategory,
      subject: email.subject,
      html: email.html,
      text: email.text,
      jobIds: message.jobIds,
      confirmUrlStructure: '(none — announcement has no confirmation links)',
      digestConfirmUrl: null,
      jobLines: [],
      lastConfirmationDayLabel: null,
      expiryFromLabel: null,
      cat3ValidThroughUtc: null,
      absoluteTokenExpiresAtUtc: null,
    };
  }

  const jobLines: Cat3CampaignJobLine[] = message.cat3JobIds.map((jobId) => ({
    jobId,
    jobTitle: titleForJob(jobId, params.titleByJobId),
  }));
  const digestConfirmUrl = buildSyntheticDigestConfirmUrl(
    message.recruiterId,
    locale,
  );

  const email =
    message.wave === 'cat3_reminder'
      ? jobValidityCat3ReminderEmail({
          recruiterName: params.recruiterName,
          jobs: jobLines,
          digestConfirmUrl,
          lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
          expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
          dashboardUrl,
        })
      : jobValidityCat3CampaignEmail({
          recruiterName: params.recruiterName,
          jobs: jobLines,
          digestConfirmUrl,
          lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
          expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
          dashboardUrl,
        });

  return {
    wave: message.wave,
    recruiterId: message.recruiterId,
    recipientCategory: 'audience_b_cat3',
    emailCategory,
    subject: email.subject,
    html: email.html,
    text: email.text,
    jobIds: message.cat3JobIds,
    confirmUrlStructure: `{base}/{locale}/jobs/confirm/{rawToken} — one digest token per recruiter covering all listed jobs; GET preview, POST confirms all eligible bound jobs via Phase 1; expiresAt=${LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString()}`,
    digestConfirmUrl,
    jobLines,
    lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_LABEL,
    expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
    cat3ValidThroughUtc: LEGACY_VALIDITY_GRACE_END.toISOString(),
    absoluteTokenExpiresAtUtc: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString(),
  };
}
