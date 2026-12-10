# Legacy Job-Validity Campaign — Architecture & Implementation Plan

**Status:** Planning only (not implemented)  
**Branch context:** `2026-Nov-KPI-features` (webhook infra pushed; live campaign send still hard-refused)  
**Updated:** 2026-12-07 (review revision: dual-quota atomicity, priorities, suppress-before-reserve, Cat3 eligibility investigation, SoT)  
**Prerequisite to sender audit:** Enforce **75/day campaign allocation**, **account-wide Resend quota protection**, and **DB-refreshed reminder job sets**.

This document supersedes informal Phase 3C.4 notes for the three topics below. It does **not** authorize live sends, token minting, or production writes.

---

## 0. Policy and naming (preserve; report inconsistencies)

### Business audiences (authoritative product language)

| Label | Meaning | Approx. size |
|---|---|---|
| **Group A — Cat3** | Recruiters with ≥1 Cat3 grace job; action-required confirm email; reminders if outstanding | ~220 recruiters / ~320 jobs |
| **Group B — Cat2-only** | Recruiters with only Cat2 young-legacy jobs; policy announcement only; no reminders | ~45 recruiters / ~55 jobs |
| **Mixed** | Cat3 + Cat2; receive **only** Cat3 action email (no separate Cat2 announcement) | ~12 recruiters |

### Code naming (current implementation)

In `lib/jobs/legacyValidityCampaign.ts` → `selectLegacyValidityCampaignAudiences`:

- `audienceA` = **Cat2-only** (maps to business **Group B**)
- `audienceB` = **has Cat3** including mixed (maps to business **Group A** + mixed)

**Inconsistency reported (not silently “fixed” in product policy):** code labels invert A/B relative to this plan’s business Group A/B. Implementation work must map carefully (`audienceB` → Cat3 confirm/reminder; `audienceA` → Cat2 announcement) or rename in a dedicated refactor with test updates. **Do not change email content, deadline, or token expiry as part of renaming.**

### Preserved business rules

- Cat3 confirm subject: `Action needed: confirm your jobs by 23 December 2026`
- Cat2 announcement subject: `Keeping Chickenloop job listings current`
- Confirmation deadline (copy): 23 December 2026
- Token / Cat3 `validThrough` expiry: `2026-12-24T00:00:00.000Z` (`LEGACY_VALIDITY_GRACE_END`)
- Per-job unique single-use confirmation tokens; confirm extends validity 90 days from confirmation; does **not** change `datePosted`
- Kickoff batching prefers Cat3 before announcements (`planCampaignDelivery` wave order)

**Scope lock for this plan:** audience definitions, campaign email copy, deadline, token expiry, and validity policy are **unchanged**. Revisions below are architecture/ops only.

---

## 1. Current-state findings

### 1.1 Campaign budget (campaign-only; default **100**, not 75)

| Item | Location |
|---|---|
| Constant | `LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET = 100` in `lib/jobs/legacyValidityCampaign.ts` |
| Counter model | `models/CampaignEmailBudgetDay.ts` — unique `{ campaignId, utcDay }`, `reservedCount` |
| Ledger | `models/CampaignEmailLedger.ts` — unique `dedupeKey`; `budgetHeld`, `budgetReservedByClaimId`, `utcBudgetDay` |
| UTC day | `utcDayKey()` in `lib/email/campaignEmailLedger.ts` → `now.toISOString().slice(0, 10)` |
| Reserve | `reserveBudgetForLedgerMessage` → `incrementDailyBudgetCounter` (`$inc` if `reservedCount < limit`) then mark `budgetHeld` |
| Idempotent reuse | If `budgetHeld` already true → reuse, no second `$inc` |
| Pre-submit release | `releaseBudgetPreSubmitSafe` (claim + `budgetReservedByClaimId` + null `providerSubmittedAt`) |
| Unfenced helpers | `reserveCampaignDailyBudget` / `releaseCampaignDailyBudget` — no ledger ownership |
| Orchestration | `prepareCampaignSendAttempt` — deadline → ensure → claim → optional `refreshReminderJobIds` → reserve |

**Gaps vs 75/day requirement**

1. Default limit is **100**, not 75 — changing the constant alone is insufficient (see crash window + unfenced helpers).
2. **Crash window (High):** `$inc` then separate ledger `budgetHeld` update — process death after `$inc` orphans a reservation (over-count). Concurrent loser path rolls back `$inc`; crash does not.
3. Unfenced `reserveCampaignDailyBudget` / `releaseCampaignDailyBudget` can skew the counter without a ledger row.
4. Campaign budget is **not** account-wide Resend protection — only `CampaignEmailBudgetDay` for this campaign id.
5. Indexes are schema-declared; production provisioning is an ops concern (same class as webhook dedup TTL).

### 1.2 Account-wide Resend protection (effectively absent)

