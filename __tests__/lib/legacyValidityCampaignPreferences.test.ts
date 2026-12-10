/**
 * @jest-environment node
 *
 * Isolated F3 preference helper tests. No MongoDB / Resend.
 */

const emailPreferencesFindOne = jest.fn();

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/models/EmailPreferences', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => emailPreferencesFindOne(...args),
  },
}));

jest.mock('@/models/CampaignEmailBudgetDay', () => ({
  __esModule: true,
  default: {},
}));

import {
  evaluateCat3CampaignApplicationUpdates,
  isLegacyValidityCat3PreferenceEvent,
  isLegacyValidityCat3PreferenceWave,
} from '@/lib/email/legacyValidityCampaignPreferences';

describe('legacyValidityCampaignPreferences (F3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('identifies Cat3 confirm and reminder events/waves only', () => {
    expect(isLegacyValidityCat3PreferenceEvent('job_validity_campaign_cat3')).toBe(
      true,
    );
    expect(
      isLegacyValidityCat3PreferenceEvent('job_validity_campaign_cat3_reminder'),
    ).toBe(true);
    expect(
      isLegacyValidityCat3PreferenceEvent('job_validity_campaign_announcement'),
    ).toBe(false);
    expect(isLegacyValidityCat3PreferenceEvent('password_reset')).toBe(false);
    expect(isLegacyValidityCat3PreferenceWave('cat3_confirm')).toBe(true);
    expect(isLegacyValidityCat3PreferenceWave('cat3_reminder')).toBe(true);
    expect(isLegacyValidityCat3PreferenceWave('announcement')).toBe(false);
  });

  it('allows when applicationUpdates is explicitly true', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: true }),
    });
    await expect(
      evaluateCat3CampaignApplicationUpdates('507f1f77bcf86cd799439011'),
    ).resolves.toEqual({ status: 'allow' });
  });

  it('suppresses only when applicationUpdates is explicitly false', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: false }),
    });
    const result = await evaluateCat3CampaignApplicationUpdates(
      '507f1f77bcf86cd799439011',
    );
    expect(result.status).toBe('suppress');
  });

  it('allows existing document with missing applicationUpdates (default-allow)', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ jobAlerts: 'weekly', marketing: false }),
    });
    await expect(
      evaluateCat3CampaignApplicationUpdates('507f1f77bcf86cd799439011'),
    ).resolves.toEqual({ status: 'allow' });
  });

  it('allows existing document with applicationUpdates undefined', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => ({ applicationUpdates: undefined }),
    });
    await expect(
      evaluateCat3CampaignApplicationUpdates('507f1f77bcf86cd799439011'),
    ).resolves.toEqual({ status: 'allow' });
  });

  it('allows when preference document is missing (default)', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => null,
    });
    await expect(
      evaluateCat3CampaignApplicationUpdates('507f1f77bcf86cd799439011'),
    ).resolves.toEqual({ status: 'allow' });
  });

  it('fail-closes on preference lookup error', async () => {
    emailPreferencesFindOne.mockReturnValue({
      lean: async () => {
        throw new Error('mongo down');
      },
    });
    const result = await evaluateCat3CampaignApplicationUpdates(
      '507f1f77bcf86cd799439011',
    );
    expect(result.status).toBe('fail_closed');
  });

  it('fail-closes when userId is missing', async () => {
    const result = await evaluateCat3CampaignApplicationUpdates(undefined);
    expect(result.status).toBe('fail_closed');
    expect(emailPreferencesFindOne).not.toHaveBeenCalled();
  });
});
