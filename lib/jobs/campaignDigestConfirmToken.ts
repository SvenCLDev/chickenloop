/**
 * Campaign digest confirmation tokens — one explicit action for all jobs
 * bound to the token (the jobs displayed in the Cat3 email).
 *
 * Confirm-time eligibility uses campaign-specific rules
 * (`confirmCat3CampaignJob`) — never dashboard republish semantics.
 * Never expands beyond `boundJobIds`.
 */

import crypto from 'crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import {
  confirmCat3CampaignJob,
  evaluateCat3CampaignConfirmEligibility,
} from '@/lib/jobs/confirmCat3CampaignJob';
import {
  CLOSING_DATE_PASSED_CODE,
  getEffectiveExpiry,
  JOB_VALIDITY_DAYS,
} from '@/lib/jobs/jobValidity';
import {
  generateJobConfirmRawToken,
  hashJobConfirmToken,
  generateJobConfirmClaimId,
  standaloneClaimAvailableFilter,
  JOB_CONFIRM_CLAIM_LEASE_MS,
} from '@/lib/jobs/jobConfirmToken';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';
import Job from '@/models/Job';

export function buildCampaignDigestConfirmPageUrl(
  rawToken: string,
  locale = 'en',
): string {
  const base = getBaseUrlForAuthEmails();
  return `${base}/${locale}/jobs/confirm/${rawToken}`;
}

export async function createCampaignDigestConfirmToken(params: {
  recruiterId: string;
  jobIds: string[];
  expiresAt: Date;
  now?: Date;
  session?: ClientSession;
}): Promise<{ rawToken: string; expiresAt: Date; tokenId: string }> {
  const uniqueIds = [...new Set(params.jobIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new Error('Digest confirm token requires at least one job id');
  }
  for (const id of uniqueIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new Error(`Invalid job id for digest token: ${id}`);
    }
  }
  if (!mongoose.Types.ObjectId.isValid(params.recruiterId)) {
    throw new Error('Invalid recruiter id');
  }
  if (
    !(params.expiresAt instanceof Date) ||
    Number.isNaN(params.expiresAt.getTime())
  ) {
    throw new Error('Digest confirm token requires a valid absolute expiresAt');
  }

  const rawToken = generateJobConfirmRawToken();
  const tokenHash = hashJobConfirmToken(rawToken);
  const boundJobIds = uniqueIds.map((id) => new mongoose.Types.ObjectId(id));

  const doc = await JobConfirmToken.create(
    [
      {
        tokenHash,
        jobId: boundJobIds[0],
        boundJobIds,
        recruiterId: new mongoose.Types.ObjectId(params.recruiterId),
        purpose: JOB_CONFIRM_DIGEST_PURPOSE,
        expiresAt: params.expiresAt,
        usedAt: null,
        claimId: null,
        claimExpiresAt: null,
        confirmSucceeded: null,
      },
    ],
    params.session ? { session: params.session } : undefined,
  );

  const created = Array.isArray(doc) ? doc[0] : doc;
  return {
    rawToken,
    expiresAt: params.expiresAt,
    tokenId: String(created._id),
  };
}

export type DigestJobPeek = {
  jobId: string;
  jobTitle: string;
  closesAt: Date | null;
  validThrough: Date | null;
  effectiveExpiry: Date | null;
  published: boolean;
  canConfirm: boolean;
  skipReason?: string;
};

export type DigestPeekResult =
  | {
      status: 'valid' | 'used' | 'partial';
      purpose: typeof JOB_CONFIRM_DIGEST_PURPOSE;
      recruiterId: string;
      jobs: DigestJobPeek[];
      alreadyConfirmed: boolean;
      validityDays: number;
      canConfirm: boolean;
      message: string;
    }
  | {
      status: 'expired' | 'not_found';
      error: string;
      code: string;
    };

