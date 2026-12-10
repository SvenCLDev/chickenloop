/**
 * Explicit MongoDB URI selection for scripts.
 * Never log or throw messages that include credentials.
 */

import * as fs from 'fs';

export const PROD_MONGO_HOST = 'chickenloop-db.iskyisd.mongodb.net';
/** Retired shared cluster — never accept for development writes. */
export const LEGACY_MONGO_HOST = 'cluster042369.iggtazi.mongodb.net';
export const DEV_DB_NAME = 'chickenloop_dev';
export const PROD_DB_NAME = 'chickenloop';

/** Local MongoDB hosts allowed for development scripts. */
export const LOCAL_DEV_MONGO_HOSTS = ['localhost', '127.0.0.1'] as const;

/**
 * Optional Atlas development hostname for chickenloop_dev.
 * Set MONGODB_DEV_ALLOWED_HOST in the environment / .env.local when the
 * provisioned development cluster hostname is known. Must not be prod or legacy.
 */
export const DEV_ALLOWED_HOST_ENV = 'MONGODB_DEV_ALLOWED_HOST';

export const PROD_WRITE_FLAG = '--i-understand-production-write';
export const PROD_WRITE_CONFIRM_ENV = 'CONFIRM_PRODUCTION_WRITE';
export const PROD_WRITE_CONFIRM_VALUE = 'chickenloop';

/** Must match `name:` in .github/workflows/daily-backup.yml */
export const CI_BACKUP_WORKFLOW_NAME = 'Daily Backup';

