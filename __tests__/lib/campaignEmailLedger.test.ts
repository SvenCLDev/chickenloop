/**
 * @jest-environment node
 */
import mongoose from 'mongoose';
import {
  claimCampaignLedgerEntry,
  ensureCampaignLedgerEntry,
  markCampaignLedgerFailed,
  markCampaignLedgerSent,
  prepareCampaignSendAttempt,
  releaseBudgetPreSubmitSafe,
  releaseCampaignDailyBudget,
  reserveBudgetForLedgerMessage,
  reserveCampaignDailyBudget,
  sanitizeLedgerError,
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
  queryCat3EligibleJobIdsForRecruiter: jest.fn(async () => ['j1', 'j2']),
  queryCat3EligibleJobsForRecruiter: jest.fn(async () => []),
}));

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

describe('campaignEmailLedger', () => {
  const previousCap = process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = '100';
    mockedBudget.findOneAndUpdate.mockImplementation(async (filter: { utcDay?: string }) => {
      if (filter.utcDay === '__pilot_total__') {
        return { utcDay: '__pilot_total__', reservedCount: 1 };
      }
      return { utcDay: '2026-12-09', reservedCount: 42 };
    });
  });

  afterAll(() => {
    if (previousCap === undefined) delete process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;
    else process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP = previousCap;
  });

  it('builds stable dedupe keys', () => {
    expect(
      buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId: 'abc' }),
    ).toBe('legacy-validity-2026-12:cat3_confirm:abc');
  });

  it('sanitizeLedgerError redacts emails and confirm URLs', () => {
    const out = sanitizeLedgerError(
      'fail to=user@example.com url=https://x/en/jobs/confirm/deadbeef and mongodb://secret',
    );
    expect(out).not.toContain('user@example.com');
    expect(out).not.toContain('deadbeef');
    expect(out).not.toContain('mongodb://secret');
    expect(out).toContain('[redacted-email]');
    expect(out).toContain('/jobs/confirm/[redacted-token]');
  });

  it('ensureCampaignLedgerEntry returns existing on duplicate key', async () => {
    const dedupeKey = buildCampaignDedupeKey({
      wave: 'announcement',
      recruiterId,
    });
    mockedLedger.create.mockRejectedValue({ code: 11000 });
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey,
      status: 'sent',
      recruiterId,
    });

    const result = await ensureCampaignLedgerEntry({
      wave: 'announcement',
      recruiterId,
    });
    expect(result.created).toBe(false);
    expect(result.entry.status).toBe('sent');
  });

  it('claim refuses already-sent messages', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: 'k',
      status: 'sent',
    });
    const claim = await claimCampaignLedgerEntry({ dedupeKey: 'k' });
    expect(claim).toEqual({ ok: false, reason: 'already_sent' });
    expect(mockedLedger.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('successful markSent updates status to submitted and clears claim', async () => {
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });
    const ok = await markCampaignLedgerSent({
      dedupeKey: 'k',
      claimId: 'c1',
      providerMessageId: 're_123',
      utcBudgetDay: '2026-12-09',
    });
    expect(ok).toBe(true);
    expect(mockedLedger.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: 'k',
        claimId: 'c1',
        status: { $in: ['claimed', 'submit_fenced'] },
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'submitted',
          providerMessageId: 're_123',
          budgetHeld: true,
        }),
      }),
    );
  });

  it('failed sends can be retried after markFailed clears claim', async () => {
    mockedLedger.findOne.mockResolvedValue(null);
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });
    await markCampaignLedgerFailed({
      dedupeKey: 'k',
      claimId: 'c1',
      errorCode: 'RESEND_ERROR',
      errorMessage: 'provider failed for user@example.com',
    });
    expect(mockedLedger.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        status: { $in: ['claimed', 'submit_fenced'] },
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'failed',
          lastErrorMessage: expect.stringContaining('[redacted-email]'),
        }),
      }),
    );
  });

  it('reserveCampaignDailyBudget enforces the operational limit', async () => {
    mockedBudget.findOneAndUpdate.mockResolvedValue(null);
    mockedBudget.findOne.mockResolvedValue({ reservedCount: 100 });
    const result = await reserveCampaignDailyBudget({
      now: new Date('2026-12-09T12:00:00.000Z'),
      dailyLimit: 100,
    });
    expect(result).toBeNull();
  });

  it('reserveCampaignDailyBudget increments under the limit', async () => {
    mockedBudget.findOneAndUpdate.mockResolvedValue({
      utcDay: '2026-12-09',
      reservedCount: 42,
    });
    const result = await reserveCampaignDailyBudget({
      now: new Date('2026-12-09T12:00:00.000Z'),
      dailyLimit: 100,
    });
    expect(result).toEqual({ utcDay: '2026-12-09', reservedCount: 42 });
  });

  it('UTC day key rolls at midnight UTC', () => {
    expect(utcDayKey(new Date('2026-12-09T23:59:59.999Z'))).toBe('2026-12-09');
    expect(utcDayKey(new Date('2026-12-10T00:00:00.000Z'))).toBe('2026-12-10');
  });

  it('prepareCampaignSendAttempt short-circuits when already sent', async () => {
    mockedLedger.create.mockRejectedValue({ code: 11000 });
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId }),
      status: 'sent',
    });

    const result = await prepareCampaignSendAttempt({
      wave: 'cat3_confirm',
      recruiterId,
      jobIds: ['j1'],
    });
    expect(result).toEqual({ ok: false, reason: 'already_sent' });
  });

  it('prepareCampaignSendAttempt reserves budget after claim', async () => {
    const dedupeKey = buildCampaignDedupeKey({
      wave: 'cat3_confirm',
      recruiterId,
    });
    let lastClaimId = '';
    mockedLedger.create.mockResolvedValue({
      dedupeKey,
      status: 'pending',
      jobIds: ['j1', 'j2'],
    });
    mockedLedger.findOne.mockImplementation(async () => ({
      dedupeKey,
      wave: 'cat3_confirm',
      recruiterId,
      status: lastClaimId ? 'claimed' : 'pending',
      claimId: lastClaimId || null,
      budgetHeld: false,
      jobIds: ['j1', 'j2'],
    }));
    mockedLedger.findOneAndUpdate.mockImplementation(async (_f, update) => {
      if (update.$set?.claimId) {
        lastClaimId = update.$set.claimId;
        return {
          dedupeKey,
          wave: 'cat3_confirm',
          recruiterId,
          status: 'claimed',
          claimId: lastClaimId,
          jobIds: ['j1', 'j2'],
        };
      }
      if (update.$set?.jobIds) {
        return {
          dedupeKey,
          wave: 'cat3_confirm',
          claimId: lastClaimId,
          status: 'claimed',
          jobIds: update.$set.jobIds,
        };
      }
      if (update.$set?.budgetHeld) {
        return { dedupeKey, budgetHeld: true, utcBudgetDay: '2026-12-09' };
      }
      return null;
    });
    mockedBudget.findOneAndUpdate.mockResolvedValue({
      utcDay: '2026-12-09',
      reservedCount: 1,
    });

    const result = await prepareCampaignSendAttempt({
      wave: 'cat3_confirm',
      recruiterId,
      jobIds: ['j1', 'j2'],
      now: new Date('2026-12-09T10:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.utcBudgetDay).toBe('2026-12-09');
    expect(result.dedupeKey).toBe(dedupeKey);
    expect(result.idempotencyKey).toBe(dedupeKey);
  });

  it('prepareCampaignSendAttempt defers when budget exhausted', async () => {
    const dedupeKey = buildCampaignDedupeKey({
      wave: 'announcement',
      recruiterId,
    });
    let lastClaimId = '';
    mockedLedger.create.mockResolvedValue({ dedupeKey, status: 'pending', jobIds: [] });
    mockedLedger.findOne.mockImplementation(async () => ({
      dedupeKey,
      status: lastClaimId ? 'claimed' : 'pending',
      claimId: lastClaimId || null,
      budgetHeld: false,
      jobIds: [],
    }));
    mockedLedger.findOneAndUpdate.mockImplementation(async (_f, update) => {
      if (update.$set?.claimId) {
        lastClaimId = update.$set.claimId;
        return { dedupeKey, status: 'claimed', claimId: lastClaimId };
      }
      return null;
    });
    mockedBudget.findOneAndUpdate.mockImplementation(async (filter: { utcDay?: string }) => {
      if (filter.utcDay === '__pilot_total__') {
        return { utcDay: '__pilot_total__', reservedCount: 1 };
      }
      return null;
    });
    mockedBudget.findOne.mockResolvedValue({ reservedCount: 100 });
    mockedBudget.updateOne.mockResolvedValue({ modifiedCount: 1 });
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });

    const result = await prepareCampaignSendAttempt({
      wave: 'announcement',
      recruiterId,
      now: new Date('2026-12-12T10:00:00.000Z'),
      dailyLimit: 100,
    });
    expect(result).toEqual({ ok: false, reason: 'budget_exhausted' });
  });

  it('concurrent claim loses when lease held', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: 'k',
      status: 'claimed',
    });
    mockedLedger.findOneAndUpdate.mockResolvedValue(null);
    const claim = await claimCampaignLedgerEntry({
      dedupeKey: 'k',
      now: new Date('2026-12-09T10:00:00.000Z'),
    });
    expect(claim).toEqual({ ok: false, reason: 'claimed_by_other' });
  });

  it('releaseCampaignDailyBudget decrements when positive', async () => {
    mockedBudget.updateOne.mockResolvedValue({ modifiedCount: 1 });
    await releaseCampaignDailyBudget({ utcDay: '2026-12-09' });
    expect(mockedBudget.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        utcDay: '2026-12-09',
        reservedCount: { $gt: 0 },
      }),
      { $inc: { reservedCount: -1 } },
    );
  });

  it('reserveBudgetForLedgerMessage reuses held slot', async () => {
    mockedLedger.findOne.mockResolvedValue({
      dedupeKey: 'k',
      claimId: 'c1',
      status: 'claimed',
      budgetHeld: true,
      utcBudgetDay: '2026-12-09',
    });
    const result = await reserveBudgetForLedgerMessage({
      dedupeKey: 'k',
      claimId: 'c1',
      now: new Date('2026-12-09T10:00:00.000Z'),
    });
    expect(result).toEqual({ ok: true, utcDay: '2026-12-09', reused: true });
  });
});
