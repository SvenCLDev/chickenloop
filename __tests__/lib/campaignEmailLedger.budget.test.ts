/**
 * @jest-environment node
 */
import mongoose from 'mongoose';
import {
  claimCampaignLedgerEntry,
  ensureCampaignLedgerEntry,
  markCampaignLedgerFailed,
  markCampaignLedgerSubmitted,
  prepareCampaignSendAttempt,
  refreshReminderJobIds,
  releaseBudgetPreSubmitSafe,
  reserveBudgetForLedgerMessage,
  utcDayKey,
} from '@/lib/email/campaignEmailLedger';
import { buildCampaignDedupeKey } from '@/lib/jobs/legacyValidityCampaign';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import CampaignEmailBudgetDay from '@/models/CampaignEmailBudgetDay';

jest.mock('@/models/CampaignEmailLedger', () => ({
  __esModule: true,
  default: {
    create: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('@/models/CampaignEmailBudgetDay', () => ({
  __esModule: true,
  default: {
    create: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('@/lib/jobs/cat3EligibleJobs', () => ({
  queryCat3EligibleJobIdsForRecruiter: jest.fn(async () => ['j2']),
  queryCat3EligibleJobsForRecruiter: jest.fn(async () => []),
}));

import { queryCat3EligibleJobIdsForRecruiter } from '@/lib/jobs/cat3EligibleJobs';

const mockedLedger = CampaignEmailLedger as unknown as {
  create: jest.Mock;
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
  updateOne: jest.Mock;
};

const mockedBudget = CampaignEmailBudgetDay as unknown as {
  create: jest.Mock;
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
  updateOne: jest.Mock;
};

const recruiterId = new mongoose.Types.ObjectId().toHexString();
const dedupeKey = buildCampaignDedupeKey({
  wave: 'cat3_confirm',
  recruiterId,
});

describe('campaign budget idempotency (mocked)', () => {
  const previousCap = process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = '100';
    mockedBudget.findOneAndUpdate.mockImplementation(async (filter: { utcDay?: string }) => {
      if (filter.utcDay === '__pilot_total__') {
        return { utcDay: '__pilot_total__', reservedCount: 1 };
      }
      return { utcDay: '2026-12-09', reservedCount: 1 };
    });
  });

  afterAll(() => {
    if (previousCap === undefined) delete process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;
    else process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = previousCap;
  });

  it('reuses budgetHeld on reclaim without incrementing again', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      claimId: 'claim-new',
      status: 'claimed',
      budgetHeld: true,
      utcBudgetDay: '2026-12-09',
    });

    const result = await reserveBudgetForLedgerMessage({
      dedupeKey,
      claimId: 'claim-new',
      now: new Date('2026-12-09T12:00:00.000Z'),
    });

    expect(result).toEqual({
      ok: true,
      utcDay: '2026-12-09',
      reused: true,
    });
    expect(mockedBudget.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('increments once then marks budgetHeld for first reservation', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      claimId: 'c1',
      status: 'claimed',
      budgetHeld: false,
    });
    mockedBudget.findOneAndUpdate.mockResolvedValue({
      utcDay: '2026-12-09',
      reservedCount: 1,
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue({
      dedupeKey,
      budgetHeld: true,
      utcBudgetDay: '2026-12-09',
    });

    const result = await reserveBudgetForLedgerMessage({
      dedupeKey,
      claimId: 'c1',
      now: new Date('2026-12-09T10:00:00.000Z'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reused).toBe(false);
  });

  it('stale worker cannot release newer reservation', async () => {
    mockedLedger.findOne.mockImplementation(async (query: { claimId?: string }) => {
      if (query.claimId !== 'newer') return null;
      return {
        dedupeKey,
        claimId: 'newer',
        budgetHeld: true,
        budgetReservedByClaimId: 'newer',
        utcBudgetDay: '2026-12-09',
        providerSubmittedAt: null,
        status: 'claimed',
      };
    });

    const released = await releaseBudgetPreSubmitSafe({
      dedupeKey,
      claimId: 'stale',
    });
    expect(released).toBe(false);
    expect(mockedBudget.updateOne).not.toHaveBeenCalled();
  });

  it('does not release budget after provider submission started', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      claimId: 'c1',
      budgetHeld: true,
      budgetReservedByClaimId: 'c1',
      utcBudgetDay: '2026-12-09',
      providerSubmittedAt: new Date(),
      status: 'submitted',
    });
    const released = await releaseBudgetPreSubmitSafe({
      dedupeKey,
      claimId: 'c1',
    });
    expect(released).toBe(false);
  });

  it('pre-submit failure can release when ownership matches', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      claimId: 'c1',
      budgetHeld: true,
      budgetReservedByClaimId: 'c1',
      utcBudgetDay: '2026-12-09',
      providerSubmittedAt: null,
      providerMessageId: null,
      status: 'claimed',
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue({
      dedupeKey,
      budgetHeld: false,
    });
    mockedBudget.updateOne.mockResolvedValue({ modifiedCount: 1 });

    const released = await releaseBudgetPreSubmitSafe({
      dedupeKey,
      claimId: 'c1',
    });
    expect(released).toBe(true);
    expect(mockedBudget.updateOne).toHaveBeenCalled();
  });

  it('UTC day key rolls at midnight UTC', () => {
    expect(utcDayKey(new Date('2026-12-09T23:59:59.999Z'))).toBe('2026-12-09');
    expect(utcDayKey(new Date('2026-12-10T00:00:00.000Z'))).toBe('2026-12-10');
  });

  it('prepareCampaignSendAttempt refuses past deadline', async () => {
    const result = await prepareCampaignSendAttempt({
      wave: 'cat3_confirm',
      recruiterId,
      now: new Date('2026-12-24T00:00:00.000Z'),
    });
    expect(result).toEqual({ ok: false, reason: 'past_deadline' });
  });

  it('refreshReminderJobIds updates outstanding set from fresh DB query under claim', async () => {
    (queryCat3EligibleJobIdsForRecruiter as jest.Mock).mockResolvedValueOnce([
      'j2',
    ]);
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_reminder', recruiterId }),
      wave: 'cat3_reminder',
      claimId: 'c1',
      recruiterId,
      jobIds: ['j1', 'j2'],
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue({
      jobIds: ['j2'],
    });

    const result = await refreshReminderJobIds({
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_reminder', recruiterId }),
      claimId: 'c1',
      outstandingJobIds: ['ignored-caller-ids'],
    });
    expect(result).toEqual({ ok: true, jobIds: ['j2'] });
    expect(queryCat3EligibleJobIdsForRecruiter).toHaveBeenCalled();
  });

  it('refreshReminderJobIds returns no_jobs when fresh query is empty', async () => {
    (queryCat3EligibleJobIdsForRecruiter as jest.Mock).mockResolvedValueOnce([]);
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_reminder', recruiterId }),
      wave: 'cat3_reminder',
      claimId: 'c1',
      recruiterId,
      jobIds: ['j1'],
    });
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });

    const result = await refreshReminderJobIds({
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_reminder', recruiterId }),
      claimId: 'c1',
      outstandingJobIds: ['j1'],
    });
    expect(result).toEqual({ ok: false, reason: 'no_jobs' });
  });

  it('markSubmitted sets providerSubmittedAt and does not free budget', async () => {
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });
    const ok = await markCampaignLedgerSubmitted({
      dedupeKey,
      claimId: 'c1',
      providerMessageId: 're_1',
      utcBudgetDay: '2026-12-09',
    });
    expect(ok).toBe(true);
    expect(mockedLedger.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'claimed' }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'submitted',
          providerMessageId: 're_1',
          budgetHeld: true,
        }),
      }),
    );
  });

  it('concurrent claim loses when lease held', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      status: 'claimed',
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue(null);
    const claim = await claimCampaignLedgerEntry({ dedupeKey });
    expect(claim).toEqual({ ok: false, reason: 'claimed_by_other' });
  });

  it('ensure + duplicate key returns existing', async () => {
    mockedLedger.create.mockRejectedValue({ code: 11000 });
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      status: 'submitted',
    });
    const result = await ensureCampaignLedgerEntry({
      wave: 'cat3_confirm',
      recruiterId,
    });
    expect(result.created).toBe(false);
  });

  it('markFailed with pre-submit release uses safe release', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      claimId: 'c1',
      budgetHeld: true,
      budgetReservedByClaimId: 'c1',
      utcBudgetDay: '2026-12-09',
      providerSubmittedAt: null,
      providerMessageId: null,
      status: 'claimed',
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue({ budgetHeld: false });
    mockedBudget.updateOne.mockResolvedValue({});
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });

    await markCampaignLedgerFailed({
      dedupeKey,
      claimId: 'c1',
      errorCode: 'RESEND_ERROR',
      errorMessage: 'failed for user@example.com /jobs/confirm/deadbeef',
      releaseBudgetIfPreSubmit: true,
    });

    expect(mockedBudget.updateOne).toHaveBeenCalled();
    expect(mockedLedger.updateOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $set: expect.objectContaining({
          lastErrorMessage: expect.stringContaining('[redacted-email]'),
        }),
      }),
    );
  });
});
