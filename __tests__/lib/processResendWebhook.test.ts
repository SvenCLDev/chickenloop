/**
 * @jest-environment node
 *
 * Phase 3C.4.6.2 — ownership, quarantine, lease renewal (in-memory atomic mock).
 * Does not prove real MongoDB concurrency.
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(undefined),
}));

import {
  assertWebhookClaimOwnership,
  claimResendWebhookEvent,
  createControllableWebhookClock,
  processResendWebhookEvent,
  renewWebhookClaimLease,
  RESEND_WEBHOOK_CLAIM_LEASE_MS,
  type ProcessResendWebhookHooks,
  type ResendWebhookPayload,
} from '@/lib/email/processResendWebhook';
import connectDB from '@/lib/db';

type StoreDoc = {
  svixId: string;
  eventType: string;
  payloadFingerprint: string | null;
  providerMessageId: string | null;
  clRid: string | null;
  recipientEmail: string | null;
  bounceType: string | null;
  status: 'pending' | 'processing' | 'processed' | 'failed';
  attemptCount: number;
  claimId: string | null;
  claimExpiresAt: Date | null;
  lastAttemptedAt: Date | null;
  processedAt: Date | null;
  scope: string;
  outcome: string | null;
  detail: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
};

const store = new Map<string, StoreDoc>();

function clone<T>(v: T): T {
  return structuredClone(v);
}

function matchesFilter(doc: StoreDoc, filter: Record<string, unknown>): boolean {
  if (filter.svixId && doc.svixId !== filter.svixId) return false;
  if (filter.claimId !== undefined && doc.claimId !== filter.claimId) return false;

  if (typeof filter.status === 'string' && doc.status !== filter.status) return false;
  if (filter.status && typeof filter.status === 'object' && filter.status !== null) {
    const st = filter.status as { $ne?: string; $in?: string[] };
    if (st.$ne && doc.status === st.$ne) return false;
    if (st.$in && !st.$in.includes(doc.status)) return false;
  }

  if (
    filter.claimExpiresAt &&
    typeof filter.claimExpiresAt === 'object' &&
    filter.claimExpiresAt !== null
  ) {
    const ce = filter.claimExpiresAt as { $gt?: Date; $lte?: Date };
    if (ce.$gt) {
      if (!doc.claimExpiresAt || doc.claimExpiresAt.getTime() <= ce.$gt.getTime()) {
        return false;
      }
    }
    if (ce.$lte) {
      if (!doc.claimExpiresAt || doc.claimExpiresAt.getTime() > ce.$lte.getTime()) {
        return false;
      }
    }
  }

  if (Array.isArray(filter.$or)) {
    const ok = filter.$or.some((clause: Record<string, unknown>) => {
      if (clause.status && typeof clause.status === 'object') {
        const st = clause.status as { $in?: string[] };
        if (st.$in && st.$in.includes(doc.status)) return true;
      }
      if (clause.status === 'processing') {
        if (doc.status !== 'processing') return false;
        if (Array.isArray(clause.$or)) {
          return clause.$or.some((c: Record<string, unknown>) => {
            if (c.claimExpiresAt === null) return doc.claimExpiresAt === null;
            if (
              c.claimExpiresAt &&
              typeof c.claimExpiresAt === 'object' &&
              '$lte' in (c.claimExpiresAt as object)
            ) {
              const lim = (c.claimExpiresAt as { $lte: Date }).$lte;
              return (
                doc.claimExpiresAt != null &&
                doc.claimExpiresAt.getTime() <= lim.getTime()
              );
            }
            return false;
          });
        }
      }
      return false;
    });
    if (!ok) return false;
  }

  return true;
}

jest.mock('@/models/ResendWebhookEvent', () => ({
  __esModule: true,
  default: {
    create: jest.fn(async (doc: Partial<StoreDoc>) => {
      if (!doc.svixId) throw new Error('svixId required');
      if (store.has(doc.svixId)) {
        const err = new Error('E11000 duplicate') as Error & { code: number };
        err.code = 11000;
        throw err;
      }
      const created: StoreDoc = {
        svixId: doc.svixId,
        eventType: doc.eventType ?? 'unknown',
        payloadFingerprint: doc.payloadFingerprint ?? null,
        providerMessageId: doc.providerMessageId ?? null,
        clRid: doc.clRid ?? null,
        recipientEmail: doc.recipientEmail ?? null,
        bounceType: doc.bounceType ?? null,
        status: (doc.status as StoreDoc['status']) ?? 'pending',
        attemptCount: doc.attemptCount ?? 0,
        claimId: doc.claimId ?? null,
        claimExpiresAt: doc.claimExpiresAt ?? null,
        lastAttemptedAt: doc.lastAttemptedAt ?? null,
        processedAt: doc.processedAt ?? null,
        scope: doc.scope ?? 'ignored',
        outcome: doc.outcome ?? null,
        detail: doc.detail ?? null,
        lastErrorCode: doc.lastErrorCode ?? null,
        lastErrorMessage: doc.lastErrorMessage ?? null,
      };
      store.set(created.svixId, created);
      return clone(created);
    }),
    findOne: jest.fn(async (filter: Record<string, unknown>) => {
      const doc = store.get(String(filter.svixId));
      if (!doc) return null;
      if (!matchesFilter(doc, filter)) return null;
      const cloned = clone(doc);
      return Object.assign(cloned, {
        lean: async () => clone(doc),
      });
    }),
    findOneAndUpdate: jest.fn(
      async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: { new?: boolean },
      ) => {
        const doc = store.get(String(filter.svixId));
        if (!doc) return null;
        if (!matchesFilter(doc, filter)) return null;

        const $set = (update.$set ?? {}) as Partial<StoreDoc>;
        Object.assign(doc, $set);
        if (typeof update.$inc === 'object' && update.$inc) {
          const inc = update.$inc as { attemptCount?: number };
          if (inc.attemptCount) doc.attemptCount += inc.attemptCount;
        }
        store.set(doc.svixId, doc);
        return options?.new === false ? null : clone(doc);
      },
    ),
    updateOne: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const doc = store.get(String(filter.svixId));
      if (!doc) return { modifiedCount: 0 };
      if (!matchesFilter(doc, filter) && filter.status) {
        // status-only $ne handled in matchesFilter
      }
      if (filter.status && typeof filter.status === 'object') {
        const st = filter.status as { $ne?: string };
        if (st.$ne && doc.status === st.$ne) return { modifiedCount: 0 };
      }
      const $set = (update.$set ?? {}) as Partial<StoreDoc>;
      Object.assign(doc, $set);
      store.set(doc.svixId, doc);
      return { modifiedCount: 1 };
    }),
  },
}));

jest.mock('@/models/CampaignEmailLedger', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('@/lib/talentNetwork/handleReferenceEmailBounce', () => ({
  handleReferenceEmailBounce: jest.fn().mockResolvedValue({
    ok: true,
    outcome: 'unknown_message',
  }),
}));

jest.mock('@/lib/email/recruiterEmailHealth', () => ({
  recordEmailDelivered: jest.fn(),
  recordHardBounce: jest.fn(),
  recordSoftBounce: jest.fn(),
  recordComplaint: jest.fn(),
}));

jest.mock('@/lib/email/resendAccountQuota', () => ({
  reconcileWebhookEmailSent: jest.fn().mockResolvedValue({
    outcome: 'uncorrelated',
    reservation: null,
  }),
}));

import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import ResendWebhookEvent from '@/models/ResendWebhookEvent';
import { handleReferenceEmailBounce } from '@/lib/talentNetwork/handleReferenceEmailBounce';
import {
  recordComplaint,
  recordEmailDelivered,
  recordHardBounce,
  recordSoftBounce,
} from '@/lib/email/recruiterEmailHealth';
import { reconcileWebhookEmailSent } from '@/lib/email/resendAccountQuota';
import { isRecruiterEmailSuppressedForCampaign } from '@/models/RecruiterEmailHealth';

const mockedReconcile = reconcileWebhookEmailSent as jest.Mock;

const mockedConnectDB = connectDB as jest.Mock;
const mockedLedger = CampaignEmailLedger as unknown as {
  findOne: jest.Mock;
  updateOne: jest.Mock;
};

const deliveredEvent = (): ResendWebhookPayload => ({
  type: 'email.delivered',
  data: { email_id: 're_1', to: ['r@example.com'] },
});

const fingerprintDelivered = 'email.delivered|re_1||r@example.com';

describe('processResendWebhookEvent Phase 3C.4.6.2', () => {
  beforeEach(() => {
    store.clear();
    mockedReconcile.mockReset();
    mockedReconcile.mockResolvedValue({ outcome: 'uncorrelated', reservation: null });
    jest.clearAllMocks();
    mockedConnectDB.mockResolvedValue(undefined);
    mockedLedger.findOne.mockResolvedValue({
      _id: 'led1',
      status: 'submitted',
      providerMessageId: 're_1',
      clRid: null,
    });
    mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });
  });

  describe('explicit MongoDB connection', () => {
    it('awaits connectDB before the first ResendWebhookEvent create', async () => {
      await processResendWebhookEvent({
        svixId: 'svix_conn_order',
        event: deliveredEvent(),
      });

      expect(mockedConnectDB).toHaveBeenCalled();
      expect(ResendWebhookEvent.create).toHaveBeenCalled();
      expect(mockedConnectDB.mock.invocationCallOrder[0]).toBeLessThan(
        (ResendWebhookEvent.create as jest.Mock).mock.invocationCallOrder[0],
      );
      expect(store.has('svix_conn_order')).toBe(true);
    });

    it('does not create or claim when connectDB fails', async () => {
      mockedConnectDB.mockRejectedValueOnce(new Error('MongoServerSelectionError'));

      await expect(
        processResendWebhookEvent({
          svixId: 'svix_conn_fail',
          event: deliveredEvent(),
        }),
      ).rejects.toThrow(/MongoServerSelectionError/);

      expect(store.has('svix_conn_fail')).toBe(false);
      expect(ResendWebhookEvent.create).not.toHaveBeenCalled();
      expect(ResendWebhookEvent.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('retries successfully after connectDB becomes available', async () => {
      mockedConnectDB
        .mockRejectedValueOnce(new Error('MongoNetworkError'))
        .mockResolvedValue(undefined);

      await expect(
        processResendWebhookEvent({
          svixId: 'svix_conn_retry',
          event: deliveredEvent(),
        }),
      ).rejects.toThrow(/MongoNetworkError/);
      expect(store.has('svix_conn_retry')).toBe(false);

      const second = await processResendWebhookEvent({
        svixId: 'svix_conn_retry',
        event: deliveredEvent(),
      });
      expect(second.status).toBe('processed');
      expect(store.get('svix_conn_retry')?.status).toBe('processed');
    });
  });

  describe('H1 payload quarantine', () => {
    it('pending + changed fingerprint: quarantined, no side effects', async () => {
      store.set('svix_q1', {
        svixId: 'svix_q1',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'pending',
        attemptCount: 0,
        claimId: null,
        claimExpiresAt: null,
        lastAttemptedAt: null,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      const result = await processResendWebhookEvent({
        svixId: 'svix_q1',
        event: {
          type: 'email.bounced',
          data: {
            email_id: 're_OTHER',
            to: ['other@example.com'],
            bounce: { type: 'hard' },
          },
        },
      });

      expect(result.status).toBe('quarantined');
      expect(result.outcome).toBe('payload_mismatch');
      expect(result.retryable).toBe(false);
      expect(store.get('svix_q1')?.eventType).toBe('email.delivered');
      expect(store.get('svix_q1')?.providerMessageId).toBe('re_1');
      expect(store.get('svix_q1')?.status).toBe('pending');
      expect(recordHardBounce).not.toHaveBeenCalled();
      expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    });

    it('failed + changed fingerprint: quarantined, no side effects', async () => {
      store.set('svix_q2', {
        svixId: 'svix_q2',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'failed',
        attemptCount: 1,
        claimId: null,
        claimExpiresAt: null,
        lastAttemptedAt: null,
        processedAt: null,
        scope: 'ignored',
        outcome: 'processing_error',
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      const result = await processResendWebhookEvent({
        svixId: 'svix_q2',
        event: {
          type: 'email.complained',
          data: { email_id: 're_X', to: ['x@example.com'] },
        },
      });
      expect(result.status).toBe('quarantined');
      expect(recordComplaint).not.toHaveBeenCalled();
    });

    it('pending + matching fingerprint processes persisted metadata', async () => {
      store.set('svix_ok', {
        svixId: 'svix_ok',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'pending',
        attemptCount: 0,
        claimId: null,
        claimExpiresAt: null,
        lastAttemptedAt: null,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      // Incoming body lies about email_id — fingerprint matches so we process stored re_1
      const result = await processResendWebhookEvent({
        svixId: 'svix_ok',
        event: deliveredEvent(),
      });
      expect(result.status).toBe('processed');
      expect(recordEmailDelivered).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'r@example.com',
          providerMessageId: 're_1',
          providerEventId: 'svix_ok',
        }),
      );
    });

    it('failed + matching fingerprint reclaims and processes', async () => {
      store.set('svix_fail_ok', {
        svixId: 'svix_fail_ok',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'failed',
        attemptCount: 2,
        claimId: null,
        claimExpiresAt: null,
        lastAttemptedAt: null,
        processedAt: null,
        scope: 'ignored',
        outcome: 'processing_error',
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      const result = await processResendWebhookEvent({
        svixId: 'svix_fail_ok',
        event: deliveredEvent(),
      });
      expect(result.status).toBe('processed');
      expect(store.get('svix_fail_ok')?.attemptCount).toBe(3);
    });

    it('null stored fingerprint is quarantined (legacy policy)', async () => {
      store.set('svix_legacy', {
        svixId: 'svix_legacy',
        eventType: 'email.delivered',
        payloadFingerprint: null,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'pending',
        attemptCount: 0,
        claimId: null,
        claimExpiresAt: null,
        lastAttemptedAt: null,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      const result = await processResendWebhookEvent({
        svixId: 'svix_legacy',
        event: deliveredEvent(),
      });
      expect(result.status).toBe('quarantined');
      expect(result.outcome).toBe('legacy_fingerprint_missing');
      expect(recordEmailDelivered).not.toHaveBeenCalled();
    });

    it('processed duplicate remains already_processed', async () => {
      await processResendWebhookEvent({
        svixId: 'svix_dup',
        event: deliveredEvent(),
      });
      const second = await processResendWebhookEvent({
        svixId: 'svix_dup',
        event: deliveredEvent(),
      });
      expect(second.status).toBe('already_processed');
      expect(recordEmailDelivered).toHaveBeenCalledTimes(1);
    });
  });

  describe('H2/H3 ownership and renewal', () => {
    it('advancing clock: claim at T0 expires T0+60s; renew at T0+50s extends to ~T0+110s', async () => {
      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const clock = createControllableWebhookClock(t0);
      store.set('svix_adv', {
        svixId: 'svix_adv',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: null,
        bounceType: null,
        status: 'processing',
        attemptCount: 1,
        claimId: 'claim-a',
        claimExpiresAt: new Date(t0.getTime() + RESEND_WEBHOOK_CLAIM_LEASE_MS),
        lastAttemptedAt: t0,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      expect(store.get('svix_adv')?.claimExpiresAt?.getTime()).toBe(
        t0.getTime() + 60_000,
      );

      clock.advanceMs(50_000);
      const ok = await renewWebhookClaimLease({
        svixId: 'svix_adv',
        claimId: 'claim-a',
        clock,
        leaseMs: RESEND_WEBHOOK_CLAIM_LEASE_MS,
      });
      expect(ok).toBe(true);
      expect(store.get('svix_adv')?.claimExpiresAt?.getTime()).toBe(
        t0.getTime() + 50_000 + 60_000,
      );
    });

    it('advancing clock: renew after original expiry fails', async () => {
      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const clock = createControllableWebhookClock(t0);
      store.set('svix_late', {
        svixId: 'svix_late',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: null,
        bounceType: null,
        status: 'processing',
        attemptCount: 1,
        claimId: 'claim-a',
        claimExpiresAt: new Date(t0.getTime() + 60_000),
        lastAttemptedAt: t0,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      clock.advanceMs(70_000);
      expect(
        await renewWebhookClaimLease({
          svixId: 'svix_late',
          claimId: 'claim-a',
          clock,
        }),
      ).toBe(false);
      // Expiry unchanged
      expect(store.get('svix_late')?.claimExpiresAt?.getTime()).toBe(
        t0.getTime() + 60_000,
      );
    });

    it('renewal fails for stale claim id and processed events', async () => {
      const now = new Date('2026-12-10T12:00:00.000Z');
      store.set('svix_stale_c', {
        svixId: 'svix_stale_c',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: null,
        bounceType: null,
        status: 'processing',
        attemptCount: 2,
        claimId: 'fresh',
        claimExpiresAt: new Date(now.getTime() + 60_000),
        lastAttemptedAt: now,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      expect(
        await renewWebhookClaimLease({
          svixId: 'svix_stale_c',
          claimId: 'stale',
          now,
        }),
      ).toBe(false);

      store.set('svix_done', {
        ...store.get('svix_stale_c')!,
        svixId: 'svix_done',
        status: 'processed',
        claimId: 'x',
        claimExpiresAt: new Date(now.getTime() + 60_000),
      });
      expect(
        await renewWebhookClaimLease({
          svixId: 'svix_done',
          claimId: 'x',
          now,
        }),
      ).toBe(false);
    });

    it('stale worker cannot renew after B reclaims; processing stops', async () => {
      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const clock = createControllableWebhookClock(t0);
      const result = await processResendWebhookEvent({
        svixId: 'svix_race2',
        event: deliveredEvent(),
        clock,
        hooks: {
          beforeOwnershipCheck: async (stage) => {
            if (stage === 'before_campaign_ledger') {
              store.set('svix_race2', {
                ...store.get('svix_race2')!,
                claimId: 'worker-b',
                claimExpiresAt: new Date(clock.now().getTime() + 60_000),
                attemptCount: 2,
              });
            }
          },
        },
      });

      expect(result.outcome).toBe('lost_claim');
      expect(mockedLedger.updateOne).not.toHaveBeenCalled();
      expect(recordEmailDelivered).not.toHaveBeenCalled();
      expect(store.get('svix_race2')?.claimId).toBe('worker-b');
    });

    it('assert ownership false for lost claim', async () => {
      const now = new Date('2026-12-10T12:00:00.000Z');
      store.set('svix_own', {
        svixId: 'svix_own',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: null,
        bounceType: null,
        status: 'processing',
        attemptCount: 1,
        claimId: 'b',
        claimExpiresAt: new Date(now.getTime() + 60_000),
        lastAttemptedAt: now,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      expect(
        await assertWebhookClaimOwnership({
          svixId: 'svix_own',
          claimId: 'a',
          now,
        }),
      ).toBe(false);
    });

    it('lost claim before reference load: no side effects', async () => {
      (handleReferenceEmailBounce as jest.Mock).mockImplementation(
        async (
          _input: unknown,
          options?: { assertOwnership?: (s: string) => Promise<void> },
        ) => {
          await options?.assertOwnership?.('before_load');
          return { ok: true, outcome: 'updated' };
        },
      );

      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const result = await processResendWebhookEvent({
        svixId: 'svix_ref_load',
        event: {
          type: 'email.bounced',
          data: {
            email_id: 're_1',
            to: ['r@example.com'],
            bounce: { type: 'hard' },
          },
        },
        now: t0,
        hooks: {
          beforeOwnershipCheck: async (stage) => {
            if (stage === 'reference_before_load') {
              store.set('svix_ref_load', {
                ...store.get('svix_ref_load')!,
                claimId: 'other',
                claimExpiresAt: new Date(t0.getTime() + 60_000),
              });
            }
          },
        },
      });

      expect(result.outcome).toBe('lost_claim');
      expect(recordHardBounce).not.toHaveBeenCalled();
    });

    it('lost claim before token persist aborts (assertOwnership propagates)', async () => {
      (handleReferenceEmailBounce as jest.Mock).mockImplementation(
        async (
          _input: unknown,
          options?: { assertOwnership?: (s: string) => Promise<void> },
        ) => {
          await options?.assertOwnership?.('before_load');
          await options?.assertOwnership?.('before_token_persist');
          return { ok: true, outcome: 'updated' };
        },
      );

      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const result = await processResendWebhookEvent({
        svixId: 'svix_ref_tok',
        event: {
          type: 'email.bounced',
          data: {
            email_id: 're_1',
            to: ['r@example.com'],
            bounce: { type: 'hard' },
          },
        },
        now: t0,
        hooks: {
          beforeOwnershipCheck: async (stage) => {
            if (stage === 'reference_before_token_persist') {
              store.set('svix_ref_tok', {
                ...store.get('svix_ref_tok')!,
                claimId: 'other',
                claimExpiresAt: new Date(t0.getTime() + 60_000),
              });
            }
          },
        },
      });

      expect(result.outcome).toBe('lost_claim');
      expect(recordHardBounce).not.toHaveBeenCalled();
    });

    it('lost claim before notify aborts without health updates', async () => {
      (handleReferenceEmailBounce as jest.Mock).mockImplementation(
        async (
          _input: unknown,
          options?: { assertOwnership?: (s: string) => Promise<void> },
        ) => {
          await options?.assertOwnership?.('before_load');
          await options?.assertOwnership?.('before_token_persist');
          await options?.assertOwnership?.('before_cv_persist');
          await options?.assertOwnership?.('before_notify');
          return { ok: true, outcome: 'updated' };
        },
      );

      const t0 = new Date('2026-12-10T12:00:00.000Z');
      const result = await processResendWebhookEvent({
        svixId: 'svix_ref_own',
        event: {
          type: 'email.bounced',
          data: {
            email_id: 're_1',
            to: ['r@example.com'],
            bounce: { type: 'hard' },
          },
        },
        now: t0,
        hooks: {
          beforeOwnershipCheck: async (stage) => {
            if (stage === 'reference_before_notify') {
              store.set('svix_ref_own', {
                ...store.get('svix_ref_own')!,
                claimId: 'other',
                claimExpiresAt: new Date(t0.getTime() + 60_000),
              });
            }
          },
        },
      });

      expect(result.status).toBe('failed');
      expect(result.outcome).toBe('lost_claim');
      expect(handleReferenceEmailBounce).toHaveBeenCalled();
      expect(recordHardBounce).not.toHaveBeenCalled();
    });
  });

  describe('regression', () => {
    it('A: failed before side effects then successful retry', async () => {
      const hooks: ProcessResendWebhookHooks = {
        beforeSideEffects: () => {
          throw new Error('boom-before-effects');
        },
      };
      const first = await processResendWebhookEvent({
        svixId: 'svix_fail_1',
        event: deliveredEvent(),
        hooks,
      });
      expect(first.status).toBe('failed');
      const second = await processResendWebhookEvent({
        svixId: 'svix_fail_1',
        event: deliveredEvent(),
      });
      expect(second.status).toBe('processed');
      expect(recordEmailDelivered).toHaveBeenCalledTimes(1);
    });

    it('busy while another worker holds lease', async () => {
      const now = new Date('2026-12-10T12:00:00.000Z');
      store.set('svix_busy', {
        svixId: 'svix_busy',
        eventType: 'email.delivered',
        payloadFingerprint: fingerprintDelivered,
        providerMessageId: 're_1',
        clRid: null,
        recipientEmail: 'r@example.com',
        bounceType: null,
        status: 'processing',
        attemptCount: 1,
        claimId: 'worker-a',
        claimExpiresAt: new Date(now.getTime() + 60_000),
        lastAttemptedAt: now,
        processedAt: null,
        scope: 'ignored',
        outcome: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      const busy = await claimResendWebhookEvent({
        svixId: 'svix_busy',
        now,
        claimId: 'worker-b',
      });
      expect(busy.ok).toBe(false);
      if (!busy.ok) expect(busy.reason).toBe('busy');
    });

    it('out-of-order bounce after delivered does not suppress ledger', async () => {
      mockedLedger.findOne.mockResolvedValue({
        _id: 'led1',
        status: 'delivered',
        providerMessageId: 're_5',
        clRid: null,
      });
      await processResendWebhookEvent({
        svixId: 'svix_ooo',
        event: {
          type: 'email.bounced',
          data: {
            email_id: 're_5',
            to: ['r@example.com'],
            bounce: { type: 'hard' },
          },
        },
      });
      expect(mockedLedger.updateOne).not.toHaveBeenCalled();
      expect(recordHardBounce).toHaveBeenCalled();
    });

    it('email.sent calls reconcileWebhookEmailSent with email_id and cl_rid', async () => {
      mockedReconcile.mockResolvedValue({
        outcome: 'settled',
        reservation: {
          reservationId: '11111111-1111-4111-8111-111111111111',
          dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r1',
          providerMessageId: 're_sent_1',
        },
      });
      mockedLedger.findOne.mockResolvedValue({
        _id: 'led_sent',
        status: 'uncertain',
        dedupeKey: 'legacy-validity-2026-12:cat3_confirm:r1',
        providerMessageId: null,
      });
      mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });

      const result = await processResendWebhookEvent({
        svixId: 'svix_sent_quota',
        event: {
          type: 'email.sent',
          data: {
            email_id: 're_sent_1',
            to: ['r@example.com'],
            tags: { cl_rid: '11111111-1111-4111-8111-111111111111' },
          },
        },
      });

      expect(mockedReconcile).toHaveBeenCalledWith(
        expect.objectContaining({
          emailId: 're_sent_1',
          clRid: '11111111-1111-4111-8111-111111111111',
        }),
      );
      expect(result.status).toBe('processed');
      expect(result.outcome).toContain('quota_settled');
      expect(store.get('svix_sent_quota')?.clRid).toBe(
        '11111111-1111-4111-8111-111111111111',
      );
    });

    it('email.sent quarantine does not update campaign ledger via fallback id', async () => {
      mockedReconcile.mockResolvedValue({
        outcome: 'quarantined_conflict',
        reservation: {
          reservationId: 'rid-a',
          dedupeKey: 'tx:conflict',
          providerMessageId: 're_conflict',
        },
      });
      mockedLedger.findOne.mockClear();
      mockedLedger.updateOne.mockClear();

      const result = await processResendWebhookEvent({
        svixId: 'svix_sent_quarantine',
        event: {
          type: 'email.sent',
          data: {
            email_id: 're_conflict',
            to: ['r@example.com'],
            tags: { cl_rid: 'rid-b' },
          },
        },
      });

      expect(result.status).toBe('processed');
      expect(result.outcome).toContain('quarantined_conflict');
      expect(mockedLedger.updateOne).not.toHaveBeenCalled();
    });

    it('email.suppressed marks campaign ledger suppressed and records health', async () => {
      mockedLedger.findOne.mockResolvedValue({
        _id: 'led_sup',
        status: 'submitted',
        providerMessageId: 're_sup_1',
      });
      mockedLedger.updateOne.mockResolvedValue({ modifiedCount: 1 });

      const result = await processResendWebhookEvent({
        svixId: 'svix_suppressed',
        event: {
          type: 'email.suppressed',
          data: {
            email_id: 're_sup_1',
            to: ['r@example.com'],
          },
        },
      });

      expect(result.status).toBe('processed');
      expect(mockedLedger.updateOne).toHaveBeenCalled();
      expect(recordHardBounce).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'r@example.com',
          reason: 'suppressed',
        }),
      );
    });
  });
});

describe('recruiter email health suppression helper', () => {
  it('treats hard_bounce and suppressed as campaign-blocked', () => {
    expect(isRecruiterEmailSuppressedForCampaign('hard_bounce')).toBe(true);
    expect(isRecruiterEmailSuppressedForCampaign('suppressed')).toBe(true);
    expect(isRecruiterEmailSuppressedForCampaign('active')).toBe(false);
  });
});
