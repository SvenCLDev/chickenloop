/**
 * @jest-environment node
 */

const quotaSendMock = jest.fn();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: quotaSendMock },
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

const emailPreferencesFindOne = jest.fn();
jest.mock('@/models/EmailPreferences', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => emailPreferencesFindOne(...args),
  },
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(() => ({
      select: () => ({
        lean: async () => ({ role: 'recruiter' }),
      }),
    })),
  },
}));

/** Controllable DB latch for F2 post-inflight stop tests. */
let campaignStopLean: { stopped?: boolean } | null = null;
jest.mock('@/models/CampaignSendControl', () => ({
  __esModule: true,
  CAMPAIGN_GLOBAL_STOP_KEY: 'legacy_validity_campaign_global_stop',
  default: {
    findOne: jest.fn(() => ({
      select: () => ({
        lean: async () => campaignStopLean,
      }),
      lean: async () => campaignStopLean,
    })),
  },
}));

const ensureReservationAndPinDay = jest.fn();
const reserveQuotaSlot = jest.fn();
const claimSubmitPrepared = jest.fn();
const buildAndValidatePreparedPayload = jest.fn();
const markProviderInflight = jest.fn();
const markProviderAccepted = jest.fn();
const markProviderUncertain = jest.fn();
const releaseQuotaReservation = jest.fn();
const abandonUnheldReservation = jest.fn();
const reclaimExpiredLease = jest.fn();
const commitQuotaReservation = jest.fn();
const buildPasswordResetDedupeKey = jest.fn((jti: string) => `password_reset:${jti}`);
const deriveDedupeKey = jest.fn(
  () => 'tx:CRITICAL_TRANSACTIONAL:test:anon:r@example.com:uuid'
);

jest.mock('@/lib/email/resendAccountQuota', () => ({
  ensureReservationAndPinDay: (params: unknown) =>
    ensureReservationAndPinDay(params),
  reserveQuotaSlot: (params: unknown) => reserveQuotaSlot(params),
  claimSubmitPrepared: (params: unknown) => claimSubmitPrepared(params),
  buildAndValidatePreparedPayload: (params: unknown) =>
    buildAndValidatePreparedPayload(params),
  markProviderInflight: (params: unknown) => markProviderInflight(params),
  markProviderAccepted: (params: unknown) => markProviderAccepted(params),
  markProviderUncertain: (params: unknown) => markProviderUncertain(params),
  releaseQuotaReservation: (params: unknown) => releaseQuotaReservation(params),
  abandonUnheldReservation: (params: unknown) =>
    abandonUnheldReservation(params),
  reclaimExpiredLease: (params: unknown) => reclaimExpiredLease(params),
  commitQuotaReservation: (params: unknown) => commitQuotaReservation(params),
  buildPasswordResetDedupeKey: (jti: string) => buildPasswordResetDedupeKey(jti),
  deriveDedupeKey: (params: unknown) =>
  (deriveDedupeKey as (p: unknown) => unknown)(params),
}));

function baseReservation(overrides: Record<string, unknown> = {}) {
  return {
    reservationId: '11111111-1111-4111-8111-111111111111',
    dedupeKey: 'tx:test-key',
    idempotencyKey: 'tx:test-key',
    status: 'account_reserved',
    claimOwnerId: null,
    claimExpiresAt: null,
    providerCallStartedAt: null,
    providerMessageId: null,
    ...overrides,
  };
}

