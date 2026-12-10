import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export type Cat3CampaignJobLine = {
  jobId: string;
  jobTitle: string;
};

/**
 * Template 2 — Personalised Cat3 confirmation digest (one email per recruiter).
 * One explicit confirmation action covers every job listed in this email.
 * The digest token is bound to exactly these job ids; confirmation must not
 * expand beyond that set. Fresh eligibility at confirm time uses Phase 1
 * `canConfirmJob` / `confirmJobOwnedByRecruiter` per bound id.
 *
 * Last confirmation day: 23 December 2026.
 * Jobs not confirmed by end of that day expire from 24 December 2026 00:00 UTC.
 */
export function jobValidityCat3CampaignEmail({
  recruiterName,
  jobs,
  digestConfirmUrl,
  lastConfirmationDayLabel,
  expiryFromLabel,
  dashboardUrl,
  validityDays = JOB_VALIDITY_DAYS,
}: {
  recruiterName?: string;
  jobs: Cat3CampaignJobLine[];
  /** Single confirm page URL for the entire displayed job list. */
  digestConfirmUrl: string;
  /** e.g. "23 December 2026" */
  lastConfirmationDayLabel: string;
  /** e.g. "24 December 2026" */
  expiryFromLabel: string;
  dashboardUrl: string;
  validityDays?: number;
}) {
  if (jobs.length === 0) {
    throw new Error('Cat3 campaign email requires at least one job');
  }
  if (!digestConfirmUrl.trim()) {
    throw new Error('Cat3 campaign email requires digestConfirmUrl');
  }

  const greeting = escapeHtml(recruiterName?.trim() || 'there');
  const greetingText = recruiterName?.trim() || 'there';
  const safeConfirmBy = escapeHtml(lastConfirmationDayLabel);
  const safeExpiryFrom = escapeHtml(expiryFromLabel);
  const safeDashboard = escapeHtml(dashboardUrl);
  const safeDigestUrl = escapeHtml(digestConfirmUrl);

  const subject =
    jobs.length === 1
      ? `Action needed: please confirm your Chickenloop job by ${lastConfirmationDayLabel}`
      : `Action needed: please confirm ${jobs.length} Chickenloop jobs by ${lastConfirmationDayLabel}`;

  const jobBlocksHtml = jobs
    .map((job) => {
      const title = escapeHtml(job.jobTitle);
      return `
      <li style="margin-bottom: 12px;">
        <strong>${title}</strong>
      </li>`;
    })
    .join('');

  const jobBlocksText = jobs.map((job) => `- ${job.jobTitle}`).join('\n');

  const html = `
      <p>Hi ${greeting},</p>

      <p>
        Chickenloop is introducing a <strong>${validityDays}-day job validity</strong> policy
        so candidates see current opportunities. Some of your published listings have been
        open for ${validityDays} days or more and need a quick confirmation to stay active.
      </p>

      <p>
        Please confirm by <strong>${safeConfirmBy}</strong>.
        Confirming extends each listed job’s validity by <strong>${validityDays} days</strong>
        from the moment you confirm. The original posting date does not change.
      </p>

      <p>
        Jobs not confirmed by the end of that day will expire from
        <strong>${safeExpiryFrom}</strong> and may no longer appear as active listings.
      </p>

      <p>Jobs included in this confirmation:</p>

      <ul style="padding-left: 20px;">
        ${jobBlocksHtml}
      </ul>

      <p>
        <a href="${safeDigestUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
          Confirm all listed jobs
        </a>
      </p>

      <p style="color:#6b7280;font-size:12px;">
        Opening the link only shows a preview. Confirmation happens when you choose
        Confirm on that page. One action covers every job listed above — not jobs
        outside this email.
      </p>

      <p>
        You can also manage listings from your dashboard:<br />
        <a href="${safeDashboard}">Open Recruiter Dashboard</a>
      </p>

      <p>
        Best regards,<br />
        Sven<br />
        Founder, Chickenloop.com
      </p>
    `;

  const text = `Hi ${greetingText},

Chickenloop is introducing a ${validityDays}-day job validity policy so candidates see current opportunities. Some of your published listings have been open for ${validityDays} days or more and need a quick confirmation to stay active.

Please confirm by ${lastConfirmationDayLabel}. Confirming extends each listed job’s validity by ${validityDays} days from the moment you confirm. The original posting date does not change.

Jobs not confirmed by the end of that day will expire from ${expiryFromLabel} and may no longer appear as active listings.

Jobs included in this confirmation:
${jobBlocksText}

Confirm all listed jobs (preview first; confirm on the page):
${digestConfirmUrl}

One action covers every job listed above — not jobs outside this email.

You can also manage listings from your dashboard:
${dashboardUrl}

Best regards,
Sven
Founder, Chickenloop.com
`;

  return { subject, html, text };
}