| Mechanism | Location | Behaviour |
|---|---|---|
| Preference / category gate | `canSendEmail` in `lib/email.ts` | Suppresses some categories; **not** a provider daily quota |
| Soft per-user rate limit | `lib/emailRateLimit.ts` → `checkEmailRateLimit` | **In-memory**, per-user, **logs but does not block** (`shouldAllow: true`) |
| Counter timing | `recordEmailSent` called **before** `emails.send` | Counts even if Resend fails afterward |
| Provider limit | Resend free plan ~100/day | **Not enforced** in app |
| Suppress return | Preference suppress returns `{ success: true }` **without** calling Resend | Must not consume quota once quota exists (§4.6) |

**Conclusion:** Concurrent serverless instances can exceed 100 provider sends. Campaign + routine share the same Resend account with no shared durable reservation.

### 1.3 Reminder refresh (caller-supplied IDs)

`refreshReminderJobIds` in `lib/email/campaignEmailLedger.ts`:

- Requires `wave === 'cat3_reminder'` and matching `claimId`
- Persists **`params.outstandingJobIds` as supplied by the caller**
- Empty set → marks ledger `failed` / `NO_OUTSTANDING_JOBS`
- Comment on `buildReminderMessages` says callers must re-evaluate before send — **no DB query inside refresh**

**Gap:** No authoritative Mongo query for published + still-Cat3-eligible + unconfirmed jobs at prepare time. Stale caller lists can email links for confirmed/unpublished/wrong jobs.

Pure planner: `buildReminderMessages(audiences, confirmedJobIds, …)` in `lib/jobs/legacyValidityCampaign.ts` — still depends on caller inputs.

### 1.4 Live send

`sendLegacyValidityCampaignMessage` in `lib/email/sendLegacyValidityCampaign.ts` **hard-refuses** (throws). Remains refused until post-audit approval. This plan must complete quota + reminder correctness **before** sender audit / enablement.

### 1.5 Webhook / bounce (already landed; out of scope to re-implement)

Durable webhook claim lifecycle, soft-bounce fencing, and `connectDB` before event write are on the branch (`processResendWebhook`, health models). Campaign ledger rows may be updated by webhooks on bounce/delivery — relevant to suppression checks before reminder send.

---

## 2. Operating numbers and quota priorities (proposed)

| Parameter | Value | Role |
|---|---|---|
| Provider absolute limit | **100/day** | Resend account hard ceiling — never intentionally exceed |
| Normal operational ceiling | **85/day** | `100 − 15` — shared pool for campaign + non-reserve transactional |
| Campaign hard cap | **75/day** | Campaign-specific maximum within the 85 pool |
| Critical reserve | **15/day** | Last band of provider capacity; **campaign-forbidden**; accessible **only** to approved critical transactional categories (§2.2) |
| Routine planning allowance | **10/day** | Expected non-campaign traffic baseline for monitoring — **not** a hard drop threshold |

**UTC day:** continue `YYYY-MM-DD` from `Date.toISOString()` (same as `utcDayKey`). Document in ops runbooks; do not mix local TZ.

### 2.1 How the bands interact

```text
[0 ─────────── 75 campaign cap ───────────]
[0 ──────────────── 85 operational ceiling ────────────────]
[0 ────────────────────────── 100 provider absolute ──────────────────────────]
                                      [85 ── 100 = 15 critical reserve ──]
```

- Campaign may never reserve into the 15-email critical reserve.
- Campaign capacity auto-shrinks when routine/transactional usage rises:  
  `campaign_remaining = min(75 − C_used, 85 − T_used − C_used)`.
- **Routine traffic exceeding 10/day automatically reduces campaign capacity** via the formula above. Emit metrics/alerts when `T_used > 10`.
- **Routine traffic must not be silently dropped** merely because campaign reservations exist. Transactional reservation competes for the shared 85 (and critical categories for the final 15) independently of unused campaign Cap-75 headroom.
- Priority under contention for the last slots under 85: **transactional wins** over campaign (campaign checks fresh counters and yields).

### 2.2 Proposed EmailCategory → quota-class mapping (for approval)

Inspected production send paths (via `EmailCategory` at call sites). Two orthogonal axes:

1. **`EmailCategory`** — preference / unsubscribe behaviour in `canSendEmail` (unchanged by this plan).
2. **`QuotaClass`** — account ledger classification: `campaign` | `transactional_critical` | `transactional_normal`.

