/**
 * TEMPORARY canary — DELETE after Step 3 verification.
 *
 * Runs 1–2 recipient prepared-content sends via
 * `executePreparedCampaignLedgerSend` / `runCampaignSendBatch`.
 * Does NOT call `sendLegacyValidityCampaignMessage` and does NOT mint Cat3 tokens.
 *
 * Recipients are poster User IDs only (`job.recruiter`). The send path resolves
 * email from that User via `resolveCampaignPosterEmail` — operators cannot pair
 * an arbitrary email with a poster ID.
 *
 * Safety:
 * - Defaults to --dry-run (no Resend). Dry-run may connect to chickenloop_dev
 *   only to resolve poster emails (read); it does not send.
 * - Live send requires CANARY_CONFIRM=SEND and development MONGODB_URI.
 * - `--send` + CANARY_CONFIRM=SEND are NOT sufficient authorization:
 *   `executePreparedCampaignLedgerSend` / `sendEmail` still require
 *   CAMPAIGN_SENDS_ENABLED=true (and LEGACY_VALIDITY_CAT3_APPROVED=true for Cat3
 *   waves), and respect the global stop + pilot recipient cap.
 * - Production URI path is intentionally unsupported in this temporary script.
 *
 * Usage (from chickenloop/):
 *   # Dry-run (safe):
 *   CANARY_RECIPIENTS='507f1f77bcf86cd799439011' \
 *     npx tsx scripts/canaryPreparedCampaignSend.ts --dry-run
 *
 *   # Live canary against chickenloop_dev only (after explicit approval + gates):
 *   CAMPAIGN_SENDS_ENABLED=true \
 *   CANARY_CONFIRM=SEND \
 *   CANARY_RECIPIENTS='<recruiterObjectId>[,<id>]' \
 *     npx tsx scripts/canaryPreparedCampaignSend.ts --send
 *
 * Optional:
 *   CANARY_CAMPAIGN_ID=legacy-validity-2026-12-canary
 *   CANARY_WAVE=announcement
 *   LEGACY_VALIDITY_CAT3_APPROVED=true  (required when CANARY_WAVE is cat3_*)
 */

import './loadEnvLocal';
import mongoose from 'mongoose';
import {
  redactMongoUri,
  requireDevMongoUri,
  sanitizeErrorMessage,
} from './lib/mongoEnv';
import {
  parseCanaryRecipients,
  type CanaryRecipient,
} from './lib/canaryPreparedCampaignRecipients';
import {
  executePreparedCampaignLedgerSend,
  runCampaignSendBatch,
  type PreparedCampaignSendInput,
} from '../lib/email/sendLegacyValidityCampaign';
import { resolveCampaignPosterEmail } from '../lib/email/resolveCampaignPosterEmail';
import {
  assertCampaignSendAuthorized,
  isCampaignSendsEnabled,
  isLegacyValidityCat3Approved,
} from '../lib/email/campaignSendControls';
import {
  buildCampaignDedupeKey,
  type CampaignWave,
} from '../lib/jobs/legacyValidityCampaign';
import CampaignEmailLedger from '../models/CampaignEmailLedger';
import { ResendQuotaReservation } from '../models/ResendQuotaReservation';
import { ResendAccountQuotaDay } from '../models/ResendAccountQuotaDay';

type Recipient = CanaryRecipient;

function buildPreparedHtml(recruiterId: string): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = '[CANARY] Chickenloop campaign quota path check';
  const html = `<p>Canary prepared-content send for poster <strong>${recruiterId}</strong>.</p><p>No Cat3 confirm token. Delete canaryPreparedCampaignSend.ts after verification.</p>`;
  const text = `Canary prepared-content send for poster ${recruiterId}. No Cat3 confirm token.`;
  return { subject, html, text };
}

