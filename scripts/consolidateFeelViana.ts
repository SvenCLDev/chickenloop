/**
 * One-off: consolidate FeelViana duplicate companies/recruiters into
 * watercenter@feelviana.com + FeelViana Sports Center.
 *
 * Usage (from chickenloop directory):
 *   npx tsx scripts/consolidateFeelViana.ts          # dry-run (default)
 *   npx tsx scripts/consolidateFeelViana.ts --apply   # mutate production DB
 *
 * Requires MONGODB_URI in .env.local or environment.
 */

import 'dotenv/config';
import './loadEnvLocal';
import { requireDevMongoUri } from './lib/mongoEnv';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import connectDB from '../lib/db';

const SURVIVOR_USER_ID = '6988fe484c2d72fbd3ff2b09';
const SURVIVOR_EMAIL = 'watercenter@feelviana.com';
const SURVIVOR_COMPANY_ID = '6988fdf54c2d72fbd3ff2532';
const SURVIVOR_COMPANY_NAME = 'FeelViana Sports Center';

const DROP_USERS: { id: string; email: string }[] = [
  { id: '6988fe554c2d72fbd3ff2b61', email: 'jose.carvalho@feelviana.com' },
  { id: '6988fe634c2d72fbd3ff2bc0', email: 'sports.center@hotelfeelviana.com' },
  { id: '6988fe584c2d72fbd3ff2b79', email: 'zeouteiro@hotmail.com' },
];

const DROP_COMPANY_IDS = [
  '6988fdf94c2d72fbd3ff258c', // Sports Center
  '6988fdff4c2d72fbd3ff25ef', // Feelviana Sportscenter
];

type CompanyDoc = {
  _id: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  pictures?: string[];
  logo?: string | null;
  website?: string;
  email?: string;
  address?: Record<string, string | undefined>;
  coordinates?: { latitude: number; longitude: number };
  offeredActivities?: string[];
  offeredServices?: string[];
  ownerRecruiter?: mongoose.Types.ObjectId;
};

type UserDoc = {
  _id: mongoose.Types.ObjectId;
  email: string;
  name?: string;
  role?: string;
  companyId?: mongoose.Types.ObjectId | null;
  mustResetPassword?: boolean;
};

function oid(id: string): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(id);
}

function isEmptyString(v: unknown): boolean {
  return v == null || (typeof v === 'string' && v.trim() === '');
}

function isEmptyAddress(addr: CompanyDoc['address']): boolean {
  if (!addr || typeof addr !== 'object') return true;
  return Object.values(addr).every((v) => isEmptyString(v));
}