| Send path | Current `EmailCategory` | Proposed `QuotaClass` | Notes |
|---|---|---|---|
| `app/api/auth/forgot-password/route.ts` | `CRITICAL_TRANSACTIONAL` | **transactional_critical** | Only non-campaign production path found using CRITICAL today |
| Future: Cat3 kickoff (`cat3_confirm`) | `CRITICAL_TRANSACTIONAL` (planned) | **campaign** | Preference-critical; quota class is campaign |
| Future: Cat3 reminder (`cat3_reminder`) | `CRITICAL_TRANSACTIONAL` (planned) | **campaign** | Same |
| Future: Cat2 announcement | `IMPORTANT_TRANSACTIONAL` (planned) | **campaign** | Preference-important; quota class is campaign |
| `app/api/auth/register/route.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/nextAuth.ts` (auth mail) | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `app/api/applications/**` (create / status / withdraw / contact) | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendJobValidityConfirmation.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | Post-confirm notice |
| `lib/email/sendReferenceVerificationEmail.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendReferenceVerificationReminder.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendReferenceRequestFyi.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendReferenceReminderSent.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendReferenceEmailBounced.ts` | `IMPORTANT_TRANSACTIONAL` | transactional_normal | |
| `lib/email/sendJobPostedConfirmation.ts` | `SYSTEM` | transactional_normal | SYSTEM bypasses preferences; **not** proposed for reserve |
| `lib/email/sendJobFollowUp.ts` | `SYSTEM` | transactional_normal | |
| `lib/email/sendAdminPostedJobEmail.ts` | `SYSTEM` | transactional_normal | |
| `app/api/contact/route.ts` | `SYSTEM` | transactional_normal | |
| `lib/email.ts` → `sendTestEmail` | `SYSTEM` | transactional_normal | Restrict / avoid in prod campaigns window |
| `app/api/cron/job-alerts/route.ts` | `USER_NOTIFICATION` | transactional_normal | Includes heartbeat — recommend count toward quota |
| `lib/talentAlerts/processTalentAlertEvents.ts` | `USER_NOTIFICATION` | transactional_normal | |
| `lib/email/sendTalentMatchEmail.ts` | `USER_NOTIFICATION` | transactional_normal | |
| `lib/email/sendCertificateVerificationRejected.ts` | `USER_NOTIFICATION` | transactional_normal | |

**Reserve access rule (proposed for approval):** only `QuotaClass = transactional_critical` may reserve into the 15/day band (`85…100`). Campaign and `transactional_normal` stop at the 85 operational ceiling. Today that means **forgot-password** is the sole non-campaign critical candidate found in code; expanding the critical set requires explicit approval (do not assume SYSTEM or IMPORTANT are critical).

**Status:** classification above is **proposed from inspected call sites — pending stakeholder approval** before Q1 encodes it.

---

## 3. Proposed architecture — 75/day campaign allocation

### 3.1 Goals

- Atomic under concurrency: cannot reserve more than 75 campaign slots per UTC day.
- Idempotent: retries with same `dedupeKey` / `budgetHeld` do not double-consume.
- Safe release only **pre-submit** with claim ownership (existing semantics).
- Close the `$inc` → `budgetHeld` crash window.
- Block unfenced counter helpers from bypassing the 75 cap.
- **Dual reservation with account quota must be logically atomic** (§3.2 / §4.4) — campaign slot alone is insufficient.

### 3.2 Design

1. Set default `LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET` / `CAMPAIGN_DAILY_HARD_CAP` to **75**. Optional override only via explicit env (e.g. `CAMPAIGN_DAILY_EMAIL_BUDGET`) clamped to `≤ 75` in production; document that 75 is the hard operating max.
2. **Dual reservation is mandatory for campaign sends:** one stable `reservationId` links:
   - Account ledger reservation (`QuotaClass = campaign`) — authoritative for provider capacity (§4.7).
   - Campaign ledger / `CampaignEmailBudgetDay` reservation — authoritative for the 75/day campaign cap.
3. **Preferred: MongoDB multi-document transaction** that creates/updates **both** reservations together under the same `reservationId`, **if** the deployed Atlas configuration supports transactions (replica set / suitable tier). Verify before Q1/Q2 implementation; do not assume.
4. **Fallback if transactions cannot be relied upon:** durable **reservation-intent / state-machine** design (§4.4). **Do not rely solely on compensating `$inc` operations** for crash safety — compensating decrements may themselves crash and leave permanent drift.
5. Gate or remove unfenced `reserveCampaignDailyBudget` / `releaseCampaignDailyBudget` so they cannot increment without owned ledger + reservationId.
6. Reconciliation job (ops/cron, dry-run first): compare day counters vs held reservation records; alert on drift; never auto-send.

### 3.3 Acceptance criteria (campaign 75)

- [ ] Default and docs state 75.
- [ ] Concurrent workers cannot exceed 75 campaign reservations for a UTC day (unit + concurrency tests).
- [ ] Replay of same `dedupeKey` does not double-consume.
- [ ] Partial dual-reservation failure is recoverable without silent over-count (§4.4 failure matrix).
- [ ] Unfenced helpers cannot bypass.
- [ ] Account + campaign reservations always share the same `reservationId`.