export async function peekCampaignDigestConfirmToken(
  rawToken: string,
  now: Date = new Date(),
): Promise<DigestPeekResult> {
  const tokenHash = hashJobConfirmToken(rawToken);
  const token = await JobConfirmToken.findOne({
    tokenHash,
    purpose: JOB_CONFIRM_DIGEST_PURPOSE,
  }).lean();

  if (!token) {
    return { status: 'not_found', error: 'Invalid confirmation link', code: 'NOT_FOUND' };
  }
  if (token.expiresAt.getTime() <= now.getTime()) {
    return { status: 'expired', error: 'Confirmation link has expired', code: 'EXPIRED' };
  }
  // Superseded / permanently invalidated unused tokens
  if (token.usedAt != null && token.confirmSucceeded !== true) {
    return {
      status: 'not_found',
      error: 'This confirmation link is no longer valid',
      code: 'TOKEN_SUPERSEDED',
    };
  }

  const boundIds = (token.boundJobIds?.length ? token.boundJobIds : [token.jobId]).map(
    (id) => String(id),
  );
  const recruiterId = String(token.recruiterId);
  const jobs = await Job.find({ _id: { $in: boundIds } })
    .select(
      '_id title recruiter companyId closesAt validThrough published status lastConfirmedAt expiredAt',
    )
    .lean();

  const byId = new Map(jobs.map((j) => [String(j._id), j]));
  const peeks: DigestJobPeek[] = [];

  for (const jobId of boundIds) {
    const j = byId.get(jobId) ?? null;
    const evalResult = evaluateCat3CampaignConfirmEligibility({
      job: j,
      recruiterId,
      boundJobIds: boundIds,
      now,
    });

    if (!evalResult.eligible) {
      peeks.push({
        jobId,
        jobTitle: evalResult.safeTitle,
        closesAt: null,
        validThrough: null,
        effectiveExpiry: null,
        published: false,
        canConfirm: false,
        skipReason: evalResult.reason,
      });
      continue;
    }

    const closesAt = (j!.closesAt as Date | null) ?? null;
    const validThrough = (j!.validThrough as Date | null) ?? null;
    peeks.push({
      jobId,
      jobTitle: evalResult.safeTitle,
      closesAt,
      validThrough,
      effectiveExpiry: getEffectiveExpiry({ validThrough, closesAt }),
      published: true,
      canConfirm: token.usedAt == null,
    });
  }

  const alreadyConfirmed = token.usedAt != null && token.confirmSucceeded === true;
  const anyConfirmable = peeks.some((p) => p.canConfirm);
  const status = alreadyConfirmed
    ? 'used'
    : anyConfirmable
      ? 'valid'
      : 'partial';

  return {
    status,
    purpose: JOB_CONFIRM_DIGEST_PURPOSE,
    recruiterId,
    jobs: peeks,
    alreadyConfirmed,
    validityDays: JOB_VALIDITY_DAYS,
    canConfirm: anyConfirmable && !alreadyConfirmed,
    message: alreadyConfirmed
      ? 'These jobs have already been confirmed with this link.'
      : anyConfirmable
        ? `Confirming extends each eligible listed job's validity by ${JOB_VALIDITY_DAYS} days from now.`
        : 'None of the listed jobs can be confirmed right now.',
  };
}

export type DigestConsumeResult =
  | {
      ok: true;
      alreadyConfirmed?: boolean;
      confirmedJobIds: string[];
      skipped: Array<{ jobId: string; reason: string; code?: string }>;
      validityDays: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 500;
      error: string;
      code: string;
      /** Jobs confirmed before claim loss — do not undo; retry must not re-extend. */
      confirmedJobIds?: string[];
      skipped?: Array<{ jobId: string; reason: string; code?: string }>;
    };

/**
 * Extend / verify an active digest-token claim. Requires the same claimId and an
 * unexpired lease. Used before each bound job so claim loss stops the loop.
 */
export async function renewCampaignDigestConfirmClaim(params: {
  tokenId: string;
  claimId: string;
  now?: Date;
  leaseMs?: number;
  session?: ClientSession;
}): Promise<
  | { ok: true; claimExpiresAt: Date }
  | { ok: false; reason: 'claim_mismatch' }
> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? JOB_CONFIRM_CLAIM_LEASE_MS;
  const claimExpiresAt = new Date(now.getTime() + leaseMs);

  if (
    !mongoose.Types.ObjectId.isValid(params.tokenId) ||
    !params.claimId
  ) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  const updated = await JobConfirmToken.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(params.tokenId),
      claimId: params.claimId,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      usedAt: null,
      confirmSucceeded: { $ne: true },
      claimExpiresAt: { $gt: now },
      expiresAt: { $gt: now },
    },
    { $set: { claimExpiresAt } },
    params.session ? { new: true, session: params.session } : { new: true },
  );

  if (!updated?.claimExpiresAt) {
    return { ok: false, reason: 'claim_mismatch' };
  }
  return { ok: true, claimExpiresAt: updated.claimExpiresAt };
}

