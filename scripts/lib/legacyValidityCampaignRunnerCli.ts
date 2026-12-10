/**
 * CLI argument / environment helpers for the legacy validity campaign runner.
 * Pure parsing — no DB / Resend side effects (except optional connect helper).
 */

import * as fs from 'fs';
import * as path from 'path';
import connectDB, {
  type ConnectDBOptions,
} from '../../lib/db';
import {
  PROD_DB_NAME,
  PROD_MONGO_HOST,
  PROD_WRITE_CONFIRM_ENV,
  PROD_WRITE_CONFIRM_VALUE,
  PROD_WRITE_FLAG,
  parseMongoUri,
  sanitizeErrorMessage,
} from './mongoEnv';
import {
  CAMPAIGN_RUN_CONFIRM_ENV,
  CAMPAIGN_RUN_CONFIRM_VALUE,
  assertSendModeAuthorized,
  type CampaignRunnerMode,
} from '../../lib/email/legacyValidityCampaignRunner';
import type { CampaignWave, DryRunProposedChange } from '../../lib/jobs/legacyValidityCampaign';

export type ParsedCampaignRunnerCli = {
  mode: CampaignRunnerMode;
  wave: CampaignWave;
  reportPath: string;
  /** Dry-run examination bound only. */
  batchSize?: number;
  dailyLimit?: number;
  /** Dry-run: run read-only eligibility/email checks (needs audit URI). */
  evaluateEligibility: boolean;
  argv: string[];
};

export function parseCampaignRunnerCli(argv: string[]): ParsedCampaignRunnerCli {
  const send = argv.includes('--send');
  const dryRun = argv.includes('--dry-run') || !send;
  if (send && argv.includes('--dry-run')) {
    throw new Error('Specify only one of --dry-run or --send.');
  }

  if (argv.includes('--campaign-id')) {
    throw new Error(
      'Refused: --campaign-id is not allowed. The runner always uses the fixed LEGACY_VALIDITY_CAMPAIGN_ID so ledger dedupe and budget counters cannot be namespaced away.',
    );
  }

  let wave: CampaignWave = 'announcement';
  let reportPath = '';
  let batchSize: number | undefined;
  let dailyLimit: number | undefined;
  let evaluateEligibility = true;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wave' && argv[i + 1]) {
      const w = argv[++i];
      if (w !== 'announcement' && w !== 'cat3_confirm' && w !== 'cat3_reminder') {
        throw new Error(
          'Invalid --wave. Use announcement | cat3_confirm | cat3_reminder.',
        );
      }
      wave = w;
    } else if (a === '--report' && argv[i + 1]) {
      reportPath = path.resolve(argv[++i]);
    } else if (a === '--batch-size' && argv[i + 1]) {
      batchSize = Number.parseInt(argv[++i], 10);
    } else if (a === '--daily-limit' && argv[i + 1]) {
      dailyLimit = Number.parseInt(argv[++i], 10);
    } else if (a === '--planning-only') {
      evaluateEligibility = false;
    }
  }

  if (!reportPath) {
    throw new Error(
      'Missing --report <path-to-legacy-validity-backfill-dry-run.json> (planning audience source).',
    );
  }

  if (send && batchSize != null) {
    throw new Error(
      'Send mode refuses --batch-size. Pass the full deterministic audience to the shared batch sender; pilot/budget/quota stop progression. Dry-run may use --batch-size to bound examination only.',
    );
  }

  return {
    mode: dryRun ? 'dry-run' : 'send',
    wave,
    reportPath,
    batchSize,
    dailyLimit,
    evaluateEligibility: dryRun ? evaluateEligibility : true,
    argv,
  };
}

export function loadProposedChangesFromReport(reportPath: string): DryRunProposedChange[] {
  const raw = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    proposedChanges?: DryRunProposedChange[];
  };
  if (!Array.isArray(raw.proposedChanges)) {
    throw new Error('Report JSON must contain a proposedChanges array.');
  }
  return raw.proposedChanges;
}

function assertProdChickenloopUri(
  uri: string,
  label: string,
): void {
  const parsed = parseMongoUri(uri);
  if (parsed.host !== PROD_MONGO_HOST) {
    throw new Error(`${label} hostname must be ${PROD_MONGO_HOST}.`);
  }
  if (parsed.dbName !== PROD_DB_NAME) {
    throw new Error(`${label} database must be "${PROD_DB_NAME}".`);
  }
}