---

## 4. Proposed architecture — account-wide Resend quota

### 4.1 Goals

- Shared guard for **all** outbound Resend traffic through the app’s send execution paths.
- Atomic across serverless instances (Mongo-backed, not in-memory).
- Campaign cannot consume the 15-email safety reserve.
- Routine/critical transactional mail is **not** silently dropped because the campaign filled its 75.
- Fail closed for **campaign** if quota DB unavailable; routine policy defined in open questions.
- Handle uncertain provider outcomes without double-spend or blind release+retry.
- Preferences/suppression run **before** quota reservation (§4.6).

### 4.2 New model (proposed)

**Authoritative account record:** `ResendAccountQuotaDay` (name TBD):

```text
utcDay: string            // YYYY-MM-DD UTC, unique
committedCount: number    // provider accept confirmed (or treated as consumed)
inflightCount: number     // reserved, not yet reconciled
byClass: {
  campaign: number
  transactional_critical: number
  transactional_normal: number
}
updatedAt, createdAt
```

Unique index: `{ utcDay: 1 }`.

**Authoritative campaign-cap record:** existing `CampaignEmailBudgetDay` (+ ledger `budgetHeld`) remains SoT for the 75/day campaign limit.

**Authoritative reservation record:** `ResendQuotaReservation` (name TBD) — durable intent/state machine:

```text
reservationId: string     // stable UUID / ObjectId; shared across account + campaign legs
utcDay: string
quotaClass: campaign | transactional_critical | transactional_normal
dedupeKey?: string        // campaign ledger dedupeKey or transactional event key
status: intent | account_reserved | both_reserved | submitted |
        committed | released | uncertain | reconcile_needed
claimOwnerId?: string     // worker / claim id ownership
accountLeg: { held: boolean, ... }
campaignLeg?: { held: boolean, ... }   // campaign class only
providerMessageId?: string
idempotencyKey?: string
createdAt, updatedAt, leaseExpiresAt?
```

Unique indexes: `{ reservationId: 1 }`; optional `{ dedupeKey: 1, utcDay: 1 }` for idempotent reuse.

TTL may apply only to terminal `released` rows or abandoned pre-submit `intent` after a long grace — **never** auto-delete `submitted` / `uncertain` / `committed`.

### 4.3 Formula and priority

Definitions for UTC day `D`:

- `P = 100` (provider absolute)
- `S = 15` (critical reserve — **campaign-forbidden**)
- `C_cap = 75` (campaign hard cap)
- `T_used` = transactional_critical + transactional_normal committed + inflight for day `D`
- `C_used` = campaign committed + inflight for day `D`

**Account headroom (non-reserve):**

```text
account_sendable = P - S                    // 85
remaining_total  = account_sendable - T_used - C_used
```

**Campaign capacity for the next campaign reservation:**

```text
campaign_remaining = min(
  C_cap - C_used,
  account_sendable - T_used - C_used
)
```

Examples:

| T_used | C_used | campaign_remaining |
|---|---|---|
| 10 | 0 | min(75, 75) = **75** |
| 18 | 0 | min(75, 67) = **67** (auto-shrink; routine > 10 alert) |
| 10 | 70 | min(5, 5) = **5** |
| 85 | 0 | min(75, 0) = **0** |

**Transactional capacity:**

```text
# normal — stops at operational ceiling
transactional_normal_remaining = account_sendable - T_used - C_used

# critical — may use reserve band up to P
transactional_critical_remaining = P - T_used - C_used
```

- Campaign **must not** reserve if `campaign_remaining < 1`.
- If `T_used > 10`, emit metrics/alerts; campaign already shrinks via the formula.
- Unused Cap-75 headroom does **not** block transactional reservation under the shared 85.

### 4.4 Dual reservation lifecycle (atomicity and recovery)

**Requirement:** account-wide quota reservation and campaign-specific reservation must be **logically atomic** for campaign sends. Prefer a MongoDB transaction that creates/updates both legs together when Atlas supports it. Otherwise use the durable reservation-intent state machine below. **Compensating `$inc` alone is not an acceptable crash-safety strategy.**

#### Authoritative records and identity

| Record | Authority |
|---|---|
| `ResendAccountQuotaDay` | Provider capacity (100 / 85 / reserve rules) |
| `CampaignEmailBudgetDay` + ledger `budgetHeld` | Campaign-specific 75/day limit |
| `ResendQuotaReservation` | Intent, ownership, both legs, provider outcome |
| Stable `reservationId` | Links account leg + campaign leg + (campaign) ledger row |

#### State transitions (happy path)

```text
intent
  → account_reserved          (transactional classes stop here before submit)
  → both_reserved             (campaign only: account + campaign legs held)
  → submitted                 (Resend call started / accepted locally as in-flight to provider)
  → committed                 (clear provider accept + DB commit succeeded)
```

