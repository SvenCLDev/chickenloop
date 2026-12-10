/**
 * @jest-environment node
 */
import {
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  assertCampaignSendAllowed,
  isCampaignSendAllowed,
} from '@/lib/jobs/legacyValidityCampaign';
import { guardCampaignProviderSubmission } from '@/lib/email/campaignEmailLedger';

describe('campaign send deadline guard', () => {
  const deadline = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;

  it('allows one millisecond before the deadline', () => {
    const now = new Date(deadline.getTime() - 1);
    expect(isCampaignSendAllowed(now)).toBe(true);
    expect(() => assertCampaignSendAllowed(now)).not.toThrow();
    expect(() => guardCampaignProviderSubmission(now)).not.toThrow();
  });

  it('refuses exactly at the deadline', () => {
    expect(isCampaignSendAllowed(deadline)).toBe(false);
    expect(() => assertCampaignSendAllowed(deadline)).toThrow(/refused/i);
  });

  it('refuses one millisecond after the deadline', () => {
    const now = new Date(deadline.getTime() + 1);
    expect(isCampaignSendAllowed(now)).toBe(false);
  });

  it('fails closed on invalid now', () => {
    expect(isCampaignSendAllowed(new Date('invalid'))).toBe(false);
  });

  it('blocks delayed worker submission after deadline even if claim was earlier', () => {
    const claimTime = new Date(deadline.getTime() - 60_000);
    const submitTime = new Date(deadline.getTime() + 1);
    expect(isCampaignSendAllowed(claimTime)).toBe(true);
    expect(() => guardCampaignProviderSubmission(submitTime)).toThrow(/refused/i);
  });

  it('uses shared absolute constant 2026-12-24T00:00:00.000Z', () => {
    expect(deadline.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });
});
