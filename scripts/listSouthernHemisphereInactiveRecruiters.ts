/**
 * List southern-hemisphere recruiters who have posted jobs before
 * but have not posted in the last 60 days.
 *
 * Usage (from chickenloop directory):
 *   npx tsx scripts/listSouthernHemisphereInactiveRecruiters.ts
 *
 * Writes: scripts/output/sh-inactive-recruiters-YYYY-MM-DD.csv
 * Read-only audit: requires MONGODB_AUDIT_URI (never falls back to MONGODB_URI).
 */

import 'dotenv/config';
import './loadEnvLocal';
import { requireAuditMongoUri } from './lib/mongoEnv';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { getCountryCentroid } from '../lib/countryCentroids';

const INACTIVE_DAYS = 60;

/** ISO codes whose centroid latitude is &lt; 0 in lib/countryCentroids.ts */
const SOUTHERN_HEMISPHERE_CODES = [
  'AO', 'AR', 'AS', 'AU', 'BI', 'BO', 'BR', 'BV', 'BW', 'CC', 'CD', 'CG', 'CK', 'CL',
  'CX', 'EC', 'FJ', 'FK', 'GA', 'GS', 'HM', 'ID', 'IO', 'KI', 'KM', 'LS', 'MG', 'MU',
  'MW', 'MZ', 'NA', 'NC', 'NF', 'NR', 'NU', 'NZ', 'PE', 'PF', 'PG', 'PY', 'RE', 'RW',
  'SB', 'SC', 'SH', 'SZ', 'TF', 'TK', 'TL', 'TO', 'TV', 'TZ', 'UY', 'VU', 'WF', 'WS',
  'YT', 'ZA', 'ZM', 'ZW',
] as const;

function assertSouthernHemisphereList(): void {
  for (const code of SOUTHERN_HEMISPHERE_CODES) {
    const c = getCountryCentroid(code);
    if (!c || c[0] >= 0) {
      throw new Error(`SOUTHERN_HEMISPHERE_CODES includes non-SH or unknown code: ${code}`);
    }
  }
}

function csvEscape(value: unknown): string {
  const s = value == null ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toIsoDate(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

type AggRow = {
  _id: mongoose.Types.ObjectId;
  totalJobs: number;
  shJobCount: number;
  lastPostedAt: Date;
  countries: string[];
  email?: string;
  recruiterName?: string;
  companyId?: mongoose.Types.ObjectId | null;
  companyName?: string;
  lastRecruiterFollowUpEmailAt?: Date | null;
};

async function main(): Promise<void> {
  assertSouthernHemisphereList();

  const now = new Date();
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - INACTIVE_DAYS);

  console.log(`[listSouthernHemisphereInactiveRecruiters] cutoff=${cutoff.toISOString()} (${INACTIVE_DAYS} days)`);
  console.log(`  SH countries: ${SOUTHERN_HEMISPHERE_CODES.length} codes`);

  await mongoose.connect(requireAuditMongoUri());
  const db = mongoose.connection.db;
  if (!db) throw new Error('No MongoDB database handle');

  const jobs = db.collection('jobs');

  const rows = (await jobs
    .aggregate<AggRow>([
      {
        $match: {
          recruiter: { $exists: true, $ne: null },
          country: { $in: [...SOUTHERN_HEMISPHERE_CODES] },
        },
      },
      {
        $group: {
          _id: '$recruiter',
          shJobCount: { $sum: 1 },
          countries: { $addToSet: '$country' },
        },
      },
      {
        $lookup: {
          from: 'jobs',
          let: { rid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$recruiter', '$$rid'] } } },
            {
              $project: {
                postedAt: { $ifNull: ['$datePosted', '$createdAt'] },
              },
            },
          ],
          as: 'allJobs',
        },
      },
      {
        $addFields: {
          totalJobs: { $size: '$allJobs' },
          lastPostedAt: { $max: '$allJobs.postedAt' },
        },
      },
      {
        $match: {
          lastPostedAt: { $lt: cutoff },
          totalJobs: { $gte: 1 },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'user',
        },
      },
      { $unwind: '$user' },
      {
        $match: {
          'user.role': 'recruiter',
          'user.email': { $exists: true, $nin: [null, ''] },
        },
      },
      {
        $lookup: {
          from: 'companies',
          localField: 'user.companyId',
          foreignField: '_id',
          as: 'company',
        },
      },
      {
        $project: {
          totalJobs: 1,
          shJobCount: 1,
          lastPostedAt: 1,
          countries: 1,
          email: '$user.email',
          recruiterName: '$user.name',
          companyId: '$user.companyId',
          companyName: { $arrayElemAt: ['$company.name', 0] },
          lastRecruiterFollowUpEmailAt: '$user.lastRecruiterFollowUpEmailAt',
        },
      },
      { $sort: { lastPostedAt: -1 } },
    ])
    .toArray()) as AggRow[];

  const outDir = path.resolve(process.cwd(), 'scripts/output');
  fs.mkdirSync(outDir, { recursive: true });
  const dateStamp = now.toISOString().slice(0, 10);
  const outPath = path.join(outDir, `sh-inactive-recruiters-${dateStamp}.csv`);

  const header = [
    'email',
    'recruiterName',
    'companyName',
    'companyId',
    'countries',
    'totalJobs',
    'lastPostedAt',
    'daysSinceLastPost',
    'lastRecruiterFollowUpEmailAt',
  ];

  const lines = [header.join(',')];
  const countryCounts = new Map<string, number>();

  for (const row of rows) {
    const lastPosted = row.lastPostedAt ? new Date(row.lastPostedAt) : null;
    const daysSince =
      lastPosted && !Number.isNaN(lastPosted.getTime())
        ? Math.floor((now.getTime() - lastPosted.getTime()) / (1000 * 60 * 60 * 24))
        : '';

    const countries = [...(row.countries || [])].filter(Boolean).sort().join(',');
    for (const c of row.countries || []) {
      if (!c) continue;
      countryCounts.set(c, (countryCounts.get(c) || 0) + 1);
    }

    lines.push(
      [
        csvEscape(row.email),
        csvEscape(row.recruiterName),
        csvEscape(row.companyName),
        csvEscape(row.companyId ? String(row.companyId) : ''),
        csvEscape(countries),
        csvEscape(row.totalJobs),
        csvEscape(toIsoDate(row.lastPostedAt)),
        csvEscape(daysSince),
        csvEscape(toIsoDate(row.lastRecruiterFollowUpEmailAt)),
      ].join(',')
    );
  }

  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');

  console.log(`\nTotal inactive SH recruiters: ${rows.length}`);
  console.log('Count by SH country (recruiters who posted there):');
  const sortedCountries = [...countryCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [code, count] of sortedCountries) {
    console.log(`  ${code}: ${count}`);
  }
  console.log(`\nWrote: ${outPath}`);
}

main()
  .then(async () => {
    await mongoose.disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Error:', err);
    try {
      await mongoose.disconnect();
    } catch {
      // ignore
    }
    process.exit(1);
  });