/**
 * Template 3 — Mid-campaign reminder for outstanding Cat3 jobs only.
 * One explicit confirmation action covers the outstanding jobs listed here.
 */
export function jobValidityCat3ReminderEmail({
  recruiterName,
  jobs,
  digestConfirmUrl,
  lastConfirmationDayLabel,
  expiryFromLabel,
  dashboardUrl,
  validityDays = JOB_VALIDITY_DAYS,
}: {
  recruiterName?: string;
  jobs: Cat3CampaignJobLine[];
  digestConfirmUrl: string;
  lastConfirmationDayLabel: string;
  expiryFromLabel: string;
  dashboardUrl: string;
  validityDays?: number;
}) {
  if (jobs.length === 0) {
    throw new Error('Cat3 reminder email requires at least one outstanding job');
  }
  if (!digestConfirmUrl.trim()) {
    throw new Error('Cat3 reminder email requires digestConfirmUrl');
  }

  const greeting = escapeHtml(recruiterName?.trim() || 'there');
  const greetingText = recruiterName?.trim() || 'there';
  const safeConfirmBy = escapeHtml(lastConfirmationDayLabel);
  const safeExpiryFrom = escapeHtml(expiryFromLabel);
  const safeDashboard = escapeHtml(dashboardUrl);
  const safeDigestUrl = escapeHtml(digestConfirmUrl);

  const subject =
    jobs.length === 1
      ? `Reminder: please confirm your Chickenloop job by ${lastConfirmationDayLabel}`
      : `Reminder: please confirm ${jobs.length} Chickenloop jobs by ${lastConfirmationDayLabel}`;

  const jobBlocksHtml = jobs
    .map((job) => {
      const title = escapeHtml(job.jobTitle);
      return `
      <li style="margin-bottom: 12px;">
        <strong>${title}</strong>
      </li>`;
    })
    .join('');

  const jobBlocksText = jobs.map((job) => `- ${job.jobTitle}`).join('\n');

  const html = `
      <p>Hi ${greeting},</p>

      <p>
        Friendly reminder: please confirm by <strong>${safeConfirmBy}</strong>.
        The job(s) below still need confirmation to remain active.
      </p>

      <p>
        Confirming extends validity by <strong>${validityDays} days</strong> from the
        confirmation date. Jobs not confirmed by the end of that day will expire from
        <strong>${safeExpiryFrom}</strong> and may no longer appear as active listings.
      </p>

      <p>Outstanding jobs included in this confirmation:</p>

      <ul style="padding-left: 20px;">
        ${jobBlocksHtml}
      </ul>

      <p>
        <a href="${safeDigestUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
          Confirm all listed jobs
        </a>
      </p>

      <p style="color:#6b7280;font-size:12px;">
        Previously confirmed jobs are not listed here. One action covers every job
        listed above. Opening the link only shows a preview — confirmation happens
        when you choose Confirm on that page.
      </p>

      <p>
        Dashboard:<br />
        <a href="${safeDashboard}">Open Recruiter Dashboard</a>
      </p>

      <p>
        Best regards,<br />
        Sven<br />
        Founder, Chickenloop.com
      </p>
    `;

  const text = `Hi ${greetingText},

Friendly reminder: please confirm by ${lastConfirmationDayLabel}. The job(s) below still need confirmation to remain active.

Confirming extends validity by ${validityDays} days from the confirmation date. Jobs not confirmed by the end of that day will expire from ${expiryFromLabel} and may no longer appear as active listings.

Outstanding jobs included in this confirmation:
${jobBlocksText}

Confirm all listed jobs (preview first; confirm on the page):
${digestConfirmUrl}

Previously confirmed jobs are not listed here. One action covers every job listed above.

Dashboard:
${dashboardUrl}

Best regards,
Sven
Founder, Chickenloop.com
`;

  return { subject, html, text };
}
