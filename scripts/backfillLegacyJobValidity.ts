/**
 * Phase 3C.3 — Legacy job validity backfill.
 *
 * Dry-run (default):
 *   npx tsx scripts/backfillLegacyJobValidity.ts
 *   → MONGODB_AUDIT_URI via requireAuditMongoUri() (read-only)
 *
 * Production write (DO NOT run without separate approval):
 *   CONFIRM_PRODUCTION_WRITE=chickenloop \
 *   MONGODB_PRODUCTION_WRITE_URI=... \
 *   npx tsx scripts/backfillLegacyJobValidity.ts --write --i-understand-production-write
 *
 * Never falls back to MONGODB_URI. Never invents dates for manual-review jobs.
 * Does not enable JOB_EXPIRY_ENFORCE, send email, or change publication fields.
 */

import './loadEnvLocal';
import * as fs from 'fs';
import * as path from 'path';
import mongoose from 'mongoose';
import {
  PROD_DB_NAME,
  PROD_MONGO_HOST,
  PROD_WRITE_FLAG,
  parseMongoUri,
  requireAuditMongoUri,
  requireExplicitProdWriteUri,
  sanitizeErrorMessage,
} from './lib/mongoEnv';
import {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
  buildLegacyValidityWriteFilter,
  buildLegacyValidityWriteUpdate,
  classifyLegacyValidityJob,
  computeRecruiterImpact,
  isProposedChange,
  type LegacyBackfillClassification,
} from '../lib/jobs/legacyValidityBackfill';

const WRITE_FLAG = '--write';
const BATCH_SIZE = 75;
const EXPECTED_AUDIT_USER = 'chickenloop-audit';

type Mode = 'dry-run' | 'write';

function parseMode(argv: string[]): Mode {
  const wantsWrite = argv.includes(WRITE_FLAG);
  if (!wantsWrite) return 'dry-run';
  if (!argv.includes(PROD_WRITE_FLAG)) {
    throw new Error(
      `Write mode requires both ${WRITE_FLAG} and ${PROD_WRITE_FLAG}, plus CONFIRM_PRODUCTION_WRITE=chickenloop.`,
    );
  }
  return 'write';
}

