/**
 * @jest-environment node
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { type Connection, type Model } from 'mongoose';
import type { IPasswordResetRateLimit } from '@/models/PasswordResetRateLimit';

let isolatedMongoose: mongoose.Mongoose | null = null;
let testConn: Connection | null = null;
let rateModel: Model<IPasswordResetRateLimit> | null = null;

function getRateModel(): Model<IPasswordResetRateLimit> {
  if (!rateModel) throw new Error('rate model not ready');
  return rateModel;
}

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => testConn),
}));

jest.mock('@/models/PasswordResetRateLimit', () => ({
  __esModule: true,
  get default() {
    return getRateModel();
  },
}));

import {
  PASSWORD_RESET_MAX_PER_EMAIL_PER_DAY,
  UNTRUSTED_CLIENT_IP_BUCKET,
  buildPasswordResetRateLimitKey,
  clientIpFromRequest,
  enforcePasswordResetRateLimit,
} from '@/lib/passwordResetRateLimit';
import { buildPasswordResetDedupeKey } from '@/lib/email/resendAccountQuota';

describe('passwordResetRateLimit (MongoMemoryServer)', () => {
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    const actual = jest.requireActual<
      typeof import('@/models/PasswordResetRateLimit')
    >('@/models/PasswordResetRateLimit');
    mongod = await MongoMemoryServer.create();
    isolatedMongoose = new mongoose.Mongoose();
    await isolatedMongoose.connect(mongod.getUri(), {
      dbName: 'chickenloop_pw_rl_test',
    });
    testConn = isolatedMongoose.connection;
    rateModel = isolatedMongoose.model(
      actual.default.modelName,
      actual.default.schema,
      actual.default.collection.name,
    );
    await rateModel.createIndexes();
  });

  afterAll(async () => {
    await isolatedMongoose?.disconnect();
    await mongod?.stop();
  });

  beforeEach(async () => {
    await getRateModel().deleteMany({});
  });

  it('blocks after the per-email daily max', async () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    for (let i = 0; i < PASSWORD_RESET_MAX_PER_EMAIL_PER_DAY; i++) {
      const allowed = await enforcePasswordResetRateLimit({
        ip: '1.2.3.4',
        emailNormalized: 'user@example.com',
        now,
      });
      expect(allowed.allowed).toBe(true);
    }
    const blocked = await enforcePasswordResetRateLimit({
      ip: '1.2.3.4',
      emailNormalized: 'user@example.com',
      now,
    });
    expect(blocked).toEqual({
      allowed: false,
      reason: 'rate_limited',
    });
  });

  it('uses stable hashed bucket keys per UTC day', () => {
    const now = new Date('2026-12-08T23:59:59.000Z');
    const key = buildPasswordResetRateLimitKey('email', 'User@Example.com', now);
    expect(key.startsWith('email:')).toBe(true);
    expect(key.endsWith(':2026-12-08')).toBe(true);
  });

  it('fails closed when storage is unavailable', async () => {
    const connectDB = jest.requireMock('@/lib/db').default as jest.Mock;
    connectDB.mockRejectedValueOnce(new Error('db down'));
    const result = await enforcePasswordResetRateLimit({
      ip: '9.9.9.9',
      emailNormalized: 'x@example.com',
    });
    expect(result).toEqual({
      allowed: false,
      reason: 'storage_unavailable',
    });
  });

  it('password reset jti produces stable distinct dedupe keys', () => {
    const jtiA = '11111111-1111-4111-8111-111111111111';
    const jtiB = '22222222-2222-4222-8222-222222222222';
    expect(buildPasswordResetDedupeKey(jtiA)).toBe(`password_reset:${jtiA}`);
    expect(buildPasswordResetDedupeKey(jtiA)).toBe(
      buildPasswordResetDedupeKey(jtiA),
    );
    expect(buildPasswordResetDedupeKey(jtiA)).not.toBe(
      buildPasswordResetDedupeKey(jtiB),
    );
  });

  describe('clientIpFromRequest trust', () => {
    const previousVercel = process.env.VERCEL;
    const previousVercelEnv = process.env.VERCEL_ENV;

    afterEach(() => {
      process.env.VERCEL = previousVercel;
      process.env.VERCEL_ENV = previousVercelEnv;
    });

    it('prefers platformIp when provided', () => {
      process.env.VERCEL = '1';
      const headers = new Headers({
        'x-forwarded-for': '1.1.1.1, 2.2.2.2',
        'x-real-ip': '3.3.3.3',
      });
      expect(
        clientIpFromRequest(headers, { platformIp: '9.9.9.9' }),
      ).toBe('9.9.9.9');
    });

    it('on Vercel uses rightmost XFF, not leftmost spoofed hop', () => {
      process.env.VERCEL = '1';
      delete process.env.VERCEL_ENV;
      const headers = new Headers({
        'x-forwarded-for': '203.0.113.1, 198.51.100.10',
      });
      expect(clientIpFromRequest(headers)).toBe('198.51.100.10');
    });

    it('off Vercel ignores XFF and uses untrusted bucket', () => {
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      const headers = new Headers({
        'x-forwarded-for': '203.0.113.1, 198.51.100.10',
        'x-real-ip': '8.8.8.8',
      });
      expect(clientIpFromRequest(headers)).toBe(UNTRUSTED_CLIENT_IP_BUCKET);
    });

    it('keeps email rate limiting effective with untrusted IP bucket', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      for (let i = 0; i < PASSWORD_RESET_MAX_PER_EMAIL_PER_DAY; i++) {
        await enforcePasswordResetRateLimit({
          ip: UNTRUSTED_CLIENT_IP_BUCKET,
          emailNormalized: 'limited@example.com',
          now,
        });
      }
      const blocked = await enforcePasswordResetRateLimit({
        ip: UNTRUSTED_CLIENT_IP_BUCKET,
        emailNormalized: 'limited@example.com',
        now,
      });
      expect(blocked.allowed).toBe(false);
    });
  });
});