Terminal alternatives: `released` (pre-submit abort), `uncertain` / `reconcile_needed` (see matrix).

#### Order of operations (all sends) — see also §4.6

```text
1. Validate recipient and email eligibility.
2. Apply preferences and suppression rules (canSendEmail / campaign suppression).
3. If no email will be sent → return without quota reservation.
4. Create reservation intent (reservationId); reserve quota
   (campaign: both ledgers under same reservationId).
5. Submit to Resend (SDK idempotencyKey when available).
6. Reconcile reservation based on provider outcome.
```

#### Failure / recovery matrix

| Failure mode | Required behaviour |
|---|---|
| **Before either reservation** | No quota consumed. Safe to retry with new or same idempotent intent. |
| **After one reservation (partial dual)** | Reservation stays non-terminal (`intent` / `account_reserved` with campaign leg missing, or vice versa). Owner (or reconciler) completes the missing leg **or** releases the held leg via owned state transition — **not** a blind compensating `$inc` from an unowned worker. Idempotent retry of the same `reservationId` resumes. |
| **After both reservations, before provider submission** | Both held; pre-submit release allowed only with claim/ownership proving `providerSubmittedAt` / status still pre-submit. Worker crash or lease expiry alone must **not** release. |
| **During provider submission** | Transition to `submitted` / `uncertain` before or at call boundary as designed; do **not** release. Retry only with same `idempotencyKey` / `reservationId`. |
| **Provider timeout or uncertain response** | Mark `uncertain` / `reconcile_needed`. Treat capacity as consumed until reconciliation proves otherwise. **No blind release and retry.** |
| **Provider acceptance OK, then DB update failure** | Capacity remains reserved/consumed (`submitted` or `uncertain`). Reconciler / webhook / idempotent DB write must reach `committed`. Do **not** release and resend. |

#### Crash recovery and reconciliation

- Claim ownership (`claimOwnerId` + lease) gates **pre-submit** release and continuation only.
- **Post-submission** reservations cannot be released because a worker crashes or a lease expires.
- Uncertain sends require reconciliation (provider dashboard / webhook `email.sent` / idempotent replay), not blind release.
- Reconciliation job: scan non-terminal reservations older than N minutes; repair partial dual legs; alert; never auto-send campaign mail.

**Fail-safe**

- Campaign: if quota collections unreachable → **do not send**.
- Transactional critical vs normal when quota DB is down: open question (§11); default recommendation fail-closed for normal, retryable error + alert for critical.

### 4.5 Integration choke point

**Primary:** `sendEmail` in `lib/email.ts` (and thus `sendEmailAsync` → internal route → `sendEmail`).

All production Resend traffic identified today flows through `sendEmail` (no direct `Resend` clients found outside `lib/email.ts`). Callers must remain routed through `sendEmail` with the §2.2 `QuotaClass` mapping.

Soft rate limiter remains insufficient; demote to metrics-only once account quota exists. Stop calling `recordEmailSent` before provider success once durable quota commits exist.

Campaign sender (when enabled) must:

1. Pass account reservation class `campaign`.
2. Hold campaign ledger budget (75) under the **same** `reservationId`.
3. Use Resend `idempotencyKey` = ledger `dedupeKey` (or reservationId — pick one and document in Q2).

### 4.6 Suppression and preference checks before quota reservation

**Required order** (campaign and transactional):

1. Validate recipient and email eligibility.
2. Apply preferences and suppression rules (`canSendEmail`, campaign recruiter health / suppression helpers).
3. If no email will be sent, return **without** quota reservation.
4. Reserve quota (dual reserve for campaign).
5. Submit to Resend.
6. Reconcile reservation based on provider outcome.

**Current behaviour to preserve semantically:** `sendEmail` already returns `{ success: true }` when suppressed (no Resend call). Under the new design, that path **must not** create a reservation or increment any day counter. A suppressed email returning `success: true` must **not** consume quota.

### 4.7 Sources of truth (summary)

| Concern | Authoritative store |
|---|---|
| Provider / account capacity | Account quota ledger (`ResendAccountQuotaDay` + reservation rows) |
| Campaign-specific 75/day limit | Campaign ledger (`CampaignEmailBudgetDay` + `budgetHeld`) |
| Link between both | Stable `reservationId` |
| Post-submit fate | Reservation status + provider/webhook reconciliation — **not** worker liveness or lease expiry |

---

## 5. Proposed architecture — DB-authoritative reminders

### 5.1 Goals

- Immediately before preparing each reminder: query Mongo for that recruiter’s outstanding Cat3 campaign jobs.
- Persist the snapshot used for tokens/links.
- One reminder per recruiter per reminder run (`dedupeKey` = `…:cat3_reminder:recruiterId`).
- Re-check suppression / email eligibility **before** quota reservation (§4.6).
- Concurrent claim-safe; empty set → no send / no reservation.

