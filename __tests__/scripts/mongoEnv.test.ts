/**
 * Unit tests for scripts/lib/mongoEnv.ts — no MongoDB connections.
 * @jest-environment node
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CI_BACKUP_WORKFLOW_NAME,
  DEV_ALLOWED_HOST_ENV,
  DEV_DB_NAME,
  LEGACY_MONGO_HOST,
  PROD_DB_NAME,
  PROD_MONGO_HOST,
  PROD_WRITE_CONFIRM_ENV,
  PROD_WRITE_CONFIRM_VALUE,
  PROD_WRITE_FLAG,
  isGitHubActionsDailyBackupEnvironment,
  parseMongoUri,
  redactMongoUri,
  requireAuditMongoUri,
  requireBackupMongoUri,
  requireDevMongoUri,
  requireExplicitProdWriteUri,
  requireMigrationMongoUri,
  sanitizeErrorMessage,
} from '../../scripts/lib/mongoEnv';

const APPROVED_DEV_HOST = 'chickenloop-dev.example.test';
const DEV_URI = `mongodb+srv://devuser:devpass@${APPROVED_DEV_HOST}/${DEV_DB_NAME}`;
const LOCAL_DEV_URI = `mongodb://localhost:27017/${DEV_DB_NAME}`;
const LOCAL_127_DEV_URI = `mongodb://127.0.0.1:27017/${DEV_DB_NAME}`;
const SHARED_CLUSTER_DEV_URI = `mongodb+srv://devuser:devpass@${PROD_MONGO_HOST}/${DEV_DB_NAME}`;
const AUDIT_URI = `mongodb+srv://audituser:auditpass@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
const PROD_WRITE_URI = `mongodb+srv://produser:prodpass@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
const PROD_DB_ON_DEV_HOST = `mongodb+srv://u:p@${APPROVED_DEV_HOST}/${PROD_DB_NAME}`;
const PROD_DB_ON_SHARED_HOST = `mongodb+srv://u:p@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
const DEV_DB_ON_LEGACY_HOST = `mongodb+srv://u:p@${LEGACY_MONGO_HOST}/${DEV_DB_NAME}`;
const DEV_DB_ON_UNKNOWN_HOST = `mongodb+srv://u:p@unknown-cluster.example.net/${DEV_DB_NAME}`;

function clearMongoEnv(): void {
  delete process.env.MONGODB_URI;
  delete process.env.MONGODB_AUDIT_URI;
  delete process.env.MONGODB_PRODUCTION_WRITE_URI;
  delete process.env[PROD_WRITE_CONFIRM_ENV];
  delete process.env[DEV_ALLOWED_HOST_ENV];
  delete process.env.GITHUB_ACTIONS;
  delete process.env.CI;
  delete process.env.GITHUB_WORKFLOW;
  delete process.env.GITHUB_RUN_ID;
  delete process.env.GITHUB_REPOSITORY;
  delete process.env.RUNNER_TEMP;
  delete process.env.GITHUB_WORKSPACE;
}

describe('mongoEnv helper', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clearMongoEnv();
    process.env[DEV_ALLOWED_HOST_ENV] = APPROVED_DEV_HOST;
  });

  afterAll(() => {
    process.env = { ...originalEnv };
  });

  describe('redactMongoUri / sanitizeErrorMessage', () => {
    it('redacts userinfo from URIs', () => {
      expect(redactMongoUri(DEV_URI)).not.toContain('devpass');
      expect(redactMongoUri(DEV_URI)).toContain('***:***@');
    });

    it('sanitizes connection strings out of error text (backup redaction)', () => {
      const msg = sanitizeErrorMessage(
        `Failed: error connecting to ${AUDIT_URI}`,
      );
      expect(msg).not.toContain('auditpass');
      expect(msg).not.toMatch(/mongodb\+srv:\/\/audituser/);
      expect(msg).toContain('[redacted-mongodb-uri]');
    });
  });

  describe('parseMongoUri', () => {
    it('extracts host and database name', () => {
      expect(parseMongoUri(DEV_URI)).toEqual({
        host: APPROVED_DEV_HOST,
        dbName: DEV_DB_NAME,
      });
    });

    it('fails without exposing credentials on invalid URI', () => {
      expect(() => parseMongoUri('not-a-uri')).toThrow(/mongodb:\/\//);
      try {
        parseMongoUri(`mongodb+srv://user:s3cret@host/`);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        expect(message).not.toContain('s3cret');
      }
    });
  });

  describe('requireDevMongoUri', () => {
    it('fails when MONGODB_URI is missing', () => {
      expect(() => requireDevMongoUri()).toThrow(/MONGODB_URI is not set/);
    });

    it('rejects a malformed URI without exposing credentials', () => {
      process.env.MONGODB_URI = 'not-a-uri';
      expect(() => requireDevMongoUri()).toThrow(/mongodb:\/\//);
    });

    it('accepts chickenloop_dev on localhost', () => {
      delete process.env[DEV_ALLOWED_HOST_ENV];
      process.env.MONGODB_URI = LOCAL_DEV_URI;
      expect(requireDevMongoUri()).toBe(LOCAL_DEV_URI);
    });

    it('accepts chickenloop_dev on 127.0.0.1', () => {
      delete process.env[DEV_ALLOWED_HOST_ENV];
      process.env.MONGODB_URI = LOCAL_127_DEV_URI;
      expect(requireDevMongoUri()).toBe(LOCAL_127_DEV_URI);
    });

    it('accepts chickenloop_dev on an explicitly allowed non-shared host', () => {
      process.env.MONGODB_URI = DEV_URI;
      expect(requireDevMongoUri()).toBe(DEV_URI);
    });

    it('accepts chickenloop_dev on the shared Atlas hostname when explicitly allowlisted', () => {
      process.env[DEV_ALLOWED_HOST_ENV] = PROD_MONGO_HOST;
      process.env.MONGODB_URI = SHARED_CLUSTER_DEV_URI;
      expect(requireDevMongoUri()).toBe(SHARED_CLUSTER_DEV_URI);
    });

    it('rejects shared Atlas hostname + chickenloop_dev when allowlist is missing', () => {
      delete process.env[DEV_ALLOWED_HOST_ENV];
      process.env.MONGODB_URI = SHARED_CLUSTER_DEV_URI;
      expect(() => requireDevMongoUri()).toThrow(new RegExp(DEV_ALLOWED_HOST_ENV));
    });

    it('rejects production hostname + database chickenloop even when allowlisted', () => {
      process.env[DEV_ALLOWED_HOST_ENV] = PROD_MONGO_HOST;
      process.env.MONGODB_URI = PROD_DB_ON_SHARED_HOST;
      expect(() => requireDevMongoUri()).toThrow(/chickenloop_dev/);
    });

    it('rejects allowlisted non-shared host + database chickenloop', () => {
      process.env.MONGODB_URI = PROD_DB_ON_DEV_HOST;
      expect(() => requireDevMongoUri()).toThrow(/chickenloop_dev/);
      try {
        requireDevMongoUri();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        expect(message).not.toContain('://u:p@');
      }
    });

    it('rejects development URI on the old legacy cluster', () => {
      process.env.MONGODB_URI = DEV_DB_ON_LEGACY_HOST;
      expect(() => requireDevMongoUri()).toThrow(/legacy/i);
    });

    it('rejects legacy hostname even if listed in MONGODB_DEV_ALLOWED_HOST', () => {
      process.env[DEV_ALLOWED_HOST_ENV] = LEGACY_MONGO_HOST;
      process.env.MONGODB_URI = DEV_DB_ON_LEGACY_HOST;
      expect(() => requireDevMongoUri()).toThrow(/legacy/i);
    });

    it('rejects development URI on an unapproved hostname', () => {
      process.env.MONGODB_URI = DEV_DB_ON_UNKNOWN_HOST;
      expect(() => requireDevMongoUri()).toThrow(/approved development host/);
    });

    it('does not fall back to MONGODB_AUDIT_URI', () => {
      delete process.env[DEV_ALLOWED_HOST_ENV];
      process.env.MONGODB_AUDIT_URI = AUDIT_URI;
      expect(() => requireDevMongoUri()).toThrow(/MONGODB_URI is not set/);
    });
  });

  describe('requireAuditMongoUri', () => {
    it('fails when MONGODB_AUDIT_URI is missing', () => {
      process.env.MONGODB_URI = DEV_URI;
      expect(() => requireAuditMongoUri()).toThrow(/MONGODB_AUDIT_URI is not set/);
      expect(() => requireAuditMongoUri()).toThrow(/never fall back to MONGODB_URI/);
    });

    it('does not fall back to MONGODB_URI when only that is set', () => {
      process.env.MONGODB_URI = AUDIT_URI;
      expect(() => requireAuditMongoUri()).toThrow(/MONGODB_AUDIT_URI is not set/);
    });

    it('accepts production host + chickenloop via audit URI', () => {
      process.env.MONGODB_AUDIT_URI = AUDIT_URI;
      expect(requireAuditMongoUri()).toBe(AUDIT_URI);
    });

    it('rejects wrong host or database without leaking secrets', () => {
      process.env.MONGODB_AUDIT_URI = DEV_URI;
      expect(() => requireAuditMongoUri()).toThrow(/hostname/);
      try {
        requireAuditMongoUri();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        expect(message).not.toContain('devpass');
      }
    });
  });

  describe('requireExplicitProdWriteUri / requireMigrationMongoUri', () => {
    it('cannot run without explicit authorisation', () => {
      process.env.MONGODB_PRODUCTION_WRITE_URI = PROD_WRITE_URI;
      expect(() => requireExplicitProdWriteUri({ argv: ['node', 'script'] })).toThrow(
        new RegExp(PROD_WRITE_FLAG),
      );
    });

    it('requires deliberate confirmation env even with the flag', () => {
      process.env.MONGODB_PRODUCTION_WRITE_URI = PROD_WRITE_URI;
      expect(() =>
        requireExplicitProdWriteUri({
          argv: ['node', 'script', PROD_WRITE_FLAG],
        }),
      ).toThrow(new RegExp(PROD_WRITE_CONFIRM_ENV));
    });

    it('accepts authorised production write URI', () => {
      process.env.MONGODB_PRODUCTION_WRITE_URI = PROD_WRITE_URI;
      process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
      expect(
        requireExplicitProdWriteUri({
          argv: ['node', 'script', PROD_WRITE_FLAG],
        }),
      ).toBe(PROD_WRITE_URI);
    });

    it('never uses the audit URI for writes', () => {
      process.env.MONGODB_AUDIT_URI = AUDIT_URI;
      process.env.MONGODB_PRODUCTION_WRITE_URI = AUDIT_URI;
      process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
      expect(() =>
        requireExplicitProdWriteUri({
          argv: ['node', 'script', PROD_WRITE_FLAG],
        }),
      ).toThrow(/must not be the same as MONGODB_AUDIT_URI/);
    });

    it('migrations default to development URI', () => {
      process.env.MONGODB_URI = DEV_URI;
      expect(requireMigrationMongoUri({ argv: ['node', 'migrate'] })).toBe(DEV_URI);
    });

    it('migrations reject production write without the strong flag', () => {
      process.env.MONGODB_PRODUCTION_WRITE_URI = PROD_WRITE_URI;
      process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
      expect(() =>
        requireMigrationMongoUri({
          argv: ['node', 'migrate', '--production-write'],
        }),
      ).toThrow(new RegExp(PROD_WRITE_FLAG));
    });
  });

  describe('requireBackupMongoUri / CI detection', () => {
    it('uses MONGODB_AUDIT_URI locally and never falls back to MONGODB_URI', () => {
      process.env.MONGODB_URI = AUDIT_URI;
      expect(() => requireBackupMongoUri()).toThrow(/MONGODB_AUDIT_URI is not set/);
      process.env.MONGODB_AUDIT_URI = AUDIT_URI;
      expect(requireBackupMongoUri()).toBe(AUDIT_URI);
    });

    it('rejects spoofed GITHUB_ACTIONS=true locally', () => {
      process.env.GITHUB_ACTIONS = 'true';
      process.env.MONGODB_URI = AUDIT_URI;
      expect(() => requireBackupMongoUri()).toThrow(/GITHUB_ACTIONS=true locally is not sufficient/);
      expect(isGitHubActionsDailyBackupEnvironment()).toBe(false);
    });

    it('allows MONGODB_URI only in a trusted Daily Backup runner environment', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gha-backup-'));
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gha-ws-'));
      try {
        process.env.GITHUB_ACTIONS = 'true';
        process.env.CI = 'true';
        process.env.GITHUB_WORKFLOW = CI_BACKUP_WORKFLOW_NAME;
        process.env.GITHUB_RUN_ID = '12345';
        process.env.GITHUB_REPOSITORY = 'chickenloop3845-commits/chickenloop';
        process.env.RUNNER_TEMP = tmp;
        process.env.GITHUB_WORKSPACE = workspace;
        process.env.MONGODB_URI = AUDIT_URI;

        expect(
          isGitHubActionsDailyBackupEnvironment({
            pathExists: (p) => fs.existsSync(p),
          }),
        ).toBe(true);
        expect(requireBackupMongoUri()).toBe(AUDIT_URI);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });
  });
});
