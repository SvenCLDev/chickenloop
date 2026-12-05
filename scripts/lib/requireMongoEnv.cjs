/**
 * CommonJS bridge so plain `node scripts/*.js` can load the TypeScript helper.
 * Prefer importing `./mongoEnv` directly from TypeScript scripts via `tsx`.
 */
require('tsx/cjs/api').register();
module.exports = require('./mongoEnv.ts');