function ensureOutputDir(): string {
  const dir = path.resolve(process.cwd(), 'scripts/output');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function timestampSlug(d: Date): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

function summarize(classifications: LegacyBackfillClassification[]) {
  const counts = {
    total: classifications.length,
    published: 0,
    unpublished: 0,
    skip_unpublished: 0,
    cat1_already_valid: 0,
    cat2_young_legacy: 0,
    cat3_grace_campaign: 0,
    cat4_past_closesAt: 0,
    cat5_missing_date: 0,
    anomaly_malformed_validThrough: 0,
    anomaly_past_validThrough: 0,
    anomaly_invalid_closesAt: 0,
    proposedChanges: 0,
  };

  for (const c of classifications) {
    if (c.published) counts.published++;
    else counts.unpublished++;
    counts[c.category]++;
    if (c.willUpdate) counts.proposedChanges++;
  }

  return counts;
}

function printHumanReport(params: {
  mode: Mode;
  connection: { host: string; database: string; authenticatedUsername: string | null };
  auditTimestampUtc: string;
  counts: ReturnType<typeof summarize>;
  recruiterImpact: ReturnType<typeof computeRecruiterImpact>;
  sampleChanges: Array<Record<string, unknown>>;
  jsonPath: string;
}): void {
  const { counts, recruiterImpact } = params;
  console.log('='.repeat(72));
  console.log('Phase 3C.3 — Legacy Job Validity Backfill');
  console.log('='.repeat(72));
  console.log(`Mode:                 ${params.mode}`);
  console.log(`Audit timestamp UTC:  ${params.auditTimestampUtc}`);
  console.log(`Campaign start UTC:   ${LEGACY_VALIDITY_CAMPAIGN_START.toISOString()}`);
  console.log(`Cat3 grace end UTC:   ${LEGACY_VALIDITY_GRACE_END.toISOString()}`);
  console.log(`Host:                 ${params.connection.host}`);
  console.log(`Database:             ${params.connection.database}`);
  console.log(`Auth user:            ${params.connection.authenticatedUsername ?? '(unavailable)'}`);
  console.log('');
  console.log('Counts:');
  console.log(`  Total jobs:                    ${counts.total}`);
  console.log(`  Published:                     ${counts.published}`);
  console.log(`  Unpublished (skipped):         ${counts.unpublished}`);
  console.log(`  Cat1 already valid:            ${counts.cat1_already_valid}`);
  console.log(`  Cat2 young legacy (propose):   ${counts.cat2_young_legacy}`);
  console.log(`  Cat3 grace campaign (propose): ${counts.cat3_grace_campaign}`);
  console.log(`  Cat4 past closesAt (review):   ${counts.cat4_past_closesAt}`);
  console.log(`  Cat5 missing date (review):    ${counts.cat5_missing_date}`);
  console.log(`  Anomaly malformed VT:          ${counts.anomaly_malformed_validThrough}`);
  console.log(`  Anomaly past VT:               ${counts.anomaly_past_validThrough}`);
  console.log(`  Anomaly invalid closesAt:      ${counts.anomaly_invalid_closesAt}`);
  console.log(`  Total proposed changes:        ${counts.proposedChanges}`);
  console.log('');
  console.log('Recruiter impact (Cat2+Cat3):');
  console.log(`  Affected recruiters:           ${recruiterImpact.affectedRecruiters}`);
  console.log(`  With 1 job:                    ${recruiterImpact.recruitersWithOneJob}`);
  console.log(`  With 2–5 jobs:                 ${recruiterImpact.recruitersWith2to5Jobs}`);
  console.log(`  With >5 jobs:                  ${recruiterImpact.recruitersWithMoreThan5Jobs}`);
  console.log(`  Median jobs/recruiter:         ${recruiterImpact.medianAffectedJobsPerRecruiter}`);
  console.log(`  Mean jobs/recruiter:           ${recruiterImpact.meanAffectedJobsPerRecruiter}`);
  console.log('');
  console.log(`Sample proposed changes (up to 10):`);
  for (const row of params.sampleChanges) {
    console.log(
      `  ${row.jobId} [${row.category}] ${row.existingValidThrough ?? 'null'} → ${row.proposedValidThrough}`,
    );
  }
  console.log('');
  console.log(`JSON report: ${params.jsonPath}`);
  console.log('='.repeat(72));
}

async function connectAndVerify(uri: string, mode: Mode): Promise<{
  db: NonNullable<typeof mongoose.connection.db>;
  authenticatedUsername: string | null;
}> {
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
    socketTimeoutMS: 120000,
  });

  const db = mongoose.connection.db;
  if (!db) throw new Error('Missing MongoDB database handle');
  if (db.databaseName !== PROD_DB_NAME) {
    throw new Error(`Connected database must be ${PROD_DB_NAME}`);
  }

  const parsed = parseMongoUri(uri);
  if (parsed.host !== PROD_MONGO_HOST || parsed.dbName !== PROD_DB_NAME) {
    throw new Error('URI host/database mismatch after connect');
  }

  let authenticatedUsername: string | null = null;
  try {
    const status = await db.command({ connectionStatus: 1, showPrivileges: false });
    const users = (status?.authInfo?.authenticatedUsers || []) as Array<{ user?: string }>;
    authenticatedUsername = users.map((u) => u.user).filter(Boolean).join(',') || null;
  } catch {
    authenticatedUsername = null;
  }

  if (mode === 'dry-run') {
    const username = new URL(uri).username || '';
    if (username !== EXPECTED_AUDIT_USER) {
      throw new Error(`Dry-run requires audit user ${EXPECTED_AUDIT_USER}`);
    }
    if (authenticatedUsername && !authenticatedUsername.split(',').includes(EXPECTED_AUDIT_USER)) {
      throw new Error(`Authenticated user is not ${EXPECTED_AUDIT_USER}`);
    }
  }

  return { db, authenticatedUsername };
}

