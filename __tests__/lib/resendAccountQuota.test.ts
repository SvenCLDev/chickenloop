// @jest-environment node
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { type Connection, type Model } from 'mongoose';
import type { IResendAccountQuotaDay } from '@/models/ResendAccountQuotaDay';
import type { IResendQuotaReservation } from '@/models/ResendQuotaReservation';

let isolatedMongoose: mongoose.Mongoose | null = null;
let testConn: Connection | null = null;
let dayModel: Model<IResendAccountQuotaDay> | null = null;
let reservationModel: Model<IResendQuotaReservation> | null = null;

function getDayModel(): Model<IResendAccountQuotaDay> {
  if (!dayModel) {
    throw new Error('Test day model not initialized yet');
  }
  return dayModel;
}

function getReservationModel(): Model<IResendQuotaReservation> {
  if (!reservationModel) {
    throw new Error('Test reservation model not initialized yet');
  }
  return reservationModel;
}

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => testConn),
}));

jest.mock('@/models/ResendAccountQuotaDay', () => ({
  __esModule: true,
  get ResendAccountQuotaDay() {
    return getDayModel();
  },
}));

jest.mock('@/models/ResendQuotaReservation', () => ({
  __esModule: true,
  get ResendQuotaReservation() {
    return getReservationModel();
  },
}));

import {
  resolveQuotaClass,
  buildPasswordResetDedupeKey,
  ensureReservationAndPinDay,
  reserveQuotaSlot,
  recoverCapacityDeniedHolding,
  claimSubmitPrepared,
  buildAndValidatePreparedPayload,
  markProviderInflight,
  markProviderAccepted,
  markProviderUncertain,
  releaseQuotaReservation,
  abandonUnheldReservation,
  reclaimExpiredLease,
  repinCapacityDeniedToCurrentUtcDay,
  reconcileWebhookEmailSent,
  ACCOUNT_OPERATIONAL_CEILING,
  RESEND_PROVIDER_DAILY_LIMIT,
  CAMPAIGN_DAILY_HARD_CAP,
  PREP_CLAIM_LEASE_MS,
} from '@/lib/email/resendAccountQuota';