/** Release claim only while still the unexpired owner (no-jobs / early-exit path). */
export async function releaseCampaignDigestConfirmClaim(params: {
  tokenId: string;
  claimId: string;
  now: Date;
  lastErrorCode?: string;
  lastErrorMessage?: string;
}): Promise<{ ok: true } | { ok: false; reason: 'claim_mismatch' }> {
  if (
    !mongoose.Types.ObjectId.isValid(params.tokenId) ||
    !params.claimId
  ) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  const released = await JobConfirmToken.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(params.tokenId),
      claimId: params.claimId,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      usedAt: null,
      confirmSucceeded: { $ne: true },
      claimExpiresAt: { $gt: params.now },
    },
    {
      $set: {
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: params.lastErrorCode ?? null,
        lastErrorMessage: params.lastErrorMessage ?? null,
      },
    },
    { new: true },
  );

  return released ? { ok: true } : { ok: false, reason: 'claim_mismatch' };
}

/** Finalize usedAt only while still the unexpired claim owner. */
export async function finalizeCampaignDigestConfirmClaim(params: {
  tokenId: string;
  claimId: string;
  now: Date;
}): Promise<{ ok: true } | { ok: false; reason: 'claim_mismatch' }> {
  if (
    !mongoose.Types.ObjectId.isValid(params.tokenId) ||
    !params.claimId
  ) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  const completed = await JobConfirmToken.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(params.tokenId),
      claimId: params.claimId,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      usedAt: null,
      confirmSucceeded: { $ne: true },
      claimExpiresAt: { $gt: params.now },
      expiresAt: { $gt: params.now },
    },
    {
      $set: {
        usedAt: params.now,
        confirmSucceeded: true,
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    },
    { new: true },
  );

  return completed ? { ok: true } : { ok: false, reason: 'claim_mismatch' };
}

export type ConsumeCampaignDigestOptions = {
  /**
   * Isolated tests only — invoked at the start of each bound-job iteration
   * (before claim renewal) so barriers can expire/reclaim the claim deterministically.
   */
  beforeEachJob?: (ctx: {
    jobId: string;
    index: number;
    claimId: string;
    tokenId: string;
  }) => Promise<void>;
  /**
   * Isolated tests only — after a successful claim renew inside the per-job fence,
   * before the Job update. Used to prove stale workers are rejected.
   */
  afterRenewBeforeJobUpdate?: (ctx: {
    jobId: string;
    index: number;
    claimId: string;
    tokenId: string;
  }) => Promise<void>;
  /**
   * Isolated tests — clock for renewals / confirm / finalize timestamps.
   * Production uses a fresh `new Date()` on every tick when this is absent.
   */
  getNow?: () => Date;
};

type FencedJobConfirmOutcome =
  | { kind: 'ok'; result: Extract<Awaited<ReturnType<typeof confirmCat3CampaignJob>>, { ok: true }> }
  | { kind: 'skipped'; result: Extract<Awaited<ReturnType<typeof confirmCat3CampaignJob>>, { ok: false }> }
  | { kind: 'claim_lost' }
  | { kind: 'unavailable' };

export type TransactionCapability = 'supported' | 'unsupported' | 'unknown';

/**
 * Read the driver topology type string, or `undefined` when description/type is
 * missing or malformed. Throws when the connection/client cannot be inspected.
 * Exported via digestClaimTxnDeps for isolated tests.
 */
export function readMongoTopologyType(): string | undefined {
  const client = mongoose.connection.getClient() as {
    topology?: { description?: { type?: unknown } };
  };
  const description = client.topology?.description;
  if (!description || typeof description !== 'object') {
    return undefined;
  }
  const type = description.type;
  if (typeof type !== 'string' || type.length === 0) {
    return undefined;
  }
  return type;
}

/**
 * Three-state transaction capability.
 * - `supported`: known replica-set / sharded / load-balanced topologies
 * - `unsupported`: positively identified standalone (`Single`) only
 * - `unknown`: missing, malformed, unrecognized, or unreadable topology
 *
 * Never treats missing information as standalone.
 */