### 5.2 Authoritative Cat3 reminder eligibility — investigation required before Q3

**Status (2026-12-08 prepare-flow lock):** Production prepare uses the **pre-grace / no-`validThrough`** predicate implemented in `lib/jobs/cat3EligibleJobs.ts` (published + owned company + age ≥ 90d at campaign start + no `validThrough` + no `lastConfirmedAt` + not expired + closesAt ok). This matches `classifyLegacyValidityJob` Cat3 **before** grace assignment and does **not** invent `validThrough === LEGACY_VALIDITY_GRACE_END`.

**Still blocked for post-backfill outstanding jobs:** After Cat3 backfill writes `validThrough = LEGACY_VALIDITY_GRACE_END` without `lastConfirmedAt`, those jobs are intentionally **excluded** by the locked predicate (fail closed). Identifying “still outstanding after grace assignment” remains unresolved until a separate approval of a grace-aware predicate.

**Historical note — blocking investigation (do not invent a grace predicate):** Before treating post-backfill grace jobs as eligible, trace backfill classification and successful confirmation side effects to lock that exact Mongo predicate. Until that investigation is complete and approved, do not use `validThrough === LEGACY_VALIDITY_GRACE_END` as outstanding proof.

#### What the code already proves (facts for the investigation)

**Backfill classification** (`classifyLegacyValidityJob` in `lib/jobs/legacyValidityBackfill.ts`):

- Unpublished → `skip_unpublished` (no write).
- Cat3 (`cat3_grace_campaign`) only when: published, `validThrough` absent/null, `datePosted` valid, age at campaign start ≥ validity days, closesAt not past campaign start (when present/valid).
- Cat3 write sets **only** `validThrough` to `LEGACY_VALIDITY_GRACE_END` (`buildLegacyValidityWriteUpdate`). No durable `campaignCategory` / “was Cat3” flag is written on the job.

**Successful confirmation** (`buildConfirmationUpdate` / `confirmJobOwnedByRecruiter`):

- Sets `validThrough` = `calculateValidityEnd(confirmedAt)` (typically now + `JOB_VALIDITY_DAYS`, not grace end).
- Sets `lastConfirmedAt` = `confirmedAt`, `lastConfirmedBy` = recruiter.
- Sets `expiredAt: null`, `published: true`, `status: 'published'`.
- Optionally sets `lastEmailConfirmTokenId` when confirming via email token.
- Does **not** change `datePosted`.

**Republish** (`buildPublishStatePatch`):

- Unpublish preserves `validThrough` and confirmation history.
- Republish within validity does **not** silently renew `validThrough`.
- Expired republish requires confirmation (or fails on past closesAt) — can change confirmation-related fields via the confirm path, not via silent republish.

#### Why `validThrough` alone is not yet approved as proof of confirmation

- Confirmation **does** move `validThrough` off the grace end in the current confirm implementation — but relying on `validThrough === LEGACY_VALIDITY_GRACE_END` (or `validThrough` alone) as the outstanding-Cat3 predicate is **not authorized** until investigation proves it is reliable against: manual edits, partial backfill failures, clock skew, re-classification edge cases, and any non-email confirm paths.
- Prefer correlating confirmation side effects (`lastConfirmedAt`, token consume records, pre/post `validThrough`) rather than assuming a single field.

#### Investigation deliverables (must complete before Q3 coding)

Document and approve:

1. **Exact eligibility fields and conditions** for “outstanding Cat3 job for reminder” (Mongo filter + any app-side checks).
2. **How confirmation changes those fields** (field-level before/after).
3. **How republishing affects eligibility** (unpublished excluded; republish within grace / after confirm).
4. **How unpublished jobs are excluded** (`published === true` at query time — already required by product; confirm filter).
5. **How stale snapshots are refreshed immediately before submission** (re-query under claim after §4.6 gates, before mint/send; empty → abort without reservation or release pre-submit only).

If the exact predicate cannot be established from code + dry-run data inspection, **stop** — keep this marked blocking; do not invent one in Q3.

### 5.3 Replace `refreshReminderJobIds` behaviour (after predicate lock)

**New function (name TBD):** `refreshReminderJobsFromDatabase({ dedupeKey, claimId, now })`

Steps:

1. Load ledger under claim; require `wave === 'cat3_reminder'`.
2. Query jobs for `recruiterId` using the **approved** outstanding-Cat3 predicate (§5.2).
3. Intersect with suppression: `isRecruiterEmailSuppressedForCampaign` / health status (**before** quota).
4. Sort unique job IDs; if empty → fail ledger `NO_OUTSTANDING_JOBS`; do not reserve quota.
5. Persist snapshot on ledger, e.g. `jobIds`, `reminderSnapshotAt`, `reminderSnapshotHash`.
6. Return jobIds for token mint + render.
7. Immediately before mint/submit: re-query once more; if empty, abort and release only if still pre-submit under ownership.

