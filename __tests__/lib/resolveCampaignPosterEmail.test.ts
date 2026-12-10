/**
 * @jest-environment node
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

import connectDB from '@/lib/db';
import User from '@/models/User';
import {
  isValidCampaignPosterEmailAddress,
  normalizeCampaignPosterEmail,
  resolveCampaignPosterEmail,
} from '@/lib/email/resolveCampaignPosterEmail';

const mockedConnect = connectDB as jest.Mock;
const mockedFindById = User.findById as jest.Mock;

const POSTER_ID = '507f1f77bcf86cd799439011';
const OWNER_ID = '507f1f77bcf86cd799439099';

function leanUser(email: unknown) {
  mockedFindById.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(
        email === undefined ? null : { _id: POSTER_ID, email },
      ),
    }),
  });
}

describe('resolveCampaignPosterEmail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedConnect.mockResolvedValue(undefined);
  });

  it('resolves the canonical User.email for the poster recruiterId', async () => {
    leanUser('Poster.User@Example.com');
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result).toEqual({
      ok: true,
      recruiterId: POSTER_ID,
      email: 'poster.user@example.com',
    });
    expect(mockedFindById).toHaveBeenCalledWith(POSTER_ID);
    expect(normalizeCampaignPosterEmail(' Poster.User@Example.com ')).toBe(
      'poster.user@example.com',
    );
  });

  it('uses the poster User, not a company owner id', async () => {
    leanUser('non-owner-poster@example.com');
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.email).toBe('non-owner-poster@example.com');
    expect(mockedFindById).toHaveBeenCalledWith(POSTER_ID);
    expect(mockedFindById).not.toHaveBeenCalledWith(OWNER_ID);
  });

  it('does not require companyId or a Company record', async () => {
    const select = jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: POSTER_ID, email: 'orphan-poster@example.com' }),
    });
    mockedFindById.mockReturnValue({ select });
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result.ok).toBe(true);
    expect(select).toHaveBeenCalledWith('email');
  });

  it('fails closed when poster User is missing', async () => {
    leanUser(undefined);
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        kind: 'not_found',
        retryable: false,
        code: 'POSTER_USER_NOT_FOUND',
      }),
    );
  });

  it('fails closed when poster email is missing', async () => {
    leanUser('');
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'POSTER_EMAIL_MISSING',
        retryable: false,
      }),
    );
  });

  it('fails closed when poster email is invalid', async () => {
    expect(isValidCampaignPosterEmailAddress('not-an-email')).toBe(false);
    leanUser('not-an-email');
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'POSTER_EMAIL_INVALID',
        retryable: false,
      }),
    );
  });

  it('fails closed on database lookup errors as retryable', async () => {
    mockedFindById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockRejectedValue(new Error('db down')),
      }),
    });
    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        kind: 'lookup_failed',
        retryable: true,
        code: 'POSTER_EMAIL_LOOKUP_FAILED',
      }),
    );
  });

  it('does not log sensitive database error text on lookup failure', async () => {
    const sensitive =
      'MongoNetworkError: failed to connect to mongodb+srv://user:secret@chickenloop-db.iskyisd.mongodb.net/chickenloop';
    mockedFindById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockRejectedValue(new Error(sensitive)),
      }),
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await resolveCampaignPosterEmail({ recruiterId: POSTER_ID });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'POSTER_EMAIL_LOOKUP_FAILED',
        retryable: true,
      }),
    );
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain(POSTER_ID);
    expect(logged).toContain('POSTER_EMAIL_LOOKUP_FAILED');
    expect(logged).not.toContain(sensitive);
    expect(logged).not.toContain('secret');
    expect(logged).not.toContain('mongodb+srv');
    expect(logged).not.toContain('MongoNetworkError');
    errorSpy.mockRestore();
  });

  it('rejects mismatched caller-supplied email without using it as the target', async () => {
    leanUser('poster@example.com');
    const result = await resolveCampaignPosterEmail({
      recruiterId: POSTER_ID,
      suppliedEmail: 'owner-or-other@example.com',
    });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        kind: 'supplied_mismatch',
        code: 'POSTER_EMAIL_MISMATCH',
        retryable: false,
      }),
    );
  });

  it('accepts matching supplied email after normalization', async () => {
    leanUser('poster@example.com');
    const result = await resolveCampaignPosterEmail({
      recruiterId: POSTER_ID,
      suppliedEmail: '  Poster@Example.com ',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.email).toBe('poster@example.com');
  });

  it('never falls back to an owner email when poster email is missing', async () => {
    leanUser(null);
    const result = await resolveCampaignPosterEmail({
      recruiterId: POSTER_ID,
      suppliedEmail: 'company-owner@example.com',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('POSTER_EMAIL_MISSING');
    // Only one User lookup by poster id — no owner lookup path exists.
    expect(mockedFindById).toHaveBeenCalledTimes(1);
    expect(mockedFindById).toHaveBeenCalledWith(POSTER_ID);
  });

  it('fails closed when userId differs from recruiterId', async () => {
    leanUser('poster@example.com');
    const result = await resolveCampaignPosterEmail({
      recruiterId: POSTER_ID,
      userId: OWNER_ID,
    });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'POSTER_USERID_MISMATCH',
        retryable: false,
      }),
    );
    expect(mockedFindById).not.toHaveBeenCalled();
  });

  it('fails closed on invalid recruiterId', async () => {
    const result = await resolveCampaignPosterEmail({ recruiterId: 'not-an-oid' });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'POSTER_ID_INVALID',
        retryable: false,
      }),
    );
    expect(mockedFindById).not.toHaveBeenCalled();
  });
});
