/**
 * @jest-environment node
 */
import mongoose from 'mongoose';
import { confirmJobOwnedByRecruiter } from '@/lib/jobs/confirmJob';
import {
  CLOSING_DATE_PASSED_CODE,
  CLOSING_DATE_PASSED_MESSAGE,
  calculateValidityEnd,
  closesAtConfirmableOrClauses,
  getEffectiveExpiry,
} from '@/lib/jobs/jobValidity';
import Job from '@/models/Job';

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
  },
}));

const mockedJob = Job as unknown as {
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
};

function leanFindOne(doc: unknown) {
  return {
    select: () => ({
      lean: async () => doc,
    }),
  };
}

function leanUpdate(doc: unknown) {
  return {
    select: () => ({
      lean: async () => doc,
    }),
  };
}

describe('confirmJobOwnedByRecruiter', () => {
  const jobId = new mongoose.Types.ObjectId().toHexString();
  const recruiterId = new mongoose.Types.ObjectId().toHexString();
  const otherRecruiterId = new mongoose.Types.ObjectId().toHexString();
  const confirmedAt = new Date('2026-07-01T08:00:00.000Z');
  const originalDatePosted = new Date('2025-01-01T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 404 when job is not owned by recruiter', async () => {
    mockedJob.findOne.mockReturnValue(leanFindOne(null));

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId: otherRecruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(404);
    expect(mockedJob.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('is idempotent for the same emailConfirmTokenId (no second validity extension)', async () => {
    const emailConfirmTokenId = new mongoose.Types.ObjectId().toHexString();
    const existingVt = new Date('2026-09-29T08:00:00.000Z');
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: existingVt,
        closesAt: null,
        lastEmailConfirmTokenId: new mongoose.Types.ObjectId(emailConfirmTokenId),
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
      emailConfirmTokenId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyAppliedForToken).toBe(true);
    expect(result.job.validThrough?.toISOString()).toBe(existingVt.toISOString());
    expect(result.job.datePosted?.toISOString()).toBe(originalDatePosted.toISOString());
    expect(mockedJob.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('includes lastEmailConfirmTokenId $ne in the atomic update filter when token id is supplied', async () => {
    const emailConfirmTokenId = new mongoose.Types.ObjectId().toHexString();
    const emailTokenOid = new mongoose.Types.ObjectId(emailConfirmTokenId);
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: null,
        closesAt: null,
        lastEmailConfirmTokenId: null,
      }),
    );
    const expectedVt = calculateValidityEnd(confirmedAt);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: null,
        lastConfirmedAt: confirmedAt,
        lastEmailConfirmTokenId: emailTokenOid,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
      emailConfirmTokenId,
    });

    const filter = mockedJob.findOneAndUpdate.mock.calls[0][0];
    expect(filter.lastEmailConfirmTokenId).toEqual({ $ne: emailTokenOid });
    expect(filter.$or).toEqual(closesAtConfirmableOrClauses(confirmedAt));
    expect(mockedJob.findOneAndUpdate.mock.calls[0][1].$set.lastEmailConfirmTokenId).toEqual(
      emailTokenOid,
    );
  });

  it('simulates same-token race: initial read has no marker, update returns null, re-read is idempotent', async () => {
    const emailConfirmTokenId = new mongoose.Types.ObjectId().toHexString();
    const emailTokenOid = new mongoose.Types.ObjectId(emailConfirmTokenId);
    const appliedVt = new Date('2026-09-29T08:00:00.000Z');
    const appliedConfirmedAt = new Date('2026-07-01T08:00:00.000Z');

    // First read: marker unset (both racers saw this)
    mockedJob.findOne
      .mockReturnValueOnce(
        leanFindOne({
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: new Date('2025-04-01T00:00:00.000Z'),
          closesAt: null,
          lastEmailConfirmTokenId: null,
        }),
      )
      // Re-read after lost atomic update: other request already applied this token
      .mockReturnValueOnce(
        leanFindOne({
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: appliedVt,
          closesAt: null,
          lastEmailConfirmTokenId: emailTokenOid,
          lastConfirmedAt: appliedConfirmedAt,
          published: true,
          status: 'published',
          expiredAt: null,
        }),
      );

    mockedJob.findOneAndUpdate.mockReturnValue(leanUpdate(null));

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
      emailConfirmTokenId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyAppliedForToken).toBe(true);
    expect(result.job.validThrough?.toISOString()).toBe(appliedVt.toISOString());
    expect(result.job.lastConfirmedAt?.toISOString()).toBe(appliedConfirmedAt.toISOString());
    expect(result.job.datePosted?.toISOString()).toBe(originalDatePosted.toISOString());
    expect(mockedJob.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mockedJob.findOneAndUpdate.mock.calls[0][0].lastEmailConfirmTokenId).toEqual({
      $ne: emailTokenOid,
    });
    // No second update — metadata must not be rewritten on the idempotent path
    expect(mockedJob.findOne).toHaveBeenCalledTimes(2);
  });

  it('allows a different emailConfirmTokenId to confirm again ($ne uses the new token id)', async () => {
    const previousTokenId = new mongoose.Types.ObjectId();
    const newTokenId = new mongoose.Types.ObjectId();
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: calculateValidityEnd(confirmedAt),
        closesAt: null,
        lastEmailConfirmTokenId: previousTokenId,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );
    const later = new Date('2026-08-01T08:00:00.000Z');
    const expectedVt = calculateValidityEnd(later);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: null,
        lastConfirmedAt: later,
        lastEmailConfirmTokenId: newTokenId,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt: later,
      emailConfirmTokenId: newTokenId.toHexString(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyAppliedForToken).toBeUndefined();
    const filter = mockedJob.findOneAndUpdate.mock.calls[0][0];
    expect(filter.lastEmailConfirmTokenId).toEqual({ $ne: newTokenId });
    expect(mockedJob.findOneAndUpdate.mock.calls[0][1].$set.lastEmailConfirmTokenId).toEqual(
      newTokenId,
    );
  });

  it('does not add lastEmailConfirmTokenId filter for dashboard confirmation without token id', async () => {
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: null,
        closesAt: null,
      }),
    );
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: calculateValidityEnd(confirmedAt),
        closesAt: null,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    await confirmJobOwnedByRecruiter({ jobId, recruiterId, confirmedAt });

    const filter = mockedJob.findOneAndUpdate.mock.calls[0][0];
    expect(filter).not.toHaveProperty('lastEmailConfirmTokenId');
    expect(mockedJob.findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty(
      'lastEmailConfirmTokenId',
    );
  });

  it('extends validThrough from confirmation, preserves datePosted, clears expiredAt', async () => {
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: new Date('2025-04-01T00:00:00.000Z'),
        closesAt: null,
      }),
    );

    const expectedVt = calculateValidityEnd(confirmedAt);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: null,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(mockedJob.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: expect.any(mongoose.Types.ObjectId),
        recruiter: expect.any(mongoose.Types.ObjectId),
        $or: closesAtConfirmableOrClauses(confirmedAt),
      },
      {
        $set: {
          validThrough: expectedVt,
          lastConfirmedAt: confirmedAt,
          lastConfirmedBy: expect.any(mongoose.Types.ObjectId),
          expiredAt: null,
          published: true,
          status: 'published',
        },
      },
      { new: true },
    );

    const setArg = mockedJob.findOneAndUpdate.mock.calls[0][1].$set;
    expect(setArg).not.toHaveProperty('datePosted');
    expect(setArg).not.toHaveProperty('closesAt');

    expect(result.job.datePosted?.toISOString()).toBe(originalDatePosted.toISOString());
    expect(result.job.validThrough?.toISOString()).toBe(expectedVt.toISOString());
    expect(result.job.expiredAt).toBeNull();
    expect(result.job.published).toBe(true);
  });

  it('can reactivate an expired unpublished job via confirmation when closesAt is null', async () => {
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: new Date('2025-02-01T00:00:00.000Z'),
        closesAt: null,
      }),
    );

    const expectedVt = calculateValidityEnd(confirmedAt);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: null,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.published).toBe(true);
    expect(result.job.status).toBe('published');
    expect(result.job.expiredAt).toBeNull();
  });

  it('rejects confirmation when closesAt is in the past', async () => {
    const pastClosesAt = new Date('2026-06-30T08:00:00.000Z');
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: new Date('2026-10-01T00:00:00.000Z'),
        closesAt: pastClosesAt,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.code).toBe(CLOSING_DATE_PASSED_CODE);
    expect(result.error).toBe(CLOSING_DATE_PASSED_MESSAGE);
    expect(mockedJob.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects confirmation when closesAt equals the confirmation timestamp', async () => {
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: new Date('2026-10-01T00:00:00.000Z'),
        closesAt: confirmedAt,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.code).toBe(CLOSING_DATE_PASSED_CODE);
    expect(mockedJob.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('allows confirmation when closesAt is in the future', async () => {
    const futureClosesAt = new Date('2026-08-15T08:00:00.000Z');
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: new Date('2026-04-01T00:00:00.000Z'),
        closesAt: futureClosesAt,
      }),
    );

    const expectedVt = calculateValidityEnd(confirmedAt);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: futureClosesAt,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.closesAt?.toISOString()).toBe(futureClosesAt.toISOString());
    expect(mockedJob.findOneAndUpdate.mock.calls[0][0].$or).toEqual(
      closesAtConfirmableOrClauses(confirmedAt),
    );
  });

  it('allows confirmation when closesAt equals existing validThrough and both are still future', async () => {
    const sharedFuture = new Date('2026-08-01T08:00:00.000Z');
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: sharedFuture,
        closesAt: sharedFuture,
      }),
    );

    const expectedVt = calculateValidityEnd(confirmedAt);
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: expectedVt,
        closesAt: sharedFuture,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // New validThrough is +90d; effective expiry must still prefer closesAt
    expect(
      getEffectiveExpiry({
        validThrough: result.job.validThrough,
        closesAt: result.job.closesAt,
      })?.toISOString(),
    ).toBe(sharedFuture.toISOString());
  });

  it('atomic update filter includes the closing-date condition', async () => {
    mockedJob.findOne.mockReturnValue(
      leanFindOne({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: null,
        closesAt: null,
      }),
    );
    mockedJob.findOneAndUpdate.mockReturnValue(
      leanUpdate({
        _id: jobId,
        datePosted: originalDatePosted,
        validThrough: calculateValidityEnd(confirmedAt),
        closesAt: null,
        lastConfirmedAt: confirmedAt,
        published: true,
        status: 'published',
        expiredAt: null,
      }),
    );

    await confirmJobOwnedByRecruiter({ jobId, recruiterId, confirmedAt });

    const filter = mockedJob.findOneAndUpdate.mock.calls[0][0];
    expect(filter.recruiter).toEqual(expect.any(mongoose.Types.ObjectId));
    expect(filter.$or).toEqual([
      { closesAt: null },
      { closesAt: { $gt: confirmedAt } },
    ]);
  });

  it('returns CLOSING_DATE_PASSED when concurrent closesAt change fails the atomic filter', async () => {
    const futureAtRead = new Date('2026-08-01T08:00:00.000Z');
    const pastAfterRace = new Date('2026-06-01T08:00:00.000Z');

    mockedJob.findOne
      .mockReturnValueOnce(
        leanFindOne({
          _id: jobId,
          datePosted: originalDatePosted,
          validThrough: new Date('2026-04-01T00:00:00.000Z'),
          closesAt: futureAtRead,
        }),
      )
      // Second findOne: ownership still holds, but closesAt now past
      .mockReturnValueOnce(
        leanFindOne({
          _id: jobId,
          closesAt: pastAfterRace,
        }),
      );

    mockedJob.findOneAndUpdate.mockReturnValue(leanUpdate(null));

    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId,
      confirmedAt,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.code).toBe(CLOSING_DATE_PASSED_CODE);
    expect(result.error).toBe(CLOSING_DATE_PASSED_MESSAGE);
    expect(mockedJob.findOneAndUpdate).toHaveBeenCalled();
  });
});
