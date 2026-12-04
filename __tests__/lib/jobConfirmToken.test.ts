/**
 * @jest-environment node
 */
import mongoose from 'mongoose';
import {
  JOB_CONFIRM_CLAIM_LEASE_MS,
  completeStandaloneClaim,
  consumeJobConfirmToken,
  createJobConfirmToken,
  generateJobConfirmClaimId,
  generateJobConfirmRawToken,
  hashJobConfirmToken,
  peekJobConfirmToken,
  releaseStandaloneClaim,
  standaloneClaimAvailableFilter,
} from '@/lib/jobs/jobConfirmToken';
import { CLOSING_DATE_PASSED_CODE, calculateValidityEnd } from '@/lib/jobs/jobValidity';
import JobConfirmToken from '@/models/JobConfirmToken';
import Job from '@/models/Job';
import * as confirmJobModule from '@/lib/jobs/confirmJob';

jest.mock('@/models/JobConfirmToken', () => ({
  __esModule: true,
  JOB_CONFIRM_TOKEN_PURPOSE: 'job_validity_confirm',
  default: {
    create: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
  },
}));

jest.mock('@/lib/jobs/confirmJob', () => ({
  confirmJobOwnedByRecruiter: jest.fn(),
}));

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    connection: {
      startSession: jest.fn(),
    },
  };
});

const mockedToken = JobConfirmToken as unknown as {
  create: jest.Mock;
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
  updateOne: jest.Mock;
};

const mockedJob = Job as unknown as {
  findById: jest.Mock;
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
};

const mockedConfirm = confirmJobModule.confirmJobOwnedByRecruiter as jest.Mock;
const mockedStartSession = mongoose.connection.startSession as jest.Mock;

function leanChain(doc: unknown) {
  return {
    select: () => ({
      lean: async () => doc,
      session: () => ({
        lean: async () => doc,
      }),
    }),
    session: () => ({
      select: () => ({
        lean: async () => doc,
      }),
      lean: async () => doc,
    }),
    lean: async () => doc,
  };
}