**Remove** accepting arbitrary caller `outstandingJobIds` as source of truth (optional argument only for tests with explicit `allowInjectedJobIds` flag).

### 5.4 Race after snapshot, before send

| Event | Policy |
|---|---|
| Job confirmed after snapshot | Re-query immediately before mint/send; if empty, abort pre-submit (release only with ownership). If already submitted to Resend, do not release quota; token consume path remains authoritative for confirm. |
| Job unpublished | Same re-query; drop from set. |
| Claim lost | Stop; no send; no post-submit release. |

### 5.5 Schema

Prefer extending `CampaignEmailLedger` with snapshot fields (above). New collection only if snapshot history must be retained beyond the ledger row.

### 5.6 Acceptance criteria

- [ ] §5.2 investigation complete and predicate approved.
- [ ] Refresh performs a real DB query (mocked in unit tests; integration test against memory Mongo if harness exists).
- [ ] Confirmed/unpublished jobs never appear in persisted `jobIds` after refresh.
- [ ] Concurrent double-claim cannot send two reminders for same dedupeKey.
- [ ] Empty outstanding → no Resend call and no quota reservation.
- [ ] Suppress-before-reserve verified for reminder path.

---

## 6. Concurrency, idempotency, crash recovery

| Concern | Requirement |
|---|---|
| Dual quota | Account + campaign legs linked by `reservationId`; transaction **or** durable state machine — not compensating `$inc` alone |
| Campaign budget | Atomic cap 75; reuse held reservation; close orphan window |
| Account quota | Atomic inflight/commit; unique day row; campaign fail-closed |
| Ledger claim | Existing lease/reclaim; **do not** release budget/quota on lease expiry alone after submit |
| Reminder | DB refresh under claim after approved predicate; snapshot fields; suppress before reserve |
| Resend | SDK `idempotencyKey` for campaign; uncertain timeout → reconcile, never free+resend blindly |
| Webhooks | Existing durable claims; bounce → suppression before future campaign/reminder |
| Suppress | `success: true` without send → zero quota consumption |

---

## 7. Schema / index changes (planned)

| Change | Purpose |
|---|---|
| `ResendAccountQuotaDay` (+ unique `utcDay`) | Account-wide quota SoT |
| `ResendQuotaReservation` (+ unique `reservationId`) | Dual-leg intent / recovery |
| Ledger fields: `reservationId`, `reminderSnapshotAt`, `reminderSnapshotHash` | Link + reminder auditability |
| Ensure `CampaignEmailBudgetDay` unique index provisioned | Campaign 75 |
| Ops: verify indexes + **transaction support** in Atlas before enablement | Same class as webhook TTL |

---

## 8. Implementation phases (sequenced)

Live sender remains refused until phases 1–3 meet acceptance criteria and a **separate** sender audit + explicit approval.

### Phase Q0 — Plan lock (this document)

- Stakeholder sign-off on 75 / reserve / formula / audience A/B naming map.
- Approval of §2.2 QuotaClass mapping.
- Decision: Atlas transactions available? (drives §4.4 path).

### Phase Q1 — Account-wide Resend quota

**Depends on:** Q0  
**Work:** models + reserve/commit/release API with reservationId state machine (or transactions); wire `sendEmail` with suppress-before-reserve; metrics; fail-closed campaign helper.  
**Accept:** all inventory paths go through guard; concurrency tests; suppressed path consumes nothing; no campaign send without reservation.

### Phase Q2 — Campaign budget = 75 + dual-atomic reserve

**Depends on:** Q1 (campaign must check both)  
**Work:** constant 75; dual reservation with account quota; gate unfenced helpers; planner default 75.  
**Accept:** cannot exceed 75; idempotent reuse; failure matrix tests for partial dual reserve.

### Phase Q3 — DB-authoritative reminders

**Depends on:** Q2 **and** completed §5.2 predicate investigation  
**Work:** replace refresh with DB query; snapshot fields; double-check before mint; suppress before reserve.  
**Accept:** criteria in §5.6.

### Phase Q4 — Sender audit (read-only)

**Depends on:** Q1–Q3  
**Work:** independent audit of refused sender + quota/reminder integration points.  
**Accept:** audit verdict SAFE / SAFE WITH LIMITATIONS.

### Phase Q5 — Controlled enablement (out of scope until approved)

- Explicit approval; feature flag; dry-run; canary; monitoring.

---

## 9. Test plan

