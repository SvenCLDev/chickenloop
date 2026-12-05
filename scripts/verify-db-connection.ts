
import './loadEnvLocal';
import { requireAuditMongoUri, requireDevMongoUri, redactMongoUri } from './lib/mongoEnv';
import mongoose from 'mongoose';


async function verifyConnection() {
    // --audit: read-only production check via MONGODB_AUDIT_URI; default: development MONGODB_URI.
    const uri = process.argv.includes('--audit')
        ? requireAuditMongoUri()
        : requireDevMongoUri();

    console.log('🔌 Connecting to MongoDB...');
    console.log(`   URI: ${redactMongoUri(uri)}`); // Hide password

    try {
        const start = Date.now();
        await mongoose.connect(uri, {
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 45000,
        });
        const connectionTime = Date.now() - start;
        console.log(`✅ Connected successfully in ${connectionTime}ms`);

        // Verify Jobs Collection
        console.log('\n📊 Checking "jobs" collection...');
        const db = mongoose.connection.db;
        if (!db) throw new Error('Database handle missing');

        const collections = await db.listCollections().toArray();
        console.log('   Collections found:', collections.map(c => c.name).join(', '));

        const jobsCount = await db.collection('jobs').countDocuments();
        console.log(`   Total Jobs: ${jobsCount}`);

        if (jobsCount > 0) {
            const firstJob = await db.collection('jobs').findOne({});
            console.log('   Sample Job:', JSON.stringify(firstJob, null, 2));
        } else {
            console.log('⚠️ The "jobs" collection is empty.');
        }

        await mongoose.disconnect();
        console.log('\n👋 Disconnected.');
    } catch (error) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        console.error('❌ Connection failed:', (error as any).message);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((error as any).cause) console.error('   Cause:', (error as any).cause);
    }
}

verifyConnection();
