/**
 * @jest-environment node
 */

const mockRequireRole = jest.fn();
const mockSendTestEmail = jest.fn();
const mockIsEmailConfigured = jest.fn();

jest.mock('@/lib/auth', () => ({
  requireRole: (...args: unknown[]) => mockRequireRole(...args),
}));

jest.mock('@/lib/email', () => ({
  sendTestEmail: (...args: unknown[]) => mockSendTestEmail(...args),
  isEmailConfigured: (...args: unknown[]) => mockIsEmailConfigured(...args),
}));

import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/email/test/route';

describe('/api/email/test admin gate', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousVercel = process.env.VERCEL_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.VERCEL_ENV;
    mockIsEmailConfigured.mockReturnValue(true);
    mockSendTestEmail.mockResolvedValue({
      success: true,
      messageId: 're_test',
    });
    mockRequireRole.mockResolvedValue({
      userId: 'admin-1',
      role: 'admin',
    });
  });

  afterAll(() => {
    process.env.VERCEL_ENV = previousVercel;
    void previousNodeEnv;
  });

  function makeRequest(body?: Record<string, unknown>): NextRequest {
    return new NextRequest('http://localhost/api/email/test', {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  it('rejects unauthenticated callers', async () => {
    mockRequireRole.mockRejectedValue(new Error('Unauthorized'));
    const res = await POST(makeRequest({ email: 'a@example.com' }));
    expect(res.status).toBe(401);
    expect(mockSendTestEmail).not.toHaveBeenCalled();
  });

  it('rejects authenticated non-admin callers', async () => {
    mockRequireRole.mockRejectedValue(new Error('Forbidden'));
    const res = await POST(makeRequest({ email: 'a@example.com' }));
    expect(res.status).toBe(403);
    expect(mockSendTestEmail).not.toHaveBeenCalled();
  });

  it('allows authenticated admin callers in non-production', async () => {
    const res = await POST(makeRequest({ email: 'a@example.com' }));
    expect(res.status).toBe(200);
    expect(mockRequireRole).toHaveBeenCalledWith(
      expect.anything(),
      ['admin'],
    );
    expect(mockSendTestEmail).toHaveBeenCalledWith('a@example.com');
  });

  it('is disabled in production', async () => {
    process.env.VERCEL_ENV = 'production';
    const res = await POST(makeRequest({ email: 'a@example.com' }));
    expect(res.status).toBe(404);
    expect(mockRequireRole).not.toHaveBeenCalled();
    expect(mockSendTestEmail).not.toHaveBeenCalled();
  });

  it('GET is also admin-only and production-disabled', async () => {
    process.env.VERCEL_ENV = 'production';
    const res = await GET(makeRequest());
    expect(res.status).toBe(404);
  });
});
