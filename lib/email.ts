/**
 * Server-only email module. Uses RESEND_API_KEY from process.env.
 * Must only be imported in API routes, Server Actions, Route Handlers, or backend scripts.
 * Never import from client components or any code that runs in the browser.
 */
import crypto from 'crypto';
import { Resend } from 'resend';
import EmailPreferences from '@/models/EmailPreferences';
import User from '@/models/User';
import connectDB from '@/lib/db';
import {
  generateUnsubscribeUrl,
  type UnsubscribePreferenceKey,
} from './unsubscribeToken';
import { checkEmailRateLimit, recordEmailSent } from './emailRateLimit';
import {
  abandonUnheldReservation,
  buildAndValidatePreparedPayload,
  buildPasswordResetDedupeKey,
  claimSubmitPrepared,
  commitQuotaReservation,
  deriveDedupeKey,
  ensureReservationAndPinDay,
  markProviderAccepted,
  markProviderInflight,
  markProviderUncertain,
  reclaimExpiredLease,
  releaseQuotaReservation,
  reserveQuotaSlot,
  type QuotaErrorCode,
} from './email/resendAccountQuota';
import {
  assertCampaignProviderSubmissionAuthorized,
  isCampaignGloballyStopped,
  mapGateReasonToSendCode,
} from './email/campaignSendControls';
import {
  evaluateCat3CampaignApplicationUpdates,
  isLegacyValidityCat3PreferenceEvent,
} from './email/legacyValidityCampaignPreferences';
import type { QuotaClass } from '@/models/ResendAccountQuotaDay';

/**
 * Email categories for explicit categorization and future suppression logic
 */
export enum EmailCategory {
  CRITICAL_TRANSACTIONAL = 'critical_transactional',
  IMPORTANT_TRANSACTIONAL = 'important_transactional',
  USER_NOTIFICATION = 'user_notification',
  SYSTEM = 'system',
}

// Initialize Resend client
let resend: Resend | null = null;

/**
 * Get or initialize Resend client
 */
function getResendClient(): Resend | null {
  if (resend) {
    return resend;
  }

  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    console.warn('RESEND_API_KEY is not set. Email functionality will be disabled.');
    return null;
  }

  // Validate API key format (should start with 're_')
  if (!apiKey.startsWith('re_')) {
    console.error('RESEND_API_KEY appears to be invalid (should start with "re_")');
    return null;
  }

  resend = new Resend(apiKey);
  return resend;
}

/**
 * Get the default from email address (bare address, no display name).
 */
export function getFromEmail(): string {
  return process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
}

/**
 * Format RFC 5322 From with optional display name (Resend / mail clients).
 */
export function formatFromAddress(email: string, displayName?: string): string {
  if (email.includes('<') && email.includes('>')) {
    return email;
  }
  const name = displayName?.trim() || process.env.RESEND_FROM_NAME?.trim();
  if (!name) return email;
  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}" <${email}>`;
}

/**
 * Generate unsubscribe footer for non-critical emails
 * @param userId - User ID (required for unsubscribe)
 * @param category - Email category
 * @param userRole - Optional user role to determine correct preferences URL
 * @returns Object with html and text unsubscribe footer, or null if critical
 */
async function generateUnsubscribeFooter(
  userId: string | undefined,
  category: EmailCategory,
  userRole?: string,
  preferenceKey?: UnsubscribePreferenceKey
): Promise<{ html: string; text: string } | null> {
  // Never add unsubscribe links to critical transactional or system emails
  if (
    category === EmailCategory.CRITICAL_TRANSACTIONAL ||
    category === EmailCategory.SYSTEM
  ) {
    return null;
  }

  // If no userId, can't generate unsubscribe link
  if (!userId) {
    return null;
  }

  try {
    const unsubscribeUrl = generateUnsubscribeUrl(userId, category, preferenceKey);
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL 
      || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');
    
    // Determine preferences URL based on user role
    // If role not provided, fetch from database
    let role = userRole;
    if (!role && userId) {
      try {
        // Ensure database connection (might already be connected from canSendEmail)
        await connectDB();
        const user = await User.findById(userId).select('role').lean();
        role = user?.role ?? undefined;
      } catch (error) {
        // If fetch fails, default to job-seeker URL
        console.warn('[Email Footer] Failed to fetch user role, defaulting to job-seeker URL:', error);
      }
    }
    
    // Determine preferences URL based on role
    const preferencesUrl = role === 'recruiter'
      ? `${baseUrl}/recruiter/account/edit`
      : role === 'job-seeker'
      ? `${baseUrl}/job-seeker/account/edit`
      : `${baseUrl}/job-seeker/account/edit`; // Default fallback

    const html = `
      <div style="margin-top: 40px; padding-top: 20px; border-top: 1px solid #e5e7eb;">
        <p style="margin: 0; color: #6b7280; font-size: 12px; line-height: 1.5;">
          You're receiving this email because of your account activity on Chickenloop.<br />
          <a href="${unsubscribeUrl}" style="color: #6b7280; text-decoration: underline;">Unsubscribe from these emails</a> | 
          <a href="${preferencesUrl}" style="color: #6b7280; text-decoration: underline;">Manage email preferences</a>
        </p>
      </div>
    `;

    const text = `\n\n---\nYou're receiving this email because of your account activity on Chickenloop.\nUnsubscribe: ${unsubscribeUrl}\nManage preferences: ${preferencesUrl}`;

    return { html, text };
  } catch (error) {
    // If token generation fails, don't break the email
    console.error('Error generating unsubscribe footer:', error);
    return null;
  }
}