async function runDryOrWrite(): Promise<void> {
  const mode = parseMode(process.argv);
  const auditTimestamp = new Date();

  const uri =
    mode === 'dry-run' ? requireAuditMongoUri() : requireExplicitProdWriteUri();

  if (mode === 'write') {
    console.error(
      'WRITE MODE is implemented but this phase must not execute production writes without separate approval.',
    );
    console.error('Refusing to continue write execution in Phase 3C.3 dry-run implementation.');
    console.error('Remove this guard only in a separately approved write phase.');
    process.exit(2);
  }

  const { db, authenticatedUsername } = await connectAndVerify(uri, mode);
  const jobsColl = db.collection('jobs');

  const cursor = jobsColl.find(
    {},
    {
      projection: {
        published: 1,
        datePosted: 1,
        publishedAt: 1,
        validThrough: 1,
        closesAt: 1,
        recruiter: 1,
        companyId: 1,
      },
    },
  );

  const classifications: LegacyBackfillClassification[] = [];
  while (await cursor.hasNext()) {
    const job = await cursor.next();
    if (!job) continue;
    classifications.push(classifyLegacyValidityJob(job));
  }

  const counts = summarize(classifications);
  const recruiterImpact = computeRecruiterImpact(classifications);
  const proposed = classifications.filter(isProposedChange);

  // Validate proposed dates
  const dateValidationErrors: string[] = [];
  for (const c of proposed) {
    if (!(c.proposedValidThrough instanceof Date) || Number.isNaN(c.proposedValidThrough.getTime())) {
      dateValidationErrors.push(`${c.jobId}: proposed validThrough is not a valid Date`);
    }
    if (c.existingValidThroughRawKind === 'valid') {
      dateValidationErrors.push(`${c.jobId}: refusing overwrite of existing validThrough`);
    }
    if (c.category === 'cat2_young_legacy' && c.datePosted) {
      const expected = c.datePosted.getTime() + 90 * 24 * 60 * 60 * 1000;
      if (c.proposedValidThrough.getTime() !== expected) {
        dateValidationErrors.push(`${c.jobId}: Cat2 proposed date is not datePosted+90d UTC`);
      }
    }
    if (c.category === 'cat3_grace_campaign') {
      if (c.proposedValidThrough.getTime() !== LEGACY_VALIDITY_GRACE_END.getTime()) {
        dateValidationErrors.push(`${c.jobId}: Cat3 proposed date is not grace end`);
      }
    }
  }
  if (dateValidationErrors.length > 0) {
    throw new Error(`Date validation failed:\n${dateValidationErrors.slice(0, 20).join('\n')}`);
  }

  const proposedRows = proposed.map((c) => ({
    jobId: c.jobId,
    recruiterId: c.recruiterId,
    companyId: c.companyId,
    category: c.category,
    existingValidThrough: null as string | null,
    proposedValidThrough: c.proposedValidThrough!.toISOString(),
    datePosted: c.datePosted ? c.datePosted.toISOString() : null,
    closesAt: c.closesAt ? c.closesAt.toISOString() : null,
    reason: c.reason,
    ageDaysAtCampaignStart: c.ageDaysAtCampaignStart,
  }));

  const manualReview = classifications
    .filter(
      (c) =>
        c.category === 'cat4_past_closesAt' ||
        c.category === 'cat5_missing_date' ||
        c.category.startsWith('anomaly_'),
    )
    .map((c) => ({
      jobId: c.jobId,
      recruiterId: c.recruiterId,
      companyId: c.companyId,
      category: c.category,
      existingValidThrough: c.existingValidThrough
        ? c.existingValidThrough.toISOString()
        : null,
      datePosted: c.datePosted ? c.datePosted.toISOString() : null,
      closesAt: c.closesAt ? c.closesAt.toISOString() : null,
      reason: c.reason,
    }));

  const report = {
    phase: '3C.3',
    mode,
    auditTimestampUtc: auditTimestamp.toISOString(),
    campaignStartUtc: LEGACY_VALIDITY_CAMPAIGN_START.toISOString(),
    graceEndUtc: LEGACY_VALIDITY_GRACE_END.toISOString(),
    connection: {
      host: PROD_MONGO_HOST,
      database: PROD_DB_NAME,
      authenticatedUsername,
      uriSource: mode === 'dry-run' ? 'MONGODB_AUDIT_URI' : 'MONGODB_PRODUCTION_WRITE_URI',
    },
    precedence: [
      'skip_unpublished',
      'anomaly_malformed_validThrough',
      'cat1_already_valid | anomaly_past_validThrough',
      'anomaly_invalid_closesAt',
      'cat4_past_closesAt',
      'cat5_missing_date',
      'cat2_young_legacy',
      'cat3_grace_campaign',
    ],
    counts,
    previousAuditComparison: {
      note: 'Historical Phase 3C.2 figures for comparison only; not asserted as hard requirements',
      total: 423,
      published: 390,
      unpublished: 33,
      cat1: 1,
      cat2: 70,
      cat3: 319,
      cat4: 0,
      cat5: 0,
      deltas: {
        total: counts.total - 423,
        published: counts.published - 390,
        unpublished: counts.unpublished - 33,
        cat1: counts.cat1_already_valid - 1,
        cat2: counts.cat2_young_legacy - 70,
        cat3: counts.cat3_grace_campaign - 319,
        cat4: counts.cat4_past_closesAt - 0,
        cat5: counts.cat5_missing_date - 0,
      },
    },
    recruiterImpact: {
      ...recruiterImpact,
      // Cap per-recruiter dump in console-facing summary; full list in JSON
      sampleHighLoad: recruiterImpact.perRecruiter.slice(0, 15),
    },
    proposedChanges: proposedRows,
    manualReview,
    writeModeNotes: {
      batchSize: BATCH_SIZE,
      conditionalFilter: 'published:true + datePosted match + validThrough absent/null',
      fieldsNeverChanged: [
        'datePosted',
        'publishedAt',
        'closesAt',
        'published',
        'status',
        'title',
        'description',
      ],
      rollback:
        'Restore/unset only when current validThrough still equals the value written by this backfill',
      executed: false,
    },
  };

  const outDir = ensureOutputDir();
  const jsonPath = path.join(
    outDir,
    `legacy-validity-backfill-dry-run-${timestampSlug(auditTimestamp)}.json`,
  );
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  printHumanReport({
    mode,
    connection: {
      host: PROD_MONGO_HOST,
      database: PROD_DB_NAME,
      authenticatedUsername,
    },
    auditTimestampUtc: auditTimestamp.toISOString(),
    counts,
    recruiterImpact,
    sampleChanges: proposedRows.slice(0, 10),
    jsonPath,
  });
}