async function printVerification(params: {
  campaignId: string;
  wave: CampaignWave;
  recipients: Recipient[];
}): Promise<void> {
  for (const r of params.recipients) {
    const dedupeKey = buildCampaignDedupeKey({
      campaignId: params.campaignId,
      wave: params.wave,
      recruiterId: r.recruiterId,
    });
    const ledger = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
    const reservation = await ResendQuotaReservation.findOne({ dedupeKey }).lean();
    const dayKey = reservation?.utcDay ?? null;
    const day = dayKey
      ? await ResendAccountQuotaDay.findOne({ utcDay: dayKey }).lean()
      : null;

    console.log('\n--- verification ---');
    console.log('dedupeKey:', dedupeKey);
    console.log('CampaignEmailLedger:', {
      status: ledger?.status ?? null,
      providerMessageId: ledger?.providerMessageId ?? null,
      providerSubmittedAt: ledger?.providerSubmittedAt ?? null,
      budgetHeld: ledger?.budgetHeld ?? null,
      utcBudgetDay: ledger?.utcBudgetDay ?? null,
      lastErrorCode: ledger?.lastErrorCode ?? null,
    });
    console.log('ResendQuotaReservation:', {
      reservationId: reservation?.reservationId ?? null,
      status: reservation?.status ?? null,
      quotaClass: reservation?.quotaClass ?? null,
      providerCallStartedAt: reservation?.providerCallStartedAt ?? null,
      providerMessageId: reservation?.providerMessageId ?? null,
      utcDay: reservation?.utcDay ?? null,
    });
    console.log('ResendAccountQuotaDay:', {
      utcDay: day?.utcDay ?? null,
      committedCount: day?.committedCount ?? null,
      inflightCount: day?.inflightCount ?? null,
      campaignCommitted: day?.byClass?.campaign?.committed ?? null,
      campaignInflight: day?.byClass?.campaign?.inflight ?? null,
    });
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run') || !process.argv.includes('--send');
  const confirm = process.env.CANARY_CONFIRM?.trim();
  const campaignId =
    process.env.CANARY_CAMPAIGN_ID?.trim() || 'legacy-validity-2026-12-canary';
  const wave = (process.env.CANARY_WAVE?.trim() || 'announcement') as CampaignWave;
  if (
    wave !== 'announcement' &&
    wave !== 'cat3_confirm' &&
    wave !== 'cat3_reminder'
  ) {
    throw new Error('CANARY_WAVE must be announcement | cat3_confirm | cat3_reminder');
  }

  const recipients = parseCanaryRecipients(process.env.CANARY_RECIPIENTS);

  console.log('[canaryPreparedCampaignSend] TEMPORARY SCRIPT — delete after verification');
  console.log(`mode=${dryRun ? 'dry-run' : 'SEND'} wave=${wave} campaignId=${campaignId}`);
  console.log(
    'posterIds:',
    recipients.map((r) => r.recruiterId),
  );

  if (dryRun) {
    // Resolve via the same helper (dev DB read only). Do not log email addresses.
    const uri = requireDevMongoUri();
    console.log('dry-run resolve connecting:', redactMongoUri(uri));
    await mongoose.connect(uri);
    try {
      for (const r of recipients) {
        const resolved = await resolveCampaignPosterEmail({
          recruiterId: r.recruiterId,
        });
        const content = buildPreparedHtml(r.recruiterId);
        console.log('\nWould call executePreparedCampaignLedgerSend with:', {
          wave,
          recruiterId: r.recruiterId,
          posterEmailResolved: resolved.ok,
          posterEmailCode: resolved.ok ? undefined : resolved.code,
          subject: content.subject,
          html: `[${content.html.length} chars]`,
          text: `[${content.text.length} chars]`,
          dedupeKey: buildCampaignDedupeKey({
            campaignId,
            wave,
            recruiterId: r.recruiterId,
          }),
          explicitQuotaClass: 'campaign',
          note: 'Email resolved inside executePreparedCampaignLedgerSend; not passed by canary',
        });
        if (!resolved.ok) {
          console.log('poster email resolution failed:', resolved.code, resolved.error);
        }
      }
    } finally {
      await mongoose.disconnect();
    }
    console.log(
      '\nDry-run only. No Resend calls. Re-run with --send and CANARY_CONFIRM=SEND against chickenloop_dev when approved.',
    );
    return;
  }

  if (confirm !== 'SEND') {
    throw new Error(
      'Live canary requires CANARY_CONFIRM=SEND and --send. Refusing without confirmation.',
    );
  }

  // Same server-side gates as prepared ledger / sendEmail — canary cannot bypass.
  if (!isCampaignSendsEnabled()) {
    throw new Error(
      'Live canary refused: CAMPAIGN_SENDS_ENABLED must be exactly "true".',
    );
  }
  const gate = await assertCampaignSendAuthorized({ wave });
  if (!gate.ok) {
    throw new Error(`Live canary refused: ${gate.error}`);
  }
  if (
    (wave === 'cat3_confirm' || wave === 'cat3_reminder') &&
    !isLegacyValidityCat3Approved()
  ) {
    throw new Error(
      'Live canary refused: LEGACY_VALIDITY_CAT3_APPROVED must be exactly "true" for Cat3 waves.',
    );
  }

  const uri = requireDevMongoUri();
  console.log('connecting:', redactMongoUri(uri));
  await mongoose.connect(uri);

  // Pre-resolve for fail-closed dry diagnostics; send path re-resolves authoritatively.
  for (const r of recipients) {
    const resolved = await resolveCampaignPosterEmail({ recruiterId: r.recruiterId });
    if (!resolved.ok) {
      throw new Error(
        `Canary refused: poster email resolution failed for ${r.recruiterId}: ${resolved.code}`,
      );
    }
  }

  const items: PreparedCampaignSendInput[] = recipients.map((r) => {
    const content = buildPreparedHtml(r.recruiterId);
    return {
      wave,
      recruiterId: r.recruiterId,
      // Do not pass recruiterEmail — shared sender resolves from User.
      userId: r.recruiterId,
      subject: content.subject,
      html: content.html,
      text: content.text,
      campaignId,
    };
  });

  const summary =
    items.length === 1
      ? {
          processed: 1,
          submitted: 0,
          skipped: 0,
          deferred: 0,
          uncertain: 0,
          failed: 0,
          results: [await executePreparedCampaignLedgerSend(items[0])],
        }
      : await runCampaignSendBatch({ items, campaignId });

  if (items.length === 1 && summary.results[0]?.ok) {
    summary.submitted = 1;
  } else if (items.length === 1 && !summary.results[0]?.ok) {
    const status = summary.results[0]?.status;
    if (status === 'uncertain') summary.uncertain = 1;
    else if (status === 'quota_exhausted' || status === 'budget_deferred') {
      summary.deferred = 1;
    } else if (
      status === 'skipped_terminal' ||
      status === 'skipped_suppressed' ||
      status === 'claimed_by_other' ||
      status === 'no_jobs'
    ) {
      summary.skipped = 1;
    } else {
      summary.failed = 1;
    }
  }

  console.log('\nbatch summary:', {
    processed: summary.processed,
    submitted: summary.submitted,
    skipped: summary.skipped,
    deferred: summary.deferred,
    uncertain: summary.uncertain,
    failed: summary.failed,
    stoppedReason: 'stoppedReason' in summary ? summary.stoppedReason : undefined,
    results: summary.results.map((r) => ({
      ok: r.ok,
      status: r.status,
      code: 'code' in r ? r.code : undefined,
      dedupeKey: r.dedupeKey,
      // intentionally omit sendResult.to / emails
    })),
  });

  await printVerification({ campaignId, wave, recipients });
  await mongoose.disconnect();
  console.log(
    '\n[canaryPreparedCampaignSend] done — DELETE scripts/canaryPreparedCampaignSend.ts after verification',
  );
}

main().catch(async (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[canaryPreparedCampaignSend]', sanitizeErrorMessage(message));
  try {
    await mongoose.disconnect();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