/**
 * Central email suppression gate
 * Checks user email preferences and category rules
 * 
 * @param userId - User ID (optional, for user-specific preferences)
 * @param category - Email category
 * @param eventType - Stable event type identifier
 * @returns Object with canSend (boolean) and reason (string) if suppressed
 */
export async function canSendEmail(
  userId: string | undefined,
  category: EmailCategory,
  eventType: string
): Promise<{ canSend: boolean; reason?: string }> {
  // CRITICAL_TRANSACTIONAL: Always send (password resets, account verification, etc.)
  if (category === EmailCategory.CRITICAL_TRANSACTIONAL) {
    return { canSend: true };
  }

  // SYSTEM: Always send (admin/system notifications, contact forms)
  if (category === EmailCategory.SYSTEM) {
    return { canSend: true };
  }

  // If no userId provided, allow email (anonymous users can't have preferences)
  if (!userId) {
    return { canSend: true };
  }

  try {
    // Fetch user email preferences
    const preferences = await EmailPreferences.findOne({ userId }).lean();

    // If no preferences found, use defaults (allow email)
    // This handles legacy users who don't have preferences yet
    if (!preferences) {
      return { canSend: true };
    }

    // IMPORTANT_TRANSACTIONAL: Check applicationUpdates preference
    if (category === EmailCategory.IMPORTANT_TRANSACTIONAL) {
      if (!preferences.applicationUpdates) {
        return {
          canSend: false,
          reason: 'User has disabled application update emails',
        };
      }
      return { canSend: true };
    }

    // USER_NOTIFICATION: Check jobAlerts, marketing, or talentMatchEmails
    if (category === EmailCategory.USER_NOTIFICATION) {
      // Job alerts
      if (eventType === 'job_alert') {
        if (preferences.jobAlerts === 'never') {
          return {
            canSend: false,
            reason: 'User has disabled job alerts',
          };
        }
        // 'daily' and 'weekly' are handled by cron job frequency
        return { canSend: true };
      }

      // Recruiter talent-match digests
      if (eventType === 'talent_match') {
        if (preferences.talentMatchEmails === false) {
          return {
            canSend: false,
            reason: 'User has disabled talent match emails',
          };
        }
        return { canSend: true };
      }

      // Recruiter Talent Alerts (saved searches + favourite availability)
      if (
        eventType === 'talent_alert' ||
        eventType === 'talent_alert_favourite'
      ) {
        if (preferences.talentAlerts === false) {
          return {
            canSend: false,
            reason: 'User has disabled talent alerts',
          };
        }
        return { canSend: true };
      }

      // Marketing emails
      if (eventType.startsWith('marketing_') || eventType === 'marketing') {
        if (!preferences.marketing) {
          return {
            canSend: false,
            reason: 'User has disabled marketing emails',
          };
        }
        return { canSend: true };
      }

      // Other user notifications: allow by default
      return { canSend: true };
    }

    // Default: allow email
    return { canSend: true };
  } catch (error) {
    // On error, allow email (fail open to avoid breaking functionality)
    console.error('Error checking email preferences:', error);
    return { canSend: true };
  }
}

/**
 * Map EmailCategory enum values to quota-class category labels expected by
 * `resolveQuotaClass` (e.g. CRITICAL_TRANSACTIONAL + password_reset → critical).
 */
function toQuotaCategoryLabel(category: EmailCategory): string {
  switch (category) {
    case EmailCategory.CRITICAL_TRANSACTIONAL:
      return 'CRITICAL_TRANSACTIONAL';
    case EmailCategory.IMPORTANT_TRANSACTIONAL:
      return 'IMPORTANT_TRANSACTIONAL';
    case EmailCategory.USER_NOTIFICATION:
      return 'USER_NOTIFICATION';
    case EmailCategory.SYSTEM:
      return 'SYSTEM';
    default: {
      const exhaustive: never = category;
      return exhaustive;
    }
  }
}

