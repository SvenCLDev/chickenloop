/**
 * Default-disabled campaign launch controls.
 *
 * Authorization is environment / DB latch only — never caller-supplied booleans.
 * All flags fail closed when missing, empty, or any value other than the exact
 * enable string.
 *
 * Stop limitation: `CAMPAIGN_SENDS_STOPPED=true` is process env and typically
 * requires a redeploy/restart on Vercel to take effect. Prefer the DB latch
 * (`CampaignSendControl`) for emergency stop without redeploy once an admin
 * write path exists. This module reads the latch; it does not seed or mutate
 * production.
 */

import connectDB from '@/lib/db';
import CampaignSendControl, {
  CAMPAIGN_GLOBAL_STOP_KEY,
} from '@/models/CampaignSendControl';

export { CAMPAIGN_GLOBAL_STOP_KEY };
import CampaignEmailBudgetDay from '@/models/CampaignEmailBudgetDay';

/** Mirrors LEGACY_VALIDITY_CAMPAIGN_EVENT — kept local to avoid import cycles. */
const CAT3_CONFIRM_EVENT = 'job_validity_campaign_cat3';
const CAT3_REMINDER_EVENT = 'job_validity_campaign_cat3_reminder';

export const CAMPAIGN_SENDS_ENABLED_ENV = 'CAMPAIGN_SENDS_ENABLED';
export const LEGACY_VALIDITY_CAT3_APPROVED_ENV = 'LEGACY_VALIDITY_CAT3_APPROVED';
export const CAMPAIGN_SENDS_STOPPED_ENV = 'CAMPAIGN_SENDS_STOPPED';
/**
 * Optional raise of the hard recipient cap above the initial pilot.
 * When unset/invalid, the initial pilot cap (10) applies.
 */
export const CAMPAIGN_AUTHORIZED_RECIPIENT_CAP_ENV =
  'CAMPAIGN_AUTHORIZED_RECIPIENT_CAP';

/** Initial Cat3/legacy campaign pilot — total recipients across resume/retry. */
export const LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP = 10;

/** Synthetic budget-day key for campaign-lifetime pilot recipient accounting. */
export const CAMPAIGN_PILOT_BUDGET_DAY_KEY = '__pilot_total__';

export type CampaignSendBlockReason =
  | 'campaign_sends_disabled'
  | 'cat3_not_approved'
  | 'campaign_stopped'
  | 'pilot_cap_exceeded'
  | 'daily_limit_above_authorized_cap';

export type CampaignSendGateResult =
  | { ok: true }
  | { ok: false; reason: CampaignSendBlockReason; error: string };

function envExactTrue(name: string): boolean {
  return process.env[name]?.trim() === 'true';
}

/** CAMPAIGN_SENDS_ENABLED must be exactly "true". */
export function isCampaignSendsEnabled(): boolean {
  return envExactTrue(CAMPAIGN_SENDS_ENABLED_ENV);
}

/** LEGACY_VALIDITY_CAT3_APPROVED must be exactly "true". */
export function isLegacyValidityCat3Approved(): boolean {
  return envExactTrue(LEGACY_VALIDITY_CAT3_APPROVED_ENV);
}

/** Env-based stop (redeploy typically required on Vercel). */
export function isCampaignStoppedViaEnv(): boolean {
  return envExactTrue(CAMPAIGN_SENDS_STOPPED_ENV);
}

export function isCat3CampaignEventType(eventType: string | null | undefined): boolean {
  const t = (eventType ?? '').trim();
  return t === CAT3_CONFIRM_EVENT || t === CAT3_REMINDER_EVENT;
}

export function isCat3CampaignWave(
  wave: string | null | undefined,
): boolean {
  return wave === 'cat3_confirm' || wave === 'cat3_reminder';
}

/**
 * Server-side authorized recipient cap.
 * Defaults to the initial pilot (10). Raising requires
 * CAMPAIGN_AUTHORIZED_RECIPIENT_CAP=<positive int>.
 */
export function resolveAuthorizedCampaignRecipientCap(): number {
  const raw = process.env[CAMPAIGN_AUTHORIZED_RECIPIENT_CAP_ENV]?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 1) {
      return n;
    }
  }
  return LEGACY_VALIDITY_CAMPAIGN_INITIAL_PILOT_RECIPIENT_CAP;
}