/** Detect real URIs / userinfo — not the literal scheme names in help text. */
const CREDENTIAL_HINT =
  /mongodb(\+srv)?:\/\/[^\s'"`]+@|[A-Za-z0-9._%+-]+:[^@\s'"`/]{4,}@/i;

export type ParsedMongoUri = {
  host: string;
  dbName: string;
};

/** Redact userinfo from a MongoDB URI for safe logging. */
export function redactMongoUri(uri: string): string {
  return uri.replace(/\/\/([^/@]+)@/g, '//***:***@');
}

/**
 * Strip credentials from error text. Prefer this when wrapping unknown errors.
 */
export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/mongodb(\+srv)?:\/\/[^\s'"`]+/gi, '[redacted-mongodb-uri]')
    .replace(/\/\/([^/@]+)@/g, '//***:***@');
}

function assertNoCredentialsInMessage(message: string): void {
  if (CREDENTIAL_HINT.test(message)) {
    throw new Error(
      'Internal error: MongoDB helper refused to emit a message that may contain credentials.',
    );
  }
}

function fail(message: string): never {
  assertNoCredentialsInMessage(message);
  throw new Error(message);
}

/**
 * Parse host + database name from a MongoDB URI without exposing credentials.
 */
export function parseMongoUri(uri: string): ParsedMongoUri {
  const trimmed = uri.trim();
  if (!trimmed) {
    fail('MongoDB URI is empty.');
  }

  if (!/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
    fail('MongoDB URI must start with mongodb:// or mongodb+srv://.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail('MongoDB URI is not a valid connection string.');
  }

  const host = (parsed.hostname || '').toLowerCase();
  if (!host) {
    fail('MongoDB URI is missing a hostname.');
  }

  const path = parsed.pathname.replace(/^\//, '');
  const dbName = path.split('/')[0]?.split('?')[0] ?? '';
  if (!dbName) {
    fail('MongoDB URI must include a database name in the path.');
  }

  return { host, dbName };
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    fail(
      `${name} is not set. Set it in the environment or .env.local (shell values take precedence).`,
    );
  }
  return value;
}

/**
 * Approved hosts for chickenloop_dev: localhost / 127.0.0.1, plus the exact
 * hostname in MONGODB_DEV_ALLOWED_HOST when set.
 *
 * The shared Atlas production cluster hostname may be listed in
 * MONGODB_DEV_ALLOWED_HOST when chickenloop_dev lives on that cluster.
 * The legacy cluster hostname is never allowed.
 */
export function getApprovedDevMongoHosts(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const hosts: string[] = [...LOCAL_DEV_MONGO_HOSTS];
  const configured = env[DEV_ALLOWED_HOST_ENV]?.trim().toLowerCase();
  if (configured) {
    if (configured === LEGACY_MONGO_HOST) {
      fail(
        `${DEV_ALLOWED_HOST_ENV} must not be the legacy MongoDB hostname.`,
      );
    }
    hosts.push(configured);
  }
  return hosts;
}

export function isApprovedDevMongoHost(
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalised = host.trim().toLowerCase();
  return getApprovedDevMongoHosts(env).includes(normalised);
}

/**
 * Local development / ordinary write scripts.
 * Uses MONGODB_URI only. Requires database chickenloop_dev.
 * Host must be localhost/127.0.0.1 or the exact MONGODB_DEV_ALLOWED_HOST.
 * Legacy hostname is always rejected. Production database name is always rejected.
 * The shared Atlas hostname is accepted only when explicitly allowlisted and
 * the database remains chickenloop_dev — never as a silent default.
 */
export function requireDevMongoUri(): string {
  const uri = readRequiredEnv('MONGODB_URI');
  const { host, dbName } = parseMongoUri(uri);

  if (host === LEGACY_MONGO_HOST) {
    fail(
      `MONGODB_URI must not use the legacy cluster hostname. Use localhost or set ${DEV_ALLOWED_HOST_ENV} to the approved Atlas host for ${DEV_DB_NAME}.`,
    );
  }

  // Always refuse the production database name for development writes,
  // even when the shared Atlas hostname is explicitly allowlisted.
  if (dbName === PROD_DB_NAME) {
    fail(
      `MONGODB_URI database must be "${DEV_DB_NAME}", not "${PROD_DB_NAME}". Development write scripts refuse the production database name.`,
    );
  }

  if (dbName !== DEV_DB_NAME) {
    fail(
      `MONGODB_URI database must be "${DEV_DB_NAME}" (found a different database name).`,
    );
  }

  if (!isApprovedDevMongoHost(host)) {
    if (host === PROD_MONGO_HOST) {
      fail(
        `MONGODB_URI uses the shared Atlas hostname (${PROD_MONGO_HOST}) but ${DEV_ALLOWED_HOST_ENV} is not set to that exact hostname. Set ${DEV_ALLOWED_HOST_ENV}=${PROD_MONGO_HOST} only when targeting database ${DEV_DB_NAME}.`,
      );
    }
    fail(
      `MONGODB_URI hostname is not an approved development host. Allowed: localhost, 127.0.0.1, or the exact host in ${DEV_ALLOWED_HOST_ENV}.`,
    );
  }

  return uri;
}

/**
 * Read-only production audit / inspection scripts.
 * Uses MONGODB_AUDIT_URI only — never falls back to MONGODB_URI.
 */
export function requireAuditMongoUri(): string {
  const uri = process.env.MONGODB_AUDIT_URI?.trim();
  if (!uri) {
    fail(
      'MONGODB_AUDIT_URI is not set. Read-only audit scripts require MONGODB_AUDIT_URI and never fall back to MONGODB_URI.',
    );
  }

  const { host, dbName } = parseMongoUri(uri);

  if (host !== PROD_MONGO_HOST) {
    fail(
      `MONGODB_AUDIT_URI hostname must be ${PROD_MONGO_HOST}.`,
    );
  }

  if (dbName !== PROD_DB_NAME) {
    fail(
      `MONGODB_AUDIT_URI database must be "${PROD_DB_NAME}".`,
    );
  }

  return uri;
}

export type ProdWriteOptions = {
  /** Defaults to process.argv */
  argv?: string[];
};

/**
 * Explicitly authorised production writes only.
 * Requires MONGODB_PRODUCTION_WRITE_URI, CLI flag, and CONFIRM_PRODUCTION_WRITE=chickenloop.
 * Never uses MONGODB_AUDIT_URI.
 */
export function requireExplicitProdWriteUri(options: ProdWriteOptions = {}): string {
  const argv = options.argv ?? process.argv;

  if (!argv.includes(PROD_WRITE_FLAG)) {
    fail(
      `Production writes require the ${PROD_WRITE_FLAG} flag, CONFIRM_PRODUCTION_WRITE=${PROD_WRITE_CONFIRM_VALUE}, and MONGODB_PRODUCTION_WRITE_URI. Default scripts use the development database only.`,
    );
  }

  const confirm = process.env[PROD_WRITE_CONFIRM_ENV]?.trim();
  if (confirm !== PROD_WRITE_CONFIRM_VALUE) {
    fail(
      `Production writes require ${PROD_WRITE_CONFIRM_ENV}=${PROD_WRITE_CONFIRM_VALUE} as deliberate confirmation.`,
    );
  }

  const uri = readRequiredEnv('MONGODB_PRODUCTION_WRITE_URI');

  const auditUri = process.env.MONGODB_AUDIT_URI?.trim();
  if (auditUri && uri === auditUri) {
    fail(
      'MONGODB_PRODUCTION_WRITE_URI must not be the same as MONGODB_AUDIT_URI. Never use the audit URI for writes.',
    );
  }

  const { host, dbName } = parseMongoUri(uri);

  if (host !== PROD_MONGO_HOST) {
    fail(
      `MONGODB_PRODUCTION_WRITE_URI hostname must be ${PROD_MONGO_HOST}.`,
    );
  }

  if (dbName !== PROD_DB_NAME) {
    fail(
      `MONGODB_PRODUCTION_WRITE_URI database must be "${PROD_DB_NAME}".`,
    );
  }

  return uri;
}

/**
 * Resolve URI for migration/backfill scripts: development by default,
 * or explicit production write when authorised.
 */
export function requireMigrationMongoUri(options: ProdWriteOptions = {}): string {
  const argv = options.argv ?? process.argv;
  if (argv.includes(PROD_WRITE_FLAG) || argv.includes('--production-write')) {
    if (!argv.includes(PROD_WRITE_FLAG)) {
      fail(
        `Production migrations require ${PROD_WRITE_FLAG} (not only --production-write), plus ${PROD_WRITE_CONFIRM_ENV}=${PROD_WRITE_CONFIRM_VALUE}.`,
      );
    }
    return requireExplicitProdWriteUri({ argv });
  }
  return requireDevMongoUri();
}

export type GitHubActionsEnvProbe = {
  env?: NodeJS.ProcessEnv;
  pathExists?: (path: string) => boolean;
};

/**
 * True only in a plausible GitHub Actions "Daily Backup" job.
 * GITHUB_ACTIONS=true alone is not enough (local spoof rejected).
 * Existing daily-backup.yml already provides these runner-injected values;
 * no workflow file changes required.
 */
export function isGitHubActionsDailyBackupEnvironment(
  probe: GitHubActionsEnvProbe = {},
): boolean {
  const env = probe.env ?? process.env;
  const pathExists = probe.pathExists ?? ((p: string) => fs.existsSync(p));

  if (env.GITHUB_ACTIONS !== 'true') return false;
  if (env.CI !== 'true') return false;
  if (env.GITHUB_WORKFLOW !== CI_BACKUP_WORKFLOW_NAME) return false;
  if (!env.GITHUB_RUN_ID?.trim()) return false;
  if (!env.GITHUB_REPOSITORY?.trim()) return false;

  const runnerTemp = env.RUNNER_TEMP?.trim();
  if (!runnerTemp || !pathExists(runnerTemp)) return false;

  const workspace = env.GITHUB_WORKSPACE?.trim();
  if (!workspace || !pathExists(workspace)) return false;

  return true;
}

/**
 * Read-only Atlas backup URI.
 * Local/manual: MONGODB_AUDIT_URI only (never falls back to MONGODB_URI).
 * Trusted Daily Backup GitHub Actions job only: allows MONGODB_URI when
 * MONGODB_AUDIT_URI is unset (preserves existing workflow/secrets). Validates
 * the same production host + database as the audit helper.
 */
export function requireBackupMongoUri(
  probe: GitHubActionsEnvProbe = {},
): string {
  if (process.env.MONGODB_AUDIT_URI?.trim()) {
    return requireAuditMongoUri();
  }

  if (isGitHubActionsDailyBackupEnvironment(probe)) {
    const uri = readRequiredEnv('MONGODB_URI');
    const { host, dbName } = parseMongoUri(uri);
    if (host !== PROD_MONGO_HOST) {
      fail(
        `CI backup MONGODB_URI hostname must be ${PROD_MONGO_HOST}.`,
      );
    }
    if (dbName !== PROD_DB_NAME) {
      fail(
        `CI backup MONGODB_URI database must be "${PROD_DB_NAME}".`,
      );
    }
    return uri;
  }

  fail(
    'MONGODB_AUDIT_URI is not set. Local backup scripts require MONGODB_AUDIT_URI and never fall back to MONGODB_URI. (Setting GITHUB_ACTIONS=true locally is not sufficient for the CI backup path.)',
  );
}
