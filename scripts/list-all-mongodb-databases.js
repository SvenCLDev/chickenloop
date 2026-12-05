/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * List non-system databases on the cluster referenced by MONGODB_AUDIT_URI.
 * Read-only audit: requires MONGODB_AUDIT_URI (production, chickenloop db).
 * Never falls back to MONGODB_URI.
 */
const mongoose = require('mongoose');
const { requireAuditMongoUri, redactMongoUri } = require('./lib/bootstrapScriptEnv.cjs');

let MONGODB_URI;
try {
  MONGODB_URI = requireAuditMongoUri();
} catch (error) {
  console.error('Error:', error.message);
  process.exit(1);
}

async function listAllDatabases() {
  try {
    console.log('Connecting to MongoDB cluster from MONGODB_AUDIT_URI...\n');

    const conn = await mongoose.createConnection(MONGODB_URI).asPromise();
    const admin = conn.db.admin();
    const { databases } = await admin.listDatabases();

    console.log('Found databases on this cluster:\n');
    console.log('='.repeat(80));

    for (const dbInfo of databases) {
      const dbName = dbInfo.name;
      if (['admin', 'local', 'config'].includes(dbName)) continue;
      console.log(`\nDatabase: ${dbName}`);
      console.log(`   Size: ${(dbInfo.sizeOnDisk / 1024 / 1024).toFixed(2)} MB`);
    }

    console.log('\n' + '='.repeat(80));
    await conn.close();
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

listAllDatabases();
