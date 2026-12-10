/**
 * Phase 3C.4.2 — Preview legacy job-validity campaign emails (preparation only).
 *
 *   npx tsx scripts/previewLegacyValidityCampaign.ts
 *   npx tsx scripts/previewLegacyValidityCampaign.ts --sample 3
 *
 * Reads the latest 3C.3 dry-run JSON (or --report path).
 * Does NOT: send email, create tokens, connect to MongoDB, write production data,
 * enable JOB_EXPIRY_ENFORCE, consume daily budget, or mutate Vercel env.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET,
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  LEGACY_VALIDITY_GRACE_DAYS,
  LEGACY_VALIDITY_GRACE_END,
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
  LEGACY_VALIDITY_REMINDER_AT,
  assessCampaignTokenTtl,
  buildKickoffMessages,
  buildReminderMessages,
  emptyCampaignReportSkeleton,
  getLegacyValidityCampaignEmailCategory,
  planCampaignDelivery,
  selectLegacyValidityCampaignAudiences,
  type DryRunProposedChange,
} from '../lib/jobs/legacyValidityCampaign';
import {
  LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
  renderCampaignMessagePreview,
} from '../lib/email/renderLegacyValidityCampaign';

function findDefaultReport(): string {
  const dir = path.resolve(process.cwd(), 'scripts/output');
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('legacy-validity-backfill-dry-run-') && f.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No dry-run report found in ${dir}`);
  }
  return path.join(dir, files[files.length - 1]);
}

function parseArgs(argv: string[]): { reportPath: string; sample: number } {
  let reportPath = '';
  let sample = 2;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--report' && argv[i + 1]) {
      reportPath = path.resolve(argv[++i]);
    } else if (argv[i] === '--sample' && argv[i + 1]) {
      sample = Math.max(1, Number(argv[++i]) || 2);
    }
  }
  if (!reportPath) reportPath = findDefaultReport();
  return { reportPath, sample };
}

function ensureOutputDir(): string {
  const dir = path.resolve(process.cwd(), 'scripts/output');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function timestampSlug(d: Date): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

async function main(): Promise<void> {
  const { reportPath, sample } = parseArgs(process.argv.slice(2));
  const raw = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    proposedChanges?: DryRunProposedChange[];
    counts?: Record<string, number>;
    graceEndUtc?: string;
  };

  const proposed = raw.proposedChanges ?? [];
  const audiences = selectLegacyValidityCampaignAudiences(proposed);
  const kickoff = buildKickoffMessages(audiences);
  const reminders = buildReminderMessages(audiences, []);
  const kickoffPlan = planCampaignDelivery({
    messages: kickoff,
    startDateUtc: LEGACY_VALIDITY_CAMPAIGN_START,
    dailyBudget: LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET,
  });
  const reminderPlan = planCampaignDelivery({
    messages: reminders,
    startDateUtc: LEGACY_VALIDITY_REMINDER_AT,
    dailyBudget: LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET,
  });
  const tokenTtl = assessCampaignTokenTtl();
  const reportSkeleton = emptyCampaignReportSkeleton(audiences, reminders.length);

  const cat3Dates = new Set(
    proposed
      .filter((p) => p.category === 'cat3_grace_campaign')
      .map((p) => p.proposedValidThrough),
  );

  const bucketByRecruiter = new Map(
    [...audiences.audienceA, ...audiences.audienceB].map((b) => [b.recruiterId, b]),
  );

  const sampleKickoff = kickoff.slice(0, sample).map((m) =>
    renderCampaignMessagePreview({
      message: m,
      bucket: bucketByRecruiter.get(m.recruiterId),
      recruiterName: 'Recruiter',
    }),
  );
  const multiJob = kickoff.find((m) => m.wave === 'cat3_confirm' && m.cat3JobIds.length > 1);
  const sampleMulti = multiJob
    ? renderCampaignMessagePreview({
        message: multiJob,
        bucket: bucketByRecruiter.get(multiJob.recruiterId),
        recruiterName: 'Recruiter',
      })
    : null;
  const sampleReminder = reminders[0]
    ? renderCampaignMessagePreview({
        message: reminders[0],
        recruiterName: 'Recruiter',
      })
    : null;
  const sampleAnnouncement = kickoff.find((m) => m.wave === 'announcement');
  const renderedAnnouncement = sampleAnnouncement
    ? renderCampaignMessagePreview({
        message: sampleAnnouncement,
        recruiterName: 'Recruiter',
      })
    : null;

  const preview = {
    phase: '3C.4.2',
    mode: 'preview-dry-run',
    sourceReport: path.basename(reportPath),
    previewTimestampUtc: new Date().toISOString(),
    campaign: {
      startUtc: LEGACY_VALIDITY_CAMPAIGN_START.toISOString(),
      lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
      expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
      cat3ValidThroughUtc: LEGACY_VALIDITY_GRACE_END.toISOString(),
      graceElapsedDays: LEGACY_VALIDITY_GRACE_DAYS,
      absoluteTokenExpiresAtUtc: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString(),
      reminderUtc: LEGACY_VALIDITY_REMINDER_AT.toISOString(),
    },
    sourceCounts: raw.counts ?? null,
    sourceGraceEndUtc: raw.graceEndUtc ?? null,
    cat3ProposedValidThroughValues: [...cat3Dates],
    audienceStats: audiences.stats,
    emailCategories: {
      announcement: getLegacyValidityCampaignEmailCategory('announcement'),
      cat3_confirm: getLegacyValidityCampaignEmailCategory('cat3_confirm'),
      cat3_reminder: getLegacyValidityCampaignEmailCategory('cat3_reminder'),
    },
    tokenTtlAssessment: tokenTtl,
    delivery: {
      dailyBudget: LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET,
      dailyBudgetNote:
        'Operational safety budget enforced by CampaignEmailBudgetDay at send time — not a verified Resend account quota',
      kickoff: kickoffPlan,
      reminder: reminderPlan,
      scheduleSummary: [
        ...kickoffPlan.waves.flatMap((w) =>
          w.batches.map(
            (b) =>
              `${b.sendDateUtc.slice(0, 10)} — ${w.wave}: ${b.messages.length} emails`,
          ),
        ),
        ...reminderPlan.waves.flatMap((w) =>
          w.batches.map(
            (b) =>
              `${b.sendDateUtc.slice(0, 10)} — ${w.wave}: ${b.messages.length} emails`,
          ),
        ),
      ],
    },
    reportSkeleton,
    safety: {
      emailsSent: false,
      productionTokensCreated: false,
      databaseWrites: false,
      budgetConsumed: false,
      syntheticConfirmUrlsOnly: true,
    },
    samples: {
      announcement: renderedAnnouncement
        ? {
            subject: renderedAnnouncement.subject,
            recipientCategory: renderedAnnouncement.recipientCategory,
            emailCategory: renderedAnnouncement.emailCategory,
            textPreview: renderedAnnouncement.text.slice(0, 600),
          }
        : null,
      cat3MultiJob: sampleMulti
        ? {
            subject: sampleMulti.subject,
            jobCount: sampleMulti.jobIds.length,
            emailCategory: sampleMulti.emailCategory,
            lastConfirmationDayLabel: sampleMulti.lastConfirmationDayLabel,
            expiryFromLabel: sampleMulti.expiryFromLabel,
            absoluteTokenExpiresAtUtc: sampleMulti.absoluteTokenExpiresAtUtc,
            jobLines: sampleMulti.jobLines.map((j) => ({
              jobId: j.jobId,
              jobTitle: j.jobTitle,
              confirmUrlEndsWith: j.confirmUrl.slice(-48),
            })),
            confirmUrlStructure: sampleMulti.confirmUrlStructure,
            textPreview: sampleMulti.text.slice(0, 900),
          }
        : null,
      reminder: sampleReminder
        ? {
            subject: sampleReminder.subject,
            jobCount: sampleReminder.jobIds.length,
            emailCategory: sampleReminder.emailCategory,
            textPreview: sampleReminder.text.slice(0, 700),
          }
        : null,
      kickoffHead: sampleKickoff.map((s) => ({
        wave: s.wave,
        recruiterId: s.recruiterId,
        subject: s.subject,
        emailCategory: s.emailCategory,
        jobCount: s.jobIds.length,
      })),
    },
  };

  const outDir = ensureOutputDir();
  const outPath = path.join(
    outDir,
    `legacy-validity-campaign-preview-${timestampSlug(new Date())}.json`,
  );
  fs.writeFileSync(outPath, JSON.stringify(preview, null, 2), 'utf8');

  console.log('='.repeat(72));
  console.log('Phase 3C.4.2 — Legacy Validity Campaign Preview (dry-run)');
  console.log('='.repeat(72));
  console.log(`Source report:     ${path.basename(reportPath)}`);
  console.log(`Last confirm day:  ${LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL}`);
  console.log(`Expire from:       ${LEGACY_VALIDITY_EXPIRY_FROM_LABEL} (${LEGACY_VALIDITY_GRACE_END.toISOString()})`);
  console.log(`Token expiresAt:   ${LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString()}`);
  console.log(`Cat3 VT values:    ${[...cat3Dates].join(', ') || '(none)'}`);
  console.log(`Audience A:        ${audiences.stats.audienceARecruiters} / ${audiences.stats.audienceACat2Jobs} jobs`);
  console.log(`Audience B:        ${audiences.stats.audienceBRecruiters} / ${audiences.stats.audienceBCat3Jobs} Cat3 jobs`);
  console.log(`Kickoff emails:    ${kickoff.length}`);
  console.log(`Reminder emails:   ${reminders.length} (0 confirmed)`);
  console.log(`Daily budget:      ${LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET} (operational)`);
  console.log('Schedule:');
  for (const line of preview.delivery.scheduleSummary) {
    console.log(`  ${line}`);
  }
  if (renderedAnnouncement) {
    console.log(`Announcement: ${renderedAnnouncement.subject} [${renderedAnnouncement.emailCategory}]`);
  }
  if (sampleMulti) {
    console.log(`Cat3 multi:   ${sampleMulti.subject} [${sampleMulti.emailCategory}]`);
  }
  if (sampleReminder) {
    console.log(`Reminder:     ${sampleReminder.subject} [${sampleReminder.emailCategory}]`);
  }
  console.log(`Preview JSON: ${outPath}`);
  console.log('No emails sent. No tokens created. No database writes. No budget consumed.');
  console.log('='.repeat(72));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error('CAMPAIGN_PREVIEW_FAIL:', message);
  process.exitCode = 1;
});
