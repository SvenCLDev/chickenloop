/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Connect using MONGODB_AUDIT_URI and report basic collection counts.
 * Read-only audit: requires MONGODB_AUDIT_URI (production, chickenloop db).
 * Never falls back to MONGODB_URI.
 * Does not embed connection strings.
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

const schemas = {
  User: new mongoose.Schema(
    { email: String, password: String, role: String, name: String },
    { timestamps: true },
  ),
  Job: new mongoose.Schema(
    {
      title: String,
      description: String,
      company: String,
      location: String,
      salary: String,
      type: String,
      recruiter: mongoose.Schema.Types.ObjectId,
    },
    { timestamps: true },
  ),
  Company: new mongoose.Schema(
    {
      name: String,
      description: String,
      address: Object,
      coordinates: Object,
      website: String,
      owner: mongoose.Schema.Types.ObjectId,
    },
    { timestamps: true },
  ),
};

async function main() {
  try {
    console.log('Checking database via MONGODB_AUDIT_URI...');
    console.log('URI (redacted):', redactMongoUri(MONGODB_URI));
    console.log('='.repeat(80));

    await mongoose.connect(MONGODB_URI);
    const User = mongoose.models.User || mongoose.model('User', schemas.User);
    const Job = mongoose.models.Job || mongoose.model('Job', schemas.Job);
    const Company =
      mongoose.models.Company || mongoose.model('Company', schemas.Company);

    const [users, jobs, companies] = await Promise.all([
      User.countDocuments(),
      Job.countDocuments(),
      Company.countDocuments(),
    ]);

    console.log(`Users: ${users}`);
    console.log(`Jobs: ${jobs}`);
    console.log(`Companies: ${companies}`);
    console.log('='.repeat(80));

    await mongoose.disconnect();
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

main();