| Area | Tests |
|---|---|
| Campaign 75 | Concurrent reserve → max 75; reuse; partial dual-leg crash/recovery; unfenced helper blocked |
| Account quota | Formula examples; transactional priority; campaign blocked from reserve band; fail-closed campaign; uncertain send does not double-release |
| Suppress-before-reserve | Preference suppress → `success: true`, zero reservation / zero counter bump |
| Reminders | DB mock returns confirmed/unpublished exclusions; empty set; claim mismatch; snapshot persistence; no reserve when empty |
| `sendEmail` integration | Quota called only after canSend; Resend mock; preference suppress still works |
| Regression | Existing ledger/webhook/soft-bounce suites |

**No** production DB or live Resend in CI. Prefer mongodb-memory-server only if already available; otherwise mock atomicity carefully and label limitations.

---

## 10. Operational rollout & monitoring

1. Provision indexes in target clusters (quota day, reservation, budget day, ledger); confirm transaction eligibility if using Option Transaction.
2. Deploy Q1 behind metrics-only / shadow mode if needed, then enforce.
3. Alert when `T_used > 10`, when `campaign_remaining == 0`, when reservation drift / `reconcile_needed` accumulates, when provider errors spike.
4. Dashboard: committed + inflight by class per UTC day vs 100/85/75/15.
5. Campaign enablement only after Q4 audit + written approval.
6. Keep `JOB_EXPIRY_ENFORCE` unchanged unless separately approved.

---

## 11. Open questions & unresolved risks

1. **Transactional fail-open vs fail-closed** when quota DB is down (critical password reset vs normal alerts).
2. **Blocking — exact Cat3 still-outstanding Mongo predicate** (§5.2); required before Q3.
3. Whether to **rename** `audienceA`/`audienceB` in code to match business Group A/B (refactor risk vs ongoing confusion).
4. Should heartbeat/test emails in cron count toward transactional quota? (**Yes** recommended.)
5. **Mongo multi-doc transactions availability** on current Atlas configuration (drives §4.4 preferred vs fallback).
6. Whether uncertain Resend responses stay `inflight`/`uncertain` until webhook `email.sent` vs timeout reconciler policy details.
7. **Stakeholder approval of §2.2 QuotaClass mapping** — especially: only forgot-password as `transactional_critical` for reserve access; SYSTEM treated as normal.
8. Choose single Resend `idempotencyKey` value for campaign (`dedupeKey` vs `reservationId`) and document in Q2.

---

## 12. Files inspected (this planning pass)

### Campaign / ledger / validity

- `lib/email/campaignEmailLedger.ts` — `utcDayKey`, `incrementDailyBudgetCounter`, `reserveBudgetForLedgerMessage`, `releaseBudgetPreSubmitSafe`, `claimCampaignLedgerEntry`, `refreshReminderJobIds`, `prepareCampaignSendAttempt`, `markCampaignLedgerSubmitted`, unfenced reserve/release
- `models/CampaignEmailLedger.ts`, `models/CampaignEmailBudgetDay.ts`
- `lib/jobs/legacyValidityCampaign.ts` — budget constant 100, audiences, waves, categories
- `lib/jobs/legacyValidityBackfill.ts` — classification / grace end / write filter
- `lib/jobs/confirmJob.ts`, `lib/jobs/jobValidity.ts` — confirmation + publish side effects
- `lib/jobs/jobConfirmToken.ts` — token consume / confirm orchestration
- `lib/email/sendLegacyValidityCampaign.ts` — hard refuse
- `lib/email/renderLegacyValidityCampaign.ts`, templates under `lib/email/templates/jobValidity*`
- `scripts/previewLegacyValidityCampaign.ts`, `scripts/backfillLegacyJobValidity.ts`

### Send / quota / rate limit / categories

- `lib/email.ts` — `sendEmail`, `sendEmailAsync`, `canSendEmail`, suppress → `success: true`, soft rate limit hook
- `lib/emailRateLimit.ts` — soft in-memory limits
- Callers inventoried in §2.2 / §4.5

### Reminders / related

- `refreshReminderJobIds` (above)
- Reference reminder send helpers (transactional class; not campaign reminders)

### Webhooks / health (context)

- `lib/email/processResendWebhook.ts`, `lib/email/recruiterEmailHealth.ts`, related models
- `models/RecruiterEmailHealth.ts` — `isRecruiterEmailSuppressedForCampaign`

### Tests

- `__tests__/lib/campaignEmailLedger*.ts`, `campaignSendGuard.test.ts`, `legacyValidityCampaign.test.ts`, `sendEmailIdempotency.test.ts`, webhook/ownership suites

### Docs

- This file is the planning source of truth for Q1–Q3.

---

## 13. Explicit non-goals (until approved)

- Implementing code, changing constants in app code, staging/committing.
- Enabling live campaign send or `JOB_EXPIRY_ENFORCE`.
- Changing audience definitions, campaign email copy, deadline, token expiry, or validity policy.
- Production Mongo queries, index builds, or Resend calls as part of this planning task.
- Starting Q1 implementation or the sender audit from this documentation revision.
