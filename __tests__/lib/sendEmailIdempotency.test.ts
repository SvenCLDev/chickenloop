/**
 * @jest-environment node
 */

const sendMock = jest.fn().mockResolvedValue({ data: { id: 're_abc' }, error: null });

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: sendMock },
  })),
}));

jest.mock('@/lib/emailRateLimit', () => ({
  checkEmailRateLimit: () => ({ shouldAllow: true }),
  recordEmailSent: jest.fn(),
}));

jest.mock('@/lib/unsubscribeToken', () => ({
  generateUnsubscribeUrl: () => 'https://example.com/unsub',
}));

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

const reservation = {
  reservationId: '22222222-2222-4222-8222-222222222222',
  dedupeKey: 'legacy-validity-2026-12:cat3_confirm:abc',
  idempotencyKey: 'legacy-validity-2026-12:cat3_confirm:abc',
  status: 'submit_prepared',
  claimOwnerId: 'owner',
  claimExpiresAt: null,
  providerCallStartedAt: null,
  providerMessageId: null,
};

jest.mock('@/lib/email/resendAccountQuota', () => ({
  ensureReservationAndPinDay: jest.fn(async () => ({
    ...reservation,
    status: 'intent',
  })),
  reserveQuotaSlot: jest.fn(async () => ({
    ok: true,
    reservation: { ...reservation, status: 'account_reserved' },
  })),
  claimSubmitPrepared: jest.fn(async () => ({
    ...reservation,
    status: 'submit_prepared',
  })),
  buildAndValidatePreparedPayload: jest.fn(
    (params: {
      reservationId: string;
      basePayload: Record<string, unknown>;
    }) => ({
      valid: true,
      payload: {
        ...params.basePayload,
        tags: [{ name: 'cl_rid', value: params.reservationId }],
      },
    })
  ),
  markProviderInflight: jest.fn(async () => ({
    ok: true,
    reservation: {
      ...reservation,
      status: 'provider_inflight',
      providerCallStartedAt: new Date(),
    },
  })),
  markProviderAccepted: jest.fn(async () => ({
    ok: true,
    reservation: {
      ...reservation,
      status: 'committed',
      providerMessageId: 're_abc',
    },
  })),
  markProviderUncertain: jest.fn(),
  releaseQuotaReservation: jest.fn(),
  abandonUnheldReservation: jest.fn(),
  reclaimExpiredLease: jest.fn(),
  commitQuotaReservation: jest.fn(),
  buildPasswordResetDedupeKey: jest.fn((jti: string) => `password_reset:${jti}`),
  deriveDedupeKey: jest.fn(() => 'tx:derived'),
}));

describe('sendEmail Resend idempotencyKey', () => {
  const originalKey = process.env.RESEND_API_KEY;

  beforeEach(() => {
    jest.resetModules();
    sendMock.mockClear();
    sendMock.mockResolvedValue({ data: { id: 're_abc' }, error: null });
    process.env.RESEND_API_KEY = 're_test_key_for_unit';
  });

  afterAll(() => {
    process.env.RESEND_API_KEY = originalKey;
  });

  it('passes reservation idempotencyKey as SDK second argument, not email headers', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');

    await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Test',
      text: 'hello',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3',
      userId: '507f1f77bcf86cd799439011',
      idempotencyKey: 'legacy-validity-2026-12:cat3_confirm:abc',
    });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.headers?.['Idempotency-Key']).toBeUndefined();
    expect(options).toEqual({
      idempotencyKey: 'legacy-validity-2026-12:cat3_confirm:abc',
    });
  });

  it('still passes reservation dedupeKey as Idempotency-Key when caller omits idempotencyKey', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');

    await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Test',
      text: 'hello',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'test',
      dedupeKey: 'legacy-validity-2026-12:cat3_confirm:abc',
    });

    const [, options] = sendMock.mock.calls[0];
    expect(options).toEqual({
      idempotencyKey: 'legacy-validity-2026-12:cat3_confirm:abc',
    });
  });
});