describe('sendEmail quota lifecycle (Q1-B2)', () => {
  const originalKey = process.env.RESEND_API_KEY;
  const originalCampaignEnabled = process.env.CAMPAIGN_SENDS_ENABLED;
  const originalCampaignStopped = process.env.CAMPAIGN_SENDS_STOPPED;
  const originalCat3Approved = process.env.LEGACY_VALIDITY_CAT3_APPROVED;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    campaignStopLean = null;
    process.env.RESEND_API_KEY = 're_test_key_for_unit';
    // Campaign provider-boundary gate: enable for campaign-class cases in this suite.
    process.env.CAMPAIGN_SENDS_ENABLED = 'true';
    delete process.env.CAMPAIGN_SENDS_STOPPED;
    delete process.env.LEGACY_VALIDITY_CAT3_APPROVED;
    // Default: missing preference doc → canSendEmail allows (existing policy).
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => null,
    });
    quotaSendMock.mockResolvedValue({ data: { id: 're_msg_1' }, error: null });

    ensureReservationAndPinDay.mockResolvedValue(baseReservation({ status: 'intent' }));
    reserveQuotaSlot.mockResolvedValue({
      ok: true,
      reservation: baseReservation({ status: 'account_reserved' }),
    });
    claimSubmitPrepared.mockResolvedValue(
      baseReservation({ status: 'submit_prepared', claimOwnerId: 'owner' })
    );
    buildAndValidatePreparedPayload.mockImplementation(
      (params: {
        reservationId: string;
        basePayload: Record<string, unknown>;
        callerTags?: Array<{ name: string; value: string }> | null;
      }) => {
        const tags = (params.callerTags ?? [])
          .filter((t) => t.name !== 'cl_rid')
          .concat([{ name: 'cl_rid', value: params.reservationId }]);
        return {
          valid: true,
          payload: {
            ...params.basePayload,
            tags,
          },
        };
      }
    );
    markProviderInflight.mockResolvedValue({
      ok: true,
      reservation: baseReservation({
        status: 'provider_inflight',
        providerCallStartedAt: new Date(),
      }),
    });
    markProviderAccepted.mockResolvedValue({
      ok: true,
      reservation: baseReservation({
        status: 'committed',
        providerMessageId: 're_msg_1',
      }),
    });
    markProviderUncertain.mockResolvedValue(
      baseReservation({ status: 'uncertain' })
    );
    releaseQuotaReservation.mockResolvedValue({
      ok: true,
      reservation: baseReservation({ status: 'released' }),
    });
    abandonUnheldReservation.mockResolvedValue({
      ok: true,
      reservation: baseReservation({ status: 'released' }),
    });
  });

  afterAll(() => {
    process.env.RESEND_API_KEY = originalKey;
    if (originalCampaignEnabled === undefined) {
      delete process.env.CAMPAIGN_SENDS_ENABLED;
    } else {
      process.env.CAMPAIGN_SENDS_ENABLED = originalCampaignEnabled;
    }
    if (originalCampaignStopped === undefined) {
      delete process.env.CAMPAIGN_SENDS_STOPPED;
    } else {
      process.env.CAMPAIGN_SENDS_STOPPED = originalCampaignStopped;
    }
    if (originalCat3Approved === undefined) {
      delete process.env.LEGACY_VALIDITY_CAT3_APPROVED;
    } else {
      process.env.LEGACY_VALIDITY_CAT3_APPROVED = originalCat3Approved;
    }
  });

  it('reserves, validates cl_rid, marks inflight, then settles on Resend success', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');

    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'status_changed',
      tags: [{ name: 'cl_rid', value: 'caller-override' }, { name: 'keep', value: '1' }],
      dedupeKey: 'tx:explicit-1',
    });

    expect(result).toEqual({
      success: true,
      messageId: 're_msg_1',
      outcome: 'submitted',
    });
    expect(ensureReservationAndPinDay).toHaveBeenCalled();
    expect(reserveQuotaSlot).toHaveBeenCalled();
    expect(claimSubmitPrepared).toHaveBeenCalled();
    expect(buildAndValidatePreparedPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: '11111111-1111-4111-8111-111111111111',
        callerTags: [
          { name: 'cl_rid', value: 'caller-override' },
          { name: 'keep', value: '1' },
        ],
      })
    );
    expect(markProviderInflight).toHaveBeenCalled();
    expect(quotaSendMock).toHaveBeenCalledTimes(1);
    const [payload, requestOptions] = quotaSendMock.mock.calls[0];
    expect(payload.tags).toEqual(
      expect.arrayContaining([
        {
          name: 'cl_rid',
          value: '11111111-1111-4111-8111-111111111111',
        },
      ])
    );
    expect(payload.tags.find((t: { name: string }) => t.name === 'cl_rid').value).not.toBe(
      'caller-override'
    );
    expect(requestOptions).toEqual({ idempotencyKey: 'tx:test-key' });
    expect(markProviderAccepted).toHaveBeenCalledWith(
      expect.objectContaining({
        providerMessageId: 're_msg_1',
      })
    );
    expect(releaseQuotaReservation).not.toHaveBeenCalled();
    expect(markProviderUncertain).not.toHaveBeenCalled();
  });

  it('F1: applicationUpdates=false returns suppressed outcome without quota or Resend', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({
        applicationUpdates: false,
        jobAlerts: 'weekly',
        marketing: false,
      }),
    });

    const { sendEmail, EmailCategory, isProviderAcceptedSendResult } =
      await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'camp:suppress-pref',
      explicitQuotaClass: 'campaign',
    });

    expect(result.success).toBe(true);
    expect(result.outcome).toBe('suppressed');
    expect(result.code).toBe('EMAIL_SUPPRESSED');
    expect(result.messageId).toBeUndefined();
    expect(isProviderAcceptedSendResult(result)).toBe(false);
    expect(ensureReservationAndPinDay).not.toHaveBeenCalled();
    expect(reserveQuotaSlot).not.toHaveBeenCalled();
    expect(quotaSendMock).not.toHaveBeenCalled();
  });

  it('F1: missing preference document still allows send (existing default)', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => null,
    });

    const { canSendEmail, sendEmail, EmailCategory } = await import('@/lib/email');
    const gate = await canSendEmail(
      '507f1f77bcf86cd799439011',
      EmailCategory.IMPORTANT_TRANSACTIONAL,
      'job_validity_campaign_announcement',
    );
    expect(gate).toEqual({ canSend: true });

    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'status_changed',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'tx:missing-pref',
    });

    expect(result.outcome).toBe('submitted');
    expect(result.success).toBe(true);
    expect(result.messageId).toBe('re_msg_1');
    expect(quotaSendMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed on QUOTA_EXHAUSTED without calling Resend', async () => {
    reserveQuotaSlot.mockResolvedValue({
      ok: false,
      code: 'QUOTA_EXHAUSTED',
      error: 'ceiling reached',
      reservation: baseReservation({ status: 'capacity_denied' }),
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:exhausted',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('QUOTA_EXHAUSTED');
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(markProviderInflight).not.toHaveBeenCalled();
  });

  it('releases on pre-provider payload validation failure', async () => {
    buildAndValidatePreparedPayload.mockReturnValue({
      valid: false,
      payload: { from: 'a', to: ['b'], subject: 's' },
      error: 'Invalid or non-unique cl_rid tag during pre-provider validation',
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:bad-tag',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('QUOTA_RESERVE_FAILED');
    expect(markProviderInflight).not.toHaveBeenCalled();
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(releaseQuotaReservation).toHaveBeenCalled();
  });

  it('marks uncertain after provider_inflight when Resend throws', async () => {
    quotaSendMock.mockRejectedValue(new Error('network down'));

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:net-fail',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('QUOTA_UNCERTAIN');
    expect(markProviderUncertain).toHaveBeenCalled();
    expect(releaseQuotaReservation).not.toHaveBeenCalled();
  });

  it('uses buildPasswordResetDedupeKey when passwordResetJti is provided', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');
    await sendEmail({
      to: 'user@example.com',
      subject: 'Reset',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'password_reset',
      passwordResetJti: 'jti-xyz',
    });

    expect(buildPasswordResetDedupeKey).toHaveBeenCalledWith('jti-xyz');
    expect(ensureReservationAndPinDay).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: 'password_reset:jti-xyz',
        category: 'CRITICAL_TRANSACTIONAL',
        eventType: 'password_reset',
      })
    );
  });

  it('returns QUOTA_UNCERTAIN without resend when reservation is already uncertain', async () => {
    reserveQuotaSlot.mockResolvedValue({
      ok: true,
      reservation: baseReservation({ status: 'uncertain' }),
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:already-uncertain',
    });

    expect(result).toEqual({
      success: false,
      error: expect.stringContaining('uncertain'),
      code: 'QUOTA_UNCERTAIN',
      outcome: 'uncertain',
    });
    expect(quotaSendMock).not.toHaveBeenCalled();
  });

  it('blocks when markProviderInflight rejects for campaign deadline and releases pre-provider reservation', async () => {
    markProviderInflight.mockImplementation(async (params: {
      ownerId: string;
      campaignMustBeBefore?: Date;
    }) => {
      // Simulate DB round-trip completing after the deadline.
      expect(params.campaignMustBeBefore).toBeInstanceOf(Date);
      await new Promise((r) => setTimeout(r, 5));
      return {
        ok: false,
        reason: 'campaign_past_deadline',
        reservation: baseReservation({
          status: 'submit_prepared',
          claimOwnerId: params.ownerId,
          providerCallStartedAt: null,
        }),
      };
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Campaign',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      dedupeKey: 'legacy-validity-2026-12:announcement:r1',
      explicitQuotaClass: 'campaign',
      enforceCampaignDeadlineAtProviderBoundary: true,
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('CAMPAIGN_PAST_DEADLINE');
    expect(markProviderInflight).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignMustBeBefore: expect.any(Date),
      }),
    );
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(releaseQuotaReservation).toHaveBeenCalled();
  });

  it('allows campaign send when atomic inflight transition succeeds', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Campaign',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      dedupeKey: 'legacy-validity-2026-12:announcement:r1',
      explicitQuotaClass: 'campaign',
      enforceCampaignDeadlineAtProviderBoundary: true,
    });

    expect(result.success).toBe(true);
    expect(markProviderInflight).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignMustBeBefore: expect.any(Date),
      }),
    );
    expect(quotaSendMock).toHaveBeenCalled();
  });

  it('does not pass campaign deadline to markProviderInflight for ordinary email', async () => {
    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:non-campaign',
    });

    expect(result.success).toBe(true);
    expect(markProviderInflight).toHaveBeenCalledWith(
      expect.not.objectContaining({
        campaignMustBeBefore: expect.anything(),
      }),
    );
    expect(quotaSendMock).toHaveBeenCalled();
  });

  it('does not release when deadline rejection reports provider boundary already crossed', async () => {
    markProviderInflight.mockImplementation(async (params: { ownerId: string }) => ({
      ok: false,
      reason: 'campaign_past_deadline',
      reservation: baseReservation({
        status: 'provider_inflight',
        claimOwnerId: params.ownerId,
        providerCallStartedAt: new Date(),
      }),
    }));

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Campaign',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      dedupeKey: 'legacy-validity-2026-12:announcement:r2',
      explicitQuotaClass: 'campaign',
    });

    expect(result.code).toBe('CAMPAIGN_PAST_DEADLINE');
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(releaseQuotaReservation).not.toHaveBeenCalled();
  });

  it('refuses campaign at provider boundary when sends disabled and releases pre-provider reservation', async () => {
    delete process.env.CAMPAIGN_SENDS_ENABLED;
    claimSubmitPrepared.mockImplementation(async (params: { ownerId: string }) =>
      baseReservation({
        status: 'submit_prepared',
        claimOwnerId: params.ownerId,
        providerCallStartedAt: null,
      }),
    );

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Campaign',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      dedupeKey: 'legacy-validity-2026-12:announcement:r3',
      explicitQuotaClass: 'campaign',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('CAMPAIGN_DISABLED');
    expect(markProviderInflight).not.toHaveBeenCalled();
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(releaseQuotaReservation).toHaveBeenCalled();
  });

  it('ordinary transactional email remains unaffected when campaign gates are off', async () => {
    delete process.env.CAMPAIGN_SENDS_ENABLED;
    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:non-campaign-unaffected',
    });
    expect(result.success).toBe(true);
    expect(quotaSendMock).toHaveBeenCalled();
  });

  it('F2: stop after provider_inflight prevents Resend and does not release quota', async () => {
    process.env.CAMPAIGN_SENDS_ENABLED = 'true';
    // Pre-inflight gate sees not stopped; post-inflight re-check sees stopped.
    let stopChecks = 0;
    const CampaignSendControl = (await import('@/models/CampaignSendControl'))
      .default as unknown as { findOne: jest.Mock };
    CampaignSendControl.findOne.mockImplementation(() => {
      stopChecks += 1;
      const leanDoc = stopChecks >= 2 ? { stopped: true } : null;
      return {
        select: () => ({ lean: async () => leanDoc }),
        lean: async () => leanDoc,
      };
    });

    claimSubmitPrepared.mockImplementation(async (params: { ownerId: string }) =>
      baseReservation({
        status: 'submit_prepared',
        claimOwnerId: params.ownerId,
        providerCallStartedAt: null,
      }),
    );
    markProviderInflight.mockImplementation(async (params: { ownerId: string }) => ({
      ok: true,
      reservation: baseReservation({
        status: 'provider_inflight',
        claimOwnerId: params.ownerId,
        providerCallStartedAt: new Date(),
      }),
    }));

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Campaign',
      text: 'body',
      category: EmailCategory.IMPORTANT_TRANSACTIONAL,
      eventType: 'job_validity_campaign_announcement',
      dedupeKey: 'legacy-validity-2026-12:announcement:f2-stop',
      explicitQuotaClass: 'campaign',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('CAMPAIGN_STOPPED');
    expect(result.outcome).toBe('failed');
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(markProviderUncertain).toHaveBeenCalled();
    expect(releaseQuotaReservation).not.toHaveBeenCalled();
    expect(markProviderAccepted).not.toHaveBeenCalled();
  });

  it('F2: ordinary transactional email ignores DB emergency stop', async () => {
    campaignStopLean = { stopped: true };
    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'body',
      category: EmailCategory.SYSTEM,
      eventType: 'test_email',
      dedupeKey: 'tx:stop-ignored',
    });
    expect(result.success).toBe(true);
    expect(result.outcome).toBe('submitted');
    expect(quotaSendMock).toHaveBeenCalled();
  });

  it('F3: Cat3 CRITICAL with applicationUpdates=true can proceed past preference gate', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: true }),
    });
    process.env.CAMPAIGN_SENDS_ENABLED = 'true';
    process.env.LEGACY_VALIDITY_CAT3_APPROVED = 'true';

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Cat3',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r1',
      explicitQuotaClass: 'campaign',
    });

    expect(result.outcome).toBe('submitted');
    expect(result.messageId).toBe('re_msg_1');
    expect(quotaSendMock).toHaveBeenCalledTimes(1);
  });

  it('F3: Cat3 CRITICAL initial with applicationUpdates=false is suppressed without quota/Resend', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: false }),
    });

    const { sendEmail, EmailCategory, isProviderAcceptedSendResult } =
      await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Cat3',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r-optout',
      explicitQuotaClass: 'campaign',
    });

    expect(result.success).toBe(true);
    expect(result.outcome).toBe('suppressed');
    expect(result.code).toBe('EMAIL_SUPPRESSED');
    expect(result.messageId).toBeUndefined();
    expect(isProviderAcceptedSendResult(result)).toBe(false);
    expect(ensureReservationAndPinDay).not.toHaveBeenCalled();
    expect(reserveQuotaSlot).not.toHaveBeenCalled();
    expect(quotaSendMock).not.toHaveBeenCalled();
  });

  it('F3: Cat3 CRITICAL reminder with applicationUpdates=false is suppressed', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: false }),
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Cat3 reminder',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3_reminder',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'legacy-validity-2026-12:cat3_reminder:r-optout',
      explicitQuotaClass: 'campaign',
    });

    expect(result.outcome).toBe('suppressed');
    expect(result.code).toBe('EMAIL_SUPPRESSED');
    expect(quotaSendMock).not.toHaveBeenCalled();
  });

  it('F3: Cat3 CRITICAL with missing preference document still allows (default)', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => null,
    });
    process.env.CAMPAIGN_SENDS_ENABLED = 'true';
    process.env.LEGACY_VALIDITY_CAT3_APPROVED = 'true';

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Cat3',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r-missing',
      explicitQuotaClass: 'campaign',
    });

    expect(result.outcome).toBe('submitted');
    expect(quotaSendMock).toHaveBeenCalledTimes(1);
  });

  it('F3: Cat3 preference lookup failure blocks send (fail closed)', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => {
        throw new Error('mongo unavailable');
      },
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'recruiter@example.com',
      subject: 'Cat3',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'job_validity_campaign_cat3',
      userId: '507f1f77bcf86cd799439011',
      dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r-lookup-fail',
      explicitQuotaClass: 'campaign',
    });

    expect(result.success).toBe(false);
    expect(result.outcome).toBe('failed');
    expect(result.code).toBe('PREFERENCE_LOOKUP_FAILED');
    expect(result.messageId).toBeUndefined();
    expect(quotaSendMock).not.toHaveBeenCalled();
    expect(ensureReservationAndPinDay).not.toHaveBeenCalled();
  });

  it('F3: unrelated CRITICAL_TRANSACTIONAL (password_reset) ignores applicationUpdates=false', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: false }),
    });

    const { sendEmail, EmailCategory } = await import('@/lib/email');
    const result = await sendEmail({
      to: 'user@example.com',
      subject: 'Reset',
      text: 'body',
      category: EmailCategory.CRITICAL_TRANSACTIONAL,
      eventType: 'password_reset',
      userId: '507f1f77bcf86cd799439011',
      passwordResetJti: 'jti-f3-unrelated',
    });

    expect(result.outcome).toBe('submitted');
    expect(result.messageId).toBe('re_msg_1');
    expect(quotaSendMock).toHaveBeenCalledTimes(1);
  });
});
