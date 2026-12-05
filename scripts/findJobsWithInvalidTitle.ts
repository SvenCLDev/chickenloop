/**
 * Find jobs with empty or whitespace-only titles.
 * These cause Google Search Console "Missing field 'title'" errors for JobPosting schema.
 *
 * Usage (from chickenloop dir):
 *   npx tsx scripts/findJobsWithInvalidTitle.ts
 *
 * Uses MONGODB_URI (must be chickenloop_dev); shell env takes precedence over .env.local.
 */

import './loadEnvLocal'; // must run before lib/db (db.ts checks MONGODB_URI at load time)
import { requireDevMongoUri } from './lib/mongoEnv';

function hasInvalidTitle(title: unknown): boolean {
  if (title == null) return true;
  const s = String(title).trim();
  return s.length === 0;
}

async function main() {
  requireDevMongoUri(); // fail closed unless MONGODB_URI targets chickenloop_dev

  const { default: connectDB } = await import('../lib/db');
  const { default: Job } = await import('../models/Job');

  await connectDB();
  console.log('[findJobsWithInvalidTitle] Connected to database.\n');

  const jobs = await Job.find({})
    .select('_id title city country published createdAt legacySlug')
    .lean();

  const invalid = jobs.filter((j: any) => hasInvalidTitle(j.title));

  console.log(`Total jobs in database: ${jobs.length}`);
  console.log(`Jobs with empty or whitespace-only title: ${invalid.length}`);
  console.log('');

  if (invalid.length === 0) {
    console.log('No jobs with invalid titles found.');
    process.exit(0);
    return;
  }

  console.log('Jobs with invalid title:');
  console.log('-'.repeat(80));
  for (const j of invalid) {
    const id = (j as any)._id?.toString() ?? '—';
    const title = JSON.stringify((j as any).title ?? '');
    const city = (j as any).city ?? '—';
    const country = (j as any).country ?? '—';
    const published = (j as any).published ?? '—';
    const legacySlug = (j as any).legacySlug ?? '—';
    console.log(`  _id: ${id}`);
    console.log(`  title: ${title}`);
    console.log(`  city: ${city}, country: ${country}`);
    console.log(`  published: ${published}, legacySlug: ${legacySlug}`);
    console.log('');
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('[findJobsWithInvalidTitle] Error:', err);
  process.exit(1);
});