function mergeDescriptions(companies: CompanyDoc[]): string | undefined {
  const parts = companies
    .map((c) => (c.description || '').trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const unique = [...new Set(parts)].sort((a, b) => b.length - a.length);
  return unique.join('\n\n');
}

function mergePictures(companies: CompanyDoc[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of companies) {
    for (const url of c.pictures || []) {
      if (typeof url === 'string' && url.trim() && !seen.has(url)) {
        seen.add(url);
        out.push(url);
      }
    }
  }
  return out;
}

function mergeLogo(companies: CompanyDoc[]): string | null | undefined {
  for (const c of companies) {
    if (typeof c.logo === 'string' && c.logo.trim()) return c.logo;
  }
  return companies[0]?.logo ?? null;
}

function fillEmptyArray(survivor: string[] | undefined, sources: (string[] | undefined)[]): string[] {
  if (survivor && survivor.length > 0) return survivor;
  for (const src of sources) {
    if (src && src.length > 0) return [...src];
  }
  return survivor || [];
}

function buildMergedProfile(survivor: CompanyDoc, duplicates: CompanyDoc[]): Record<string, unknown> {
  const ordered = [survivor, ...duplicates];
  const patch: Record<string, unknown> = {
    name: SURVIVOR_COMPANY_NAME,
    email: SURVIVOR_EMAIL,
    ownerRecruiter: oid(SURVIVOR_USER_ID),
    description: mergeDescriptions(ordered) ?? survivor.description ?? '',
    pictures: mergePictures(ordered),
    logo: mergeLogo(ordered) ?? null,
  };

  if (isEmptyString(survivor.website)) {
    const fromDup = duplicates.find((c) => !isEmptyString(c.website));
    if (fromDup?.website) patch.website = fromDup.website;
  }

  if (isEmptyAddress(survivor.address)) {
    const fromDup = duplicates.find((c) => !isEmptyAddress(c.address));
    if (fromDup?.address) patch.address = fromDup.address;
  }

  if (!survivor.coordinates) {
    const fromDup = duplicates.find((c) => c.coordinates?.latitude != null);
    if (fromDup?.coordinates) patch.coordinates = fromDup.coordinates;
  }

  patch.offeredActivities = fillEmptyArray(
    survivor.offeredActivities,
    duplicates.map((c) => c.offeredActivities)
  );
  patch.offeredServices = fillEmptyArray(
    survivor.offeredServices,
    duplicates.map((c) => c.offeredServices)
  );

  return patch;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const mode = apply ? 'APPLY' : 'DRY-RUN';

  console.log(`\n[consolidateFeelViana] mode=${mode}\n`);

  requireDevMongoUri(); // fail closed unless MONGODB_URI targets chickenloop_dev
  await connectDB();
  const db = mongoose.connection.db;
  if (!db) throw new Error('No MongoDB database handle');

  const users = db.collection<UserDoc>('users');
  const companies = db.collection<CompanyDoc>('companies');
  const jobs = db.collection('jobs');
  const applications = db.collection('applications');
  const emailpreferences = db.collection('emailpreferences');
  const savedsearches = db.collection('savedsearches');
  const talentSearchAnalytics = db.collection('talentSearchAnalytics');

  const survivorUserId = oid(SURVIVOR_USER_ID);
  const survivorCompanyId = oid(SURVIVOR_COMPANY_ID);
  const dropUserIds = DROP_USERS.map((u) => oid(u.id));
  const dropCompanyIds = DROP_COMPANY_IDS.map(oid);

  // --- 1. Assert ---
  const survivorUser = await users.findOne({ _id: survivorUserId });
  if (!survivorUser || survivorUser.email.toLowerCase() !== SURVIVOR_EMAIL) {
    throw new Error(
      `Survivor user mismatch: expected ${SURVIVOR_EMAIL} / ${SURVIVOR_USER_ID}, got ${JSON.stringify(survivorUser && { id: String(survivorUser._id), email: survivorUser.email })}`
    );
  }

  for (const drop of DROP_USERS) {
    const u = await users.findOne({ _id: oid(drop.id) });
    if (!u || u.email.toLowerCase() !== drop.email.toLowerCase()) {
      throw new Error(
        `Drop user mismatch: expected ${drop.email} / ${drop.id}, got ${JSON.stringify(u && { id: String(u._id), email: u.email })}`
      );
    }
  }

  const survivorCompany = await companies.findOne({ _id: survivorCompanyId });
  if (!survivorCompany) {
    throw new Error(`Survivor company not found: ${SURVIVOR_COMPANY_ID}`);
  }

  const duplicateCompanies: CompanyDoc[] = [];
  for (const id of dropCompanyIds) {
    const c = await companies.findOne({ _id: id });
    if (!c) throw new Error(`Duplicate company not found: ${String(id)}`);
    duplicateCompanies.push(c);
  }

  console.log('Inventory OK');
  console.log(`  Survivor user: ${survivorUser.email} (${String(survivorUser._id)})`);
  console.log(`  Survivor company: ${survivorCompany.name} (${String(survivorCompany._id)})`);
  console.log(
    `  Drop users: ${DROP_USERS.map((u) => u.email).join(', ')}`
  );
  console.log(
    `  Drop companies: ${duplicateCompanies.map((c) => `${c.name} (${String(c._id)})`).join(', ')}`
  );

  const jobsOnDupCompanies = await jobs.countDocuments({
    companyId: { $in: dropCompanyIds },
  });
  const jobsOnDupRecruiters = await jobs.countDocuments({
    recruiter: { $in: dropUserIds },
  });
  const appsOnDupRecruiters = await applications.countDocuments({
    recruiterId: { $in: dropUserIds },
  });

  console.log(`\nJobs on duplicate companies: ${jobsOnDupCompanies}`);
  console.log(`Jobs on duplicate recruiters: ${jobsOnDupRecruiters}`);
  console.log(`Applications on duplicate recruiters: ${appsOnDupRecruiters}`);

  // Application unique-index conflict check (jobId: null pairs)
  if (appsOnDupRecruiters > 0) {
    const dupNullJobApps = await applications
      .find({
        recruiterId: { $in: dropUserIds },
        jobId: null,
      })
      .project({ candidateId: 1, recruiterId: 1 })
      .toArray();

    for (const app of dupNullJobApps) {
      const conflict = await applications.findOne({
        recruiterId: survivorUserId,
        candidateId: app.candidateId,
        jobId: null,
      });
      if (conflict) {
        throw new Error(
          `Cannot remapped Application ${String(app._id)}: survivor already has jobId:null app for candidate ${String(app.candidateId)}`
        );
      }
    }
  }

  // --- 2. Merge profile ---
  const profilePatch = buildMergedProfile(survivorCompany, duplicateCompanies);
  console.log('\nProfile merge patch:');
  console.log(
    JSON.stringify(
      {
        name: profilePatch.name,
        email: profilePatch.email,
        ownerRecruiter: String(profilePatch.ownerRecruiter),
        descriptionLen: String(profilePatch.description || '').length,
        picturesCount: Array.isArray(profilePatch.pictures)
          ? profilePatch.pictures.length
          : 0,
        logo: profilePatch.logo ?? null,
        website: profilePatch.website,
        hasAddress: !!profilePatch.address,
        hasCoordinates: !!profilePatch.coordinates,
        offeredActivities: profilePatch.offeredActivities,
        offeredServices: profilePatch.offeredServices,
      },
      null,
      2
    )
  );

  // --- 3–7 apply or preview ---
  let oneTimePassword: string | null = null;

  if (apply) {
    const companyUpdate = await companies.updateOne(
      { _id: survivorCompanyId },
      { $set: { ...profilePatch, updatedAt: new Date() } }
    );
    console.log(`\nUpdated survivor company: matched=${companyUpdate.matchedCount} modified=${companyUpdate.modifiedCount}`);

    const jobsByCompany = await jobs.updateMany(
      { companyId: { $in: dropCompanyIds } },
      { $set: { companyId: survivorCompanyId, updatedAt: new Date() } }
    );
    console.log(`Reassigned jobs by companyId: ${jobsByCompany.modifiedCount}`);

    const jobsByRecruiter = await jobs.updateMany(
      { recruiter: { $in: dropUserIds } },
      {
        $set: {
          recruiter: survivorUserId,
          companyId: survivorCompanyId,
          updatedAt: new Date(),
        },
      }
    );
    console.log(`Reassigned jobs by recruiter: ${jobsByRecruiter.modifiedCount}`);

    const appsRemap = await applications.updateMany(
      { recruiterId: { $in: dropUserIds } },
      { $set: { recruiterId: survivorUserId, updatedAt: new Date() } }
    );
    console.log(`Remapped applications: ${appsRemap.modifiedCount}`);

    oneTimePassword = crypto.randomUUID();
    const hashedPassword = await bcrypt.hash(oneTimePassword, 10);

    const userUpdate = await users.updateOne(
      { _id: survivorUserId },
      {
        $set: {
          companyId: survivorCompanyId,
          password: hashedPassword,
          mustResetPassword: true,
          passwordMigrated: true,
          updatedAt: new Date(),
        },
      }
    );
    console.log(`Updated survivor user: matched=${userUpdate.matchedCount} modified=${userUpdate.modifiedCount}`);

    // Clean related docs for drop users, then delete users
    for (const uid of dropUserIds) {
      await emailpreferences.deleteMany({ userId: uid });
      await savedsearches.deleteMany({ userId: uid });
      await talentSearchAnalytics.deleteMany({ recruiterId: uid });
    }

    const userDelete = await users.deleteMany({ _id: { $in: dropUserIds } });
    console.log(`Deleted duplicate users: ${userDelete.deletedCount}`);

    const remainingJobsOnDup = await jobs.countDocuments({
      companyId: { $in: dropCompanyIds },
    });
    if (remainingJobsOnDup > 0) {
      throw new Error(
        `Abort company delete: ${remainingJobsOnDup} jobs still point at duplicate company IDs`
      );
    }

    const companyDelete = await companies.deleteMany({
      _id: { $in: dropCompanyIds },
    });
    console.log(`Deleted duplicate companies: ${companyDelete.deletedCount}`);
  } else {
    console.log('\n[DRY-RUN] Would:');
    console.log(`  - Merge profile onto company ${SURVIVOR_COMPANY_ID}`);
    console.log(`  - Reassign ${jobsOnDupCompanies} jobs by companyId`);
    console.log(`  - Reassign ${jobsOnDupRecruiters} jobs by recruiter → watercenter`);
    console.log(`  - Remap ${appsOnDupRecruiters} applications → watercenter`);
    console.log(`  - Set survivor owner/name/email + mustResetPassword`);
    console.log(`  - Delete users: ${DROP_USERS.map((u) => u.email).join(', ')}`);
    console.log(`  - Delete companies: ${DROP_COMPANY_IDS.join(', ')}`);
  }

  // --- 8. Verify ---
  console.log('\n--- Verify ---');
  const remainingDropUsers = await users
    .find({ _id: { $in: dropUserIds } })
    .project({ email: 1 })
    .toArray();
  const remainingDropCompanies = await companies
    .find({ _id: { $in: dropCompanyIds } })
    .project({ name: 1 })
    .toArray();
  const finalCompany = await companies.findOne({ _id: survivorCompanyId });
  const finalUser = await users.findOne({ _id: survivorUserId });
  const jobsLeftOnDup = await jobs.countDocuments({
    companyId: { $in: dropCompanyIds },
  });
  const jobsOnSurvivor = await jobs.countDocuments({
    companyId: survivorCompanyId,
  });

  console.log(
    `Drop users remaining: ${remainingDropUsers.length} ${remainingDropUsers.map((u) => u.email).join(', ')}`
  );
  console.log(
    `Drop companies remaining: ${remainingDropCompanies.length} ${remainingDropCompanies.map((c) => c.name).join(', ')}`
  );
  console.log(
    `Survivor company: ${finalCompany?.name} owner=${finalCompany?.ownerRecruiter ? String(finalCompany.ownerRecruiter) : 'n/a'} email=${finalCompany?.email ?? 'n/a'}`
  );
  console.log(
    `Survivor user: ${finalUser?.email} companyId=${finalUser?.companyId ? String(finalUser.companyId) : 'n/a'} mustResetPassword=${finalUser?.mustResetPassword}`
  );
  console.log(`Jobs still on duplicate companies: ${jobsLeftOnDup}`);
  console.log(`Jobs on survivor company: ${jobsOnSurvivor}`);
  console.log(
    `Survivor profile: descriptionLen=${(finalCompany?.description || '').length} pictures=${(finalCompany?.pictures || []).length} logo=${finalCompany?.logo ?? null}`
  );

  if (apply) {
    if (remainingDropUsers.length > 0 || remainingDropCompanies.length > 0 || jobsLeftOnDup > 0) {
      throw new Error('Verification failed after apply');
    }
    if (
      !finalUser?.mustResetPassword ||
      String(finalUser.companyId) !== SURVIVOR_COMPANY_ID ||
      String(finalCompany?.ownerRecruiter) !== SURVIVOR_USER_ID ||
      finalCompany?.name !== SURVIVOR_COMPANY_NAME
    ) {
      throw new Error('Survivor ownership / password flag verification failed');
    }
    console.log('\n[consolidateFeelViana] APPLY completed successfully.');
    console.log(`  Email: ${SURVIVOR_EMAIL}`);
    console.log(`  New password (one-time, share securely): ${oneTimePassword}`);
    console.log('  User must reset password on next login.');
  } else {
    console.log('\n[consolidateFeelViana] DRY-RUN complete. Re-run with --apply to mutate.');
  }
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
