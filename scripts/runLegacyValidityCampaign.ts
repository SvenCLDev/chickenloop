/**
 * Production-capable legacy validity campaign runner entry point.
 *
 * Default: dry-run (no ledger claim, budget, tokens, provider calls, or control mutations).
 * Send mode requires explicit CLI + env confirmations and still passes every
 * application-level gate inside `runCampaignSendBatch` /
 * `executePreparedCampaignLedgerSend`.
 *
 * This script does NOT authorize production execution by itself. A separate
 * explicit ops authorization is required before any live send.
 *
 * Usage (from chickenloop/):
 *   # Planning-only dry-run (no Mongo):
 *   npx tsx scripts/runLegacyValidityCampaign.ts \
 *     --dry-run --planning-only --wave announcement \
 *     --report path/to/legacy-validity-backfill-dry-run.json
 *
 *   # Read-only eligibility dry-run (MONGODB_AUDIT_URI → production chickenloop):
 *   npx tsx scripts/runLegacyValidityCampaign.ts \
 *     --dry-run --wave announcement \
 *     --report path/to/legacy-validity-backfill-dry-run.json
 *
 *   # Send (NOT authorized by this task — requires separate approval):
 *   CAMPAIGN_RUN_CONFIRM=SEND \
 *   CONFIRM_PRODUCTION_WRITE=chickenloop \
 *   CAMPAIGN_SENDS_ENABLED=true \
 *   MONGODB_PRODUCTION_WRITE_URI='…' \
 *     npx tsx scripts/runLegacyValidityCampaign.ts \
 *       --send --i-understand-production-write \
 *       --wave announcement \
 *       --report path/to/legacy-validity-backfill-dry-run.json
 */

import './loadEnvLocal';
import mongoose from 'mongoose';
import {
  clearMongoConnectionCache,
  getSelectedMongoUri,
} from '../lib/db';
import {
  formatCampaignRunnerSummary,
  runLegacyValidityCampaign,
} from '../lib/email/legacyValidityCampaignRunner';
import {
  connectCampaignRunnerDatabase,
  loadProposedChangesFromReport,
  parseCampaignRunnerCli,
  resolveCampaignRunnerMongoUri,
  sanitizeErrorMessage,
} from './lib/legacyValidityCampaignRunnerCli';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const parsed = parseCampaignRunnerCli(argv);
  const proposedChanges = loadProposedChangesFromReport(parsed.reportPath);

  const mongo = resolveCampaignRunnerMongoUri({
    mode: parsed.mode,
    evaluateEligibility: parsed.evaluateEligibility,
    argv: process.argv,
  });

  if (mongo.uri) {
    // Pin the selected URI on the shared connectDB cache so helpers such as
    // isCampaignGloballyStopped / resolveCampaignPosterEmail reuse it and never
    // fall back to MONGODB_URI.
    await connectCampaignRunnerDatabase({
      uri: mongo.uri,
      mode: parsed.mode,
    });
    if (getSelectedMongoUri() !== mongo.uri) {
      throw new Error(
        'Campaign runner refused to continue: selected MongoDB URI was not pinned on the shared connection cache',
      );
    }
  }

  try {
    const summary = await runLegacyValidityCampaign({
      mode: parsed.mode,
      wave: parsed.wave,
      proposedChanges,
      batchSize: parsed.batchSize,
      dailyLimit: parsed.dailyLimit,
      environmentLabel: mongo.environmentLabel,
      evaluateEligibility: parsed.evaluateEligibility,
    });

    console.log(formatCampaignRunnerSummary(summary));
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    clearMongoConnectionCache();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Campaign runner failed:', sanitizeErrorMessage(message));
  process.exitCode = 1;
});