/**
 * Future production-write pathway (not executed in Phase 3C.3).
 * Conditional updateOne batches; only sets validThrough; idempotent on re-run.
 */
export async function applyLegacyValidityWrites(params: {
  collection: {
    updateOne: (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ) => Promise<{ matchedCount: number; modifiedCount: number }>;
  };
  proposed: LegacyBackfillClassification[];
  batchSize?: number;
}): Promise<{
  attempted: number;
  matched: number;
  modified: number;
  skippedNoMatch: number;
  auditLog: Array<{
    jobId: string;
    recruiterId: string | null;
    category: string;
    oldValidThrough: null;
    newValidThrough: string;
  }>;
}> {
  const batchSize = params.batchSize ?? BATCH_SIZE;
  let matched = 0;
  let modified = 0;
  let skippedNoMatch = 0;
  const auditLog: Array<{
    jobId: string;
    recruiterId: string | null;
    category: string;
    oldValidThrough: null;
    newValidThrough: string;
  }> = [];

  const writable = params.proposed.filter(isProposedChange);
  for (let i = 0; i < writable.length; i += batchSize) {
    const batch = writable.slice(i, i + batchSize);
    for (const row of batch) {
      const filter = buildLegacyValidityWriteFilter({
        jobId: row.jobId,
        datePosted: row.datePosted!,
      });
      const update = buildLegacyValidityWriteUpdate(row.proposedValidThrough);
      const result = await params.collection.updateOne(filter, update);
      matched += result.matchedCount;
      modified += result.modifiedCount;
      if (result.matchedCount === 0) {
        skippedNoMatch++;
      } else {
        auditLog.push({
          jobId: row.jobId,
          recruiterId: row.recruiterId,
          category: row.category,
          oldValidThrough: null,
          newValidThrough: row.proposedValidThrough.toISOString(),
        });
      }
    }
  }

  return {
    attempted: writable.length,
    matched,
    modified,
    skippedNoMatch,
    auditLog,
  };
}

async function main(): Promise<void> {
  try {
    await runDryOrWrite();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('BACKFILL_FAIL:', sanitizeErrorMessage(message));
    process.exitCode = 1;
  } finally {
    try {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
        console.log('CLEANUP: disconnected');
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('CLEANUP_FAIL:', sanitizeErrorMessage(message));
      process.exitCode = 1;
    }
  }
}

main();
