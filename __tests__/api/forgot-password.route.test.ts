/**
 * @jest-environment node
 */

const mockSendEmail = jest.fn();
const mockEnforce = jest.fn();
const mockFindOne = jest.fn();

jest.mock('@/lib/email', () => ({
  EmailCategory: {
    CRITICAL_TRANSACTIONAL: 'critical_transactional',
    IMPORTANT_TRANSACTIONAL: 'important_transactional',
    USER_NOTIFICATION: 'user_notification',
    SYSTEM: 'system',
  },
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

jest.mock('@/lib/passwordResetRateLimit', () => ({
  clientIpFromRequest: () => '198.51.100.10',
  enforcePasswordResetRateLimit: (...args: unknown[]) => mockEnforce(...args),
}));

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockFindOne(...args),
  },
}));

jest.mock('@/lib/baseUrlForAuthEmails', () => ({
  getBaseUrlForAuthEmails: () => 'https://www.chickenloop.com',
}));

import { NextRequest } from 'next/server';
import { POST } from '@/app/api/auth/forgot-password/route';

const GENERIC =
  'If an account exists with that email, a password reset link has been sent.';

describe('POST /api/auth/forgot-password anti-enumeration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnforce.mockResolvedValue({ allowed: true });
    mockFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });
    mockSendEmail.mockResolvedValue({ success: true, messageId: 're_1' });
  });

  function makeRequest(email: string): NextRequest {
    return new NextRequest('http://localhost/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
  }

  it('returns generic success for unknown email', async () => {
    const res = await POST(makeRequest('unknown@example.com'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: GENERIC });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('returns the same generic success for known email with successful send', async () => {
    mockFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: '507f1f77bcf86cd799439011',
          email: 'known@example.com',
          name: 'Known',
        }),
      }),
    });

    const res = await POST(makeRequest('known@example.com'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: GENERIC });
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'password_reset',
        passwordResetJti: expect.any(String),
      }),
    );
  });

  it('returns the same generic success when provider send fails for a known email', async () => {
    mockFindOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: '507f1f77bcf86cd799439011',
          email: 'known@example.com',
          name: 'Known',
        }),
      }),
    });
    mockSendEmail.mockResolvedValue({
      success: false,
      error: 'quota exhausted',
    });

    const res = await POST(makeRequest('known@example.com'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: GENERIC });
  });

  it('still returns generic success when rate-limited', async () => {
    mockEnforce.mockResolvedValue({
      allowed: false,
      reason: 'rate_limited',
    });
    const res = await POST(makeRequest('anyone@example.com'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: GENERIC });
    expect(mockFindOne).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