export function classifyMongoTransactionCapability(
  topologyType?: string | undefined,
): TransactionCapability {
  let type: string | undefined;
  try {
    type =
      topologyType !== undefined
        ? topologyType
        : digestClaimTxnDeps.readTopologyType();
  } catch {
    return 'unknown';
  }

  if (type === undefined || type === null || type === '') {
    return 'unknown';
  }
  if (type === 'Single') {
    return 'unsupported';
  }
  if (
    type === 'ReplicaSetWithPrimary' ||
    type === 'ReplicaSetNoPrimary' ||
    type === 'Sharded' ||
    type === 'LoadBalanced'
  ) {
    return 'supported';
  }
  return 'unknown';
}

/**
 * @deprecated Prefer {@link classifyMongoTransactionCapability}.
 * Returns true only for positively supported topologies (not unknown/unsupported).
 */
export function mongoTopologySupportsTransactions(): boolean {
  return classifyMongoTransactionCapability() === 'supported';
}

/**
 * Indirection for topology/session so isolated tests can mock without fragile
 * same-file spy issues. Production uses real mongoose connection helpers.
 *
 * `omitSessionOnWrites`: test-only — when a mock ClientSession is injected on
 * standalone MongoMemoryServer, Mongoose cannot use it for writes. Routing still
 * exercises startSession/withTransaction; writes omit `session` so the body can run.
 * Production must leave this false.
 */
export const digestClaimTxnDeps = {
  readTopologyType: readMongoTopologyType,
  classifyTransactionCapability: (): TransactionCapability =>
    classifyMongoTransactionCapability(),
  startSession: (): Promise<ClientSession> =>
    mongoose.connection.startSession(),
  omitSessionOnWrites: false,
};

function isDigestClaimLostError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'digestClaimLost' in error &&
    (error as { digestClaimLost?: boolean }).digestClaimLost === true
  );
}

/**
 * Renew claim, then confirm the job. Prefers a multi-doc transaction so a lost
 * claim aborts the Job write. On standalone Mongo (no transactions), uses a
 * second renew immediately before the Job update; a residual TOCTOU window
 * between that renew and the Job write remains without replica-set transactions.
 *
 * Every renew / confirm uses `getNow()` immediately before the DB operation —
 * never a timestamp captured before a barrier or pause.
 */
