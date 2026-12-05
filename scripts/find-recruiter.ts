/**
 * Find an existing recruiter in the development database.
 * Does not create accounts or use hardcoded passwords.
 *
 * Usage: npx tsx scripts/find-recruiter.ts
 */

import './loadEnvLocal';
import { requireDevMongoUri } from './lib/mongoEnv';
import mongoose from 'mongoose';

async function findRecruiter(): Promise<void> {
  const uri = requireDevMongoUri();

  try {
    await mongoose.connect(uri);
    console.log('Connected to MongoDB (development)');

    if (!mongoose.connection.db) {
      throw new Error('Database connection failed');
    }
    const User = mongoose.connection.db.collection('users');

    const recruiter = (await User.findOne({ role: 'recruiter' })) as {
      email?: string;
      _id: mongoose.Types.ObjectId;
    } | null;

    if (!recruiter?.email) {
      console.error('No recruiter found.');
      console.error('Create one with: npx tsx scripts/create-admin-user.js');
      console.error('Or seed via your normal development user flow.');
      await mongoose.disconnect();
      process.exit(1);
    }

    console.log(`FOUND_RECRUITER_EMAIL=${recruiter.email}`);

    const Company = mongoose.connection.db.collection('companies');
    const company = await Company.findOne({ ownerRecruiter: recruiter._id });
    console.log(company ? 'HAS_COMPANY=true' : 'HAS_COMPANY=false');

    await mongoose.disconnect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error:', message);
    await mongoose.disconnect().catch(() => undefined);
    process.exit(1);
  }
}

findRecruiter();