/**
 * Clamp / validate a caller dailyLimit against the authorized cap.
 * Rejects explicit values above the cap (do not silently raise).
 */
export function resolveEffectiveCampaignDailyLimit(
  requestedDailyLimit: number | undefined,
): { ok: true; dailyLimit: number } | { ok: false; reason: CampaignSendBlockReason; error: string } {
  const cap = resolveAuthorizedCampaignRecipientCap();
  if (
    requestedDailyLimit != null &&
    (!Number.isFinite(requestedDailyLimit) ||
      requestedDailyLimit < 1 ||
      !Number.isInteger(requestedDailyLimit))
  ) {
    return {
      ok: false,
      reason: 'daily_limit_above_authorized_cap',
      error: 'Invalid campaign dailyLimit',
    };
  }
  if (requestedDailyLimit != null && requestedDailyLimit > cap) {
    return {
      ok: false,
      reason: 'daily_limit_above_authorized_cap',
      error: `Campaign dailyLimit ${requestedDailyLimit} exceeds authorized recipient cap ${cap}`,
    };
  }
  const dailyLimit = Math.min(requestedDailyLimit ?? cap, cap);
  return { ok: true, dailyLimit };
}

/** Sync env-only stop check (no DB). */
export function assertCampaignNotStoppedEnv(): CampaignSendGateResult {
  if (isCampaignStoppedViaEnv()) {
    return {
      ok: false,
      reason: 'campaign_stopped',
      error: 'Campaign sends stopped (CAMPAIGN_SENDS_STOPPED)',
    };
  }
  return { ok: true };
}

/**
 * Fail-closed global stop: env OR DB latch.
 * DB latch enables emergency stop without redeploy; env alone needs restart.
 */
export async function isCampaignGloballyStopped(): Promise<boolean> {
  if (isCampaignStoppedViaEnv()) {
    return true;
  }
  try {
    await connectDB();
    const row = await CampaignSendControl.findOne({
      key: CAMPAIGN_GLOBAL_STOP_KEY,
    })
      .select('stopped')
      .lean();
    return row?.stopped === true;
  } catch {
    // Fail closed: if the latch cannot be read, treat as stopped for campaign.
    return true;
  }
}

/**
 * Gates for a prepared/ledger campaign attempt (per recipient).
 * Cat3 waves require both CAMPAIGN_SENDS_ENABLED and LEGACY_VALIDITY_CAT3_APPROVED.
 */
export async function assertCampaignSendAuthorized(params: {
  wave?: string | null;
  eventType?: string | null;
}): Promise<CampaignSendGateResult> {
  if (!isCampaignSendsEnabled()) {
    return {
      ok: false,
      reason: 'campaign_sends_disabled',
      error: 'Campaign sends disabled (CAMPAIGN_SENDS_ENABLED is not true)',
    };
  }

  if (await isCampaignGloballyStopped()) {
    return {
      ok: false,
      reason: 'campaign_stopped',
      error: 'Campaign sends stopped (global stop latch or CAMPAIGN_SENDS_STOPPED)',
    };
  }

  const cat3 =
    isCat3CampaignWave(params.wave) || isCat3CampaignEventType(params.eventType);
  if (cat3 && !isLegacyValidityCat3Approved()) {
    return {
      ok: false,
      reason: 'cat3_not_approved',
      error:
        'Cat3 campaign sends disabled (LEGACY_VALIDITY_CAT3_APPROVED is not true)',
    };
  }

  return { ok: true };
}

/**
 * Final provider-boundary re-check inside sendEmail for campaign quota class.
 * Uses eventType (set server-side by prepared path) — not a caller boolean.
 */
export async function assertCampaignProviderSubmissionAuthorized(params: {
  eventType: string;
}): Promise<CampaignSendGateResult> {
  return assertCampaignSendAuthorized({ eventType: params.eventType });
}

/**
 * Atomically reserve one pilot lifetime slot for this campaign.
 * Uses CampaignEmailBudgetDay with utcDay=__pilot_total__.
 * Idempotent when the ledger row already holds a pilot slot (caller tracks).
 */
