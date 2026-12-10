/**
 * @jest-environment node
 */

jest.mock('@/lib/email', () => ({
  EmailCategory: {
    CRITICAL_TRANSACTIONAL: 'critical_transactional',
    IMPORTANT_TRANSACTIONAL: 'important_transactional',
    USER_NOTIFICATION: 'user_notification',
    SYSTEM: 'system',
  },
  sendEmail: jest.fn(),
  // Mirrors lib/email.ts isProviderAcceptedSendResult for F1 campaign accounting.
  isProviderAcceptedSendResult: (result: {
    success?: boolean;
    messageId?: string;
    outcome?: string;
    code?: string;
  }) => {
    if (result.outcome === 'suppressed') return false;
    if (result.outcome === 'failed' || result.outcome === 'uncertain') return false;
    if (result.code === 'EMAIL_SUPPRESSED') return false;
    if (result.outcome === 'submitted') return true;
    return Boolean(result.success && result.messageId);
  },
}));

jest.mock('@/lib/email/campaignEmailLedger', () => ({
  prepareCampaignSendAttempt: jest.fn(),
  markCampaignLedgerSubmitted: jest.fn(),
  markCampaignLedgerFailed: jest.fn(),
  markCampaignLedgerUncertain: jest.fn(),
  guardCampaignProviderSubmission: jest.fn(),
  acquireCampaignSubmissionFence: jest.fn(),
  sanitizeLedgerError: (s: string) => s,
}));

jest.mock('@/lib/email/recruiterEmailHealth', () => ({
  isEmailSuppressedForCampaignSend: jest.fn(),
}));

const evaluateCat3CampaignApplicationUpdates = jest.fn();
jest.mock('@/lib/email/legacyValidityCampaignPreferences', () => ({
  evaluateCat3CampaignApplicationUpdates: (...args: unknown[]) =>
    evaluateCat3CampaignApplicationUpdates(...args),
  isLegacyValidityCat3PreferenceWave: (wave: string) =>
    wave === 'cat3_confirm' || wave === 'cat3_reminder',
  isLegacyValidityCat3PreferenceEvent: (eventType: string) =>
    eventType === 'job_validity_campaign_cat3' ||
    eventType === 'job_validity_campaign_cat3_reminder',
}));

const resolveCampaignPosterEmail = jest.fn();
jest.mock('@/lib/email/resolveCampaignPosterEmail', () => ({
  resolveCampaignPosterEmail: (...args: unknown[]) =>
    resolveCampaignPosterEmail(...args),
}));

const evaluateCat2AnnouncementSendEligibility = jest.fn();
jest.mock('@/lib/jobs/cat2EligibleJobs', () => ({
  evaluateCat2AnnouncementSendEligibility: (...args: unknown[]) =>
    evaluateCat2AnnouncementSendEligibility(...args),
}));

jest.mock('@/models/CampaignEmailLedger', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    updateOne: jest.fn(),
  },
}));

import { sendEmail } from '@/lib/email';
import {
  executePreparedCampaignLedgerSend,
  runCampaignSendBatch,
} from '@/lib/email/sendLegacyValidityCampaign';
import {
  guardCampaignProviderSubmission,
  markCampaignLedgerFailed,
  markCampaignLedgerSubmitted,
  markCampaignLedgerUncertain,
  prepareCampaignSendAttempt,
} from '@/lib/email/campaignEmailLedger';
import { isEmailSuppressedForCampaignSend } from '@/lib/email/recruiterEmailHealth';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';

const mockedSendEmail = sendEmail as jest.Mock;
const mockedPrepare = prepareCampaignSendAttempt as jest.Mock;
const mockedSubmitted = markCampaignLedgerSubmitted as jest.Mock;
const mockedFailed = markCampaignLedgerFailed as jest.Mock;
const mockedUncertain = markCampaignLedgerUncertain as jest.Mock;
const mockedGuard = guardCampaignProviderSubmission as jest.Mock;
const mockedSuppressed = isEmailSuppressedForCampaignSend as jest.Mock;
const mockedCat3Pref = evaluateCat3CampaignApplicationUpdates as jest.Mock;
const mockedResolvePosterEmail = resolveCampaignPosterEmail as jest.Mock;
const mockedCat2Eligibility = evaluateCat2AnnouncementSendEligibility as jest.Mock;
const mockedLedger = CampaignEmailLedger as unknown as {
  findOne: jest.Mock;
  updateOne: jest.Mock;
};

