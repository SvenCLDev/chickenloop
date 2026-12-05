/**
 * CLI used by Vercel sync shell scripts.
 * Validates target + MONGODB_URI without printing secrets.
 *
 * Usage:
 *   npx tsx scripts/lib/assertVercelMongoSync.ts --target=preview
 *   npx tsx scripts/lib/assertVercelMongoSync.ts --target=production --check-overwrite=true
 *
 * Reads MONGODB_URI from the environment (already loaded by the shell).
 */

import '../loadEnvLocal';
import {
  assertMongoUriAllowedForVercelTarget,
  assertProductionMongoSyncAuthorised,
  assertVercelOverwriteConfirmed,
  parseVercelTargetEnv,
  VERCEL_OVERWRITE_CONFIRM_ENV,
} from './vercelEnvGuard';

function readArg(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return undefined;
  return hit.slice(prefix.length) || undefined;
}

function main(): void {
  try {
    const target = parseVercelTargetEnv(readArg('--target='));
    const uri = process.env.MONGODB_URI?.trim() ?? '';

    if (target === 'production') {
      assertProductionMongoSyncAuthorised({ argv: process.argv, env: process.env });
    }

    assertMongoUriAllowedForVercelTarget(uri, target);

    if (readArg('--check-overwrite=') === 'true') {
      assertVercelOverwriteConfirmed({
        variableExists: true,
        confirmValue: process.env[VERCEL_OVERWRITE_CONFIRM_ENV],
      });
    }

    // Success — print only non-secret metadata for the shell.
    console.log(`vercel-mongo-sync-ok target=${target}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

main();
