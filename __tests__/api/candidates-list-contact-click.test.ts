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
  buildContactClickDedupeKey: jest.requireActual('@/lib/talentSearchAnalytics')
    .buildContactClickDedupeKey,
  logTalentContactEventOnce: jest.fn().mockResolvedValue({ inserted: true }),
}));

import { POST } from '@/app/api/candidates-list/[id]/contact-click/route';
import { requireRole } from '@/lib/auth';
import CV from '@/models/CV';
import { logTalentContactEventOnce } from '@/lib/talentSearchAnalytics';

describe('POST /api/candidates-list/[id]/contact-click', () => {
  const cvId = '507f1f77bcf86cd799439011';
  const recruiterId = '507f1f77bcf86cd799439022';

  beforeEach(() => {
    jest.clearAllMocks();
    (requireRole as jest.Mock).mockResolvedValue({
      userId: recruiterId,
      role: 'recruiter',
    });
    (CV.findOne as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ _id: cvId }),
      }),
    });
  });

  function buildRequest(body: unknown): NextRequest {
    return new NextRequest(
      `http://localhost/api/candidates-list/${cvId}/contact-click`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }
    );
  }

  it('returns 400 for invalid profile id', async () => {
    const res = await POST(buildRequest({ channel: 'email' }), {
      params: Promise.resolve({ id: 'bad-id' }),
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('Invalid profile id');
    expect(CV.findOne).not.toHaveBeenCalled();
  });

  it('returns 204 and logs email click without PII using String(cv._id)', async () => {
    const res = await POST(buildRequest({ channel: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });

    expect(res.status).toBe(204);
    expect(logTalentContactEventOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'contact_email_clicked',
        recruiterId,
        candidateId: cvId,
        dedupeKey: expect.stringMatching(
          new RegExp(`^contact_email_clicked:${recruiterId}:${cvId}:\\d+$`)
        ),
      })
    );
    const call = (logTalentContactEventOnce as jest.Mock).mock.calls[0][0];
    expect(call).not.toHaveProperty('email');
    expect(call).not.toHaveProperty('phone');
  });

  it('rejects invalid channel', async () => {
    const res = await POST(buildRequest({ channel: 'sms' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 404 when CV missing', async () => {
    (CV.findOne as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });
    const res = await POST(buildRequest({ channel: 'phone' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(404);
  });

  it('returns 401 when unauthorized', async () => {
    (requireRole as jest.Mock).mockRejectedValue(new Error('Unauthorized'));
    const res = await POST(buildRequest({ channel: 'email' }), {
      params: Promise.resolve({ id: cvId }),
    });
    expect(res.status).toBe(401);
  });
});