async function confirmBoundJobUnderDigestClaim(params: {
  jobId: string;
  index: number;
  recruiterId: string;
  boundJobIds: string[];
  tokenId: string;
  claimId: string;
  getNow: () => Date;
  afterRenewBeforeJobUpdate?: ConsumeCampaignDigestOptions['afterRenewBeforeJobUpdate'];
}): Promise<FencedJobConfirmOutcome> {
  const runUnderSession = async (
    session: ClientSession,
  ): Promise<FencedJobConfirmOutcome> => {
    const writeSession = digestClaimTxnDeps.omitSessionOnWrites
      ? undefined
      : session;

    const first = await renewCampaignDigestConfirmClaim({
      tokenId: params.tokenId,
      claimId: params.claimId,
      now: params.getNow(),
      session: writeSession,
    });
    if (!first.ok) return { kind: 'claim_lost' };

    if (params.afterRenewBeforeJobUpdate) {
      await params.afterRenewBeforeJobUpdate({
        jobId: params.jobId,
        index: params.index,
        claimId: params.claimId,
        tokenId: params.tokenId,
      });
    }

    const second = await renewCampaignDigestConfirmClaim({
      tokenId: params.tokenId,
      claimId: params.claimId,
      now: params.getNow(),
      session: writeSession,
    });
    if (!second.ok) return { kind: 'claim_lost' };

    const confirmedAt = params.getNow();
    const result = await confirmCat3CampaignJob({
      jobId: params.jobId,
      recruiterId: params.recruiterId,
      boundJobIds: params.boundJobIds,
      emailConfirmTokenId: params.tokenId,
      confirmedAt,
      session: writeSession,
    });

    const held = await renewCampaignDigestConfirmClaim({
      tokenId: params.tokenId,
      claimId: params.claimId,
      now: params.getNow(),
      session: writeSession,
    });
    if (!held.ok) {
      // Abort transaction so the Job write is rolled back.
      const err = new Error('DIGEST_CLAIM_LOST_ABORT') as Error & {
        digestClaimLost: true;
      };
      err.digestClaimLost = true;
      throw err;
    }

    if (result.ok) return { kind: 'ok', result };
    return { kind: 'skipped', result };
  };

  const runFallback = async (): Promise<FencedJobConfirmOutcome> => {
    const first = await renewCampaignDigestConfirmClaim({
      tokenId: params.tokenId,
      claimId: params.claimId,
      now: params.getNow(),
    });
    if (!first.ok) return { kind: 'claim_lost' };

    if (params.afterRenewBeforeJobUpdate) {
      await params.afterRenewBeforeJobUpdate({
        jobId: params.jobId,
        index: params.index,
        claimId: params.claimId,
        tokenId: params.tokenId,
      });
    }

    // Immediate re-renew rejects ownership-change and same-owner expiry barriers
    // before the Job write. Residual: reclaim strictly between this renew and
    // the Job update still requires replica-set transactions to roll back.
    const second = await renewCampaignDigestConfirmClaim({
      tokenId: params.tokenId,
      claimId: params.claimId,
      now: params.getNow(),
    });
    if (!second.ok) return { kind: 'claim_lost' };

    const confirmedAt = params.getNow();
    const result = await confirmCat3CampaignJob({
      jobId: params.jobId,
      recruiterId: params.recruiterId,
      boundJobIds: params.boundJobIds,
      emailConfirmTokenId: params.tokenId,
      confirmedAt,
    });

    if (result.ok) return { kind: 'ok', result };
    return { kind: 'skipped', result };
  };

  const capability = digestClaimTxnDeps.classifyTransactionCapability();

  if (capability === 'unsupported') {
    // Positively identified standalone (`Single`) only.
    return runFallback();
  }

  if (capability === 'unknown') {
    // Missing / unrecognized / unreadable topology — fail closed.
    // Do not startSession, do not fallback, do not confirm jobs.
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(
        '[cat3-digest] MongoDB transaction capability unknown; refusing confirmation',
        { tokenId: params.tokenId, jobId: params.jobId },
      );
    }
    return { kind: 'unavailable' };
  }

  // capability === 'supported': session/txn failures must fail closed.
  // Never silently retry confirmation through runFallback (avoids duplicate work).
  const session = await digestClaimTxnDeps.startSession();
  try {
    let outcome: FencedJobConfirmOutcome | null = null;
    try {
      await session.withTransaction(async () => {
        outcome = await runUnderSession(session);
        if (outcome.kind === 'claim_lost') {
          const err = new Error('DIGEST_CLAIM_LOST_ABORT') as Error & {
            digestClaimLost: true;
          };
          err.digestClaimLost = true;
          throw err;
        }
      });
      return outcome ?? { kind: 'claim_lost' };
    } catch (error: unknown) {
      if (isDigestClaimLostError(error)) {
        return { kind: 'claim_lost' };
      }
      // Unexpected transaction error — propagate; do not fall back.
      throw error;
    }
  } finally {
    await session.endSession();
  }
}