const baseItem = {
  wave: 'announcement' as const,
  recruiterId: '507f1f77bcf86cd799439011',
  recruiterEmail: 'recruiter@example.com',
  subject: 'Policy update',
  html: '<p>hi</p>',
  text: 'hi',
  now: new Date('2026-12-10T12:00:00.000Z'),
};

describe('campaign ledger send + account quota wiring', () => {
  const previousEnabled = process.env.CAMPAIGN_SENDS_ENABLED;
  const previousStopped = process.env.CAMPAIGN_SENDS_STOPPED;
  const previousCap = process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;
  const previousCat3Approved = process.env.LEGACY_VALIDITY_CAT3_APPROVED;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CAMPAIGN_SENDS_ENABLED = 'true';
    delete process.env.CAMPAIGN_SENDS_STOPPED;
    process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = '100';
    process.env.LEGACY_VALIDITY_CAT3_APPROVED = 'true';
    mockedSuppressed.mockResolvedValue(false);
    mockedCat3Pref.mockResolvedValue({ status: 'allow' });
    mockedResolvePosterEmail.mockImplementation(
      async (params: { recruiterId: string; suppliedEmail?: string }) => ({
        ok: true,
        recruiterId: params.recruiterId,
        email:
          typeof params.suppliedEmail === 'string' && params.suppliedEmail.trim()
            ? params.suppliedEmail.trim().toLowerCase()
            : 'recruiter@example.com',
      }),
    );
    mockedCat2Eligibility.mockResolvedValue({
      ok: true,
      status: 'eligible',
      cat2JobIds: ['507f1f77bcf86cd7994390aa'],
    });
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });
    mockedPrepare.mockResolvedValue({
      ok: true,
      dedupeKey: 'legacy-validity-2026-12:announcement:507f1f77bcf86cd799439011',
      claimId: 'claim-1',
      utcBudgetDay: '2026-12-10',
      alreadySent: false,
      idempotencyKey: 'legacy-validity-2026-12:announcement:507f1f77bcf86cd799439011',
    });
    mockedSendEmail.mockResolvedValue({
      success: true,
      messageId: 're_camp_1',
      outcome: 'submitted',
    });
    mockedSubmitted.mockResolvedValue(true);
    mockedFailed.mockResolvedValue(undefined);
    mockedUncertain.mockResolvedValue(true);
    mockedGuard.mockImplementation(() => undefined);
  });

  afterAll(() => {
    if (previousEnabled === undefined) delete process.env.CAMPAIGN_SENDS_ENABLED;
    else process.env.CAMPAIGN_SENDS_ENABLED = previousEnabled;
    if (previousStopped === undefined) delete process.env.CAMPAIGN_SENDS_STOPPED;
    else process.env.CAMPAIGN_SENDS_STOPPED = previousStopped;
    if (previousCap === undefined) delete process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;
    else process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = previousCap;
    if (previousCat3Approved === undefined) {
      delete process.env.LEGACY_VALIDITY_CAT3_APPROVED;
    } else {
      process.env.LEGACY_VALIDITY_CAT3_APPROVED = previousCat3Approved;
    }
  });

  it('passes campaign dedupeKey and explicitQuotaClass to sendEmail', async () => {
    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(true);
    expect(mockedResolvePosterEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        recruiterId: baseItem.recruiterId,
        suppliedEmail: baseItem.recruiterEmail,
      }),
    );
    expect(mockedSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'recruiter@example.com',
        userId: baseItem.recruiterId,
        dedupeKey:
          'legacy-validity-2026-12:announcement:507f1f77bcf86cd799439011',
        idempotencyKey:
          'legacy-validity-2026-12:announcement:507f1f77bcf86cd799439011',
        explicitQuotaClass: 'campaign',
        eventType: 'job_validity_campaign_announcement',
      }),
    );
    expect(mockedSubmitted).toHaveBeenCalled();
  });

  it('uses resolved poster email as sendEmail to, ignoring a different supplied address only after resolver ok', async () => {
    mockedResolvePosterEmail.mockResolvedValue({
      ok: true,
      recruiterId: baseItem.recruiterId,
      email: 'poster-from-user@example.com',
    });

    await executePreparedCampaignLedgerSend({
      ...baseItem,
      recruiterEmail: 'caller-supplied@example.com',
    });

    expect(mockedSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'poster-from-user@example.com',
        userId: baseItem.recruiterId,
      }),
    );
  });

  it('fails closed on poster email resolution without prepare, send, or budget', async () => {
    mockedResolvePosterEmail.mockResolvedValue({
      ok: false,
      kind: 'not_found',
      retryable: false,
      code: 'POSTER_USER_NOT_FOUND',
      error: 'Campaign poster User not found for recruiterId',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 'skipped_terminal',
        code: 'POSTER_USER_NOT_FOUND',
      }),
    );
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedFailed).not.toHaveBeenCalled();
    expect(mockedSuppressed).not.toHaveBeenCalled();
  });

  it('treats poster email lookup failure as retryable failed without provider/budget', async () => {
    mockedResolvePosterEmail.mockResolvedValue({
      ok: false,
      kind: 'lookup_failed',
      retryable: true,
      code: 'POSTER_EMAIL_LOOKUP_FAILED',
      error: 'Failed to load campaign poster User email',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('failed');
    expect(result.code).toBe('POSTER_EMAIL_LOOKUP_FAILED');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('resolves poster email for Cat2 announcement, Cat3 confirm, and Cat3 reminder', async () => {
    for (const wave of ['announcement', 'cat3_confirm', 'cat3_reminder'] as const) {
      mockedResolvePosterEmail.mockClear();
      mockedPrepare.mockClear();
      mockedSendEmail.mockClear();

      if (wave === 'announcement') {
        await executePreparedCampaignLedgerSend(baseItem);
        expect(mockedResolvePosterEmail).toHaveBeenCalled();
        expect(mockedSendEmail).toHaveBeenCalledWith(
          expect.objectContaining({ to: 'recruiter@example.com' }),
        );
      } else {
        // Stop at F3 suppress so we do not need Cat3 digest mocks.
        mockedCat3Pref.mockResolvedValueOnce({
          status: 'suppress',
          reason: 'User has disabled application update emails',
        });
        await executePreparedCampaignLedgerSend({
          ...baseItem,
          wave,
          subject: undefined,
          html: undefined,
          text: undefined,
        });
        expect(mockedResolvePosterEmail).toHaveBeenCalledWith(
          expect.objectContaining({ recruiterId: baseItem.recruiterId }),
        );
        expect(mockedPrepare).not.toHaveBeenCalled();
        expect(mockedSendEmail).not.toHaveBeenCalled();
      }
    }
  });

  it('defers and stops batch on QUOTA_EXHAUSTED', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      code: 'QUOTA_EXHAUSTED',
      error: 'ceiling',
    });

    const summary = await runCampaignSendBatch({
      items: [
        baseItem,
        {
          ...baseItem,
          recruiterId: '507f1f77bcf86cd799439012',
          recruiterEmail: 'second@example.com',
        },
      ],
    });

    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'budget_deferred',
        errorCode: 'QUOTA_EXHAUSTED',
        releaseBudgetIfPreSubmit: true,
      }),
    );
    expect(summary.stoppedReason).toBe('quota_exhausted');
    expect(summary.processed).toBe(1);
    expect(summary.deferred).toBe(1);
    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
  });

  it('marks uncertain without releasing budget on QUOTA_UNCERTAIN', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      code: 'QUOTA_UNCERTAIN',
      error: 'timeout',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result).toEqual(
      expect.objectContaining({ ok: false, status: 'uncertain' }),
    );
    expect(mockedUncertain).toHaveBeenCalled();
    expect(mockedFailed).not.toHaveBeenCalled();
  });

  it('skips suppressed recipients without calling sendEmail', async () => {
    mockedSuppressed.mockResolvedValue(true);

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_suppressed');
    expect(result.error).toBe('Recipient suppressed for campaign sends');
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    // F4: no ledger write before claim ownership
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
  });

  it('F4: health suppression cannot overwrite an active claimed ledger row', async () => {
    const activeClaim = {
      status: 'claimed',
      claimId: 'claim-health-worker-a',
      claimExpiresAt: new Date('2026-12-10T12:05:00.000Z'),
    };
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(activeClaim),
    });
    mockedSuppressed.mockResolvedValue(true);

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(activeClaim.status).toBe('claimed');
    expect(activeClaim.claimId).toBe('claim-health-worker-a');
    expect(activeClaim.claimExpiresAt.toISOString()).toBe(
      '2026-12-10T12:05:00.000Z',
    );
  });

  it('F4: health suppression cannot overwrite submit_fenced ownership', async () => {
    const fenced = {
      status: 'submit_fenced',
      claimId: 'claim-health-fenced',
      claimExpiresAt: new Date('2026-12-10T12:10:00.000Z'),
      submissionFenceAt: new Date('2026-12-10T12:01:00.000Z'),
      providerMessageId: null,
    };
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(fenced),
    });
    mockedSuppressed.mockResolvedValue(true);

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    expect(fenced.status).toBe('submit_fenced');
    expect(fenced.claimId).toBe('claim-health-fenced');
    expect(fenced.claimExpiresAt.toISOString()).toBe(
      '2026-12-10T12:10:00.000Z',
    );
    expect(fenced.submissionFenceAt.toISOString()).toBe(
      '2026-12-10T12:01:00.000Z',
    );
  });

  it('F4: health suppression does not regress submitted or uncertain rows', async () => {
    mockedSuppressed.mockResolvedValue(true);

    for (const row of [
      {
        status: 'submitted',
        claimId: null,
        providerMessageId: 're_submitted_1',
        providerSubmittedAt: new Date('2026-12-10T11:00:00.000Z'),
      },
      {
        status: 'uncertain',
        claimId: null,
        providerMessageId: 're_uncertain_1',
        providerSubmittedAt: new Date('2026-12-10T11:30:00.000Z'),
      },
    ]) {
      mockedLedger.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue(row),
      });
      mockedLedger.updateOne.mockClear();

      const result = await executePreparedCampaignLedgerSend(baseItem);

      expect(result.status).toBe('skipped_suppressed');
      expect(mockedLedger.updateOne).not.toHaveBeenCalled();
      expect(mockedSendEmail).not.toHaveBeenCalled();
      expect(row.providerMessageId).toBeTruthy();
      expect(row.providerSubmittedAt).toBeInstanceOf(Date);
    }
  });

  it('F4: health suppression with no ledger entry skips without creating submitted record', async () => {
    mockedSuppressed.mockResolvedValue(true);
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
  });

  it('F1: preference suppress (success:true + outcome suppressed) is not ledger submitted', async () => {
    mockedSendEmail.mockResolvedValue({
      success: true,
      messageId: undefined,
      outcome: 'suppressed',
      code: 'EMAIL_SUPPRESSED',
      error: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('skipped_suppressed');
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedUncertain).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'suppressed',
        errorCode: 'EMAIL_SUPPRESSED',
        releaseBudgetIfPreSubmit: true,
      }),
    );
    // No provider message id / submitted path — suppress must not consume quota layers.
    expect(mockedFailed.mock.calls[0][0]).not.toHaveProperty('providerMessageId');
    expect(mockedSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ explicitQuotaClass: 'campaign' }),
    );
  });

  it('F1: definite provider failure marks ledger failed and does not submit', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      outcome: 'failed',
      code: 'QUOTA_RESERVE_FAILED',
      error: 'reserve failed',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedUncertain).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorCode: 'QUOTA_RESERVE_FAILED',
        releaseBudgetIfPreSubmit: true,
      }),
    );
  });

  it('F1: success without messageId and without suppress outcome is not treated as submitted', async () => {
    mockedSendEmail.mockResolvedValue({
      success: true,
      messageId: undefined,
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(mockedSubmitted).not.toHaveBeenCalled();
  });

  it('F1: accepted Resend submission still marks ledger submitted', async () => {
    mockedSendEmail.mockResolvedValue({
      success: true,
      messageId: 're_accepted_1',
      outcome: 'submitted',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(true);
    expect(result.status).toBe('submitted');
    expect(mockedSubmitted).toHaveBeenCalledWith(
      expect.objectContaining({
        providerMessageId: 're_accepted_1',
      }),
    );
  });

  it('skips already submitted/uncertain ledger rows', async () => {
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ status: 'uncertain' }),
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_terminal');
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('blocks provider submission when deadline guard fires after preparation', async () => {
    mockedGuard.mockImplementation(() => {
      throw new Error('Campaign send refused: past deadline');
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 'past_deadline',
        stopBatch: true,
      }),
    );
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'PAST_DEADLINE',
        releaseBudgetIfPreSubmit: true,
      }),
    );
  });

  it('maps CAMPAIGN_PAST_DEADLINE from sendEmail to past_deadline without relying on stale input.now', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      code: 'CAMPAIGN_PAST_DEADLINE',
      error: 'Campaign send refused: past deadline',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      // Stale "still before deadline" clock must not bypass sendEmail boundary check.
      now: new Date('2020-01-01T00:00:00.000Z'),
    });

    expect(mockedGuard).toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 'past_deadline',
        stopBatch: true,
        code: 'CAMPAIGN_PAST_DEADLINE',
      }),
    );
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'PAST_DEADLINE',
        releaseBudgetIfPreSubmit: true,
      }),
    );
  });

  it('passes enforceCampaignDeadlineAtProviderBoundary to sendEmail', async () => {
    await executePreparedCampaignLedgerSend(baseItem);
    expect(mockedSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        explicitQuotaClass: 'campaign',
        enforceCampaignDeadlineAtProviderBoundary: true,
      }),
    );
  });

  it('F2: CAMPAIGN_STOPPED blocks announcement and releases pre-submit budget', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      code: 'CAMPAIGN_STOPPED',
      outcome: 'failed',
      error: 'Campaign sends stopped',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('campaign_stopped');
    expect(result.stopBatch).toBe(true);
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'CAMPAIGN_STOPPED',
        releaseBudgetIfPreSubmit: true,
        status: 'failed',
      }),
    );
  });

  it('F2: env stop blocks Cat3 and announcement at execute start (retry blocked)', async () => {
    process.env.CAMPAIGN_SENDS_STOPPED = 'true';

    const announcement = await executePreparedCampaignLedgerSend(baseItem);
    expect(announcement.status).toBe('campaign_stopped');
    expect(announcement.stopBatch).toBe(true);

    const cat3 = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_confirm',
      subject: undefined,
      html: undefined,
      text: undefined,
    });
    expect(cat3.status).toBe('campaign_stopped');
    expect(cat3.stopBatch).toBe(true);

    const reminder = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_reminder',
      subject: undefined,
      html: undefined,
      text: undefined,
    });
    expect(reminder.status).toBe('campaign_stopped');

    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();

    delete process.env.CAMPAIGN_SENDS_STOPPED;
  });

  it('F2: concurrent-style second worker observes stop (batch stops)', async () => {
    mockedSendEmail
      .mockResolvedValueOnce({
        success: true,
        messageId: 're_1',
        outcome: 'submitted',
      })
      .mockResolvedValueOnce({
        success: false,
        code: 'CAMPAIGN_STOPPED',
        outcome: 'failed',
        error: 'stopped',
      });

    const summary = await runCampaignSendBatch({
      items: [
        baseItem,
        {
          ...baseItem,
          recruiterId: '507f1f77bcf86cd799439012',
          recruiterEmail: 'second@example.com',
        },
      ],
    });

    expect(summary.stoppedReason).toBe('campaign_stopped');
    expect(summary.submitted).toBe(1);
    expect(mockedSendEmail).toHaveBeenCalledTimes(2);
  });

  it('F2: uncertain recovery path is not auto-retried (skipped_terminal)', async () => {
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ status: 'uncertain' }),
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);
    expect(result.status).toBe('skipped_terminal');
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('F3: Cat3 confirm with applicationUpdates=false is suppressed before prepare without ledger mutation', async () => {
    mockedCat3Pref.mockResolvedValue({
      status: 'suppress',
      reason: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_confirm',
      subject: undefined,
      html: undefined,
      text: undefined,
    });

    expect(result.status).toBe('skipped_suppressed');
    expect(result.code).toBe('EMAIL_SUPPRESSED');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    // Pre-claim: do not write suppressed (avoids racing claimed/submit_fenced workers).
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
  });

  it('F3: Cat3 reminder with applicationUpdates=false is suppressed without ledger mutation', async () => {
    mockedCat3Pref.mockResolvedValue({
      status: 'suppress',
      reason: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_reminder',
      subject: undefined,
      html: undefined,
      text: undefined,
    });

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
  });

  it('F3: early Cat3 opt-out cannot overwrite an active claimed ledger row', async () => {
    const activeClaim = {
      status: 'claimed',
      claimId: 'claim-active-worker-a',
      claimExpiresAt: new Date('2026-12-10T12:05:00.000Z'),
    };
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(activeClaim),
    });
    mockedCat3Pref.mockResolvedValue({
      status: 'suppress',
      reason: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_confirm',
      subject: undefined,
      html: undefined,
      text: undefined,
    });

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    // Existing claim fields must remain untouched (no mutation attempted).
    expect(activeClaim.status).toBe('claimed');
    expect(activeClaim.claimId).toBe('claim-active-worker-a');
    expect(activeClaim.claimExpiresAt.toISOString()).toBe(
      '2026-12-10T12:05:00.000Z',
    );
  });

  it('F3: early Cat3 opt-out cannot overwrite submit_fenced (provider-bound) ledger row', async () => {
    const fenced = {
      status: 'submit_fenced',
      claimId: 'claim-fenced-worker-a',
      claimExpiresAt: new Date('2026-12-10T12:10:00.000Z'),
      submissionFenceAt: new Date('2026-12-10T12:01:00.000Z'),
    };
    mockedLedger.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(fenced),
    });
    mockedCat3Pref.mockResolvedValue({
      status: 'suppress',
      reason: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_reminder',
      subject: undefined,
      html: undefined,
      text: undefined,
    });

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    expect(fenced.status).toBe('submit_fenced');
    expect(fenced.claimId).toBe('claim-fenced-worker-a');
    expect(fenced.claimExpiresAt.toISOString()).toBe(
      '2026-12-10T12:10:00.000Z',
    );
  });

  it('F3: Cat3 preference lookup failure is retryable failed (not suppressed)', async () => {
    mockedCat3Pref.mockResolvedValue({
      status: 'fail_closed',
      reason: 'Failed to load email preferences for Cat3 campaign',
    });

    const result = await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_confirm',
      subject: undefined,
      html: undefined,
      text: undefined,
    });

    expect(result.status).toBe('failed');
    expect(result.code).toBe('PREFERENCE_LOOKUP_FAILED');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedLedger.updateOne).not.toHaveBeenCalled();
  });

  it('F3: announcement wave does not use Cat3 preference helper', async () => {
    await executePreparedCampaignLedgerSend(baseItem);
    expect(mockedCat3Pref).not.toHaveBeenCalled();
    expect(mockedSubmitted).toHaveBeenCalled();
  });

  it('F3: post-prepare Cat3 suppress releases campaign budget and is not submitted', async () => {
    mockedCat3Pref.mockResolvedValue({ status: 'allow' });
    // Prefer announcement-style content path after prepare; simulate Cat3 suppress
    // result from sendEmail (defense-in-depth) with budget already claimed.
    mockedSendEmail.mockResolvedValue({
      success: true,
      outcome: 'suppressed',
      code: 'EMAIL_SUPPRESSED',
      error: 'User has disabled application update emails',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_suppressed');
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'suppressed',
        errorCode: 'EMAIL_SUPPRESSED',
        releaseBudgetIfPreSubmit: true,
      }),
    );
    expect(mockedFailed.mock.calls[0][0]).not.toHaveProperty('providerMessageId');
  });

  it('F3: PREFERENCE_LOOKUP_FAILED after prepare releases budget as failed not suppressed', async () => {
    mockedSendEmail.mockResolvedValue({
      success: false,
      outcome: 'failed',
      code: 'PREFERENCE_LOOKUP_FAILED',
      error: 'Failed to load email preferences for Cat3 campaign',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('failed');
    expect(result.code).toBe('PREFERENCE_LOOKUP_FAILED');
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorCode: 'PREFERENCE_LOOKUP_FAILED',
        releaseBudgetIfPreSubmit: true,
      }),
    );
  });

  it('Cat2: ineligible announcement skips without prepare, send, or poster-email lookup', async () => {
    mockedCat2Eligibility.mockResolvedValue({
      ok: false,
      status: 'not_eligible',
      reason: 'no_cat2_jobs',
      retryable: false,
      code: 'CAT2_NO_QUALIFYING_JOBS',
      error: 'No qualifying Cat2 jobs at send-time re-query',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 'no_jobs',
        code: 'CAT2_NO_QUALIFYING_JOBS',
      }),
    );
    expect(mockedCat2Eligibility).toHaveBeenCalledWith(
      expect.objectContaining({ recruiterId: baseItem.recruiterId }),
    );
    expect(mockedResolvePosterEmail).not.toHaveBeenCalled();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(mockedSubmitted).not.toHaveBeenCalled();
    expect(mockedFailed).not.toHaveBeenCalled();
  });

  it('Cat2: mixed poster excluded from announcement without claim or quota', async () => {
    mockedCat2Eligibility.mockResolvedValue({
      ok: false,
      status: 'not_eligible',
      reason: 'has_cat3_jobs',
      retryable: false,
      code: 'CAT2_EXCLUDED_HAS_CAT3',
      error: 'Poster has qualifying Cat3 jobs; Cat2 announcement excluded',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('skipped_terminal');
    expect(result.code).toBe('CAT2_EXCLUDED_HAS_CAT3');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('Cat2: eligibility lookup failure is retryable and consumes no budget/quota', async () => {
    mockedCat2Eligibility.mockResolvedValue({
      ok: false,
      status: 'lookup_failed',
      reason: 'lookup_failed',
      retryable: true,
      code: 'CAT2_ELIGIBILITY_LOOKUP_FAILED',
      error: 'Failed to evaluate Cat2 announcement eligibility',
    });

    const result = await executePreparedCampaignLedgerSend(baseItem);

    expect(result.status).toBe('failed');
    expect(result.code).toBe('CAT2_ELIGIBILITY_LOOKUP_FAILED');
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('Cat3 confirm and reminder do not run the Cat2 announcement eligibility query', async () => {
    mockedCat3Pref.mockResolvedValue({
      status: 'suppress',
      reason: 'User has disabled application update emails',
    });

    await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_confirm',
      subject: undefined,
      html: undefined,
      text: undefined,
    });
    expect(mockedCat2Eligibility).not.toHaveBeenCalled();

    mockedCat2Eligibility.mockClear();
    await executePreparedCampaignLedgerSend({
      ...baseItem,
      wave: 'cat3_reminder',
      subject: undefined,
      html: undefined,
      text: undefined,
    });
    expect(mockedCat2Eligibility).not.toHaveBeenCalled();
  });

  it('Cat2: announcement continues only after send-time eligibility and poster-email resolve', async () => {
    const result = await executePreparedCampaignLedgerSend(baseItem);
    expect(result.ok).toBe(true);
    expect(mockedCat2Eligibility).toHaveBeenCalled();
    expect(mockedResolvePosterEmail).toHaveBeenCalled();
    expect(mockedSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'recruiter@example.com',
        userId: baseItem.recruiterId,
        eventType: 'job_validity_campaign_announcement',
      }),
    );
  });
});
