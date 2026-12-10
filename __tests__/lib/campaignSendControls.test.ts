/**
 * @jest-environment node
 */

import mongoose from 'mongoose';
import CampaignSendControl, {
  CAMPAIGN_GLOBAL_STOP_KEY,
} from '@/models/CampaignSendControl';
import CampaignEmailBudgetDay from '@/models/CampaignEmailBudgetDay';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import {
  CAMPAIGN_AUTHORIZED_RECIPIENT_CAP_ENV,
  CAMPAIGN_SENDS_ENABLED_ENV,
  CAMPAIGN_SENDS_STOPPED_ENV,
  LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP,
  LEGACY_VALIDITY_CAT3_APPROVED_ENV,
  assertCampaignProviderSubmissionAuthorized,
  assertCampaignSendAuthorized,
  isCampaignSendsEnabled,
  isLegacyValidityCat3Approved,
  releasePilotRecipientSlot,
  reservePilotRecipientSlot,
  resolveAuthorizedCampaignRecipientCap,
  resolveEffectiveCampaignDailyLimit,
} from '@/lib/email/campaignSendControls';
import {
  executePreparedCampaignLedgerSend,
  runCampaignSendBatch,
} from '@/lib/email/sendLegacyValidityCampaign';

jest.mock('@/lib/email', () => ({
  EmailCategory: {
    CRITICAL_TRANSACTIONAL: 'critical_transactional',
    IMPORTANT_TRANSACTIONAL: 'important_transactional',
    USER_NOTIFICATION: 'user_notification',
    SYSTEM: 'system',
  },
  sendEmail: jest.fn(),
}));

jest.mock('@/lib/email/recruiterEmailHealth', () => ({
  isEmailSuppressedForCampaignSend: jest.fn(async () => false),
}));

jest.mock('@/lib/email/resolveCampaignPosterEmail', () => ({
  resolveCampaignPosterEmail: jest.fn(async (params: { recruiterId: string }) => ({
    ok: true,
    recruiterId: params.recruiterId,
    email: 'resolved@example.com',
  })),
}));

jest.mock('@/lib/jobs/cat2EligibleJobs', () => ({
  evaluateCat2AnnouncementSendEligibility: jest.fn(async () => ({
    ok: true,
    status: 'eligible',
    cat2JobIds: ['507f1f77bcf86cd7994390aa'],
  })),
}));

import { sendEmail } from '@/lib/email';

const mockedSendEmail = sendEmail as jest.Mock;

