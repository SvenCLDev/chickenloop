/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/jobs/confirm/[token]/route';
import * as tokenModule from '@/lib/jobs/jobConfirmToken';
import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/lib/jobs/jobConfirmToken', () => ({
  peekJobConfirmToken: jest.fn(),
  consumeJobConfirmToken: jest.fn(),
  hashJobConfirmToken: jest.fn(() => 'hash'),
}));

jest.mock('@/lib/jobs/campaignDigestConfirmToken', () => ({
  peekCampaignDigestConfirmToken: jest.fn(async () => ({
    status: 'not_found',
    error: 'Invalid confirmation link',
    code: 'NOT_FOUND',
  })),
  consumeCampaignDigestConfirmToken: jest.fn(),
}));

jest.mock('@/lib/revalidateJobs', () => ({
  revalidateJobPages: jest.fn(),
}));

jest.mock('@/models/JobConfirmToken', () => ({
  __esModule: true,
  JOB_CONFIRM_DIGEST_PURPOSE: 'job_validity_campaign_digest',
  default: {
    findOne: jest.fn(() => ({
      select: () => ({
        lean: async () => ({ purpose: 'job_validity_confirm' }),
      }),
    })),
  },
}));

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(() => ({
      select: () => ({
        lean: async () => ({ title: 'Surf Coach', country: 'PT' }),
      }),
    })),
  },
}));

describe('/api/jobs/confirm/[token]', () => {
  const token = 'raw-token-value';
  const nowIso = '2026-07-01T08:00:00.000Z';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('GET returns context and does not consume', async () => {
    (tokenModule.peekJobConfirmToken as jest.Mock).mockResolvedValue({
      status: 'valid',
      jobId: '507f1f77bcf86cd799439011',
      recruiterId: '507f1f77bcf86cd799439012',
      jobTitle: 'Surf Coach',
      closesAt: null,
      validThrough: nowIso,
      effectiveExpiry: nowIso,
      published: true,
      datePosted: '2025-01-01T00:00:00.000Z',
      alreadyConfirmed: false,
    });

    const res = await GET(new NextRequest('http://localhost/api/jobs/confirm/x'), {
      params: Promise.resolve({ token }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.canConfirm).toBe(true);
    expect(body.validityDays).toBe(JOB_VALIDITY_DAYS);
    expect(body.jobTitle).toBe('Surf Coach');
    expect(tokenModule.consumeJobConfirmToken).not.toHaveBeenCalled();
    expect(tokenModule.peekJobConfirmToken).toHaveBeenCalledWith(token);
  });

  it('POST consumes token once and returns success', async () => {
    (tokenModule.consumeJobConfirmToken as jest.Mock).mockResolvedValue({
      ok: true,
      job: {
        _id: '507f1f77bcf86cd799439011',
        datePosted: new Date('2025-01-01T00:00:00.000Z'),
        validThrough: new Date('2026-09-29T08:00:00.000Z'),
        closesAt: null,
        lastConfirmedAt: new Date(nowIso),
        published: true,
        status: 'published',
        expiredAt: null,
      },
    });

    const res = await POST(new NextRequest('http://localhost/api/jobs/confirm/x', { method: 'POST' }), {
      params: Promise.resolve({ token }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.job.datePosted).toBeTruthy();
    expect(tokenModule.consumeJobConfirmToken).toHaveBeenCalledWith(token);
  });

  it('POST returns CLOSING_DATE_PASSED from service', async () => {
    (tokenModule.consumeJobConfirmToken as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      error: 'closing passed',
      code: 'CLOSING_DATE_PASSED',
    });

    const res = await POST(new NextRequest('http://localhost/api/jobs/confirm/x', { method: 'POST' }), {
      params: Promise.resolve({ token }),
    });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('CLOSING_DATE_PASSED');
  });
});
