/**
 * @jest-environment node
 */

const mockSendEmail = jest.fn();

jest.mock('@/lib/email', () => ({
  EmailCategory: {
    CRITICAL_TRANSACTIONAL: 'critical_transactional',
    IMPORTANT_TRANSACTIONAL: 'important_transactional',
    USER_NOTIFICATION: 'user_notification',
    SYSTEM: 'system',
  },
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

import { NextRequest } from 'next/server';
import { POST } from '@/app/api/internal/send-email/route';

describe('POST /api/internal/send-email', () => {
  const previousInternal = process.env.INTERNAL_API_SECRET;
  const previousCron = process.env.CRON_SECRET;
  const previousNodeEnv = process.env.NODE_ENV;
  const previousVercel = process.env.VERCEL_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.INTERNAL_API_SECRET = 'test-internal-secret';
    delete process.env.CRON_SECRET;
    delete process.env.VERCEL_ENV;
    mockSendEmail.mockResolvedValue({ success: true, messageId: 're_1' });
  });

  afterAll(() => {
    process.env.INTERNAL_API_SECRET = previousInternal;
    process.env.CRON_SECRET = previousCron;
    process.env.VERCEL_ENV = previousVercel;
    void previousNodeEnv;
  });

  function makeRequest(
    body: Record<string, unknown>,
    auth?: string | null,
  ): NextRequest {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (auth !== null) {
      headers.authorization =
        auth ?? `Bearer ${process.env.INTERNAL_API_SECRET}`;
    }
    return new NextRequest('http://localhost/api/internal/send-email', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  const validBody = {
    to: 'user@example.com',
    subject: 'Hello',
    html: '<p>hi</p>',
    category: 'important_transactional',
    eventType: 'status_changed',
  };

  it('rejects unauthenticated requests', async () => {
    const res = await POST(makeRequest(validBody, null));
    expect(res.status).toBe(401);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects invalid internal credentials', async () => {
    const res = await POST(makeRequest(validBody, 'Bearer wrong-secret'));
    expect(res.status).toBe(401);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('accepts a valid internal caller', async () => {
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(mockSendEmail).toHaveBeenCalled();
  });

  it('strips caller-supplied explicitQuotaClass so critical cannot be self-assigned', async () => {
    await POST(
      makeRequest({
        ...validBody,
        explicitQuotaClass: 'transactional_critical',
      }),
    );
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.not.objectContaining({
        explicitQuotaClass: expect.anything(),
      }),
    );
    const arg = mockSendEmail.mock.calls[0][0];
    expect(arg.explicitQuotaClass).toBeUndefined();
  });

  it('rejects caller-supplied critical password_reset category/eventType', async () => {
    const res = await POST(
      makeRequest({
        ...validBody,
        category: 'critical_transactional',
        eventType: 'password_reset',
      }),
    );
    expect(res.status).toBe(400);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects eventType not on the internal allowlist', async () => {
    const res = await POST(
      makeRequest({ ...validBody, eventType: 'job_alert' }),
    );
    expect(res.status).toBe(400);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects invalid category', async () => {
    const res = await POST(
      makeRequest({ ...validBody, category: 'not_a_real_category' }),
    );
    expect(res.status).toBe(400);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('fails closed in production when secret is missing', async () => {
    delete process.env.INTERNAL_API_SECRET;
    delete process.env.CRON_SECRET;
    process.env.VERCEL_ENV = 'production';

    const res = await POST(makeRequest(validBody, null));
    expect(res.status).toBe(401);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
