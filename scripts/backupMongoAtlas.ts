/**
 * Backup MongoDB Atlas using mongodump (read-only dump; does not modify the database).
 *
 * URI selection (see requireBackupMongoUri):
 * - Local / manual: MONGODB_AUDIT_URI only (never falls back to MONGODB_URI).
 * - Trusted GitHub Actions "Daily Backup" job only: may use MONGODB_URI from the
 *   existing workflow secret when MONGODB_AUDIT_URI is unset. GITHUB_ACTIONS=true
 *   alone is not enough.
 *
 * Run: npx tsx scripts/backupMongoAtlas.ts
 */

import { spawnSync } from 'child_process';
import * as path from 'path';
import './loadEnvLocal';
import { redactMongoUri, requireBackupMongoUri, sanitizeErrorMessage } from './lib/mongoEnv';

function main(): void {
  console.log('');
  console.log('MongoDB Atlas backup');
  console.log('====================');

  let backupUri: string;
  try {
    backupUri = requireBackupMongoUri();
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const date = new Date().toISOString().slice(0, 10);
  const filename = `mongo_${date}.archive.gz`;
  const archivePath = path.join(process.cwd(), filename);

  console.log(`Archive: ${archivePath}`);
  console.log(`URI (redacted): ${redactMongoUri(backupUri)}`);
  console.log('');
  console.log('Running mongodump (read-only, no database changes)...');

  // Do not inherit stdio — mongodump may echo the URI on failure.
  const result = spawnSync(
    'mongodump',
    [`--uri=${backupUri}`, `--archive=${archivePath}`, '--gzip'],
    {
      encoding: 'utf8',
      env: process.env,
    },
  );

  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const safeOutput = sanitizeErrorMessage(combined).trim();
  if (safeOutput) {
    console.error(safeOutput);
  }

  if (result.error || result.status !== 0) {
    console.error('');
    console.error('mongodump failed. Check that:');
    console.error('  - mongodump is installed (e.g. MongoDB Database Tools)');
    console.error('  - Local runs: MONGODB_AUDIT_URI is set and valid');
    console.error('  - CI Daily Backup: workflow-injected MONGODB_URI targets production host/db');
    console.error('  - Connection details were redacted above; passwords are never printed');
    process.exit(result.status ?? 1);
  }

  console.log('');
  console.log('====================');
  console.log(`Backup completed: ${archivePath}`);
  console.log('');
}

main();
