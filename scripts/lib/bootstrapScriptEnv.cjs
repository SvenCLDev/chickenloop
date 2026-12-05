/**
 * Bootstrap for CommonJS scripts: load .env.local (shell wins), then export mongoEnv.
 */
require('tsx/cjs/api').register();
require('../loadEnvLocal.ts');
module.exports = require('./mongoEnv.ts');
