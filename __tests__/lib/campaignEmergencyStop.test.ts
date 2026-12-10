/**
 * @jest-environment node
 *
 * Isolated unit tests for F2 emergency-stop helpers. No MongoDB / Resend.
 */

const findOneAndUpdate = jest.fn();
const findOne = jest.fn();

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/models/CampaignSendControl', () => ({
  __esModule: true,
  CAMPAIGN_GLOBAL_STOP_KEY: 'legacy_validity_campaign_global_stop',
  default: {
    findOneAndUpdate: (...args: unknown[]) => findOneAndUpdate(...args),
    findOne: (...args: unknown[]) => findOne(...args),
  },
}));

jest.mock('@/models/CampaignEmailBudgetDay', () => ({
  __esModule: true,
  default: {},
}));

import {
  activateCampaignEmergencyStop,
  clearCampaignEmergencyStop,
  getCampaignEmergencyStopState,
  isCampaignGloballyStopped,
  CAMPAIGN_GLOBAL_STOP_KEY,
  CAMPAIGN_SENDS_STOPPED_ENV,
  CAMPAIGN_RESUME_CONFIRMATION,
} from '@/lib/email/campaignSendControls';

describe('campaign emergency stop helpers (F2)', () => {
  const previousStopped = process.env[CAMPAIGN_SENDS_STOPPED_ENV];

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env[CAMPAIGN_SENDS_STOPPED_ENV];
    findOne.mockReturnValue({
      select: () => ({ lean: async () => null }),
      lean: async () => null,
    });
  });

  afterAll(() => {
    if (previousStopped === undefined) delete process.env[CAMPAIGN_SENDS_STOPPED_ENV];
    else process.env[CAMPAIGN_SENDS_STOPPED_ENV] = previousStopped;
  });

  it('getCampaignEmergencyStopState reports missing doc as not DB-stopped', async () => {
    findOne.mockReturnValue({ lean: async () => null });
    const state = await getCampaignEmergencyStopState();
    expect(state.key).toBe(CAMPAIGN_GLOBAL_STOP_KEY);
    expect(state.dbStopped).toBe(false);
    expect(state.envStopped).toBe(false);
    expect(state.effectivelyStopped).toBe(false);
    expect(state.documentExists).toBe(false);
    expect(state.resumeBlockedByEnv).toBe(false);
  });

  it('activateCampaignEmergencyStop persists actor and timestamps', async () => {
    const now = new Date('2026-12-09T16:00:00.000Z');
    findOneAndUpdate.mockResolvedValue({
      key: CAMPAIGN_GLOBAL_STOP_KEY,
      stopped: true,
      note: 'incident',
      stoppedAt: now,
      stoppedByUserId: 'admin-1',
      stoppedByEmail: 'admin@example.com',
      clearedAt: null,
      clearedByUserId: null,
      clearedByEmail: null,
      updatedAt: now,
    });

    const result = await activateCampaignEmergencyStop({
      actor: { userId: 'admin-1', email: 'admin@example.com' },
      note: 'incident',
      now,
    });

    expect(result.ok).toBe(true);
    expect(result.alreadyStopped).toBe(false);
    expect(result.state.dbStopped).toBe(true);
    expect(result.state.stoppedByUserId).toBe('admin-1');
    expect(result.state.stoppedByEmail).toBe('admin@example.com');
    expect(result.state.stoppedAt).toBe(now.toISOString());
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        key: CAMPAIGN_GLOBAL_STOP_KEY,
        stopped: { $ne: true },
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          stopped: true,
          stoppedByUserId: 'admin-1',
          stoppedAt: now,
        }),
      }),
      expect.objectContaining({ upsert: true, new: true }),
    );
  });

  it('idempotent re-activate preserves original activation audit', async () => {
    const originalAt = new Date('2026-12-09T15:00:00.000Z');
    findOneAndUpdate.mockRejectedValue({ code: 11000 });
    findOne.mockReturnValue({
      lean: async () => ({
        key: CAMPAIGN_GLOBAL_STOP_KEY,
        stopped: true,
        note: 'original',
        stoppedAt: originalAt,
        stoppedByUserId: 'admin-original',
        stoppedByEmail: 'original@example.com',
        updatedAt: originalAt,
      }),
    });

    const result = await activateCampaignEmergencyStop({
      actor: { userId: 'admin-2', email: 'other@example.com' },
      note: 'retry',
    });

    expect(result.alreadyStopped).toBe(true);
    expect(result.state.stoppedByUserId).toBe('admin-original');
    expect(result.state.stoppedAt).toBe(originalAt.toISOString());
    expect(result.state.note).toBe('original');
  });

  it('clearCampaignEmergencyStop records resume actor and requires note', async () => {
    const now = new Date('2026-12-09T17:00:00.000Z');
    findOneAndUpdate.mockResolvedValue({
      key: CAMPAIGN_GLOBAL_STOP_KEY,
      stopped: false,
      note: 'all clear',
      stoppedAt: new Date('2026-12-09T15:00:00.000Z'),
      stoppedByUserId: 'admin-1',
      stoppedByEmail: 'admin@example.com',
      clearedAt: now,
      clearedByUserId: 'admin-2',
      clearedByEmail: 'resume@example.com',
      updatedAt: now,
    });

    const result = await clearCampaignEmergencyStop({
      actor: { userId: 'admin-2', email: 'resume@example.com' },
      note: 'all clear',
      now,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alreadyCleared).toBe(false);
      expect(result.state.dbStopped).toBe(false);
      expect(result.state.clearedByUserId).toBe('admin-2');
      expect(result.state.clearedAt).toBe(now.toISOString());
      expect(result.state.stoppedByUserId).toBe('admin-1');
    }

    await expect(
      clearCampaignEmergencyStop({
        actor: { userId: 'admin-2', email: 'resume@example.com' },
        note: '   ',
      }),
    ).rejects.toThrow(/required/i);
  });

  it('env stop still blocks after DB resume', async () => {
    process.env[CAMPAIGN_SENDS_STOPPED_ENV] = 'true';
    findOne.mockReturnValue({
      lean: async () => ({
        key: CAMPAIGN_GLOBAL_STOP_KEY,
        stopped: false,
        stoppedAt: new Date(),
        stoppedByUserId: 'admin-1',
        clearedAt: new Date(),
        clearedByUserId: 'admin-2',
      }),
    });

    const state = await getCampaignEmergencyStopState();
    expect(state.dbStopped).toBe(false);
    expect(state.envStopped).toBe(true);
    expect(state.effectivelyStopped).toBe(true);
    expect(state.resumeBlockedByEnv).toBe(true);
    expect(await isCampaignGloballyStopped()).toBe(true);
  });

  it('DB read failure remains fail-closed for isCampaignGloballyStopped', async () => {
    findOne.mockImplementation(() => {
      throw new Error('mongo unavailable');
    });
    expect(await isCampaignGloballyStopped()).toBe(true);
  });

  it('exports resume confirmation constant for API', () => {
    expect(CAMPAIGN_RESUME_CONFIRMATION).toBe('RESUME_CAMPAIGN_SENDS');
  });
});