function primaryRecipientKey(to: string | string[]): string {
  const first = Array.isArray(to) ? to[0] : to;
  return (first ?? 'unknown').trim().toLowerCase() || 'unknown';
}

function resolveSendDedupeKey(params: {
  dedupeKey?: string;
  idempotencyKey?: string;
  passwordResetJti?: string;
  categoryLabel: string;
  eventType: string;
  userId?: string;
  recipientKey: string;
}): string {
  const explicitDedupe = params.dedupeKey?.trim();
  if (explicitDedupe) {
    return explicitDedupe.slice(0, 256);
  }

  const jti = params.passwordResetJti?.trim();
  if (jti) {
    return buildPasswordResetDedupeKey(jti);
  }

  if (
    params.eventType === 'password_reset' &&
    params.idempotencyKey?.trim().startsWith('password_reset:')
  ) {
    return params.idempotencyKey.trim().slice(0, 256);
  }

  return deriveDedupeKey({
    idempotencyKey: params.idempotencyKey,
    category: params.categoryLabel,
    eventType: params.eventType,
    userId: params.userId,
    recipientKey: params.recipientKey,
  });
}

/**
 * Send a transactional email using Resend
 */
export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  from?: string;
  replyTo?: string;
  cc?: string | string[];
  bcc?: string | string[];
  tags?: Array<{ name: string; value: string }>;
  // Required: Email categorization for future suppression logic
  category: EmailCategory;
  // Required: Stable event type identifier (e.g., 'candidate_applied', 'status_changed')
  eventType: string;
  // Optional: User ID for preference checking (if applicable)
  userId?: string;
  /** When set, one-click unsubscribe toggles this preference instead of the category default. */
  unsubscribePreferenceKey?: UnsubscribePreferenceKey;
  /**
   * Optional Resend Idempotency-Key (e.g. campaign ledger dedupeKey).
   * Mitigates duplicate provider accepts after a crash before local success recording.
   * Does not by itself guarantee exactly-once delivery.
   * Also used as the quota `dedupeKey` when `dedupeKey` / `passwordResetJti` are absent.
   */
  idempotencyKey?: string;
  /**
   * Explicit account-quota / logical-send dedupe key. Takes precedence over
   * `passwordResetJti` and `idempotencyKey`.
   */
  dedupeKey?: string;
  /**
   * Password-reset request id / JWT `jti`. When set, builds
   * `password_reset:<jti>` via `buildPasswordResetDedupeKey`.
   */
  passwordResetJti?: string;
  /**
   * Explicit account-quota class override. Campaign sends must pass
   * `explicitQuotaClass: 'campaign'` (with a stable ledger `dedupeKey`).
   */
  explicitQuotaClass?: QuotaClass;
  /**
   * When true (campaign sends), re-check the absolute campaign deadline with
   * wall-clock `new Date()` immediately before the irreversible provider
   * boundary. Ignores any earlier preparation timestamp.
   */
  enforceCampaignDeadlineAtProviderBoundary?: boolean;
}

/**
 * Explicit delivery outcome. Campaign ledger accounting must use this (or
 * `isProviderAcceptedSendResult`) — never infer provider submission from
 * `success` alone. Preference suppress retains `success: true` for legacy
 * callers but sets `outcome: 'suppressed'`.
 */
export type SendEmailOutcome =
  | 'submitted'
  | 'suppressed'
  | 'failed'
  | 'uncertain';

export type SendEmailResultCode =
  | QuotaErrorCode
  | 'EMAIL_SUPPRESSED'
  | 'PREFERENCE_LOOKUP_FAILED';

export interface SendEmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
  /** Present on quota / suppress outcomes (additive; existing callers may ignore). */
  code?: SendEmailResultCode;
  /** Explicit outcome — preferred over `success` for campaign finalisation. */
  outcome?: SendEmailOutcome;
}

/**
 * True only when Resend (or an idempotent prior accept) confirmed submission.
 * Preference suppress (`outcome: 'suppressed'`) is never treated as accepted
 * even when `success` remains true for legacy callers.
 */
export function isProviderAcceptedSendResult(result: SendEmailResult): boolean {
  if (result.outcome === 'suppressed') return false;
  if (result.outcome === 'failed' || result.outcome === 'uncertain') return false;
  if (result.code === 'EMAIL_SUPPRESSED') return false;
  if (result.outcome === 'submitted') return true;
  // Legacy results without `outcome`: require success + provider message id.
  return Boolean(result.success && result.messageId);
}

