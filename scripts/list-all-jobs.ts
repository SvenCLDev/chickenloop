
import './loadEnvLocal';
import { requireAuditMongoUri } from './lib/mongoEnv';
import mongoose from 'mongoose';


async function listAllJobs() {
    const uri = requireAuditMongoUri();

    console.log('🔌 Connecting to MongoDB...');

    try {
        await mongoose.connect(uri, {
            serverSelectionTimeoutMS: 5000,
        });
        console.log(`✅ Connected successfully`);

        const db = mongoose.connection.db;
        if (!db) throw new Error('Database handle missing');

        const jobsCount = await db.collection('jobs').countDocuments();
        console.log(`\n📊 Total Jobs Found: ${jobsCount}`);

        // Fetch 5 jobs
        const jobs = await db.collection('jobs').find({}).limit(5).toArray();

        console.log('\n📋 LIST OF ALL JOBS:');
        console.log('================================================');

        jobs.forEach((job, index) => {
            console.log(`\n[Job #${index + 1}]`);
            console.log(`ID: ${job._id}`);
            console.log(`Title: ${job.title}`);
            console.log(`Company: ${job.company}`);
            console.log(`Location: ${job.location}`);
            console.log(`Pictures: ${JSON.stringify(job.pictures || [])}`);
            console.log(`Created: ${job.createdAt}`);
        });
        console.log('\n================================================');

        await mongoose.disconnect();
        console.log('\n👋 Disconnected.');
    } catch (error) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        console.error('❌ Error:', (error as any).message);
    }
}

listAllJobs();