/**
 * Resolve Mongo URI for the runner mode.
 * - dry-run + evaluate: MONGODB_AUDIT_URI (read-only production)
 * - dry-run + planning-only: no Mongo URI required
 * - send: MONGODB_PRODUCTION_WRITE_URI with explicit write confirmations
 *
 * Never falls back to MONGODB_URI. Never logs credentials.
 */
export function resolveCampaignRunnerMongoUri(params: {
  mode: CampaignRunnerMode;
  evaluateEligibility: boolean;
  argv: string[];
  env?: NodeJS.ProcessEnv;
}): { uri: string | null; environmentLabel: string } {
  const env = params.env ?? process.env;

  if (params.mode === 'dry-run' && !params.evaluateEligibility) {
    return { uri: null, environmentLabel: 'planning-only-no-mongo' };
  }

  if (params.mode === 'dry-run') {
    const uri = env.MONGODB_AUDIT_URI?.trim();
    if (!uri) {
      throw new Error(
        'MONGODB_AUDIT_URI is not set. Dry-run evaluate requires MONGODB_AUDIT_URI and never falls back to MONGODB_URI.',
      );
    }
    assertProdChickenloopUri(uri, 'MONGODB_AUDIT_URI');
    return {
      uri,
      environmentLabel: `audit-readonly://${PROD_MONGO_HOST}/${PROD_DB_NAME}`,
    };
  }

  // send mode — refuse without explicit CLI + env confirmations
  assertSendModeAuthorized({ argv: params.argv, env });

  if (!params.argv.includes(PROD_WRITE_FLAG)) {
    throw new Error(
      `Send mode requires ${PROD_WRITE_FLAG} and ${PROD_WRITE_CONFIRM_ENV}=${PROD_WRITE_CONFIRM_VALUE}.`,
    );
  }
  if (env[PROD_WRITE_CONFIRM_ENV]?.trim() !== PROD_WRITE_CONFIRM_VALUE) {
    throw new Error(
      `Send mode requires ${PROD_WRITE_CONFIRM_ENV}=${PROD_WRITE_CONFIRM_VALUE}.`,
    );
  }
  if (env[CAMPAIGN_RUN_CONFIRM_ENV]?.trim() !== CAMPAIGN_RUN_CONFIRM_VALUE) {
    throw new Error(
      `Send mode requires ${CAMPAIGN_RUN_CONFIRM_ENV}=${CAMPAIGN_RUN_CONFIRM_VALUE}.`,
    );
  }

  const uri = env.MONGODB_PRODUCTION_WRITE_URI?.trim();
  if (!uri) {
    throw new Error(
      'MONGODB_PRODUCTION_WRITE_URI is not set. Send mode never falls back to MONGODB_URI or MONGODB_AUDIT_URI.',
    );
  }

  const audit = env.MONGODB_AUDIT_URI?.trim();
  if (audit && audit === uri) {
    throw new Error(
      'Send mode refused: MONGODB_PRODUCTION_WRITE_URI must not equal MONGODB_AUDIT_URI.',
    );
  }

  assertProdChickenloopUri(uri, 'MONGODB_PRODUCTION_WRITE_URI');

  return {
    uri,
    environmentLabel: `production-write://${PROD_MONGO_HOST}/${PROD_DB_NAME}`,
  };
}

/**
 * Establish the runner Mongo connection through the shared connectDB cache
 * so emergency-stop / poster-email / eligibility helpers reuse the same URI.
 *
 * Dry-run disables mongoose autoIndex/autoCreate as defence-in-depth.
 * Read-only Atlas credentials for MONGODB_AUDIT_URI remain mandatory for
 * true no-mutation guarantees.
 */
export async function connectCampaignRunnerDatabase(params: {
  uri: string;
  mode: CampaignRunnerMode;
  connect?: (options?: ConnectDBOptions) => Promise<unknown>;
}): Promise<ConnectDBOptions> {
  const uri = params.uri?.trim();
  if (!uri) {
    throw new Error('connectCampaignRunnerDatabase refused: uri is empty');
  }

  const options: ConnectDBOptions = {
    uri,
    disableAutoIndex: params.mode === 'dry-run',
    disableAutoCreate: params.mode === 'dry-run',
  };

  const connect = params.connect ?? connectDB;
  await connect(options);
  return options;
}

export { sanitizeErrorMessage, CAMPAIGN_RUN_CONFIRM_ENV, CAMPAIGN_RUN_CONFIRM_VALUE };