describe('jobConfirmToken', () => {
  const jobId = new mongoose.Types.ObjectId().toHexString();
  const recruiterId = new mongoose.Types.ObjectId().toHexString();
  const otherRecruiterId = new mongoose.Types.ObjectId().toHexString();
  const now = new Date('2026-07-01T08:00:00.000Z');
  const originalDatePosted = new Date('2025-01-15T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    // Force standalone fallback (unit tests do not exercise real Mongo transactions)
    mockedStartSession.mockRejectedValue(new Error('transactions unavailable'));
    mockedToken.updateOne.mockResolvedValue({ acknowledged: true });
  });

  it('hashes tokens with SHA-256 and never equals the raw value', () => {
    const raw = generateJobConfirmRawToken();
    const hash = hashJobConfirmToken(raw);
    expect(hash).toHaveLength(64);
    expect(hash).not.toBe(raw);
    expect(hashJobConfirmToken(raw)).toBe(hash);
  });

  it('createJobConfirmToken stores only the hash', async () => {
    mockedToken.create.mockImplementation(async (docs: unknown[]) => {
      const doc = (docs as Array<Record<string, unknown>>)[0];
      expect(doc.tokenHash).toEqual(expect.any(String));
      expect(doc).not.toHaveProperty('token');
      expect(String(doc.tokenHash).length).toBe(64);
      return [{ _id: new mongoose.Types.ObjectId(), ...doc }];
    });

    const created = await createJobConfirmToken({
      jobId,
      recruiterId,
      now,
    });

    expect(created.rawToken).toEqual(expect.any(String));
    expect(created.rawToken.length).toBe(64);
    expect(mockedToken.create).toHaveBeenCalled();
  });

  describe('peekJobConfirmToken (GET must not consume)', () => {
    it('returns valid context without setting usedAt', async () => {
      const raw = 'a'.repeat(64);
      const tokenHash = hashJobConfirmToken(raw);
      mockedToken.findOne.mockReturnValue(
        leanChain({
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          expiresAt: new Date('2026-07-10T00:00:00.000Z'),
          usedAt: null,
          confirmSucceeded: null,
          tokenHash,
        }),
      );
      mockedJob.findById.mockReturnValue(
        leanChain({
          title: 'Surf Coach',
          closesAt: null,
          validThrough: calculateValidityEnd(now),
          published: true,
          datePosted: originalDatePosted,
          recruiter: new mongoose.Types.ObjectId(recruiterId),
        }),
      );

      const peek = await peekJobConfirmToken(raw, now);
      expect(peek.status).toBe('valid');
      if (peek.status !== 'valid') return;
      expect(peek.jobTitle).toBe('Surf Coach');
      expect(mockedToken.findOneAndUpdate).not.toHaveBeenCalled();
      expect(mockedToken.updateOne).not.toHaveBeenCalled();
    });

    it('returns expired for past expiresAt', async () => {
      const raw = 'b'.repeat(64);
      mockedToken.findOne.mockReturnValue(
        leanChain({
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          expiresAt: new Date('2026-06-01T00:00:00.000Z'),
          usedAt: null,
        }),
      );

      const peek = await peekJobConfirmToken(raw, now);
      expect(peek.status).toBe('expired');
    });

    it('returns not_found for unknown token', async () => {
      mockedToken.findOne.mockReturnValue(leanChain(null));
      const peek = await peekJobConfirmToken('unknown-token', now);
      expect(peek.status).toBe('not_found');
    });
  });

  describe('consumeJobConfirmToken (standalone fallback)', () => {
    const setupLeaseClaim = (raw: string, overrides: Record<string, unknown> = {}) => {
      const tokenHash = hashJobConfirmToken(raw);
      const tokenId = new mongoose.Types.ObjectId();
      const claimId = 'claim-' + tokenId.toHexString().slice(0, 8);
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({
          _id: tokenId,
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          tokenHash,
          claimId,
          ...overrides,
        }),
      );
      return { tokenId, claimId, tokenHash };
    };

    it('leases a claim then permanently consumes on success (preserves datePosted)', async () => {
      const raw = 'c'.repeat(64);
      const { tokenId } = setupLeaseClaim(raw);
      const expectedVt = calculateValidityEnd(now);
      mockedConfirm.mockResolvedValue({
        ok: true,
        job: {
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: expectedVt,
          closesAt: null,
          lastConfirmedAt: now,
          published: true,
          status: 'published',
          expiredAt: null,
        },
      });
      // completeStandaloneClaim
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.job.datePosted?.toISOString()).toBe(originalDatePosted.toISOString());
      expect(mockedConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId,
          recruiterId,
          confirmedAt: now,
          emailConfirmTokenId: String(tokenId),
        }),
      );

      const claimCall = mockedToken.findOneAndUpdate.mock.calls[0];
      expect(claimCall[0]).toEqual(
        expect.objectContaining({
          tokenHash: hashJobConfirmToken(raw),
          usedAt: null,
          expiresAt: { $gt: now },
          $or: standaloneClaimAvailableFilter(now).$or,
        }),
      );
      expect(claimCall[1].$set).toEqual(
        expect.objectContaining({
          claimId: expect.any(String),
          claimExpiresAt: new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS),
        }),
      );
      expect(claimCall[1].$set.usedAt).toBeUndefined();

      const completeCall = mockedToken.findOneAndUpdate.mock.calls[1];
      expect(completeCall[0]).toEqual(
        expect.objectContaining({
          _id: tokenId,
          claimId: expect.any(String),
          usedAt: null,
        }),
      );
      expect(completeCall[1].$set).toEqual(
        expect.objectContaining({
          usedAt: now,
          confirmSucceeded: true,
          claimId: null,
          claimExpiresAt: null,
        }),
      );
    });

    it('rejects permanently used tokens', async () => {
      const raw = 'd'.repeat(64);
      mockedToken.findOneAndUpdate.mockReturnValue(leanChain(null));
      mockedToken.findOne.mockReturnValue(
        leanChain({
          usedAt: now,
          expiresAt: new Date('2026-07-20T00:00:00.000Z'),
          confirmSucceeded: false,
          claimId: null,
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
        }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('TOKEN_ALREADY_USED');
      expect(result.status).toBe(409);
      expect(mockedConfirm).not.toHaveBeenCalled();
    });

    it('rejects when another request holds an active claim lease', async () => {
      const raw = 'd2'.repeat(32);
      mockedToken.findOneAndUpdate.mockReturnValue(leanChain(null));
      mockedToken.findOne.mockReturnValue(
        leanChain({
          usedAt: null,
          expiresAt: new Date('2026-07-20T00:00:00.000Z'),
          confirmSucceeded: null,
          claimId: 'active-claim',
          claimExpiresAt: new Date(now.getTime() + 30_000),
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
        }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('TOKEN_CLAIM_IN_PROGRESS');
      expect(result.status).toBe(409);
    });

    it('rejects expired tokens', async () => {
      const raw = 'e'.repeat(64);
      mockedToken.findOneAndUpdate.mockReturnValue(leanChain(null));
      mockedToken.findOne.mockReturnValue(
        leanChain({
          usedAt: null,
          expiresAt: new Date('2026-06-01T00:00:00.000Z'),
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
        }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('TOKEN_EXPIRED');
    });

    it('rejects unknown tokens', async () => {
      mockedToken.findOneAndUpdate.mockReturnValue(leanChain(null));
      mockedToken.findOne.mockReturnValue(leanChain(null));
      const result = await consumeJobConfirmToken('missing', now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('TOKEN_NOT_FOUND');
    });

    it('propagates CLOSING_DATE_PASSED and permanently consumes (no replay)', async () => {
      const raw = 'f'.repeat(64);
      const { tokenId } = setupLeaseClaim(raw);
      mockedConfirm.mockResolvedValue({
        ok: false,
        status: 400,
        error: 'closing passed',
        code: CLOSING_DATE_PASSED_CODE,
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(CLOSING_DATE_PASSED_CODE);

      const completeCall = mockedToken.findOneAndUpdate.mock.calls[1];
      expect(completeCall[1].$set).toEqual(
        expect.objectContaining({
          usedAt: now,
          confirmSucceeded: false,
          lastErrorCode: CLOSING_DATE_PASSED_CODE,
          claimId: null,
        }),
      );
    });

    it('releases lease on transient confirmation failure for retry', async () => {
      const raw = 'g'.repeat(64);
      const { tokenId } = setupLeaseClaim(raw);
      mockedConfirm.mockResolvedValue({
        ok: false,
        status: 400,
        error: 'temporary failure',
        code: 'CONFIRM_FAILED',
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      const releaseCall = mockedToken.findOneAndUpdate.mock.calls[1];
      expect(releaseCall[1].$set).toEqual(
        expect.objectContaining({
          claimId: null,
          claimExpiresAt: null,
          confirmSucceeded: false,
        }),
      );
      expect(releaseCall[1].$set.usedAt).toBeUndefined();
    });

    it('releases lease when confirmation throws before changing the job', async () => {
      const raw = 'g2'.repeat(32);
      const { tokenId } = setupLeaseClaim(raw);
      mockedConfirm.mockRejectedValue(new Error('socket hang up'));
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('CONFIRM_THREW');
      expect(result.status).toBe(500);

      const releaseCall = mockedToken.findOneAndUpdate.mock.calls[1];
      expect(releaseCall[0]).toEqual(
        expect.objectContaining({
          _id: tokenId,
          claimId: expect.any(String),
          usedAt: null,
        }),
      );
      expect(releaseCall[1].$set.claimId).toBeNull();
      expect(releaseCall[1].$set.usedAt).toBeUndefined();
    });

    it('reclaims after lease expiry (abandoned claim) using deterministic clock', async () => {
      const raw = 'g3'.repeat(32);
      const tokenHash = hashJobConfirmToken(raw);
      const tokenId = new mongoose.Types.ObjectId();
      const later = new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS + 1);

      // At `later`, abandoned lease is reclaimable via filter
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({
          _id: tokenId,
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          tokenHash,
          claimId: 'new-claim',
        }),
      );
      mockedConfirm.mockResolvedValue({
        ok: true,
        job: {
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: calculateValidityEnd(later),
          closesAt: null,
          lastConfirmedAt: later,
          published: true,
          status: 'published',
          expiredAt: null,
        },
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, later);
      expect(result.ok).toBe(true);
      const claimFilter = mockedToken.findOneAndUpdate.mock.calls[0][0];
      expect(claimFilter.$or).toEqual(standaloneClaimAvailableFilter(later).$or);
      expect(claimFilter.expiresAt).toEqual({ $gt: later });
    });

    it('binds confirmation to token jobId and recruiterId (wrong association blocked)', async () => {
      const raw = 'h'.repeat(64);
      const { tokenId } = setupLeaseClaim(raw, {
        recruiterId: new mongoose.Types.ObjectId(otherRecruiterId),
      });
      mockedConfirm.mockResolvedValue({
        ok: false,
        status: 404,
        error: 'Job not found',
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(mockedConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId,
          recruiterId: otherRecruiterId,
          emailConfirmTokenId: String(tokenId),
        }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
      const completeCall = mockedToken.findOneAndUpdate.mock.calls[1];
      expect(completeCall[1].$set.usedAt).toEqual(now);
    });

    it('allows future closesAt confirmations', async () => {
      const raw = 'i'.repeat(64);
      const { tokenId } = setupLeaseClaim(raw);
      const futureCloses = new Date('2026-08-01T00:00:00.000Z');
      mockedConfirm.mockResolvedValue({
        ok: true,
        job: {
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: calculateValidityEnd(now),
          closesAt: futureCloses,
          lastConfirmedAt: now,
          published: true,
          status: 'published',
          expiredAt: null,
        },
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const result = await consumeJobConfirmToken(raw, now);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.job.closesAt?.toISOString()).toBe(futureCloses.toISOString());
    });

    it('after job confirm success with interrupted token completion, retry is idempotent (no second extend)', async () => {
      const raw = 'i2'.repeat(32);
      const { tokenId } = setupLeaseClaim(raw);
      // First attempt: confirm succeeds (idempotent marker applied on job), complete fails
      mockedConfirm.mockResolvedValueOnce({
        ok: true,
        alreadyAppliedForToken: false,
        job: {
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: calculateValidityEnd(now),
          closesAt: null,
          lastConfirmedAt: now,
          published: true,
          status: 'published',
          expiredAt: null,
        },
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(leanChain(null)); // complete fails (crash/sim)

      // Job already has lastEmailConfirmTokenId from first confirm
      mockedJob.findById.mockReturnValue(
        leanChain({
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: calculateValidityEnd(now),
          closesAt: null,
          lastConfirmedAt: now,
          published: true,
          status: 'published',
          expiredAt: null,
          lastEmailConfirmTokenId: tokenId,
        }),
      );

      const interrupted = await consumeJobConfirmToken(raw, now);
      // complete failed but job already extended — returns success via job marker
      expect(interrupted.ok).toBe(true);
      if (!interrupted.ok) return;
      expect(interrupted.alreadyConfirmed).toBe(true);
      expect(mockedConfirm).toHaveBeenCalledTimes(1);

      // Second attempt after reclaim: confirm service reports alreadyAppliedForToken
      const later = new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS + 1);
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({
          _id: tokenId,
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          claimId: 'reclaim-2',
        }),
      );
      mockedConfirm.mockResolvedValueOnce({
        ok: true,
        alreadyAppliedForToken: true,
        job: {
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: calculateValidityEnd(now), // unchanged window
          closesAt: null,
          lastConfirmedAt: now,
          published: true,
          status: 'published',
          expiredAt: null,
        },
      });
      mockedToken.findOneAndUpdate.mockReturnValueOnce(
        leanChain({ _id: tokenId }),
      );

      const retry = await consumeJobConfirmToken(raw, later);
      expect(retry.ok).toBe(true);
      if (!retry.ok) return;
      expect(retry.alreadyConfirmed).toBe(true);
      expect(mockedConfirm).toHaveBeenCalledTimes(2);
      expect(mockedConfirm.mock.calls[1][0].emailConfirmTokenId).toBe(String(tokenId));
    });
  });

  describe('claim ownership helpers', () => {
    it('completeStandaloneClaim requires matching claimId', async () => {
      const tokenId = new mongoose.Types.ObjectId();
      const claimId = generateJobConfirmClaimId();
      mockedToken.findOneAndUpdate.mockReturnValueOnce(leanChain(null));

      const ok = await completeStandaloneClaim({
        tokenId,
        claimId,
        now,
        confirmSucceeded: true,
      });
      expect(ok).toBe(false);
      expect(mockedToken.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: tokenId, claimId, usedAt: null },
        expect.objectContaining({
          $set: expect.objectContaining({ usedAt: now, confirmSucceeded: true }),
        }),
        { new: true },
      );
    });

    it('releaseStandaloneClaim cannot release after reclaim (claimId mismatch)', async () => {
      const tokenId = new mongoose.Types.ObjectId();
      mockedToken.findOneAndUpdate.mockReturnValueOnce(leanChain(null));

      const ok = await releaseStandaloneClaim({
        tokenId,
        claimId: 'stale-claim',
        lastErrorCode: 'CONFIRM_THREW',
      });
      expect(ok).toBe(false);
      expect(mockedToken.findOneAndUpdate.mock.calls[0][0].claimId).toBe('stale-claim');
    });
  });

  describe('peek closing-date and ownership', () => {
    it('reports closing_date_passed without consuming', async () => {
      const raw = 'j'.repeat(64);
      mockedToken.findOne.mockReturnValue(
        leanChain({
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          expiresAt: new Date('2026-07-20T00:00:00.000Z'),
          usedAt: null,
        }),
      );
      mockedJob.findById.mockReturnValue(
        leanChain({
          title: 'Closed Role',
          closesAt: new Date('2026-06-01T00:00:00.000Z'),
          validThrough: calculateValidityEnd(now),
          published: false,
          datePosted: originalDatePosted,
          recruiter: new mongoose.Types.ObjectId(recruiterId),
        }),
      );

      const peek = await peekJobConfirmToken(raw, now);
      expect(peek.status).toBe('closing_date_passed');
      expect(mockedToken.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('hides jobs when recruiter binding no longer matches', async () => {
      const raw = 'k'.repeat(64);
      mockedToken.findOne.mockReturnValue(
        leanChain({
          jobId: new mongoose.Types.ObjectId(jobId),
          recruiterId: new mongoose.Types.ObjectId(recruiterId),
          expiresAt: new Date('2026-07-20T00:00:00.000Z'),
          usedAt: null,
        }),
      );
      mockedJob.findById.mockReturnValue(
        leanChain({
          title: 'Moved Job',
          closesAt: null,
          validThrough: null,
          published: true,
          datePosted: originalDatePosted,
          recruiter: new mongoose.Types.ObjectId(otherRecruiterId),
        }),
      );

      const peek = await peekJobConfirmToken(raw, now);
      expect(peek.status).toBe('job_missing');
    });
  });
});
