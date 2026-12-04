import { sendEmail, EmailCategory } from '@/lib/email';
import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import { jobValidityConfirmationEmail } from '@/lib/email/templates/jobValidityConfirmation';
import {
  buildJobConfirmPageUrl,
  createJobConfirmToken,
} from '@/lib/jobs/jobConfirmToken';

function getDashboardUrl(): string {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/$/, '');
  if (siteUrl) return `${siteUrl}/recruiter`;
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, '');
  if (baseUrl) return `${baseUrl}/recruiter`;
  return `${getBaseUrlForAuthEmails()}/recruiter`;
}

/**
 * Prepare a job validity confirmation email (token + Resend-ready payload).
 *
 * Phase 2 safety:
 * - Defaults to dry-run (creates token, does not call Resend).
 * - Live send requires BOTH `dryRun: false` and env `ALLOW_JOB_VALIDITY_EMAILS=true`.
 * - No cron, campaign, or feature-flag callers are wired in this phase.
 */
export async function sendJobValidityConfirmation(params: {
  recruiterEmail: string;
  recruiterName?: string;
  recruiterUserId: string;
  jobId: string;
  jobTitle: string;
  effectiveExpiryLabel?: string | null;
  closesAtLabel?: string | null;
  locale?: string;
  /**
   * Defaults to true. Set false only when live delivery is explicitly approved
   * and ALLOW_JOB_VALIDITY_EMAILS=true.
   */
  dryRun?: boolean;
}): Promise<
  | {
      success: true;
      dryRun: boolean;
      confirmUrl: string;
      expiresAt: Date;
      subject: string;
    }
  | { success: false; error: string }
> {
  const created = await createJobConfirmToken({
    jobId: params.jobId,
    recruiterId: params.recruiterUserId,
  });

  const confirmUrl = buildJobConfirmPageUrl(created.rawToken, params.locale ?? 'en');
  // rawToken must never be logged
  const email = jobValidityConfirmationEmail({
    recruiterName: params.recruiterName,
    jobTitle: params.jobTitle,
    confirmUrl,
    dashboardUrl: getDashboardUrl(),
    effectiveExpiryLabel: params.effectiveExpiryLabel,
    closesAtLabel: params.closesAtLabel,
  });

  const dryRun =
    params.dryRun !== false || process.env.ALLOW_JOB_VALIDITY_EMAILS !== 'true';

  if (dryRun) {
    return {
      success: true,
      dryRun: true,
      confirmUrl,
      expiresAt: created.expiresAt,
      subject: email.subject,
    };
  }

  const sent = await sendEmail({
    to: params.recruiterEmail,
    subject: email.subject,
    html: email.html,
    text: email.text,
    category: EmailCategory.IMPORTANT_TRANSACTIONAL,
    eventType: 'job_validity_confirmation',
    userId: params.recruiterUserId,
    tags: [
      { name: 'type', value: 'job' },
      { name: 'event', value: 'job_validity_confirmation' },
    ],
  });

  if (!sent.success) {
    return { success: false, error: sent.error || 'Failed to send email' };
  }

  return {
    success: true,
    dryRun: false,
    confirmUrl,
    expiresAt: created.expiresAt,
    subject: email.subject,
  };
}
