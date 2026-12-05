/**
 * Safeguards for pushing MongoDB-related env vars to Vercel.
 * Pure validation — does not call the Vercel API or print secrets.
 */

import { DEV_DB_NAME, PROD_DB_NAME, PROD_MONGO_HOST, parseMongoUri } from './mongoEnv';

export type VercelTargetEnv = 'production' | 'preview' | 'development';

export const VERCEL_PRODUCTION_MONGO_FLAG = '--i-understand-production-mongo-sync';
export const VERCEL_PRODUCTION_CONFIRM_ENV = 'CONFIRM_VERCEL_PRODUCTION_MONGO';
export const VERCEL_PRODUCTION_CONFIRM_VALUE = 'chickenloop';
export const VERCEL_OVERWRITE_CONFIRM_ENV = 'CONFIRM_VERCEL_ENV_OVERWRITE';
export const VERCEL_OVERWRITE_CONFIRM_VALUE = 'overwrite';

const CREDENTIAL_HINT =
  /mongodb(\+srv)?:\/\/[^\s'"`]+@|[A-Za-z0-9._%+-]+:[^@\s'"`/]{4,}@/i;

function fail(message: string): never {
  if (CREDENTIAL_HINT.test(message)) {
    throw new Error(
      'Internal error: Vercel env guard refused to emit a message that may contain credentials.',
    );
  }
  throw new Error(message);
}

export function parseVercelTargetEnv(raw: string | undefined): VercelTargetEnv {
  const value = raw?.trim().toLowerCase();
  if (value === 'production' || value === 'preview' || value === 'development') {
    return value;
  }
  fail(
    'Vercel Mongo sync requires explicit --target=preview|development|production. Production is refused by default.',
  );
}

export type ProductionSyncAuth = {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
};

/**
 * Production sync is opt-in only: CLI flag + deliberate confirmation env.
 */
export function assertProductionMongoSyncAuthorised(
  options: ProductionSyncAuth = {},
): void {
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;

  if (!argv.includes(VERCEL_PRODUCTION_MONGO_FLAG)) {
    fail(
      `Refusing Vercel Production Mongo sync. Pass ${VERCEL_PRODUCTION_MONGO_FLAG} and set ${VERCEL_PRODUCTION_CONFIRM_ENV}=${VERCEL_PRODUCTION_CONFIRM_VALUE}. Prefer the Vercel dashboard for Production secrets.`,
    );
  }

  if (env[VERCEL_PRODUCTION_CONFIRM_ENV]?.trim() !== VERCEL_PRODUCTION_CONFIRM_VALUE) {
    fail(
      `Vercel Production Mongo sync requires ${VERCEL_PRODUCTION_CONFIRM_ENV}=${VERCEL_PRODUCTION_CONFIRM_VALUE}.`,
    );
  }
}

/**
 * Reject chickenloop_dev (and non-prod hosts) for Production.
 * Preview/development may use chickenloop_dev.
 */
export function assertMongoUriAllowedForVercelTarget(
  uri: string,
  target: VercelTargetEnv,
): void {
  if (!uri?.trim()) {
    fail('MONGODB_URI is not set; cannot sync to Vercel.');
  }

  const { host, dbName } = parseMongoUri(uri);

  if (target === 'production') {
    if (dbName === DEV_DB_NAME || uri.includes(`/${DEV_DB_NAME}`)) {
      fail(
        `Refusing to sync a ${DEV_DB_NAME} connection string to Vercel Production.`,
      );
    }
    if (dbName !== PROD_DB_NAME) {
      fail(
        `Vercel Production MONGODB_URI database must be "${PROD_DB_NAME}".`,
      );
    }
    if (host !== PROD_MONGO_HOST) {
      fail(
        `Vercel Production MONGODB_URI hostname must be ${PROD_MONGO_HOST}.`,
      );
    }
    return;
  }

  // preview / development: never push the production database name by accident
  // without an explicit production target.
  if (dbName === PROD_DB_NAME && host === PROD_MONGO_HOST) {
    fail(
      `Refusing to sync the production database URI to Vercel ${target}. Use --target=production with explicit authorisation, or sync a ${DEV_DB_NAME} URI.`,
    );
  }
}

export type OverwriteConfirmation = {
  variableExists: boolean;
  /** Value of CONFIRM_VERCEL_ENV_OVERWRITE or interactive answer */
  confirmValue?: string;
};

/**
 * When a Vercel env var already exists, require deliberate overwrite confirmation.
 */
export function assertVercelOverwriteConfirmed(
  options: OverwriteConfirmation,
): void {
  if (!options.variableExists) {
    return;
  }
  if (options.confirmValue?.trim() !== VERCEL_OVERWRITE_CONFIRM_VALUE) {
    fail(
      `Refusing to overwrite an existing Vercel environment variable. Re-run with ${VERCEL_OVERWRITE_CONFIRM_ENV}=${VERCEL_OVERWRITE_CONFIRM_VALUE} after confirming the change.`,
    );
  }
}