describe('resendAccountQuota (Q1-B1)', () => {
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    const { ResendAccountQuotaDay } = jest.requireActual<
      typeof import('@/models/ResendAccountQuotaDay')
    >('@/models/ResendAccountQuotaDay');
    const { ResendQuotaReservation } = jest.requireActual<
      typeof import('@/models/ResendQuotaReservation')
    >('@/models/ResendQuotaReservation');

    mongod = await MongoMemoryServer.create();
    isolatedMongoose = new mongoose.Mongoose();
    await isolatedMongoose.connect(mongod.getUri(), {
      dbName: 'chickenloop_quota_test',
    });
    testConn = isolatedMongoose.connection;

    dayModel = isolatedMongoose.model<IResendAccountQuotaDay>(
      ResendAccountQuotaDay.modelName,
      ResendAccountQuotaDay.schema,
      ResendAccountQuotaDay.collection.name
    );
    reservationModel = isolatedMongoose.model<IResendQuotaReservation>(
      ResendQuotaReservation.modelName,
      ResendQuotaReservation.schema,
      ResendQuotaReservation.collection.name
    );

    await dayModel.createIndexes();
    await reservationModel.createIndexes();
  });

  afterAll(async () => {
    if (isolatedMongoose) {
      await isolatedMongoose.disconnect();
    }
    if (mongod) {
      await mongod.stop();
    }
  });

  beforeEach(async () => {
    await getDayModel().deleteMany({});
    await getReservationModel().deleteMany({});
  });

  describe('resolveQuotaClass and dedupe helpers', () => {
    it('routes CRITICAL_TRANSACTIONAL + password_reset to transactional_critical', () => {
      expect(
        resolveQuotaClass({
          category: 'CRITICAL_TRANSACTIONAL',
          eventType: 'password_reset',
        })
      ).toBe('transactional_critical');

      expect(
        resolveQuotaClass({
          category: 'CRITICAL_TRANSACTIONAL',
          eventType: 'other_critical',
        })
      ).toBe('transactional_normal');

      expect(
        resolveQuotaClass({
          category: 'APPLICATION_UPDATE',
          eventType: 'password_reset',
        })
      ).toBe('transactional_normal');

      expect(
        resolveQuotaClass({
          category: 'CAMPAIGN',
          explicitQuotaClass: 'campaign',
        })
      ).toBe('campaign');
    });

    it('formats password reset dedupe keys as password_reset:<jti>', () => {
      expect(buildPasswordResetDedupeKey('jti-abc-123')).toBe(
        'password_reset:jti-abc-123'
      );
      expect(() => buildPasswordResetDedupeKey('   ')).toThrow();
    });
  });

  describe('day pinning and capacity ceilings (B1, B2, B2-exhaust)', () => {
    it('pins utcDay once and enforces 85 normal ceiling while allowing 100 for critical', async () => {
      const pinnedDate = new Date('2026-12-08T10:00:00.000Z');
      const laterDate = new Date('2026-12-09T02:00:00.000Z');

      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:pin-test-1',
        category: 'APPLICATION_UPDATE',
        eventType: 'status_change',
        now: pinnedDate,
      });
      expect(res.utcDay).toBe('2026-12-08');

      const sameRes = await ensureReservationAndPinDay({
        dedupeKey: 'tx:pin-test-1',
        category: 'APPLICATION_UPDATE',
        eventType: 'status_change',
        now: laterDate,
      });
      expect(sameRes.utcDay).toBe('2026-12-08');

      await getDayModel().replaceOne(
            { utcDay: '2026-12-08' },
            {
        utcDay: '2026-12-08',
        committedCount: ACCOUNT_OPERATIONAL_CEILING,
        inflightCount: 0,
        byClass: {
          transactional_normal: {
            committed: ACCOUNT_OPERATIONAL_CEILING,
            inflight: 0,
          },
          transactional_critical: { committed: 0, inflight: 0 },
          campaign: { committed: 0, inflight: 0 },
        },
        inflightHoldings: {},
        settledReservations: {},
      },
            { upsert: true }
          );

      const normalRes = await ensureReservationAndPinDay({
        dedupeKey: 'tx:normal-86',
        category: 'APPLICATION_UPDATE',
        now: pinnedDate,
      });
      const normalHold = await reserveQuotaSlot({
        reservationId: normalRes.reservationId,
        ownerId: 'worker-1',
        now: pinnedDate,
      });
      expect(normalHold.ok).toBe(false);
      expect(normalHold.code).toBe('QUOTA_EXHAUSTED');
      expect(normalHold.reservation.status).toBe('capacity_denied');

      for (
        let i = 0;
        i < RESEND_PROVIDER_DAILY_LIMIT - ACCOUNT_OPERATIONAL_CEILING;
        i++
      ) {
        const critRes = await ensureReservationAndPinDay({
          dedupeKey: `password_reset:crit-${i}`,
          category: 'CRITICAL_TRANSACTIONAL',
          eventType: 'password_reset',
          now: pinnedDate,
        });
        const critHold = await reserveQuotaSlot({
          reservationId: critRes.reservationId,
          ownerId: 'worker-crit',
          now: pinnedDate,
        });
        expect(critHold.ok).toBe(true);
        expect(critHold.reservation.status).toBe('account_reserved');
      }

      const critOver = await ensureReservationAndPinDay({
        dedupeKey: 'password_reset:crit-over',
        category: 'CRITICAL_TRANSACTIONAL',
        eventType: 'password_reset',
        now: pinnedDate,
      });
      const critOverHold = await reserveQuotaSlot({
        reservationId: critOver.reservationId,
        ownerId: 'worker-crit',
        now: pinnedDate,
      });
      expect(critOverHold.ok).toBe(false);
      expect(critOverHold.code).toBe('QUOTA_EXHAUSTED');
    });

    it('enforces campaign daily hard cap of 75', async () => {
      const day = new Date('2026-12-08T08:00:00.000Z');
      await getDayModel().create({
        utcDay: '2026-12-08',
        committedCount: CAMPAIGN_DAILY_HARD_CAP,
        inflightCount: 0,
        byClass: {
          transactional_normal: { committed: 0, inflight: 0 },
          transactional_critical: { committed: 0, inflight: 0 },
          campaign: { committed: CAMPAIGN_DAILY_HARD_CAP, inflight: 0 },
        },
        inflightHoldings: {},
        settledReservations: {},
      });

      const campRes = await ensureReservationAndPinDay({
        dedupeKey: 'camp:76',
        category: 'CAMPAIGN',
        explicitQuotaClass: 'campaign',
        now: day,
      });
      const campHold = await reserveQuotaSlot({
        reservationId: campRes.reservationId,
        ownerId: 'camp-worker',
        now: day,
      });
      expect(campHold.ok).toBe(false);
      expect(campHold.code).toBe('QUOTA_EXHAUSTED');
    });
  });

  describe('B2-adopt, B2-exhaust-holding-recover, G1/G2, and L1-L3 lease reclaim', () => {
    it('adopts an existing holding without double-incrementing inflightCount (B2-adopt)', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:adopt-test',
        category: 'APPLICATION_UPDATE',
        now,
      });

      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        {
          $set: {
            status: 'hold_pending',
            claimOwnerId: 'retry-owner',
            claimExpiresAt: new Date(now.getTime() + 15_000),
            holdClaimedAt: now,
          },
        }
      );
      await getDayModel().updateOne(
        { utcDay: '2026-12-08' },
        {
          $inc: {
            inflightCount: 1,
            'byClass.transactional_normal.inflight': 1,
          },
          $set: {
            [`inflightHoldings.${res.reservationId}`]: {
              quotaClass: 'transactional_normal',
              heldAt: now,
              holdClaimOwnerId: 'prior-owner',
            },
          },
        }
      );

      const adopted = await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'retry-owner',
        now,
      });
      expect(adopted.ok).toBe(true);
      expect(adopted.adoptedExistingHolding).toBe(true);
      expect(adopted.reservation.status).toBe('account_reserved');

      const dayAfter = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(dayAfter?.inflightCount).toBe(1);
      expect(dayAfter?.byClass.transactional_normal.inflight).toBe(1);
    });

    it('recovers a capacity_denied reservation that has an inflight holding (B2-exhaust-holding-recover)', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:recover-denied',
        category: 'APPLICATION_UPDATE',
        now,
      });

      await getDayModel().updateOne(
        { utcDay: '2026-12-08' },
        {
          $inc: {
            inflightCount: 1,
            'byClass.transactional_normal.inflight': 1,
          },
          $set: {
            [`inflightHoldings.${res.reservationId}`]: {
              quotaClass: 'transactional_normal',
              heldAt: now,
            },
          },
        }
      );
      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        { $set: { status: 'capacity_denied', lastErrorCode: 'QUOTA_EXHAUSTED' } }
      );

      const recovered = await recoverCapacityDeniedHolding({
        reservationId: res.reservationId,
        ownerId: 'recovery-owner',
        now,
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.reservation.status).toBe('account_reserved');
    });

    it('performs G1 then G2 never-held abandonment without touching counters', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:abandon-never-held',
        category: 'APPLICATION_UPDATE',
        now,
      });

      const abandoned = await abandonUnheldReservation({
        reservationId: res.reservationId,
        now,
      });
      expect(abandoned.ok).toBe(true);
      expect(abandoned.reservation?.status).toBe('released');

      const dayDoc = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(dayDoc?.committedCount).toBe(0);
      expect(dayDoc?.inflightCount).toBe(0);
      const marker =
        dayDoc?.settledReservations instanceof Map
          ? dayDoc.settledReservations.get(res.reservationId)
          : (
              dayDoc?.settledReservations as
                | Record<string, { outcome: string; neverHeld?: boolean }>
                | undefined
            )?.[res.reservationId];
      expect(marker?.outcome).toBe('released');
      expect(marker?.neverHeld).toBe(true);
    });

    it('reclaims expired leases (L1-L3) only when providerCallStartedAt is null/absent', async () => {
      const t0 = new Date('2026-12-08T12:00:00.000Z');
      const later = new Date('2026-12-08T12:05:00.000Z');

      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:lease-reclaim',
        category: 'APPLICATION_UPDATE',
        now: t0,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'owner-a',
        now: t0,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'owner-a',
        now: t0,
      });

      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        { $set: { claimExpiresAt: new Date(t0.getTime() - 1000) } }
      );

      const reclaimed = await reclaimExpiredLease({
        reservationId: res.reservationId,
        targetStatus: 'submit_prepared',
        newOwnerId: 'owner-b',
        now: later,
      });
      expect(reclaimed?.claimOwnerId).toBe('owner-b');
    });
  });

  describe('pre-CAS cl_rid validation, provider boundary proof, settlements (E/F), and webhook correlation', () => {
    it('strips caller cl_rid, enforces single cl_rid before provider_inflight CAS, and protects providerCallStartedAt', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:payload-cas',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'sender-1',
        now,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'sender-1',
        now,
      });

      const built = buildAndValidatePreparedPayload({
        reservationId: res.reservationId,
        dedupeKey: res.dedupeKey,
        basePayload: {
          from: 'noreply@chickenloop.com',
          to: 'rider@example.com',
          subject: 'Test',
          text: 'Hello',
        },
        callerTags: [
          { name: 'cl_rid', value: 'spoofed-id' },
          { name: 'env', value: 'test' },
        ],
      });

      expect(built.valid).toBe(true);
      const clRidTags = (built.payload.tags ?? []).filter(
        (t) => t.name === 'cl_rid'
      );
      expect(clRidTags).toHaveLength(1);
      expect(clRidTags[0].value).toBe(res.reservationId);

      const beforeCas = Date.now();
      const inflight = await markProviderInflight({
        reservationId: res.reservationId,
        ownerId: 'sender-1',
        now,
      });
      const afterCas = Date.now();
      expect(inflight.ok).toBe(true);
      if (!inflight.ok) throw new Error('expected ok');
      expect(inflight.reservation.status).toBe('provider_inflight');
      // Server $$NOW — not the synthetic test `now` (2026-12-08).
      const startedAt = inflight.reservation.providerCallStartedAt!.getTime();
      expect(startedAt).toBeGreaterThanOrEqual(beforeCas - 5_000);
      expect(startedAt).toBeLessThanOrEqual(afterCas + 5_000);

      await expect(
        getReservationModel().findOneAndUpdate(
          { reservationId: res.reservationId },
          {
            $set: {
              providerCallStartedAt: new Date('2026-12-08T13:00:00.000Z'),
            },
          }
        )
      ).rejects.toThrow(/providerCallStartedAt/);

      const blockedRelease = await releaseQuotaReservation({
        reservationId: res.reservationId,
        ownerId: 'sender-1',
        now,
      });
      expect(blockedRelease.ok).toBe(false);
      expect(blockedRelease.reconcileNeeded).toBe(true);
      expect(blockedRelease.reservation?.status).toBe('reconcile_needed');
    });

    it('settles inflight -> committed (E) and inflight -> released (F) accurately', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');

      const rCommit = await ensureReservationAndPinDay({
        dedupeKey: 'tx:commit-e',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: rCommit.reservationId,
        ownerId: 'w1',
        now,
      });
      await claimSubmitPrepared({
        reservationId: rCommit.reservationId,
        ownerId: 'w1',
        now,
      });
      await markProviderInflight({
        reservationId: rCommit.reservationId,
        ownerId: 'w1',
        now,
      });
      const accepted = await markProviderAccepted({
        reservationId: rCommit.reservationId,
        ownerId: 'w1',
        providerMessageId: 're_msg_123',
        now,
      });
      expect(accepted.ok).toBe(true);
      expect(accepted.reservation?.status).toBe('committed');

      const rRelease = await ensureReservationAndPinDay({
        dedupeKey: 'tx:release-f',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: rRelease.reservationId,
        ownerId: 'w2',
        now,
      });
      const released = await releaseQuotaReservation({
        reservationId: rRelease.reservationId,
        ownerId: 'w2',
        now,
      });
      expect(released.ok).toBe(true);
      expect(released.reservation?.status).toBe('released');

      const dayDoc = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(dayDoc?.committedCount).toBe(1);
      expect(dayDoc?.inflightCount).toBe(0);
    });

    it('correlates email.sent sequentially (email_id then cl_rid) and requires providerCallStartedAt', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');

      const noBoundary = await ensureReservationAndPinDay({
        dedupeKey: 'tx:no-boundary',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: noBoundary.reservationId,
        ownerId: 'w1',
        now,
      });

      const missingProof = await reconcileWebhookEmailSent({
        emailId: 're_untracked_1',
        clRid: noBoundary.reservationId,
        now,
      });
      expect(missingProof.outcome).toBe('quarantined_missing_boundary_proof');
      expect(missingProof.reservation?.status).toBe('reconcile_needed');

      const uncertainRes = await ensureReservationAndPinDay({
        dedupeKey: 'tx:uncertain-webhook',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: uncertainRes.reservationId,
        ownerId: 'w1',
        now,
      });
      await claimSubmitPrepared({
        reservationId: uncertainRes.reservationId,
        ownerId: 'w1',
        now,
      });
      await markProviderInflight({
        reservationId: uncertainRes.reservationId,
        ownerId: 'w1',
        now,
      });
      await markProviderUncertain({
        reservationId: uncertainRes.reservationId,
        ownerId: 'w1',
        notes: 'Socket timeout before response',
      });

      const settledViaFallback = await reconcileWebhookEmailSent({
        emailId: 're_late_id_999',
        clRid: uncertainRes.reservationId,
        now,
      });
      expect(settledViaFallback.outcome).toBe('settled');
      expect(settledViaFallback.reservation?.status).toBe('committed');
      expect(settledViaFallback.reservation?.providerMessageId).toBe(
        're_late_id_999'
      );

      const rA = await ensureReservationAndPinDay({
        dedupeKey: 'tx:conflict-a',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await getReservationModel().updateOne(
        { reservationId: rA.reservationId },
        { $set: { providerMessageId: 're_msg_A' } }
      );
      const rB = await ensureReservationAndPinDay({
        dedupeKey: 'tx:conflict-b',
        category: 'APPLICATION_UPDATE',
        now,
      });

      const conflict = await reconcileWebhookEmailSent({
        emailId: 're_msg_A',
        clRid: rB.reservationId,
        now,
      });
      expect(conflict.outcome).toBe('quarantined_conflict');
    });
  });

  describe('P0 owner-fenced release', () => {
    it('blocks Worker B from releasing Worker A submit_prepared reservation', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:release-fence-ab',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now,
      });

      const blocked = await releaseQuotaReservation({
        reservationId: res.reservationId,
        ownerId: 'worker-b',
        now,
      });
      expect(blocked.ok).toBe(false);
      const still = await getReservationModel().findOne({
        reservationId: res.reservationId,
      });
      expect(still?.status).toBe('submit_prepared');
      expect(still?.claimOwnerId).toBe('worker-a');

      const day = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(day?.inflightCount).toBe(1);
    });

    it('blocks stale Worker A release after Worker B reclaims expired lease', async () => {
      const t0 = new Date('2026-12-08T12:00:00.000Z');
      const later = new Date('2026-12-08T12:05:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:release-stale-a',
        category: 'APPLICATION_UPDATE',
        now: t0,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        { $set: { claimExpiresAt: new Date(t0.getTime() - 1) } },
      );

      const took = await reclaimExpiredLease({
        reservationId: res.reservationId,
        targetStatus: 'submit_prepared',
        newOwnerId: 'worker-b',
        now: later,
      });
      expect(took?.claimOwnerId).toBe('worker-b');

      const staleRelease = await releaseQuotaReservation({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: later,
      });
      expect(staleRelease.ok).toBe(false);

      const ownedRelease = await releaseQuotaReservation({
        reservationId: res.reservationId,
        ownerId: 'worker-b',
        now: later,
      });
      expect(ownedRelease.ok).toBe(true);
      expect(ownedRelease.reservation?.status).toBe('released');
    });

    it('releases exactly once for current owner; concurrent second release is a no-op on counters', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:release-once',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'owner-1',
        now,
      });

      const [a, b] = await Promise.all([
        releaseQuotaReservation({
          reservationId: res.reservationId,
          ownerId: 'owner-1',
          now,
        }),
        releaseQuotaReservation({
          reservationId: res.reservationId,
          ownerId: 'owner-1',
          now,
        }),
      ]);
      expect([a.ok, b.ok].filter(Boolean).length).toBeGreaterThanOrEqual(1);

      const day = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(day?.inflightCount).toBe(0);
      expect(day?.committedCount).toBe(0);
    });

    it('never releases a provider-boundary reservation for any owner', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:release-boundary',
        category: 'APPLICATION_UPDATE',
        now,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'owner-1',
        now,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'owner-1',
        now,
      });
      await markProviderInflight({
        reservationId: res.reservationId,
        ownerId: 'owner-1',
        now,
      });

      for (const owner of ['owner-1', 'owner-other']) {
        const blocked = await releaseQuotaReservation({
          reservationId: res.reservationId,
          ownerId: owner,
          now,
        });
        expect(blocked.ok).toBe(false);
      }
      const still = await getReservationModel().findOne({
        reservationId: res.reservationId,
      });
      expect(still?.providerCallStartedAt).toBeTruthy();
      expect(still?.status).not.toBe('released');
    });
  });

  describe('P0 account_reserved lease recovery', () => {
    it('recovers expired account_reserved without a second day-document increment', async () => {
      const t0 = new Date('2026-12-08T12:00:00.000Z');
      const later = new Date('2026-12-08T12:05:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:acct-reserved-crash',
        category: 'APPLICATION_UPDATE',
        now: t0,
      });
      const held = await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      expect(held.ok).toBe(true);
      expect(held.reservation.status).toBe('account_reserved');

      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        { $set: { claimExpiresAt: new Date(t0.getTime() - 1) } },
      );

      const dayBefore = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(dayBefore?.inflightCount).toBe(1);

      const recovered = await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-b',
        now: later,
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.adoptedExistingHolding).toBe(true);
      expect(recovered.reservation.claimOwnerId).toBe('worker-b');
      expect(recovered.reservation.status).toBe('account_reserved');

      const dayAfter = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(dayAfter?.inflightCount).toBe(1);

      const staleRelease = await releaseQuotaReservation({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: later,
      });
      expect(staleRelease.ok).toBe(false);

      const stalePrep = await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: later,
      });
      expect(stalePrep).toBeNull();
    });

    it('excludes provider-boundary reservations from account_reserved reclaim', async () => {
      const t0 = new Date('2026-12-08T12:00:00.000Z');
      const later = new Date('2026-12-08T12:05:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:acct-reserved-boundary',
        category: 'APPLICATION_UPDATE',
        now: t0,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await markProviderInflight({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        {
          $set: {
            status: 'account_reserved',
            claimExpiresAt: new Date(t0.getTime() - 1),
          },
        },
      );

      const took = await reclaimExpiredLease({
        reservationId: res.reservationId,
        targetStatus: 'account_reserved',
        newOwnerId: 'worker-b',
        now: later,
      });
      expect(took).toBeNull();
    });

    it('only one worker wins concurrent account_reserved reclaim race', async () => {
      const t0 = new Date('2026-12-08T12:00:00.000Z');
      const later = new Date('2026-12-08T12:05:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:acct-reserved-race',
        category: 'APPLICATION_UPDATE',
        now: t0,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-a',
        now: t0,
      });
      await getReservationModel().updateOne(
        { reservationId: res.reservationId },
        { $set: { claimExpiresAt: new Date(t0.getTime() - 1) } },
      );

      const [b, c] = await Promise.all([
        reclaimExpiredLease({
          reservationId: res.reservationId,
          targetStatus: 'account_reserved',
          newOwnerId: 'worker-b',
          now: later,
        }),
        reclaimExpiredLease({
          reservationId: res.reservationId,
          targetStatus: 'account_reserved',
          newOwnerId: 'worker-c',
          now: later,
        }),
      ]);
      const winners = [b, c].filter(Boolean);
      expect(winners).toHaveLength(1);
      const day = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(day?.inflightCount).toBe(1);
    });
  });

  describe('P0 capacity_denied next-UTC-day repin', () => {
    async function forceCapacityDenied(dedupeKey: string, now: Date) {
      const res = await ensureReservationAndPinDay({
        dedupeKey,
        category: 'APPLICATION_UPDATE',
        now,
      });
      await getDayModel().replaceOne(
        { utcDay: res.utcDay! },
        {
          utcDay: res.utcDay!,
          committedCount: ACCOUNT_OPERATIONAL_CEILING,
          inflightCount: 0,
          byClass: {
            transactional_normal: {
              committed: ACCOUNT_OPERATIONAL_CEILING,
              inflight: 0,
            },
            transactional_critical: { committed: 0, inflight: 0 },
            campaign: { committed: 0, inflight: 0 },
          },
          inflightHoldings: {},
          settledReservations: {},
        },
        { upsert: true },
      );
      const denied = await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId: 'worker-deny',
        now,
      });
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe('QUOTA_EXHAUSTED');
      expect(denied.reservation.status).toBe('capacity_denied');
      return denied.reservation;
    }

    it('repins and holds on day two for the same dedupeKey', async () => {
      const day1 = new Date('2026-12-08T23:30:00.000Z');
      const day2 = new Date('2026-12-09T00:30:00.000Z');
      const denied = await forceCapacityDenied('tx:repin-day2', day1);
      expect(denied.utcDay).toBe('2026-12-08');

      const retry = await reserveQuotaSlot({
        reservationId: denied.reservationId,
        ownerId: 'worker-retry',
        now: day2,
      });
      expect(retry.ok).toBe(true);
      expect(retry.reservation.utcDay).toBe('2026-12-09');
      expect(retry.reservation.status).toBe('account_reserved');

      const day2Doc = await getDayModel().findOne({ utcDay: '2026-12-09' });
      expect(day2Doc?.inflightCount).toBe(1);
      const day1Doc = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(day1Doc?.inflightCount).toBe(0);
    });

    it('allows exactly one concurrent next-day repin', async () => {
      const day1 = new Date('2026-12-08T12:00:00.000Z');
      const day2 = new Date('2026-12-09T12:00:00.000Z');
      const denied = await forceCapacityDenied('tx:repin-race', day1);

      const [a, b] = await Promise.all([
        repinCapacityDeniedToCurrentUtcDay({
          reservationId: denied.reservationId,
          ownerId: 'w-a',
          now: day2,
        }),
        repinCapacityDeniedToCurrentUtcDay({
          reservationId: denied.reservationId,
          ownerId: 'w-b',
          now: day2,
        }),
      ]);
      const successes = [a, b].filter((r) => r.ok && r.repinned);
      expect(successes).toHaveLength(1);
    });

    it('does not duplicate holding on same-day retry', async () => {
      const day1 = new Date('2026-12-08T12:00:00.000Z');
      const denied = await forceCapacityDenied('tx:repin-same-day', day1);
      const sameDay = await reserveQuotaSlot({
        reservationId: denied.reservationId,
        ownerId: 'worker-same',
        now: new Date('2026-12-08T18:00:00.000Z'),
      });
      expect(sameDay.ok).toBe(false);
      expect(sameDay.code).toBe('QUOTA_EXHAUSTED');
      const count = await getReservationModel().countDocuments({
        dedupeKey: 'tx:repin-same-day',
      });
      expect(count).toBe(1);
      const day = await getDayModel().findOne({ utcDay: '2026-12-08' });
      expect(day?.inflightCount).toBe(0);
    });

    it('fails closed when capacity_denied has an unexpected holding', async () => {
      const day1 = new Date('2026-12-08T12:00:00.000Z');
      const denied = await forceCapacityDenied('tx:repin-holding', day1);
      await getDayModel().updateOne(
        { utcDay: '2026-12-08' },
        {
          $set: {
            [`inflightHoldings.${denied.reservationId}`]: {
              quotaClass: 'transactional_normal',
              heldAt: day1,
            },
          },
          $inc: { inflightCount: 1 },
        },
      );

      const blocked = await repinCapacityDeniedToCurrentUtcDay({
        reservationId: denied.reservationId,
        ownerId: 'worker-x',
        now: new Date('2026-12-09T12:00:00.000Z'),
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reservation?.status).toBe('reconcile_needed');
    });

    it('never repins after provider-boundary evidence', async () => {
      const day1 = new Date('2026-12-08T12:00:00.000Z');
      const denied = await forceCapacityDenied('tx:repin-boundary', day1);
      await getReservationModel().updateOne(
        { reservationId: denied.reservationId },
        { $set: { providerCallStartedAt: day1 } },
      );

      const blocked = await repinCapacityDeniedToCurrentUtcDay({
        reservationId: denied.reservationId,
        ownerId: 'worker-x',
        now: new Date('2026-12-09T12:00:00.000Z'),
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toMatch(/provider boundary/i);
    });

    it('validates complete prepared payload before provider boundary', async () => {
      const now = new Date('2026-12-08T12:00:00.000Z');
      const res = await ensureReservationAndPinDay({
        dedupeKey: 'tx:payload-full',
        category: 'APPLICATION_UPDATE',
        now,
      });

      expect(
        buildAndValidatePreparedPayload({
          reservationId: res.reservationId,
          dedupeKey: res.dedupeKey,
          basePayload: {
            from: 'bad-from',
            to: 'ok@example.com',
            subject: 'Hi',
            text: 'body',
          },
        }).valid,
      ).toBe(false);

      expect(
        buildAndValidatePreparedPayload({
          reservationId: res.reservationId,
          dedupeKey: res.dedupeKey,
          basePayload: {
            from: 'noreply@chickenloop.com',
            to: 'not-an-email',
            subject: 'Hi',
            text: 'body',
          },
        }).valid,
      ).toBe(false);

      expect(
        buildAndValidatePreparedPayload({
          reservationId: res.reservationId,
          dedupeKey: res.dedupeKey,
          basePayload: {
            from: 'noreply@chickenloop.com',
            to: 'ok@example.com',
            subject: 'Hi',
          },
        }).valid,
      ).toBe(false);

      const ok = buildAndValidatePreparedPayload({
        reservationId: res.reservationId,
        dedupeKey: res.dedupeKey,
        basePayload: {
          from: 'Chickenloop <noreply@chickenloop.com>',
          to: ['ok@example.com'],
          subject: 'Hi',
          html: '<p>hi</p>',
          replyTo: 'support@chickenloop.com',
          cc: 'cc@example.com',
        },
        callerTags: [{ name: 'cl_rid', value: 'spoof' }],
      });
      expect(ok.valid).toBe(true);
      expect(ok.payload.tags?.filter((t) => t.name === 'cl_rid')).toHaveLength(1);
    });
  });

  describe('P1 atomic campaign deadline in markProviderInflight', () => {
    async function prepareSubmitPrepared(dedupeKey: string, ownerId: string, now: Date) {
      const res = await ensureReservationAndPinDay({
        dedupeKey,
        category: 'CAMPAIGN',
        explicitQuotaClass: 'campaign',
        now,
      });
      await reserveQuotaSlot({
        reservationId: res.reservationId,
        ownerId,
        now,
      });
      const prepared = await claimSubmitPrepared({
        reservationId: res.reservationId,
        ownerId,
        now,
      });
      expect(prepared?.status).toBe('submit_prepared');
      return prepared!;
    }

    it('rejects CAS when campaignMustBeBefore is already in the past ($$NOW)', async () => {
      const now = new Date();
      const prepared = await prepareSubmitPrepared(
        'tx:deadline-past',
        'owner-deadline',
        now,
      );
      const pastDeadline = new Date(Date.now() - 60_000);

      const result = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-deadline',
        now,
        campaignMustBeBefore: pastDeadline,
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.reason).toBe('campaign_past_deadline');
      expect(result.reservation?.status).toBe('submit_prepared');
      expect(result.reservation?.providerCallStartedAt).toBeNull();
    });

    it('succeeds CAS when campaignMustBeBefore is still in the future', async () => {
      const now = new Date();
      const prepared = await prepareSubmitPrepared(
        'tx:deadline-future',
        'owner-ok',
        now,
      );
      const futureDeadline = new Date(Date.now() + 60 * 60_000);

      const result = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-ok',
        now,
        campaignMustBeBefore: futureDeadline,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.reservation.status).toBe('provider_inflight');
      expect(result.reservation.providerCallStartedAt).toBeTruthy();
    });

    it('deadline rejection leaves reservation releasable; provider-boundary rows stay unreleased', async () => {
      const now = new Date();
      const prepared = await prepareSubmitPrepared(
        'tx:deadline-release',
        'owner-rel',
        now,
      );
      const denied = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-rel',
        now,
        campaignMustBeBefore: new Date(Date.now() - 1_000),
      });
      expect(denied.ok).toBe(false);

      const released = await releaseQuotaReservation({
        reservationId: prepared.reservationId,
        ownerId: 'owner-rel',
        now,
      });
      expect(released.ok).toBe(true);
      expect(released.reservation?.status).toBe('released');

      const prepared2 = await prepareSubmitPrepared(
        'tx:deadline-no-release-inflight',
        'owner-inf',
        now,
      );
      const inflight = await markProviderInflight({
        reservationId: prepared2.reservationId,
        ownerId: 'owner-inf',
        now,
        campaignMustBeBefore: new Date(Date.now() + 60_000),
      });
      expect(inflight.ok).toBe(true);

      const blocked = await releaseQuotaReservation({
        reservationId: prepared2.reservationId,
        ownerId: 'owner-inf',
        now,
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reservation?.providerCallStartedAt).toBeTruthy();
    });

    it('ordinary markProviderInflight without campaignMustBeBefore ignores campaign deadline', async () => {
      const now = new Date();
      const prepared = await prepareSubmitPrepared(
        'tx:no-campaign-deadline',
        'owner-plain',
        now,
      );
      const result = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-plain',
        now,
      });
      expect(result.ok).toBe(true);
    });

    it('writes providerCallStartedAt and claimExpiresAt from MongoDB $$NOW (+ lease)', async () => {
      const wallBefore = Date.now();
      const prepared = await prepareSubmitPrepared(
        'tx:server-time-boundary',
        'owner-server-time',
        new Date(),
      );

      // Stale application clock must not drive boundary timestamps.
      const staleAppNow = new Date('2020-01-01T00:00:00.000Z');
      const result = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-server-time',
        now: staleAppNow,
        campaignMustBeBefore: new Date(Date.now() + 60 * 60_000),
      });
      const wallAfter = Date.now();

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');

      const started = result.reservation.providerCallStartedAt!;
      const expires = result.reservation.claimExpiresAt!;
      expect(started.getTime()).toBeGreaterThanOrEqual(wallBefore - 5_000);
      expect(started.getTime()).toBeLessThanOrEqual(wallAfter + 5_000);
      expect(started.getTime()).not.toBe(staleAppNow.getTime());

      const leaseMs = expires.getTime() - started.getTime();
      expect(leaseMs).toBe(PREP_CLAIM_LEASE_MS);
    });

    it('deadline rejection does not set providerCallStartedAt', async () => {
      const prepared = await prepareSubmitPrepared(
        'tx:deadline-no-boundary-stamp',
        'owner-no-stamp',
        new Date(),
      );
      const denied = await markProviderInflight({
        reservationId: prepared.reservationId,
        ownerId: 'owner-no-stamp',
        campaignMustBeBefore: new Date(Date.now() - 1_000),
      });
      expect(denied.ok).toBe(false);
      if (denied.ok) throw new Error('expected failure');
      expect(denied.reason).toBe('campaign_past_deadline');
      expect(denied.reservation?.providerCallStartedAt).toBeNull();
      expect(denied.reservation?.status).toBe('submit_prepared');
    });
  });
});
