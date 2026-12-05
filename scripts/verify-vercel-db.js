/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Verify connectivity and list users using MONGODB_AUDIT_URI.
 * Read-only audit: requires MONGODB_AUDIT_URI (production, chickenloop db).
 * Never falls back to MONGODB_URI.
 * Does not embed connection strings or assume a specific Atlas cluster.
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

function hostFingerprint(uri) {
  try {
    const cleaned = uri.replace(/^mongodb(\+srv)?:\/\//i, '');
    const at = cleaned.indexOf('@');
    const hostPart = at >= 0 ? cleaned.slice(at + 1) : cleaned;
    return hostPart.split('?')[0];
  } catch {
    return '(unparseable)';
  }
}

const UserSchema = new mongoose.Schema(
  {
    email: String,
    password: String,
    role: String,
    name: String,
  },
  { timestamps: true },
);

const User = mongoose.model('User', UserSchema);

async function verifyDatabase() {
  try {
    console.log('Verifying database connection via MONGODB_AUDIT_URI...\n');
    console.log('URI (redacted):', redactMongoUri(MONGODB_URI));
    console.log('Host/DB fingerprint:', hostFingerprint(MONGODB_URI));
    console.log('\n' + '='.repeat(80));

    console.log('\nConnecting to MongoDB...');
    await mongoose.connect(MONGODB_URI);
    console.log('Connected successfully!\n');

    const users = await User.find().select('-password').sort({ createdAt: -1 });
    console.log(`Found ${users.length} user(s) in database:\n`);

    users.forEach((user, index) => {
      console.log(`${index + 1}. ${user.name} (${user.email})`);
      console.log(`   Role: ${user.role}`);
      console.log(`   Created: ${user.createdAt}`);
      console.log('');
    });

    console.log('='.repeat(80));
    console.log('\nVerification summary:');
    console.log(`   - Users found: ${users.length}`);
    console.log(
      '\nTo verify Vercel Production uses the intended production cluster,',
    );
    console.log(
      'compare the Vercel MONGODB_URI host (dashboard) with chickenloop-db.iskyisd.mongodb.net',
    );
    console.log('Do not paste connection strings into the repository.');

    await mongoose.disconnect();
    console.log('\nDisconnected from MongoDB\n');
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

verifyDatabase();