export async function reservePilotRecipientSlot(params: {
  campaignId: string;
  cap: number;
}): Promise<{ ok: true; reservedCount: number } | { ok: false }> {
  const { campaignId, cap } = params;
  for (let attempt = 0; attempt < 3; attempt++) {
    const updated = await CampaignEmailBudgetDay.findOneAndUpdate(
      {
        campaignId,
        utcDay: CAMPAIGN_PILOT_BUDGET_DAY_KEY,
        reservedCount: { $lt: cap },
      },
      { $inc: { reservedCount: 1 } },
      { new: true },
    );
    if (updated) {
      return { ok: true, reservedCount: updated.reservedCount };
    }

    const existing = await CampaignEmailBudgetDay.findOne({
      campaignId,
      utcDay: CAMPAIGN_PILOT_BUDGET_DAY_KEY,
    });
    if (existing && existing.reservedCount >= cap) {
      return { ok: false };
    }

    try {
      await CampaignEmailBudgetDay.create({
        campaignId,
        utcDay: CAMPAIGN_PILOT_BUDGET_DAY_KEY,
        reservedCount: 1,
      });
      return { ok: true, reservedCount: 1 };
    } catch (error: unknown) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code?: number }).code
          : undefined;
      if (code !== 11000) throw error;
    }
  }
  return { ok: false };
}

export async function releasePilotRecipientSlot(params: {
  campaignId: string;
}): Promise<void> {
  await CampaignEmailBudgetDay.updateOne(
    {
      campaignId: params.campaignId,
      utcDay: CAMPAIGN_PILOT_BUDGET_DAY_KEY,
      reservedCount: { $gt: 0 },
    },
    { $inc: { reservedCount: -1 } },
  );
}

export function mapGateReasonToSendCode(
  reason: CampaignSendBlockReason,
):
  | 'CAMPAIGN_DISABLED'
  | 'CAT3_NOT_APPROVED'
  | 'CAMPAIGN_STOPPED'
  | 'CAMPAIGN_PILOT_CAP'
  | 'CAMPAIGN_PAST_DEADLINE' {
  switch (reason) {
    case 'campaign_sends_disabled':
      return 'CAMPAIGN_DISABLED';
    case 'cat3_not_approved':
      return 'CAT3_NOT_APPROVED';
    case 'campaign_stopped':
      return 'CAMPAIGN_STOPPED';
    case 'pilot_cap_exceeded':
    case 'daily_limit_above_authorized_cap':
      return 'CAMPAIGN_PILOT_CAP';
    default:
      return 'CAMPAIGN_DISABLED';
  }
}

/** Explicit resume confirmation token required by the admin resume API. */
export const CAMPAIGN_RESUME_CONFIRMATION = 'RESUME_CAMPAIGN_SENDS';

/** Max length for stop/resume reason notes. */
export const CAMPAIGN_STOP_NOTE_MAX_LENGTH = 500;

export type CampaignEmergencyStopActor = {
  userId: string;
  email: string;
};

export type CampaignEmergencyStopState = {
  key: string;
  /** DB latch stopped flag (false when document missing). */
  dbStopped: boolean;
  /** CAMPAIGN_SENDS_STOPPED env exact true. */
  envStopped: boolean;
  /** Effective OR of DB + env (and true when DB read fails — callers use isCampaignGloballyStopped). */
  effectivelyStopped: boolean;
  /** True when env alone would still block after a DB resume. */
  resumeBlockedByEnv: boolean;
  note: string | null;
  stoppedAt: string | null;
  stoppedByUserId: string | null;
  stoppedByEmail: string | null;
  clearedAt: string | null;
  clearedByUserId: string | null;
  clearedByEmail: string | null;
  updatedAt: string | null;
  documentExists: boolean;
};

function serializeStopState(
  row: {
    stopped?: boolean;
    note?: string | null;
    stoppedAt?: Date | null;
    stoppedByUserId?: string | null;
    stoppedByEmail?: string | null;
    clearedAt?: Date | null;
    clearedByUserId?: string | null;
    clearedByEmail?: string | null;
    updatedAt?: Date | null;
  } | null,
): CampaignEmergencyStopState {
  const envStopped = isCampaignStoppedViaEnv();
  const dbStopped = row?.stopped === true;
  return {
    key: CAMPAIGN_GLOBAL_STOP_KEY,
    dbStopped,
    envStopped,
    effectivelyStopped: envStopped || dbStopped,
    resumeBlockedByEnv: envStopped,
    note: row?.note ?? null,
    stoppedAt: row?.stoppedAt ? new Date(row.stoppedAt).toISOString() : null,
    stoppedByUserId: row?.stoppedByUserId ?? null,
    stoppedByEmail: row?.stoppedByEmail ?? null,
    clearedAt: row?.clearedAt ? new Date(row.clearedAt).toISOString() : null,
    clearedByUserId: row?.clearedByUserId ?? null,
    clearedByEmail: row?.clearedByEmail ?? null,
    updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    documentExists: row != null,
  };
}

