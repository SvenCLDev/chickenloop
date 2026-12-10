/**
 * @jest-environment node
 */
import mongoose from 'mongoose';
import {
  createJobConfirmToken,
  peekJobConfirmToken,
  hashJobConfirmToken,
} from '@/lib/jobs/jobConfirmToken';
import { LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT } from '@/lib/jobs/legacyValidityCampaign';
import JobConfirmToken from '@/models/JobConfirmToken';
import Job from '@/models/Job';

jest.mock('@/models/JobConfirmToken', () => ({
  __esModule: true,
  JOB_CONFIRM_TOKEN_PURPOSE: 'job_validity_confirm',
  default: {
    create: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

const mockedToken = JobConfirmToken as unknown as {
  create: jest.Mock;
  findOne: jest.Mock;
};

const mockedJob = Job as unknown as {
  findById: jest.Mock;
};

const jobId = new mongoose.Types.ObjectId().toHexString();
const recruiterId = new mongoose.Types.ObjectId().toHexString();

function leanChain(doc: unknown) {
  return {
    select: () => ({
      lean: async () => doc,
    }),
  };
}

describe('createJobConfirmToken absolute expiresAt', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('stores an explicit absolute expiresAt exactly', async () => {
    const absolute = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;
    mockedToken.create.mockImplementation(async (docs: unknown[]) => {
      const doc = (docs as Array<Record<string, unknown>>)[0];
      expect(doc.expiresAt).toEqual(absolute);
      return [{ _id: new mongoose.Types.ObjectId(), ...doc }];
    });

    const created = await createJobConfirmToken({
      jobId,
      recruiterId,
      now: new Date('2026-12-11T15:30:00.000Z'),
      expiresAt: absolute,
    });

    expect(created.expiresAt.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('kickoff and reminder absolute deadlines are identical', async () => {
    mockedToken.create.mockImplementation(async (docs: unknown[]) => {
      const doc = (docs as Array<Record<string, unknown>>)[0];
      return [{ _id: new mongoose.Types.ObjectId(), ...doc }];
    });

    const kickoff = await createJobConfirmToken({
      jobId,
      recruiterId,
      now: new Date('2026-12-09T08:00:00.000Z'),
      expiresAt: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
    });
    const reminder = await createJobConfirmToken({
      jobId,
      recruiterId,
      now: new Date('2026-12-16T18:00:00.000Z'),
      expiresAt: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
    });

    expect(kickoff.expiresAt.getTime()).toBe(reminder.expiresAt.getTime());
    expect(kickoff.expiresAt.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('preserves ttlDays when expiresAt is omitted', async () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    mockedToken.create.mockImplementation(async (docs: unknown[]) => {
      const doc = (docs as Array<Record<string, unknown>>)[0];
      expect((doc.expiresAt as Date).toISOString()).toBe('2026-12-15T00:00:00.000Z');
      return [{ _id: new mongoose.Types.ObjectId(), ...doc }];
    });

    await createJobConfirmToken({
      jobId,
      recruiterId,
      now,
      ttlDays: 14,
    });
  });

  it('rejects invalid explicit expiresAt without falling back to ttlDays', async () => {
    await expect(
      createJobConfirmToken({
        jobId,
        recruiterId,
        expiresAt: new Date('not-a-date'),
        ttlDays: 14,
      }),
    ).rejects.toThrow(/Invalid expiresAt/);
    expect(mockedToken.create).not.toHaveBeenCalled();
  });

  it('token is invalid exactly at expiresAt (exclusive end)', async () => {
    const raw = 'b'.repeat(64);
    const expiresAt = new Date('2026-12-24T00:00:00.000Z');
    mockedToken.findOne.mockReturnValue(
      leanChain({
        jobId: new mongoose.Types.ObjectId(jobId),
        recruiterId: new mongoose.Types.ObjectId(recruiterId),
        expiresAt,
        usedAt: null,
        confirmSucceeded: null,
        tokenHash: hashJobConfirmToken(raw),
      }),
    );

    const atExpiry = await peekJobConfirmToken(raw, expiresAt);
    expect(atExpiry.status).toBe('expired');

    mockedToken.findOne.mockReturnValue(
      leanChain({
        jobId: new mongoose.Types.ObjectId(jobId),
        recruiterId: new mongoose.Types.ObjectId(recruiterId),
        expiresAt,
        usedAt: null,
        confirmSucceeded: null,
        tokenHash: hashJobConfirmToken(raw),
      }),
    );
    mockedJob.findById.mockReturnValue(
      leanChain({
        title: 'Role',
        closesAt: null,
        validThrough: null,
        published: true,
        datePosted: new Date('2026-01-01T00:00:00.000Z'),
        recruiter: new mongoose.Types.ObjectId(recruiterId),
      }),
    );

    const before = await peekJobConfirmToken(
      raw,
      new Date(expiresAt.getTime() - 1),
    );
    expect(before.status).toBe('valid');
  });
});