type ResendEmailPayload = {
  from: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  cc?: string[];
  bcc?: string[];
  tags?: Array<{ name: string; value: string }>;
};

export async function sendEmail(options: SendEmailOptions): Promise<SendEmailResult> {
  let reservationId: string | null = null;
  let claimOwnerId: string | null = null;
  let providerBoundaryCrossed = false;

  try {
    const {
      category,
      eventType,
      userId,
      to,
      subject,
      html,
      text,
      from,
      replyTo,
      cc,
      bcc,
      tags,
      unsubscribePreferenceKey,
      idempotencyKey,
      dedupeKey: explicitDedupeKey,
      passwordResetJti,
      explicitQuotaClass,
      enforceCampaignDeadlineAtProviderBoundary,
    } = options;

    // 1–2. Suppress gate before any reservation/hold/settlement
    //
    // F3: Cat3 campaign events remain CRITICAL_TRANSACTIONAL (canSendEmail always
    // allows CRITICAL), but must still respect applicationUpdates. Enforce here
    // before quota — campaign-specific; unrelated CRITICAL mail unchanged.
    if (isLegacyValidityCat3PreferenceEvent(eventType)) {
      const cat3Pref = await evaluateCat3CampaignApplicationUpdates(userId);
      if (cat3Pref.status === 'suppress') {
        const recipients = Array.isArray(to) ? to.join(', ') : to;
        console.log(
          `[Email Suppressed] category=${category}, eventType=${eventType}, userId=${userId || 'anonymous'}, to=${recipients}, reason=${cat3Pref.reason}`,
        );
        return {
          success: true,
          messageId: undefined,
          outcome: 'suppressed',
          code: 'EMAIL_SUPPRESSED',
          error: cat3Pref.reason,
        };
      }
      if (cat3Pref.status === 'fail_closed') {
        return {
          success: false,
          messageId: undefined,
          outcome: 'failed',
          code: 'PREFERENCE_LOOKUP_FAILED',
          error: cat3Pref.reason,
        };
      }
    }

    const { canSend, reason } = await canSendEmail(userId, category, eventType);
    if (!canSend) {
      const recipients = Array.isArray(to) ? to.join(', ') : to;
      console.log(`[Email Suppressed] category=${category}, eventType=${eventType}, userId=${userId || 'anonymous'}, to=${recipients}, reason=${reason || 'unknown'}`);
      return {
        // Legacy callers treat suppress as non-throwing "ok"; campaign must use `outcome`.
        success: true,
        messageId: undefined,
        outcome: 'suppressed',
        code: 'EMAIL_SUPPRESSED',
        error: reason || 'Email suppressed by recipient preferences',
      };
    }

    // Soft rate-limit check (metrics/warning only — does not block)
    const rateLimitCheck = checkEmailRateLimit(userId, category, eventType);
    if (rateLimitCheck.reason) {
      const recipients = Array.isArray(to) ? to.join(', ') : to;
      console.warn(
        `[Email Rate Limit Warning] category=${category}, eventType=${eventType}, userId=${userId || 'anonymous'}, to=${recipients}, ` +
        `reason=${rateLimitCheck.reason}, counts=${JSON.stringify(rateLimitCheck.counts || {})}`
      );
    }

    if (!html && !text) {
      return {
        success: false,
        error: 'Either html or text content is required.',
        outcome: 'failed',
      };
    }

    const client = getResendClient();
    if (!client) {
      return {
        success: false,
        error: 'Email service is not configured. Please set RESEND_API_KEY in your environment variables.',
        outcome: 'failed',
      };
    }

    const recipients = Array.isArray(to) ? to.join(', ') : to;
    const quotaCategoryLabel =
      explicitQuotaClass === 'campaign'
        ? 'CAMPAIGN'
        : toQuotaCategoryLabel(category);
    const recipientKey = primaryRecipientKey(to);
    const ownerId = crypto.randomUUID();
    claimOwnerId = ownerId;

    let dedupeKey: string;
    try {
      dedupeKey = resolveSendDedupeKey({
        dedupeKey: explicitDedupeKey,
        idempotencyKey,
        passwordResetJti,
        categoryLabel: quotaCategoryLabel,
        eventType,
        userId,
        recipientKey,
      });
    } catch (dedupeError: unknown) {
      const message =
        dedupeError instanceof Error ? dedupeError.message : 'Invalid dedupe key';
      return {
        success: false,
        error: message,
        code: 'QUOTA_RESERVE_FAILED',
        outcome: 'failed',
      };
    }

    // 3–5. DB + pin day + reserve (fail closed)
    let reservation;
    try {
      await connectDB();
      reservation = await ensureReservationAndPinDay({
        dedupeKey,
        category: quotaCategoryLabel,
        eventType,
        userId: userId ?? null,
        recipientFingerprint: recipientKey,
        explicitQuotaClass,
      });
      reservationId = reservation.reservationId;

      const hold = await reserveQuotaSlot({
        reservationId: reservation.reservationId,
        ownerId,
      });
      reservation = hold.reservation;
      reservationId = reservation.reservationId;

      if (!hold.ok) {
        if (
          hold.code === 'QUOTA_EXHAUSTED' &&
          (reservation.status === 'capacity_denied' ||
            reservation.status === 'intent' ||
            reservation.status === 'hold_pending')
        ) {
          // Leave capacity_denied for retry; G1-abandon only when never held and terminalising.
          // No holding expected on exhaustion without adopt path.
        } else if (
          reservation.status === 'intent' ||
          reservation.status === 'hold_pending' ||
          reservation.status === 'capacity_denied'
        ) {
          await abandonUnheldReservation({
            reservationId: reservation.reservationId,
          });
        }

        console.warn(
          `[Email Quota] reserve failed code=${hold.code ?? 'unknown'} status=${reservation.status} dedupeKey=${dedupeKey}`
        );
        return {
          success: false,
          error: hold.error || 'Account email quota reservation failed',
          code: hold.code ?? 'QUOTA_RESERVE_FAILED',
          outcome: 'failed',
        };
      }

      // Idempotent short-circuits for already-terminal / post-provider rows
      if (reservation.status === 'committed') {
        return {
          success: true,
          messageId: reservation.providerMessageId ?? undefined,
          outcome: 'submitted',
        };
      }
      if (reservation.status === 'provider_accepted') {
        const settled = await commitQuotaReservation({
          reservationId: reservation.reservationId,
          providerMessageId: reservation.providerMessageId,
        });
        return {
          success: true,
          messageId:
            settled.reservation?.providerMessageId ??
            reservation.providerMessageId ??
            undefined,
          outcome: 'submitted',
        };
      }
      if (
        reservation.status === 'provider_inflight' ||
        reservation.status === 'uncertain'
      ) {
        return {
          success: false,
          error:
            'Email send is uncertain after a previous provider attempt; quota retained pending reconciliation',
          code: 'QUOTA_UNCERTAIN',
          outcome: 'uncertain',
        };
      }
    } catch (quotaDbError: unknown) {
      const message =
        quotaDbError instanceof Error
          ? quotaDbError.message
          : 'Quota database unavailable';
      console.error('[Email Quota] DB unavailable:', message);
      return {
        success: false,
        error: message,
        code: 'QUOTA_DB_UNAVAILABLE',
        outcome: 'failed',
      };
    }

    // 6. Claim submit_prepared (reclaim expired account_reserved / prep leases if needed)
    if (
      reservation.status === 'account_reserved' &&
      reservation.claimOwnerId !== ownerId &&
      reservation.claimExpiresAt &&
      reservation.claimExpiresAt.getTime() <= Date.now()
    ) {
      const tookAccount = await reclaimExpiredLease({
        reservationId: reservation.reservationId,
        targetStatus: 'account_reserved',
        newOwnerId: ownerId,
      });
      if (tookAccount) {
        reservation = tookAccount;
      }
    }

    let prepared = await claimSubmitPrepared({
      reservationId: reservation.reservationId,
      ownerId,
    });

    if (
      !prepared &&
      reservation.status === 'submit_prepared' &&
      reservation.claimExpiresAt &&
      reservation.claimExpiresAt.getTime() <= Date.now()
    ) {
      const reclaimed = await reclaimExpiredLease({
        reservationId: reservation.reservationId,
        targetStatus: 'submit_prepared',
        newOwnerId: ownerId,
      });
      if (reclaimed) {
        prepared = reclaimed;
      }
    }

    if (!prepared && reservation.status === 'submit_prepared') {
      // Already prepared under a live foreign claim — do not fight the owner
      if (reservation.claimOwnerId === ownerId) {
        prepared = reservation;
      }
    }

    if (!prepared) {
      // Only release if we still own a pre-provider claim — never release a foreign owner.
      if (
        reservationId &&
        !providerBoundaryCrossed &&
        claimOwnerId &&
        reservation.claimOwnerId === claimOwnerId
      ) {
        await releaseQuotaReservation({
          reservationId,
          ownerId: claimOwnerId,
        });
      }
      return {
        success: false,
        error: 'Failed to claim submit_prepared for quota reservation',
        code: 'QUOTA_RESERVE_FAILED',
        outcome: 'failed',
      };
    }

    reservation = prepared;
    reservationId = reservation.reservationId;

    // Generate unsubscribe footer for non-critical emails
    const unsubscribeFooter = await generateUnsubscribeFooter(
      userId,
      category,
      undefined,
      unsubscribePreferenceKey
    );

    let finalHtml = html;
    let finalText = text;

    if (unsubscribeFooter) {
      if (finalHtml) {
        finalHtml = finalHtml + unsubscribeFooter.html;
      }
      if (finalText) {
        finalText = finalText + unsubscribeFooter.text;
      }
    }

    const toList = Array.isArray(to) ? to : [to];

    // 7. Build + validate the COMPLETE final payload while still submit_prepared.
    // Do not mutate after markProviderInflight succeeds.
    const validated = buildAndValidatePreparedPayload({
      reservationId: reservation.reservationId,
      dedupeKey: reservation.dedupeKey,
      basePayload: {
        from: formatFromAddress(from || getFromEmail()),
        to: toList,
        subject,
        ...(finalHtml ? { html: finalHtml } : {}),
        ...(finalText ? { text: finalText } : {}),
        ...(replyTo
          ? { replyTo: Array.isArray(replyTo) ? replyTo : [replyTo] }
          : {}),
        ...(cc ? { cc: Array.isArray(cc) ? cc : [cc] } : {}),
        ...(bcc ? { bcc: Array.isArray(bcc) ? bcc : [bcc] } : {}),
      },
      callerTags: tags ?? null,
    });

    if (!validated.valid) {
      if (reservationId && claimOwnerId) {
        await releaseQuotaReservation({
          reservationId,
          ownerId: claimOwnerId,
        });
      }
      return {
        success: false,
        error: validated.error || 'Invalid email payload for provider submission',
        code: 'QUOTA_RESERVE_FAILED',
        outcome: 'failed',
      };
    }

    const emailPayload: ResendEmailPayload = {
      from: validated.payload.from,
      to: Array.isArray(validated.payload.to)
        ? validated.payload.to
        : [validated.payload.to],
      subject: validated.payload.subject,
      tags: validated.payload.tags,
    };
    if (validated.payload.html) {
      emailPayload.html = validated.payload.html;
    }
    if (validated.payload.text) {
      emailPayload.text = validated.payload.text;
    }
    if (validated.payload.replyTo) {
      emailPayload.replyTo = Array.isArray(validated.payload.replyTo)
        ? validated.payload.replyTo[0]
        : validated.payload.replyTo;
    }
    if (validated.payload.cc) {
      emailPayload.cc = Array.isArray(validated.payload.cc)
        ? validated.payload.cc
        : [validated.payload.cc];
    }
    if (validated.payload.bcc) {
      emailPayload.bcc = Array.isArray(validated.payload.bcc)
        ? validated.payload.bcc
        : [validated.payload.bcc];
    }

    // Always use reservation dedupeKey as Resend Idempotency-Key (HTTP option, not headers)
    const requestOptions = {
      idempotencyKey: reservation.idempotencyKey.slice(0, 256),
    };

    // Campaign deadline is enforced inside markProviderInflight via Mongo $$NOW
    // (not a pre-await app check alone — that races the DB round-trip).
    let campaignMustBeBefore: Date | undefined;
    if (
      enforceCampaignDeadlineAtProviderBoundary ||
      explicitQuotaClass === 'campaign'
    ) {
      const { LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT } = await import(
        './jobs/legacyValidityCampaign'
      );
      campaignMustBeBefore = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;
    }

    // Final server-side campaign authorization (env gates + stop). Never trust
    // caller-supplied booleans; re-check immediately before provider boundary.
    if (explicitQuotaClass === 'campaign') {
      const gate = await assertCampaignProviderSubmissionAuthorized({
        eventType,
      });
      if (!gate.ok) {
        if (
          reservationId &&
          claimOwnerId &&
          !providerBoundaryCrossed &&
          reservation.providerCallStartedAt == null &&
          reservation.claimOwnerId === claimOwnerId
        ) {
          await releaseQuotaReservation({
            reservationId,
            ownerId: claimOwnerId,
          });
        }
        return {
          success: false,
          error: gate.error,
          code: mapGateReasonToSendCode(gate.reason),
          outcome: 'failed',
        };
      }
    }

    // 9. Irreversible provider boundary CAS — then dispatch the frozen payload.
    const inflightResult = await markProviderInflight({
      reservationId: reservation.reservationId,
      ownerId,
      ...(campaignMustBeBefore
        ? { campaignMustBeBefore }
        : {}),
    });

    if (!inflightResult.ok) {
      if (inflightResult.reason === 'campaign_past_deadline') {
        if (
          reservationId &&
          claimOwnerId &&
          !providerBoundaryCrossed &&
          inflightResult.reservation?.providerCallStartedAt == null &&
          inflightResult.reservation?.claimOwnerId === claimOwnerId
        ) {
          await releaseQuotaReservation({
            reservationId,
            ownerId: claimOwnerId,
          });
        }
        return {
          success: false,
          error: `Campaign send refused: now is at or after absolute deadline ${
            campaignMustBeBefore?.toISOString() ?? 'unknown'
          }`,
          code: 'CAMPAIGN_PAST_DEADLINE',
          outcome: 'failed',
        };
      }

      // CAS lost (ownership/status) — only release if we still own a pre-provider row.
      if (
        reservationId &&
        claimOwnerId &&
        !providerBoundaryCrossed &&
        inflightResult.reservation?.providerCallStartedAt == null &&
        inflightResult.reservation?.claimOwnerId === claimOwnerId
      ) {
        await releaseQuotaReservation({
          reservationId,
          ownerId: claimOwnerId,
        });
      }
      return {
        success: false,
        error: 'Failed to claim provider_inflight before Resend call',
        code: 'QUOTA_RESERVE_FAILED',
        outcome: 'failed',
      };
    }

    providerBoundaryCrossed = true;
    reservation = inflightResult.reservation;

    // F2: Final stop re-check after provider_inflight, immediately before Resend.
    // Account-quota fence: providerCallStartedAt is set — releaseQuotaReservation is
    // forbidden. Mark uncertain (no automatic retry). Resend was not called, so this
    // is a local definite non-submit, but quota state must remain non-releasable.
    // Unavoidable residual race: stop flipped after this check but before/during the
    // HTTP round-trip cannot cancel an in-flight Resend request.
    if (explicitQuotaClass === 'campaign') {
      const stoppedAfterInflight = await isCampaignGloballyStopped();
      if (stoppedAfterInflight) {
        const notes =
          'Campaign emergency stop observed after provider_inflight; Resend not called';
        console.warn(
          `[Email Campaign Stop] ${notes} reservationId=${reservation.reservationId}`,
        );
        await markProviderUncertain({
          reservationId: reservation.reservationId,
          ownerId,
          notes,
          errorCode: 'QUOTA_UNCERTAIN',
        });
        return {
          success: false,
          error: notes,
          // CAMPAIGN_STOPPED: campaign ledger may release pre-submit budget (no Resend).
          // Account quota stays uncertain (cannot release after providerCallStartedAt).
          code: 'CAMPAIGN_STOPPED',
          outcome: 'failed',
        };
      }
    }

    console.log(
      `[Email Sent] category=${category}, eventType=${eventType}, userId=${userId || 'anonymous'}, to=${recipients}, reservationId=${reservation.reservationId}`
    );

    // 10. Call Resend immediately with the already-validated, immutable payload
    let result: {
      data: { id: string } | null;
      error: { message?: string } | null;
    };
    try {
      const sendResult: unknown = await client.emails.send(
        emailPayload as Parameters<Resend['emails']['send']>[0],
        requestOptions
      );
      if (
        typeof sendResult !== 'object' ||
        sendResult === null ||
        !('data' in sendResult)
      ) {
        throw new Error('Unexpected Resend send response shape');
      }
      const typedResult = sendResult as {
        data: { id: string } | null;
        error: { message?: string } | null;
      };
      result = typedResult;
    } catch (sendError: unknown) {
      const errorMessage =
        sendError instanceof Error ? sendError.message : 'Unknown Resend error';
      console.error('Error sending email after provider_inflight:', errorMessage);
      await markProviderUncertain({
        reservationId: reservation.reservationId,
        ownerId,
        notes: `Provider call ambiguous/failed: ${errorMessage}`,
        errorCode: 'QUOTA_UNCERTAIN',
      });
      return {
        success: false,
        error: errorMessage,
        code: 'QUOTA_UNCERTAIN',
        outcome: 'uncertain',
      };
    }

    if (result.error) {
      const errMsg = result.error.message ?? 'Failed to send email';
      console.error('Resend API error after provider_inflight:', errMsg);
      await markProviderUncertain({
        reservationId: reservation.reservationId,
        ownerId,
        notes: `Resend API error after provider_inflight: ${errMsg}`,
        errorCode: 'QUOTA_UNCERTAIN',
      });
      return {
        success: false,
        error: errMsg,
        code: 'QUOTA_UNCERTAIN',
        outcome: 'uncertain',
      };
    }

    const messageId = result.data?.id;
    if (!messageId) {
      await markProviderUncertain({
        reservationId: reservation.reservationId,
        ownerId,
        notes: 'Resend returned success without email id',
        errorCode: 'QUOTA_UNCERTAIN',
      });
      return {
        success: false,
        error: 'Resend returned no message id',
        code: 'QUOTA_UNCERTAIN',
        outcome: 'uncertain',
      };
    }

    // 11. Clear success → provider_accepted → committed
    const accepted = await markProviderAccepted({
      reservationId: reservation.reservationId,
      ownerId,
      providerMessageId: messageId,
    });
    if (!accepted.ok) {
      console.error(
        `[Email Quota] Provider accepted locally but commit settle failed reservationId=${reservation.reservationId} reconcileNeeded=${accepted.reconcileNeeded ?? false}`
      );
    }

    recordEmailSent(userId, category, eventType);

    return {
      success: true,
      messageId,
      outcome: 'submitted',
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error sending email:', errorMessage);

    if (reservationId && claimOwnerId) {
      try {
        if (providerBoundaryCrossed) {
          await markProviderUncertain({
            reservationId,
            ownerId: claimOwnerId,
            notes: `Unhandled error after provider_inflight: ${errorMessage}`,
            errorCode: 'QUOTA_UNCERTAIN',
          });
          return {
            success: false,
            error: errorMessage,
            code: 'QUOTA_UNCERTAIN',
            outcome: 'uncertain',
          };
        }

        await releaseQuotaReservation({
          reservationId,
          ownerId: claimOwnerId,
        });
      } catch (cleanupError: unknown) {
        console.error(
          '[Email Quota] Cleanup after sendEmail failure failed:',
          cleanupError instanceof Error ? cleanupError.message : cleanupError
        );
      }
    }

    return {
      success: false,
      error: errorMessage,
      outcome: 'failed',
    };
  }
}

/**
 * Send a test email to verify email configuration
 */
export async function sendTestEmail(to: string): Promise<{ success: boolean; messageId?: string; error?: string }> {
  return sendEmail({
    to,
    subject: 'Test Email from Chickenloop',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #2563eb;">Test Email</h2>
        <p>This is a test email from the Chickenloop platform.</p>
        <p>If you received this email, your email configuration is working correctly!</p>
        <hr style="border: 1px solid #e5e7eb; margin: 20px 0;" />
        <p style="color: #6b7280; font-size: 12px;">
          Sent at: ${new Date().toLocaleString()}<br />
          From: ${getFromEmail()}
        </p>
      </div>
    `,
    text: `Test Email\n\nThis is a test email from the Chickenloop platform.\n\nIf you received this email, your email configuration is working correctly!\n\nSent at: ${new Date().toLocaleString()}\nFrom: ${getFromEmail()}`,
    category: EmailCategory.SYSTEM,
    eventType: 'test_email',
  });
}

/**
 * Check if email service is configured
 */
export function isEmailConfigured(): boolean {
  return !!process.env.RESEND_API_KEY;
}

/**
 * Send email asynchronously via internal endpoint (fire-and-forget)
 * This decouples email sending from API request lifecycles
 * 
 * @param options - Email options
 * @returns Promise that resolves immediately (doesn't wait for email delivery)
 */
export async function sendEmailAsync(options: SendEmailOptions): Promise<void> {
  try {
    // Get base URL for internal endpoint
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL 
      || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');
    const internalEndpoint = `${baseUrl}/api/internal/send-email`;

    const { buildInternalAuthHeaders } = await import('./internalApiAuth');

    // Never forward explicitQuotaClass over HTTP — classification stays server-side.
    const { explicitQuotaClass: _omitQuotaClass, ...safeOptions } = options;

    const response = await fetch(internalEndpoint, {
      method: 'POST',
      headers: buildInternalAuthHeaders(),
      body: JSON.stringify(safeOptions),
    });

    const recipients = Array.isArray(options.to) ? options.to.join(', ') : options.to;

    if (!response.ok) {
      console.error('[Send Email Async] Internal endpoint HTTP error:', {
        status: response.status,
        endpoint: internalEndpoint,
        category: options.category,
        eventType: options.eventType,
        to: recipients,
      });
      return;
    }

    let result: { success?: boolean; error?: string } = {};
    try {
      result = await response.json();
    } catch {
      /* response may be empty */
    }

    if (result.success === false) {
      console.error('[Send Email Async] Internal endpoint reported failure:', {
        error: result.error ?? 'unknown error',
        category: options.category,
        eventType: options.eventType,
        to: recipients,
      });
      return;
    }

    console.log(
      `[Email Sent] category=${options.category}, ` +
      `eventType=${options.eventType}, ` +
      `userId=${options.userId || 'anonymous'}, ` +
      `to=${recipients}`
    );
  } catch (error) {
    // Log but don't throw - email failures shouldn't affect API responses
    console.error('[Send Email Async] Error queuing email:', error);
  }
}

