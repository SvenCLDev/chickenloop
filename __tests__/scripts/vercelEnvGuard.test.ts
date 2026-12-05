/**
 * @jest-environment node
 */

import {
  DEV_DB_NAME,
  PROD_DB_NAME,
  PROD_MONGO_HOST,
} from '../../scripts/lib/mongoEnv';
import {
  VERCEL_OVERWRITE_CONFIRM_ENV,
  VERCEL_OVERWRITE_CONFIRM_VALUE,
  VERCEL_PRODUCTION_CONFIRM_ENV,
  VERCEL_PRODUCTION_CONFIRM_VALUE,
  VERCEL_PRODUCTION_MONGO_FLAG,
  assertMongoUriAllowedForVercelTarget,
  assertProductionMongoSyncAuthorised,
  assertVercelOverwriteConfirmed,
  parseVercelTargetEnv,
} from '../../scripts/lib/vercelEnvGuard';

const PROD_URI = `mongodb+srv://prod:secret@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
const DEV_URI = `mongodb+srv://dev:secret@cluster-dev.example.net/${DEV_DB_NAME}`;

describe('vercelEnvGuard', () => {
  describe('parseVercelTargetEnv', () => {
    it('requires explicit preview/development/production selection', () => {
      expect(() => parseVercelTargetEnv(undefined)).toThrow(/explicit --target/);
      expect(() => parseVercelTargetEnv('')).toThrow(/explicit --target/);
      expect(parseVercelTargetEnv('preview')).toBe('preview');
      expect(parseVercelTargetEnv('development')).toBe('development');
      expect(parseVercelTargetEnv('production')).toBe('production');
    });
  });

  describe('production synchronisation refusal', () => {
    it('refuses production without flag and confirmation', () => {
      expect(() =>
        assertProductionMongoSyncAuthorised({ argv: ['node'], env: {} }),
      ).toThrow(/Refusing Vercel Production/);
    });

    it('refuses production with flag but missing confirmation env', () => {
      expect(() =>
        assertProductionMongoSyncAuthorised({
          argv: ['node', VERCEL_PRODUCTION_MONGO_FLAG],
          env: {},
        }),
      ).toThrow(new RegExp(VERCEL_PRODUCTION_CONFIRM_ENV));
    });

    it('allows production when flag and confirmation are present', () => {
      expect(() =>
        assertProductionMongoSyncAuthorised({
          argv: ['node', VERCEL_PRODUCTION_MONGO_FLAG],
          env: { [VERCEL_PRODUCTION_CONFIRM_ENV]: VERCEL_PRODUCTION_CONFIRM_VALUE },
        }),
      ).not.toThrow();
    });
  });

  describe('URI rules per target', () => {
    it('rejects chickenloop_dev for Production', () => {
      expect(() => assertMongoUriAllowedForVercelTarget(DEV_URI, 'production')).toThrow(
        new RegExp(DEV_DB_NAME),
      );
    });

    it('accepts production URI for Production', () => {
      expect(() => assertMongoUriAllowedForVercelTarget(PROD_URI, 'production')).not.toThrow();
    });

    it('allows chickenloop_dev for preview and development', () => {
      expect(() => assertMongoUriAllowedForVercelTarget(DEV_URI, 'preview')).not.toThrow();
      expect(() => assertMongoUriAllowedForVercelTarget(DEV_URI, 'development')).not.toThrow();
    });

    it('rejects production DB URI for preview/development selection', () => {
      expect(() => assertMongoUriAllowedForVercelTarget(PROD_URI, 'preview')).toThrow(
        /production database URI/,
      );
      expect(() => assertMongoUriAllowedForVercelTarget(PROD_URI, 'development')).toThrow(
        /production database URI/,
      );
    });

    it('does not leak secrets in errors', () => {
      try {
        assertMongoUriAllowedForVercelTarget(DEV_URI, 'production');
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        expect(message).not.toContain('secret');
        expect(message).not.toContain('mongodb+srv://dev:');
      }
    });
  });

  describe('overwrite confirmation', () => {
    it('allows first-time create without confirmation', () => {
      expect(() =>
        assertVercelOverwriteConfirmed({ variableExists: false }),
      ).not.toThrow();
    });

    it('requires confirmation before overwriting an existing Vercel variable', () => {
      expect(() =>
        assertVercelOverwriteConfirmed({ variableExists: true }),
      ).toThrow(new RegExp(VERCEL_OVERWRITE_CONFIRM_ENV));

      expect(() =>
        assertVercelOverwriteConfirmed({
          variableExists: true,
          confirmValue: VERCEL_OVERWRITE_CONFIRM_VALUE,
        }),
      ).not.toThrow();
    });
  });
});
