/**
 * @jest-environment node
 *
 * Launch-control invariants for Cat3 / legacy validity campaign.
 * Mocked Resend / fixtures only — does not send or mint.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  ACCOUNT_CRITICAL_RESERVE,
  ACCOUNT_OPERATIONAL_CEILING,
  CAMPAIGN_DAILY_HARD_CAP,
  RESEND_PROVIDER_DAILY_LIMIT,
} from '@/lib/email/resendAccountQuota';
import {
  LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP,
  CAMPAIGN_SENDS_ENABLED_ENV,
  LEGACY_VALIDITY_CAT3_APPROVED_ENV,
  isCampaignSendsEnabled,
  isLegacyValidityCat3Approved,
  resolveAuthorizedCampaignRecipientCap,
} from '@/lib/email/campaignSendControls';
import {
  assertCampaignSendAllowed,
  isCampaignSendAllowed,
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  planCampaignDelivery,
  buildCampaignDedupeKey,
  type PlannedCampaignMessage,
} from '@/lib/jobs/legacyValidityCampaign';

describe('legacy campaign launch controls (isolated audit)', () => {
  const prevEnabled = process.env[CAMPAIGN_SENDS_ENABLED_ENV];
  const prevCat3 = process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV];

  afterEach(() => {
    if (prevEnabled === undefined) delete process.env[CAMPAIGN_SENDS_ENABLED_ENV];
    else process.env[CAMPAIGN_SENDS_ENABLED_ENV] = prevEnabled;
    if (prevCat3 === undefined) delete process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV];
    else process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV] = prevCat3;
  });

  it('gates default disabled', () => {
    delete process.env[CAMPAIGN_SENDS_ENABLED_ENV];
    delete process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV];
    expect(isCampaignSendsEnabled()).toBe(false);
    expect(isLegacyValidityCat3Approved()).toBe(false);
  });

  it('sendLegacyValidityCampaignMessage always refuses live token+send', async () => {
    const { sendLegacyValidityCampaignMessage } = await import(
      '@/lib/email/sendLegacyValidityCampaign'
    );
    await expect(
      sendLegacyValidityCampaignMessage({
        wave: 'cat3_confirm',
        recruiterId: '507f1f77bcf86cd799439011',
        recruiterEmail: 'r@example.com',
      }),
    ).rejects.toThrow(/Phase 3C\.4\.4 refuses live campaign sends/);
  });

  it('only lib/email.ts invokes Resend emails.send (choke point)', () => {
    const root = path.join(__dirname, '../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        if (
          name === 'node_modules' ||
          name === '.next' ||
          name === '__tests__' ||
          name === 'coverage'
        ) {
          continue;
        }
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/emails\.send\s*\(/.test(text) || /\.emails\.send\s*\(/.test(text)) {
          hits.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(hits).toEqual(['lib/email.ts']);
  });

  it('enforces 75 campaign / 85 operational / 15 critical reserve / 100 provider', () => {
    expect(CAMPAIGN_DAILY_HARD_CAP).toBe(75);
    expect(ACCOUNT_OPERATIONAL_CEILING).toBe(85);
    expect(ACCOUNT_CRITICAL_RESERVE).toBe(15);
    expect(RESEND_PROVIDER_DAILY_LIMIT).toBe(100);
  });

  it('initial pilot recipient cap is 10 (separate from daily quotas)', () => {
    delete process.env.CAMPAIGN_AUTHORIZED_RECIPIENT_CAP;
    expect(resolveAuthorizedCampaignRecipientCap()).toBe(10);
    expect(LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP).toBe(10);
  });

  it('planCampaignDelivery can still slice batches of 10', () => {
    const messages: PlannedCampaignMessage[] = Array.from(
      { length: 25 },
      (_, i) => ({
        wave: 'cat3_confirm' as const,
        recruiterId: `r${i}`,
        dedupeKey: buildCampaignDedupeKey({
          wave: 'cat3_confirm',
          recruiterId: `r${i}`,
        }),
        jobIds: [`j${i}`],
        cat3JobIds: [`j${i}`],
      }),
    );
    const plan = planCampaignDelivery({
      messages,
      startDateUtc: new Date('2026-12-09T00:00:00.000Z'),
      dailyBudget: 10,
    });
    expect(plan.waves[0]?.batches[0]?.messages).toHaveLength(10);
  });

  it('deadline blocks at/after absolute grace end', () => {
    const deadline = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;
    expect(isCampaignSendAllowed(new Date(deadline.getTime() - 1))).toBe(true);
    expect(isCampaignSendAllowed(deadline)).toBe(false);
    expect(() => assertCampaignSendAllowed(deadline)).toThrow(/refused/i);
  });

  it('send module references server-side campaign gates', () => {
    const sendPath = path.join(
      __dirname,
      '../../lib/email/sendLegacyValidityCampaign.ts',
    );
    const src = fs.readFileSync(sendPath, 'utf8');
    expect(src).toMatch(/assertCampaignSendAuthorized/);
    expect(src).toMatch(/CAMPAIGN_SENDS_ENABLED|campaignSendControls/);
  });

  it('sendEmail provider path references campaign authorization', () => {
    const emailPath = path.join(__dirname, '../../lib/email.ts');
    const src = fs.readFileSync(emailPath, 'utf8');
    expect(src).toMatch(/assertCampaignProviderSubmissionAuthorized/);
  });

  it('no API/cron route imports executePreparedCampaignLedgerSend', () => {
    const root = path.join(__dirname, '../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        if (
          name === 'node_modules' ||
          name === '.next' ||
          name === '__tests__' ||
          name === 'coverage'
        ) {
          continue;
        }
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/executePreparedCampaignLedgerSend|runCampaignSendBatch/.test(text)) {
          hits.push(path.relative(root, full));
        }
      }
    };
    walk(path.join(root, 'app'));
    expect(hits).toEqual([]);
  });

  it('canary script documents that CANARY_CONFIRM is not sufficient authorization', () => {
    const canaryPath = path.join(
      __dirname,
      '../../scripts/canaryPreparedCampaignSend.ts',
    );
    const src = fs.readFileSync(canaryPath, 'utf8');
    expect(src).toMatch(/assertCampaignSendAuthorized/);
    expect(src).toMatch(/CAMPAIGN_SENDS_ENABLED/);
    expect(src).toMatch(/not sufficient authorization/i);
  });
});