export async function consumeCampaignDigestConfirmToken(
  rawToken: string,
  now: Date = new Date(),
  options?: ConsumeCampaignDigestOptions,
): Promise<DigestConsumeResult> {
  const tokenHash = hashJobConfirmToken(rawToken);
  const claimId = generateJobConfirmClaimId();
  const claimExpiresAt = new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS);
  // Production: fresh wall-clock per operation. Tests may inject getNow.
  const tick = () => options?.getNow?.() ?? new Date();

  const claimed = await JobConfirmToken.findOneAndUpdate(
    {
      tokenHash,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
      usedAt: null,
      expiresAt: { $gt: now },
      confirmSucceeded: { $ne: true },
      ...standaloneClaimAvailableFilter(now),
    },
    {
      $set: {
        claimId,
        claimExpiresAt,
      },
    },
    { new: true },
  );

  if (!claimed) {
    const existing = await JobConfirmToken.findOne({
      tokenHash,
      purpose: JOB_CONFIRM_DIGEST_PURPOSE,
    }).lean();
    if (!existing) {
      return { ok: false, status: 404, error: 'Invalid confirmation link', code: 'NOT_FOUND' };
    }
    if (existing.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, status: 400, error: 'Confirmation link has expired', code: 'EXPIRED' };
    }
    if (existing.usedAt != null && existing.confirmSucceeded === true) {
      return {
        ok: true,
        alreadyConfirmed: true,
        confirmedJobIds: (existing.boundJobIds ?? [existing.jobId]).map(String),
        skipped: [],
        validityDays: JOB_VALIDITY_DAYS,
      };
    }
    if (existing.usedAt != null && existing.confirmSucceeded !== true) {
      return {
        ok: false,
        status: 400,
        error: 'This confirmation link is no longer valid',
        code: 'TOKEN_SUPERSEDED',
      };
    }
    return {
      ok: false,
      status: 409,
      error: 'Confirmation is already in progress. Please try again shortly.',
      code: 'CLAIM_HELD',
    };
  }

  const boundIds = (
    claimed.boundJobIds?.length ? claimed.boundJobIds : [claimed.jobId]
  ).map((id) => String(id));
  const confirmedJobIds: string[] = [];
  const skipped: Array<{ jobId: string; reason: string; code?: string }> = [];
  const tokenId = String(claimed._id);
  const recruiterId = String(claimed.recruiterId);

  const claimLostResult = (): DigestConsumeResult => ({
    ok: false,
    status: 409,
    error:
      'Confirmation claim was lost during processing. Retry will not re-extend already-confirmed jobs.',
    code: 'CLAIM_LOST',
    confirmedJobIds,
    skipped,
  });

  try {
    for (let index = 0; index < boundIds.length; index += 1) {
      const jobId = boundIds[index]!;

      if (options?.beforeEachJob) {
        await options.beforeEachJob({
          jobId,
          index,
          claimId,
          tokenId,
        });
      }

      const fenced = await confirmBoundJobUnderDigestClaim({
        jobId,
        index,
        recruiterId,
        boundJobIds: boundIds,
        tokenId,
        claimId,
        getNow: tick,
        afterRenewBeforeJobUpdate: options?.afterRenewBeforeJobUpdate,
      });

      if (fenced.kind === 'claim_lost') {
        return claimLostResult();
      }
      if (fenced.kind === 'unavailable') {
        return {
          ok: false,
          status: 500,
          error:
            'Database transaction capability could not be determined; confirmation refused',
          code: 'DIGEST_CONFIRM_ERROR',
          confirmedJobIds,
          skipped,
        };
      }
      if (fenced.kind === 'ok') {
        confirmedJobIds.push(jobId);
      } else {
        skipped.push({
          jobId,
          reason: fenced.result.error,
          code: fenced.result.code ?? fenced.result.reason.toUpperCase(),
        });
      }
    }

    const finalizeAt = tick();

    if (confirmedJobIds.length === 0) {
      const released = await releaseCampaignDigestConfirmClaim({
        tokenId,
        claimId,
        now: finalizeAt,
        lastErrorCode: skipped[0]?.code ?? 'NO_CONFIRMABLE_JOBS',
        lastErrorMessage: skipped[0]?.reason ?? 'No jobs confirmed',
      });
      if (!released.ok) {
        return {
          ok: false,
          status: 409,
          error: 'Confirmation claim was lost before completion',
          code: 'CLAIM_LOST',
          confirmedJobIds,
          skipped,
        };
      }
      const allClosing = skipped.every(
        (s) => s.code === CLOSING_DATE_PASSED_CODE,
      );
      return {
        ok: false,
        status: 400,
        error: allClosing
          ? 'Closing dates have passed for all listed jobs.'
          : 'None of the listed jobs could be confirmed.',
        code: allClosing ? CLOSING_DATE_PASSED_CODE : 'NO_CONFIRMABLE_JOBS',
        confirmedJobIds,
        skipped,
      };
    }

    const completed = await finalizeCampaignDigestConfirmClaim({
      tokenId,
      claimId,
      now: finalizeAt,
    });

    if (!completed.ok) {
      return {
        ok: false,
        status: 409,
        error:
          'Confirmation claim was lost after some jobs were updated. Retry will not re-extend already-confirmed jobs.',
        code: 'CLAIM_LOST',
        confirmedJobIds,
        skipped,
      };
    }

    return {
      ok: true,
      confirmedJobIds,
      skipped,
      validityDays: JOB_VALIDITY_DAYS,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Digest confirm failed';
    const at = tick();
    await releaseCampaignDigestConfirmClaim({
      tokenId,
      claimId,
      now: at,
      lastErrorCode: 'DIGEST_CONFIRM_ERROR',
      lastErrorMessage: message.slice(0, 240),
    });
    return {
      ok: false,
      status: 500,
      error: 'Confirmation failed',
      code: 'DIGEST_CONFIRM_ERROR',
      confirmedJobIds,
      skipped,
    };
  }
}

/** Test helper — not for production minting paths. */
export function generateDigestRawTokenForTests(): string {
  return crypto.randomBytes(32).toString('hex');
}
