import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

/**
 * Email template for job validity confirmation (Phase 2).
 * Prepared for campaign/reminder senders — do not wire cron or feature flags yet.
 */
export function jobValidityConfirmationEmail({
  recruiterName,
  jobTitle,
  confirmUrl,
  dashboardUrl,
  effectiveExpiryLabel,
  closesAtLabel,
}: {
  recruiterName?: string;
  jobTitle: string;
  confirmUrl: string;
  dashboardUrl: string;
  effectiveExpiryLabel?: string | null;
  closesAtLabel?: string | null;
}) {
  const greeting = recruiterName || 'there';
  const expiryLine = effectiveExpiryLabel
    ? `Your listing is currently set to expire on <strong>${effectiveExpiryLabel}</strong>.`
    : 'Your listing’s validity window needs confirmation to stay active.';
  const closesLine = closesAtLabel
    ? `<p>You also set a closing date of <strong>${closesAtLabel}</strong>. Confirmation cannot reactivate a job after that date.</p>`
    : '';

  const html = `
      <p>Hi ${greeting},</p>

      <p>
        Please confirm that <strong>${jobTitle}</strong> is still open on Chickenloop.
      </p>

      <p>
        ${expiryLine}
      </p>

      ${closesLine}

      <p>
        Confirming extends the job’s validity by <strong>${JOB_VALIDITY_DAYS} days</strong>
        from the moment you confirm. The original posting date does not change.
      </p>

      <p>
        <a href="${confirmUrl}">Confirm Job</a>
      </p>

      <p>
        Or manage the listing from your dashboard:<br />
        <a href="${dashboardUrl}">Open Recruiter Dashboard</a>
      </p>

      <p>
        Best regards,<br />
        Sven<br />
        Founder, Chickenloop.com
      </p>
    `;

  const text = `Hi ${greeting},

Please confirm that "${jobTitle}" is still open on Chickenloop.

${
  effectiveExpiryLabel
    ? `Your listing is currently set to expire on ${effectiveExpiryLabel}.`
    : 'Your listing’s validity window needs confirmation to stay active.'
}
${
  closesAtLabel
    ? `\nYou also set a closing date of ${closesAtLabel}. Confirmation cannot reactivate a job after that date.\n`
    : ''
}
Confirming extends the job’s validity by ${JOB_VALIDITY_DAYS} days from the moment you confirm. The original posting date does not change.

Confirm Job: ${confirmUrl}

Or manage the listing from your dashboard:
${dashboardUrl}

Best regards,
Sven
Founder, Chickenloop.com
`;

  return {
    subject: `Confirm your Chickenloop job: ${jobTitle}`,
    html,
    text,
  };
}