describe('campaignSendControls (default-disabled gates)', () => {
  const envKeys = [
    CAMPAIGN_SENDS_ENABLED_ENV,
    LEGACY_VALIDITY_CAT3_APPROVED_ENV,
    CAMPAIGN_SENDS_STOPPED_ENV,
    CAMPAIGN_AUTHORIZED_RECIPIENT_CAP_ENV,
  ] as const;
  const previous: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of envKeys) {
      previous[key] = process.env[key];
      delete process.env[key];
    }
    mockedSendEmail.mockReset();
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 're_1' });
    await CampaignSendControl.deleteMany({});
    await CampaignEmailBudgetDay.deleteMany({});
    await CampaignEmailLedger.deleteMany({});
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it('campaign sends disabled by default', () => {
    expect(isCampaignSendsEnabled()).toBe(false);
  });

  it('Cat3 approval disabled by default', () => {
    expect(isLegacyValidityCat3Approved()).toBe(false);
  });

  it('requires exact "true" for both gates (Cat3)', async () => {
    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'TRUE';
    expect(isCampaignSendsEnabled()).toBe(false);

    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'true';
    process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV] = 'yes';
    const denied = await assertCampaignSendAuthorized({ wave: 'cat3_confirm' });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe('cat3_not_approved');

    process.env[LEGACY_VALIDITY_CAT3_APPROVED_ENV] = 'true';
    const allowed = await assertCampaignSendAuthorized({ wave: 'cat3_confirm' });
    expect(allowed.ok).toBe(true);
  });

  it('announcement requires campaign enable but not Cat3 approval', async () => {
    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'true';
    const allowed = await assertCampaignSendAuthorized({ wave: 'announcement' });
    expect(allowed.ok).toBe(true);
  });

  it('prepared-ledger path cannot bypass disabled gates', async () => {
    const result = await executePreparedCampaignLedgerSend({
      wave: 'cat3_confirm',
      recruiterId: '507f1f77bcf86cd799439011',
      recruiterEmail: 'r@example.com',
      subject: 'x',
      html: '<p>x</p>',
      text: 'x',
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('campaign_disabled');
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('canary authorization helpers refuse without CAMPAIGN_SENDS_ENABLED', async () => {
    const {
      isCampaignSendsEnabled: enabled,
      assertCampaignSendAuthorized: assertAuth,
    } = await import('@/lib/email/campaignSendControls');
    expect(enabled()).toBe(false);
    const gate = await assertAuth({ wave: 'announcement' });
    expect(gate.ok).toBe(false);
  });

  it('Cat3 prepared path blocked when campaign enabled but Cat3 not approved', async () => {
    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'true';
    const result = await executePreparedCampaignLedgerSend({
      wave: 'cat3_confirm',
      recruiterId: '507f1f77bcf86cd799439011',
      recruiterEmail: 'r@example.com',
      subject: 'x',
      html: '<p>x</p>',
      text: 'x',
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('cat3_not_approved');
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('provider-boundary authorization refuses campaign when disabled', async () => {
    const gate = await assertCampaignProviderSubmissionAuthorized({
      eventType: 'job_validity_campaign_announcement',
    });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toBe('campaign_sends_disabled');
  });

  it('global env stop blocks new submissions', async () => {
    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'true';
    process.env[CAMPAIGN_SENDS_STOPPED_ENV] = 'true';
    const gate = await assertCampaignSendAuthorized({ wave: 'announcement' });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toBe('campaign_stopped');
  });

  it('DB stop latch blocks without env stop', async () => {
    process.env[CAMPAIGN_SENDS_ENABLED_ENV] = 'true';
    await CampaignSendControl.create({
      key: CAMPAIGN_GLOBAL_STOP_KEY,
      stopped: true,
      note: 'test latch',
    });
    const gate = await assertCampaignSendAuthorized({ wave: 'announcement' });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toBe('campaign_stopped');
  });

  it('batch stops when gates refuse (per recipient check)', async () => {
    const summary = await runCampaignSendBatch({
      items: [
        {
          wave: 'announcement',
          recruiterId: '507f1f77bcf86cd799439011',
          recruiterEmail: 'a@example.com',
          subject: 'a',
          html: '<p>a</p>',
          text: 'a',
        },
        {
          wave: 'announcement',
          recruiterId: '507f1f77bcf86cd799439012',
          recruiterEmail: 'b@example.com',
          subject: 'b',
          html: '<p>b</p>',
          text: 'b',
        },
      ],
    });
    expect(summary.stoppedReason).toBe('campaign_disabled');
    expect(summary.processed).toBe(1);
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it('defaults authorized recipient cap to pilot 10', () => {
    expect(resolveAuthorizedCampaignRecipientCap()).toBe(
      LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP,
    );
    expect(LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP).toBe(10);
  });

  it('rejects dailyLimit above authorized pilot cap', () => {
    const denied = resolveEffectiveCampaignDailyLimit(11);
    expect(denied.ok).toBe(false);
    const ok = resolveEffectiveCampaignDailyLimit(10);
    expect(ok).toEqual({ ok: true, dailyLimit: 10 });
  });

  it('pilot counter refuses the 11th distinct recipient slot', async () => {
    const campaignId = 'legacy-validity-pilot-test';
    const cap = 10;
    for (let i = 0; i < cap; i++) {
      const r = await reservePilotRecipientSlot({ campaignId, cap });
      expect(r.ok).toBe(true);
    }
    const over = await reservePilotRecipientSlot({ campaignId, cap });
    expect(over.ok).toBe(false);
    await releasePilotRecipientSlot({ campaignId });
    const again = await reservePilotRecipientSlot({ campaignId, cap });
    expect(again.ok).toBe(true);
  });

  it('raising CAMPAIGN_AUTHORIZED_RECIPIENT_CAP is server-side only', () => {
    process.env[CAMPAIGN_AUTHORIZED_RECIPIENT_CAP_ENV] = '25';
    expect(resolveAuthorizedCampaignRecipientCap()).toBe(25);
    expect(resolveEffectiveCampaignDailyLimit(25)).toEqual({
      ok: true,
      dailyLimit: 25,
    });
    expect(resolveEffectiveCampaignDailyLimit(26).ok).toBe(false);
  });
});

describe('campaign digest confirm (one action)', () => {
  it('template uses a single Confirm all CTA (no per-job confirm links)', async () => {
    const {
      jobValidityCat3CampaignEmail,
    } = await import('@/lib/email/templates/jobValidityCat3Campaign');
    const email = jobValidityCat3CampaignEmail({
      recruiterName: 'Alex',
      lastConfirmationDayLabel: '23 December 2026',
      expiryFromLabel: '24 December 2026',
      dashboardUrl: 'https://chickenloop.com/recruiter',
      digestConfirmUrl: 'https://chickenloop.com/en/jobs/confirm/digest-token',
      jobs: [
        { jobId: 'job-aaa', jobTitle: 'Role A' },
        { jobId: 'job-bbb', jobTitle: 'Role B' },
      ],
    });
    expect(email.html).toContain('Confirm all listed jobs');
    expect(email.html).toContain('digest-token');
    expect(email.html).toContain('Role A');
    expect(email.html).toContain('Role B');
    expect(email.html).not.toContain('Confirm this job');
    expect(email.html).not.toContain('token-a');
  });

  it('digest consume confirms all bound eligible jobs via Phase 1', async () => {
    const recruiterId = new mongoose.Types.ObjectId();
    const jobA = new mongoose.Types.ObjectId();
    const jobB = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();

    const Job = (await import('@/models/Job')).default;
    await Job.create([
      {
        _id: jobA,
        title: 'Role A',
        description: 'd',
        recruiter: recruiterId,
        companyId,
        city: 'Amsterdam',
        country: 'NL',
        type: 'full_time',
        published: true,
        status: 'published',
      },
      {
        _id: jobB,
        title: 'Role B',
        description: 'd',
        recruiter: recruiterId,
        companyId,
        city: 'Amsterdam',
        country: 'NL',
        type: 'full_time',
        published: true,
        status: 'published',
      },
    ]);

    const {
      createCampaignDigestConfirmToken,
      consumeCampaignDigestConfirmToken,
      peekCampaignDigestConfirmToken,
    } = await import('@/lib/jobs/campaignDigestConfirmToken');

    // Freeze claim + renew/confirm ticks together. Production uses wall-clock
    // `getNow`; injecting only the claim `now` while renewals use real time
    // expires the short claim lease and yields CLAIM_LOST.
    const frozenNow = new Date('2026-12-10T12:00:00.000Z');

    const { rawToken } = await createCampaignDigestConfirmToken({
      recruiterId: String(recruiterId),
      jobIds: [String(jobA), String(jobB)],
      expiresAt: new Date('2026-12-24T00:00:00.000Z'),
      now: frozenNow,
    });

    const peek = await peekCampaignDigestConfirmToken(rawToken, frozenNow);
    expect(peek.status).toBe('valid');
    if (peek.status === 'valid') {
      expect(peek.jobs).toHaveLength(2);
      expect(peek.canConfirm).toBe(true);
    }

    const consumed = await consumeCampaignDigestConfirmToken(
      rawToken,
      frozenNow,
      { getNow: () => frozenNow },
    );
    expect(consumed.ok).toBe(true);
    if (consumed.ok) {
      expect(consumed.confirmedJobIds.sort()).toEqual(
        [String(jobA), String(jobB)].sort(),
      );
    }
  });
});