/**
 * Read durable + env stop state for admin status.
 * Does not fail closed on DB errors — callers that gate sends must use
 * `isCampaignGloballyStopped` instead.
 */
export async function getCampaignEmergencyStopState(): Promise<CampaignEmergencyStopState> {
  await connectDB();
  const row = await CampaignSendControl.findOne({
    key: CAMPAIGN_GLOBAL_STOP_KEY,
  }).lean();
  return serializeStopState(row);
}

/**
 * Atomically activate the DB emergency-stop latch.
 * Idempotent: if already stopped, preserves original stoppedAt / stoppedBy* audit fields.
 */
export async function activateCampaignEmergencyStop(params: {
  actor: CampaignEmergencyStopActor;
  note?: string | null;
  now?: Date;
}): Promise<{
  ok: true;
  alreadyStopped: boolean;
  state: CampaignEmergencyStopState;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const note =
    params.note == null || params.note === ''
      ? null
      : params.note.slice(0, CAMPAIGN_STOP_NOTE_MAX_LENGTH);

  try {
    // Filter requires not-already-stopped so a successful update is a true activation
    // and never overwrites original stoppedAt / stoppedBy* on idempotent retries.
    const activated = await CampaignSendControl.findOneAndUpdate(
      {
        key: CAMPAIGN_GLOBAL_STOP_KEY,
        stopped: { $ne: true },
      },
      {
        $set: {
          stopped: true,
          note,
          stoppedAt: now,
          stoppedByUserId: params.actor.userId,
          stoppedByEmail: params.actor.email,
          clearedAt: null,
          clearedByUserId: null,
          clearedByEmail: null,
        },
        $setOnInsert: {
          key: CAMPAIGN_GLOBAL_STOP_KEY,
        },
      },
      { upsert: true, new: true },
    );

    if (activated?.stopped === true) {
      return {
        ok: true,
        alreadyStopped: false,
        state: serializeStopState(activated),
      };
    }
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: number }).code
        : undefined;
    // Concurrent activate: unique key conflict when already-stopped doc exists.
    if (code !== 11000) throw error;
  }

  const existing = await CampaignSendControl.findOne({
    key: CAMPAIGN_GLOBAL_STOP_KEY,
  }).lean();
  if (!existing || existing.stopped !== true) {
    throw new Error('Failed to activate campaign emergency stop');
  }
  return {
    ok: true,
    alreadyStopped: true,
    state: serializeStopState(existing),
  };
}

/**
 * Explicit resume: clears DB latch only. Never called automatically.
 * Does not clear CAMPAIGN_SENDS_STOPPED env.
 */
export async function clearCampaignEmergencyStop(params: {
  actor: CampaignEmergencyStopActor;
  note: string;
  now?: Date;
}): Promise<
  | { ok: true; alreadyCleared: boolean; state: CampaignEmergencyStopState }
  | { ok: false; reason: 'not_stopped'; state: CampaignEmergencyStopState }
> {
  await connectDB();
  const now = params.now ?? new Date();
  const note = params.note.trim().slice(0, CAMPAIGN_STOP_NOTE_MAX_LENGTH);
  if (!note) {
    throw new Error('Resume note is required');
  }

  const cleared = await CampaignSendControl.findOneAndUpdate(
    {
      key: CAMPAIGN_GLOBAL_STOP_KEY,
      stopped: true,
    },
    {
      $set: {
        stopped: false,
        note,
        clearedAt: now,
        clearedByUserId: params.actor.userId,
        clearedByEmail: params.actor.email,
      },
    },
    { new: true },
  );

  if (cleared) {
    return {
      ok: true,
      alreadyCleared: false,
      state: serializeStopState(cleared),
    };
  }

  const existing = await CampaignSendControl.findOne({
    key: CAMPAIGN_GLOBAL_STOP_KEY,
  }).lean();
  const state = serializeStopState(existing);
  if (!existing) {
    return { ok: true, alreadyCleared: true, state };
  }
  if (existing.stopped !== true) {
    return { ok: true, alreadyCleared: true, state };
  }
  return { ok: false, reason: 'not_stopped', state };
}
