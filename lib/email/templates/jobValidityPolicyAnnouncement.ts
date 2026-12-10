import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Template 1 — General 90-day validity policy announcement (Cat2-only recruiters).
 * No confirmation links or tokens.
 */
export function jobValidityPolicyAnnouncementEmail({
  recruiterName,
  dashboardUrl,
  validityDays = JOB_VALIDITY_DAYS,
}: {
  recruiterName?: string;
  dashboardUrl: string;
  validityDays?: number;
}) {
  const greeting = escapeHtml(recruiterName?.trim() || 'there');
  const greetingText = recruiterName?.trim() || 'there';
  const safeDashboard = escapeHtml(dashboardUrl);

  const subject = 'Keeping Chickenloop job listings current';

  const html = `
      <p>Hi ${greeting},</p>

      <p>
        Chickenloop is introducing a <strong>${validityDays}-day job validity</strong> policy
        so candidates always see genuine, up-to-date opportunities.
      </p>

      <p>
        When a listing approaches the end of its validity window, you will be asked to confirm
        that the role is still open. Confirmed jobs remain active; jobs that are no longer
        hiring can simply be left to expire or unpublished from your dashboard.
      </p>

      <p>
        You can review and manage your listings any time from your recruiter dashboard:<br />
        <a href="${safeDashboard}">Open Recruiter Dashboard</a>
      </p>

      <p>
        This is a housekeeping and quality improvement only. It does not change your account,
        ownership of your jobs, or how you publish new roles.
      </p>

      <p>
        No immediate action is required for newer listings that are still well within their
        validity window.
      </p>

      <p>
        Best regards,<br />
        Sven<br />
        Founder, Chickenloop.com
      </p>
    `;

  const text = `Hi ${greetingText},

Chickenloop is introducing a ${validityDays}-day job validity policy so candidates always see genuine, up-to-date opportunities.

When a listing approaches the end of its validity window, you will be asked to confirm that the role is still open. Confirmed jobs remain active; jobs that are no longer hiring can simply be left to expire or unpublished from your dashboard.

You can review and manage your listings any time from your recruiter dashboard:
${dashboardUrl}

This is a housekeeping and quality improvement only. It does not change your account, ownership of your jobs, or how you publish new roles.

No immediate action is required for newer listings that are still well within their validity window.

Best regards,
Sven
Founder, Chickenloop.com
`;

  return { subject, html, text };
}
