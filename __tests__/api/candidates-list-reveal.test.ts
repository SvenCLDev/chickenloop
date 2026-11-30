/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/auth', () => ({
  requireRole: jest.fn(),
}));

jest.mock('@/models/CV', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
  },
}));

jest.mock('@/lib/talentSearchAnalytics', () => ({
  buildRevealDedupeKey: jest.requireActual('@/lib/talentSearchAnalytics')
    .buildRevealDedupeKey,
  logTalentContactEventOnce: jest.fn().mockResolvedValue({ inserted: true }),
}));

import { POST } from '@/app/api/candidates-list/[id]/reveal/route';
import { requireRole } from '@/lib/auth';
import CV from '@/models/CV';
import { logTalentContactEventOnce } from '@/lib/talentSearchAnalytics';

describe('POST /api/candidates-list/[id]/reveal', () => {
  const cvId = '507f1f77bcf86cd799439011';
  const recruiterId = '507f1f77bcf86cd799439022';

  beforeEach(() => {
    jest.clearAllMocks();
    (requireRole as jest.Mock).mockResolvedValue({
      userId: recruiterId,
      role: 'recruiter',
    });
  });

  function buildRequest(body: unknown): NextRequest {
    return new NextRequest(
      `http://localhost/api/candidates-list/${cvId}/reveal`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }
    );
  }

  function mockCv(doc: {
    _id?: string;
    email?: string;
    phone?: string;
    published?: boolean;
  } | null) {
    (CV.findOne as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(
          doc
            ? {
                _id: cvId,
                ...doc,
              }
            : null
        ),
      }),
    });
  }

  it('returns 400 for invalid profile id', async () => {
    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: 'not-an-object-id' }),
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('Invalid profile id');
    expect(CV.findOne).not.toHaveBeenCalled();
  });

  it('returns 401 when unauthorized', async () => {
    (requireRole as jest.Mock).mockRejectedValue(new Error('Unauthorized'));
    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 403 for forbidden roles', async () => {
    (requireRole as jest.Mock).mockRejectedValue(new Error('Forbidden'));
    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects invalid field', async () => {
    const res = await POST(buildRequest({ field: 'address' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(400);
  });

  it('reveals email only and logs email_revealed with String(cv._id)', async () => {
    mockCv({ email: 'jane@example.com', phone: '+34111', published: true });

    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json).toEqual({ field: 'email', value: 'jane@example.com' });
    expect(json.phone).toBeUndefined();
    expect(logTalentContactEventOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'email_revealed',
        recruiterId,
        candidateId: cvId,
        dedupeKey: `email_revealed:${recruiterId}:${cvId}`,
      })
    );
  });

  it('does not await analytics — reveal still succeeds when log returns false', async () => {
    mockCv({ email: 'jane@example.com', published: true });
    (logTalentContactEventOnce as jest.Mock).mockResolvedValueOnce({
      inserted: false,
    });

    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(200);
  });

  it('returns 404 when phone is missing', async () => {
    mockCv({ email: 'jane@example.com', phone: '  ', published: true });
    const res = await POST(buildRequest({ field: 'phone' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(404);
    expect(logTalentContactEventOnce).not.toHaveBeenCalled();
  });

  it('returns 404 when profile not found', async () => {
    mockCv(null);
    const res = await POST(buildRequest({ field: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(404);
  });
});
