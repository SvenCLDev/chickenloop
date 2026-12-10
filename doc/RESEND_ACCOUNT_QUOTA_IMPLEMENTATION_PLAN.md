# Resend Account Quota — Q1 Technical Design (Q1-A)

**Status:** Q1-A design only — **not implemented**  
**Updated:** 2026-12-08 (revision: cl_rid before provider_inflight CAS; providerCallStartedAt-only webhook proof)  
**Parent plan:** [LEGACY_VALIDITY_CAMPAIGN_ARCHITECTURE_PLAN.md](./LEGACY_VALIDITY_CAMPAIGN_ARCHITECTURE_PLAN.md)  
**Next phase:** Q1-B implementation — **requires explicit approval** after this document is reviewed.

This document prepares durable account-wide Resend quota enforcement. It does **not** authorize code changes, index builds, production DB access, live sends, or campaign enablement.

---

## 0. Approved decisions locked for this design

1. All email categories use durable account-wide quota protection.
2. Reservations must be atomic across concurrent Vercel instances.
3. Preference / suppression checks run **before** quota reservation.
4. Suppressed `{ success: true }` without Resend → **zero** quota.
5. Normal transactional mail must not silently fail **because unused campaign Cap-75 headroom exists** while shared operational capacity remains — see §5.3 for the exact (limited) priority guarantee.
6. Only approved critical transactional categories may use the 15/day reserve.
7. Initially, **forgot-password** is the only non-campaign critical candidate.
8. `SYSTEM` and `IMPORTANT_TRANSACTIONAL` remain normal priority unless separately approved.
9. Quota DB unavailable → **fail closed for all categories**. Critical paths return a **retryable error** and alert; they must **not** bypass quota.
10. Stable logical-email `dedupeKey` identifies a send across retries.
11. Separate stable `reservationId` links reservation and quota records.
12. Uncertain provider outcomes must **never** blind-release and resend.
13. `/api/email/test` should be **admin-only in production**.
14. `email.sent` webhook evidence may reconcile provider acceptance, with **idempotent** reservation updates.
15. Preference DB failure retains existing **fail-open**; quota DB failure remains **fail-closed**.
16. Add a **machine-readable quota error `code`** on the send result when compatibility analysis permits.
17. Password-reset `dedupeKey` is based on a **unique logical reset request ID / token JTI** — not `userId + UTC day` alone.

**Q1 scope:** account quota only. Campaign sender stays hard-refused. `QuotaClass = campaign` is reserved in the schema/API for Q2.

---

## 1. Verified current-state findings

### 1.1 Resend choke point

| Finding | Evidence |
|---|---|
| Sole Resend SDK usage | `lib/email.ts` → `getResendClient()` → `client.emails.send(payload, requestOptions)` |
| No other `new Resend` / `emails.send` call sites | Repo-wide search under `*.ts` / `*.tsx` |
| Sync path | Callers → `sendEmail` |
| Async path | Callers → `sendEmailAsync` → `POST /api/internal/send-email` → `sendEmail` |
| Test helper | `sendTestEmail` → `sendEmail` (`SYSTEM` / `test_email`) |
| Campaign sender | `sendLegacyValidityCampaignMessage` hard-refuses; must remain refused in Q1 |

**Conclusion:** Every production provider send path inspected flows through `sendEmail`. Q1 enforcement at `sendEmail` covers the inventory. Q2 must not introduce a bypass.

### 1.2 Preference / suppression

`canSendEmail` in `lib/email.ts`:

| Category | Behaviour |
|---|---|
| `CRITICAL_TRANSACTIONAL` | Always allow |
| `SYSTEM` | Always allow |
| `IMPORTANT_TRANSACTIONAL` | Requires `applicationUpdates` (when prefs exist) |
| `USER_NOTIFICATION` | Preference by `eventType` (`job_alert`, `talent_match`, `talent_alert*`, `marketing*`) |
| Prefs DB error | **Fail open** (allow send) — unchanged for preference semantics; quota remains fail-closed separately |

On suppress, `sendEmail` returns `{ success: true, messageId: undefined }` and does **not** call Resend. Soft rate limit (`lib/emailRateLimit.ts`) logs but does not block; `recordEmailSent` currently runs **before** Resend (even on later provider failure).

### 1.3 Success / failure / message IDs today

| Outcome | Shape |
|---|---|
| Suppressed | `{ success: true }` (no `messageId`) |
| Provider OK | `{ success: true, messageId: result.data?.id }` |
| Provider / config / validation error | `{ success: false, error: string }` |
| Thrown exception | Caught → `{ success: false, error }` |

Optional `idempotencyKey` on `SendEmailOptions` is passed as SDK second arg `{ idempotencyKey }` (not email headers). Retention ~24h (provider). Most callers do **not** pass it today.

### 1.4 Soft rate limiter (not account quota)

`lib/emailRateLimit.ts`: in-memory Maps, per-user, soft (`shouldAllow: true`). Unsuitable for multi-instance account quota.

### 1.5 Campaign budget (context only; Q2)

`CampaignEmailBudgetDay` + ledger `budgetHeld` — campaign-only, default limit **100**, crash window between `$inc` and ledger mark. Not account-wide. Patterns to reuse conceptually: `utcDayKey`, claim ownership, pre-submit release only, no release after campaign ledger `providerSubmittedAt` (campaign field — distinct from account-quota `providerCallStartedAt`).

### 1.6 Webhooks relevant to reconciliation

| Capability | Location |
|---|---|
| Durable event log + claim lease | `models/ResendWebhookEvent.ts`, `processResendWebhook.ts` |
| Effect dedup TTL 14d | `models/ResendWebhookEffectDedup.ts` |
| Event types include | `email.sent`, `email.delivered`, `email.bounced`, `email.failed`, `email.complained` |
| Indexed | `providerMessageId` (sparse) |

**Gap for Q1:** webhook processing updates campaign ledger / reference health; it does **not** yet update account quota reservations. **Decision:** Q1-B reconciles account quota on `email.sent` with **sequential** lookup: `providerMessageId` first, then `cl_rid` tag fallback (even when `email_id` is present but local message id was never saved) — see §3.4 W. Bounce/delivery still must not free account quota.

### 1.7 Transaction usage already in repo

| Path | Pattern |
|---|---|
| `consumeJobConfirmToken` | Prefer `startSession` + `withTransaction`; **fallback** lease path if session/txn fails |
| Admin company / repair routes | `withTransaction` / `startSession` |

This proves the codebase anticipates environments where multi-doc transactions may fail — not that Atlas always supports them for our cluster.

### 1.8 Ambiguous / noteworthy call sites

| Site | Note |
|---|---|
| `/api/email/test` | Auth-only today; counts toward quota. **Decision:** admin-only in production (Q1-B) |
| Cron heartbeat `job_alert_heartbeat` | Counts toward quota (approved). Marks `lastHeartbeatSent` on `{ success: true }` — suppressed path also returns success today (preference usually still allows heartbeat) |
| `sendEmailAsync` / internal route | Failures often logged with HTTP 200 to avoid retries — quota exhaustion must still surface as `success: false` on the inner `sendEmail` result; callers that ignore async failures remain best-effort |
| Preference fail-open vs quota fail-closed | **Decision:** prefs DB error stays fail-open; quota DB down stays fail-closed |

---

## 2. Transaction-support verification

### 2.1 Evidence gathered (no production connection)

| Evidence | Result |
|---|---|
| Connection config | `lib/db.ts` uses `MONGODB_URI`; Atlas-style opts when URI is not localhost (`retryWrites: true`, pool limits) |
| Env var **names** present locally | `MONGODB_URI`, `MONGODB_AUDIT_URI`, `MONGODB_DEV_ALLOWED_HOST` (values not disclosed) |
| Documented cluster host | `chickenloop-db.iskyisd.mongodb.net` (SESSION_MEMORY / setup docs) |
| Setup docs default tier | Guides mention creating **M0** free clusters — **not proof** of current production tier |
| URI scheme | Docs / examples use `mongodb+srv://` (Atlas) |
| App behaviour | Confirm-token flow already has **transaction + standalone fallback** |

### 2.2 Verdict

**Atlas multi-document transactions: UNVERIFIED for the deployed cluster.**

Likely (not proven): Atlas `mongodb+srv` clusters are replica-set backed and generally support multi-doc transactions (including M0), subject to Atlas limits. **Do not implement Q1-B assuming transactions until manually confirmed.**

### 2.3 Manual verification checklist (operator)

In MongoDB Atlas UI (no agent connection required for this design):

1. Cluster tier / type for `chickenloop-db` (and any prod alias).
2. Confirm deployment is a replica set (Atlas default) — not a deprecated standalone.
3. From a **non-production** shell against **dev** DB only (human-operated): trivial two-collection `withTransaction` smoke test; abort cleanly.
4. Record result in this doc’s §12 when done.

### 2.4 Design implication

Q1’s **primary** crash-safety mechanism is a **single-document atomic hold** on `ResendAccountQuotaDay`: counter `$inc` and a per-`reservationId` hold marker in **one** `findOneAndUpdate` (§3.4). That removes the unsafe “`$inc` then hope the reservation doc updates” window **without** requiring multi-doc transactions.

Multi-doc transactions (day doc + reservation doc) remain an **optional** tightening once Atlas support is verified — they can collapse “promote reservation to `account_reserved`” into the same txn as the hold, but they are **not** required for proving whether a `reservationId` consumed a slot (the day-doc marker is authoritative for that).

**Test harness note:** `jest.setup.js` uses `MongoMemoryServer.create()` (default standalone). Single-doc atomic hold tests work on standalone. Multi-doc txn tests need a replica-set memory server or an explicit skip label.

---

## 3. Proposed schema and indexes

### 3.1 `ResendAccountQuotaDay` (capacity, holds, **and durable settlements**)

```text
utcDay: string                         // YYYY-MM-DD UTC, unique
committedCount: number
inflightCount: number
byClass: {
  transactional_normal:   { committed: number, inflight: number }
  transactional_critical: { committed: number, inflight: number }
  campaign:               { committed: number, inflight: number }
}

# Active inflight ownership (≤ ~100 keys). Same op as $inc on hold.
inflightHoldings: {
  [reservationId: string]: {
    quotaClass: 'transactional_normal' | 'transactional_critical' | 'campaign'
    heldAt: Date
  }
}

# Durable settlement ledger for this UTC day. Survives after holdings are removed.
# Same op as counter move on commit / release. Idempotency authority for retries.
settledReservations: {
  [reservationId: string]: {
    outcome: 'committed' | 'released'
    quotaClass: ...
    settledAt: Date
    neverHeld?: boolean            // true when G1 fenced abandon without inflight
  }
}

createdAt, updatedAt
```

**Why holdings + settlements:** Holdings prove *current* inflight ownership. Settlements prove a reservationId **already** finished its counter transition, so a retry after crash cannot `$inc` again when the holding is gone.

**Field-name constraint:** `reservationId` must be Mongo-safe map keys (UUID without `.`; hyphens OK).

**Indexes**

- Unique: `{ utcDay: 1 }`

**Invariants**

- `committedCount + inflightCount === sum(byClass.*.committed + byClass.*.inflight)`
- `inflightCount === number of keys in inflightHoldings`
- A `reservationId` is in **at most one** of: `inflightHoldings` (active) or `settledReservations` (terminal for that day) — never both after a successful settle op
- A given `reservationId` is held/settled on **at most one** `utcDay` document (pinned on the reservation — §3.5)
- Never negative counters

### 3.2 `ResendQuotaReservation` (lifecycle / fencing)

```text
reservationId: string                  // UUID; immutable
dedupeKey: string                      // logical email identity
utcDay: string                         // REQUIRED before hold-claim; immutable once set (§3.5)
quotaClass: 'transactional_normal' | 'transactional_critical' | 'campaign'

status: ReservationStatus              // see §4

claimOwnerId: string | null            // worker owning current claim (hold / submit_prep / release / provider)
claimExpiresAt: Date | null            // lease for reclaim of *claimable* states only

# Timestamps — do NOT overload one field for prep vs provider call
holdClaimedAt: Date | null
submitPreparedAt: Date | null          // reversible prep claim time
providerCallStartedAt: Date | null     // IRREVERSIBLE + immutable: set ONLY by provider_inflight CAS; sole webhook settlement proof
providerAcceptedAt: Date | null        // clear Resend success time (optional)
providerMessageId: string | null

idempotencyKey: string                 // === dedupeKey (trimmed ≤256)

category: string
eventType: string
userId: string | null
recipientFingerprint: string | null

lastErrorCode: string | null
lastErrorMessage: string | null
reconcileNotes: string | null

createdAt, updatedAt
```

**Indexes**

| Index | Purpose |
|---|---|
| Unique `{ reservationId: 1 }` | Lookup / recovery |
| Unique `{ dedupeKey: 1 }` | One logical email identity |
| `{ utcDay: 1, status: 1 }` | Reconciler scans |
| `{ status: 1, updatedAt: 1 }` | Stale hold_pending / submit_prepared / release_pending / uncertain |
| Sparse `{ providerMessageId: 1 }` | Webhook join |
| Optional TTL | Only very old terminal **reservation rows** if product GC is approved — **never** TTL `settledReservations` on the day doc (§3.6); never TTL `provider_inflight`+ |

**Unique `dedupeKey` rule:** One document per logical send. Do not delete post-provider rows.

### 3.3 Constants (planning names)

```text
RESEND_PROVIDER_DAILY_LIMIT = 100
ACCOUNT_OPERATIONAL_CEILING = 85
ACCOUNT_CRITICAL_RESERVE = 15
CAMPAIGN_DAILY_HARD_CAP = 75
ROUTINE_PLANNING_ALLOWANCE = 10
HOLD_CLAIM_LEASE_MS = ...             // short lease for hold_pending
PREP_CLAIM_LEASE_MS = ...             // lease for submit_prepared / release_pending
```

### 3.4 Non-transaction crash-safe reserve, settle, and fence

**Rejected**

- `$inc` then separate reservation mark with blind compensating `$inc`.
- Settle without durable `settledReservations` marker.
- Reconciler rule `intent` + no holding + no settlement → `released` **without** a day-doc fence (TOCTOU: worker can still create a hold afterward).
- Setting a “submitted” timestamp when merely preparing to send.
- Check-then-act: read reservation status, then update day doc without a durable day-doc fence.

**Chosen**

1. Pinned `utcDay`.
2. Durable **hold claim** (`hold_pending`) before day hold.
3. **Never-held terminalisation** writes `settledReservations[id]=released` on the day doc **before** reservation `released` — so a late hold cannot succeed.
4. Atomic hold = `$inc` + `inflightHoldings` only when settlement absent.
5. Atomic settle = class-checked counter move + unset holding + settlement marker.
6. Split **submit_prepared** (reversible; includes payload + `cl_rid` validation) from **provider_inflight** (irreversible); release mutually exclusive with provider-call claim. Successful `provider_inflight` CAS is the sole irreversible boundary (`providerCallStartedAt`).

#### Authoritative answers

| Question | Authority |
|---|---|
| Pinned charge day | `reservation.utcDay` |
| Allowed to attempt day hold? | Status `hold_pending` under live claim **and** no `settledReservations[id]` |
| Currently inflight? | `inflightHoldings[id]` on pinned day |
| Already settled / never-held fenced? | `settledReservations[id]` |
| May call Resend? | Won `provider_inflight` CAS |
| May release quota? | Won `release_pending` from `account_reserved` or `submit_prepared` only |
| Irrevocably post-provider? | **`providerCallStartedAt != null` only** (set solely by successful `provider_inflight` CAS; status alone is never proof) |

---

#### A: Ensure row + pin day

Create/load by `dedupeKey`; pin `utcDay` once (§3.5). Ensure day document `D` exists (empty counters; upsert grants no capacity).

---

#### B: Hold-claim protocol (fixes intent/hold race)

**Decision on stale holds:** A holding created by a stale worker is **safely adoptable** by the current `hold_pending` owner / reconciler. Creation cannot be rejected atomically against reservation claim ownership without a multi-doc transaction (Atlas support still unverified). Instead: (1) day hold is fenced by **settlement absence** (G1 vs B2 mutual exclusion); (2) at most one holding per `reservationId`; (3) promotion/submit/release require reservation CAS with **current** `claimOwnerId`; (4) stale workers are fenced by claim ownership, not by preventing the physical `$inc` if they won the day race first.

**B1 — Claim hold (reservation CAS)**

```text
filter: { reservationId, status: 'intent' }
update: {
  $set: {
    status: 'hold_pending',
    claimOwnerId: NEW_OWNER,
    claimExpiresAt: now + HOLD_CLAIM_LEASE_MS,
    holdClaimedAt: now
  }
}
```

Loser: reload. Live `hold_pending` → only lease reclaim. `account_reserved`+ → resume. `released` / settlement → stop.

**B1b — Lease reclaim `hold_pending` (exact CAS)** — see §3.4 L.

**B2 — Day hold** (caller must believe it owns `hold_pending`; **day-doc fence** is settlement absence — not a status re-read)

```text
filter: {
  utcDay: D,   // pinned reservation.utcDay
  ['inflightHoldings.' + reservationId]: { $exists: false },
  ['settledReservations.' + reservationId]: { $exists: false },
  $expr: { $lt: [ { $add: ['$committedCount', '$inflightCount'] }, L ] }
}
update: {
  $inc: { inflightCount: 1, ['byClass.' + cls + '.inflight']: 1 },
  $set: {
    ['inflightHoldings.' + reservationId]: {
      quotaClass: cls,          // immutable for this holding
      heldAt: now,
      holdClaimOwnerId: claimOwnerId   // informational; adoption does not require match
    }
  }
}
```

**Outcomes**

| Result | Action |
|---|---|
| Doc returned | Holding created by this worker → B3 promote |
| null + holding exists on D | **Adopt** existing holding (§ B2-adopt); **no** `$inc` |
| null + settlement exists | Align to terminal; do not hold |
| null + at capacity, no holding | → `capacity_denied` (§ B2-exhaust); **not** bare return to `intent` |
| DB error | Fail closed |

**B2-adopt — Existing holding (stale or concurrent winner)**

```text
1. Read day D: holding = inflightHoldings[reservationId]
2. Verify: holding exists; day == reservation.utcDay
3. cls := holding.quotaClass (authoritative)
4. If reservation.quotaClass is set and != cls → reconcile_needed (do not promote/send)
5. Else current owner (live hold_pending claimOwnerId == self, or reconciler after reclaim)
   runs B3 promote — NO second $inc
6. Stale worker: after reload, claimOwnerId != self OR status != hold_pending
   → MUST NOT promote, MUST NOT submit_prepared, MUST NOT release_pending, MUST NOT B2 again
```

**G1 vs B2 mutual exclusion:** G1 requires holding absent + settlement absent; B2 requires settlement absent + creates holding. Exactly one can succeed. If B2 wins first, G1 fails → promote path. If G1 wins first, B2 fails → terminal released (neverHeld).

**B3 — Promote (`hold_pending` → `account_reserved`)**

```text
filter: {
  reservationId,
  status: 'hold_pending',
  claimOwnerId: CURRENT_OWNER
}
update: {
  $set: {
    status: 'account_reserved',
    claimOwnerId: CURRENT_OWNER,
    claimExpiresAt: now + PREP_CLAIM_LEASE_MS
  }
}
```

Requires holding already present (caller verified via adopt or successful B2). Loser (stale): stop.

**B3-intent-with-holding — Reconciler / recovery when status is still `intent` but holding exists**

(Stale path that somehow left `intent` after a hold, or crash before B1 completed after a prior attempt — should be rare; also covers “intent + holding” reconciler rule.)

```text
# Exact CAS — do NOT use bare intent→account_reserved without ownership fence
filter: {
  reservationId,
  status: 'intent'
  # optional: no settlement on day D (checked before CAS)
}
update: {
  $set: {
    status: 'hold_pending',
    claimOwnerId: RECONCILER_OR_WORKER,
    claimExpiresAt: now + HOLD_CLAIM_LEASE_MS,
    holdClaimedAt: now
  }
}
```

Then **B2-adopt** (holding already exists) → **B3** promote. Never `$inc` again.  
If settlement already `released`/`committed` → do not promote; align terminal.  
If G1 vs this race: G1 fails when holding exists → this promote path wins.

**Paused after B1 before B2:** lease reclaim (§ L) → new owner B2 or adopt; or G if still no holding and abandoning.

**Stale worker after takeover:** fenced by B3/submit/release CAS requiring `claimOwnerId`. Informational `holdClaimOwnerId` on the day doc may disagree with current reservation owner — **adoption ignores that mismatch** and trusts reservation claim + holding existence + pinned day + class.

---

#### B2-exhaust: Quota exhaustion (no ambiguous `intent` + late hold)

**Forbidden:** silently CAS `hold_pending` → `intent` after a failed B2 without fencing, which would allow another late B2 while looking “never claimed.”

**Chosen:** dedicated retryable state `capacity_denied`.

```text
# After B2 returns null, verify no holding and no settlement, then:
filter: {
  reservationId,
  status: 'hold_pending',
  claimOwnerId: CURRENT_OWNER
}
update: {
  $set: {
    status: 'capacity_denied',
    claimOwnerId: null,
    claimExpiresAt: null,
    lastErrorCode: 'QUOTA_EXHAUSTED'
  }
}
```

**Semantics**

- Before writing `capacity_denied`, re-read day D: if holding exists → **do not** enter `capacity_denied`; run B2-adopt + B3 instead.
- Settlement must **not** exist (if released/committed → align terminal).
- From `capacity_denied` with **no** holding: retry via CAS → `hold_pending` (below) or G1+G2 abandon.
- Stale B2 after `capacity_denied` can still create a holding — recovery is **§ B2-exhaust-holding-recover** (required), not an undefined path.

**Retry from `capacity_denied` → `hold_pending` (no holding):**

```text
filter: { reservationId, status: 'capacity_denied' }
update: {
  $set: {
    status: 'hold_pending',
    claimOwnerId: NEW_OWNER,
    claimExpiresAt: now + HOLD_CLAIM_LEASE_MS,
    holdClaimedAt: now
  }
}
```

Then B2 as normal (or adopt if holding appeared mid-flight).

##### B2-exhaust-holding-recover — `capacity_denied` + existing holding (exact)

**Detect:** `status == capacity_denied` AND `inflightHoldings[reservationId]` exists on pinned `utcDay` D.

**Do not** run G1 (holding present). **Do not** `$inc` again.

```text
1. Read day D:
   - If settledReservations[id] exists → skip to step 5 (terminal align).
   - Else require holding on D; cls := holding.quotaClass
   - If reservation.quotaClass set and != cls → reconcile_needed; stop

2. Acquire fresh hold claim (exact CAS):
   filter: { reservationId, status: 'capacity_denied' }
   update: {
     $set: {
       status: 'hold_pending',
       claimOwnerId: NEW_OWNER,
       claimExpiresAt: now + HOLD_CLAIM_LEASE_MS,
       holdClaimedAt: now,
       lastErrorCode: null
     }
   }
   If null: reload.
     - If already hold_pending/account_reserved under another live owner → stop (other worker owns).
     - If released/committed/uncertain/... → align; stop.
     - If still capacity_denied → retry CAS once / alert.

3. Adopt existing holding (B2-adopt): verify pinned day + class; **no** second $inc.

4. Promote with current claimOwnerId (B3):
   filter: { reservationId, status: 'hold_pending', claimOwnerId: NEW_OWNER }
   update: { $set: { status: 'account_reserved', claimOwnerId: NEW_OWNER, claimExpiresAt: ... } }
   Loser (stale): MUST NOT promote / submit_prepared / release_pending.

5. If settlement marker exists instead of (or after) holding:
   - outcome committed → CAS toward committed / provider_accepted as appropriate; no counter change
   - outcome released → CAS → released; no counter change
```

**Stale fencing:** Any worker whose `claimOwnerId` no longer matches cannot B3, submit, or release. G1 remains mutually exclusive with an existing holding (G1 filter requires holding absent).

---

#### G: Never-held terminalisation — unchanged order (G1 then G2)

**Unsafe (forbidden):** bare `intent` → `released`.

G1 day fence (`settledReservations` released, `neverHeld: true`, no counters) then G2 CAS status ∈ `{ intent, hold_pending, capacity_denied }` → `released` when no holding.  
If holding exists on `capacity_denied` → **B2-exhaust-holding-recover**, not G.  
If holding exists on `intent` → B3-intent-with-holding.

---

#### L: Lease-reclaim operations (exact CAS)

Common rules: `providerCallStartedAt` must be null (or field absent). New owner replaces `claimOwnerId` and refreshes `claimExpiresAt`. Previous owner is fenced because subsequent ops filter on `claimOwnerId: CURRENT_OWNER` (or equivalent) and/or status.

**L1 — Reclaim `hold_pending`**

```text
filter: {
  reservationId,
  status: 'hold_pending',
  claimExpiresAt: { $lte: now },
  $or: [
    { providerCallStartedAt: null },
    { providerCallStartedAt: { $exists: false } }
  ]
}
update: {
  $set: {
    claimOwnerId: NEW_OWNER,
    claimExpiresAt: now + HOLD_CLAIM_LEASE_MS,
    holdClaimedAt: now
  }
}
```

After success: if holding on D → B2-adopt + B3; else B2 or G (if abandoning). Previous owner’s B3/submit/release CAS fails `claimOwnerId` mismatch.

**L2 — Reclaim `submit_prepared`**

```text
filter: {
  reservationId,
  status: 'submit_prepared',
  claimExpiresAt: { $lte: now },
  providerCallStartedAt: null
}
update: {
  $set: {
    claimOwnerId: NEW_OWNER,
    claimExpiresAt: now + PREP_CLAIM_LEASE_MS,
    submitPreparedAt: now
  }
}
```

After success: new owner may CAS → `release_pending` **or**, after re-validating payload/`cl_rid`, → `provider_inflight`, never both (mutual exclusion via status). Previous owner cannot provider-call (filter requires `claimOwnerId`) and cannot release (lost status/owner).

**L3 — Reclaim `release_pending`**

```text
filter: {
  reservationId,
  status: 'release_pending',
  claimExpiresAt: { $lte: now },
  providerCallStartedAt: null
}
update: {
  $set: {
    claimOwnerId: NEW_OWNER,
    claimExpiresAt: now + PREP_CLAIM_LEASE_MS
  }
}
```

After success: retry settle F. If marker already `released` → status `released` only (no counter change). If holding present → F with class-checked filter. Settlement marker prevents double-decrement. Previous owner must not run F without winning claim (operational rule: F only after verifying `claimOwnerId` + `release_pending`).

**Not reclaimable for release:** `provider_inflight`, `provider_accepted`, `uncertain`, `committed`, `reconcile_needed` with `providerCallStartedAt != null`.

---

#### C–D: Submit preparation vs provider call vs release

**Reversible prep** vs **irreversible provider boundary**.

| From | To | Meaning |
|---|---|---|
| `account_reserved` | `submit_prepared` | Prep; may still release |
| `account_reserved` | `release_pending` | Release settle |
| `submit_prepared` | `release_pending` | Clear pre-provider abort |
| `submit_prepared` | `provider_inflight` | Only after validated payload/`cl_rid`; irreversible boundary |
| `release_pending` | `released` | After F / marker |
| `provider_inflight` | `uncertain` (default on crash/ambiguity) | Conservative |
| `provider_inflight` | `provider_accepted` | Only on **clear local** success result |
| `provider_inflight` | `release_*` | **FORBIDDEN** |

**Claim submit preparation / release / provider call**

Release CAS unchanged. Provider-call CAS is allowed **only after** final payload + reserved `cl_rid` validation while still `submit_prepared` (§6.1 / § W). The successful CAS below is the **irreversible provider boundary**. Do not rebuild or mutate tags after it.

```text
# provider call — only after validated payload; sets immutable providerCallStartedAt
filter: {
  reservationId,
  status: 'submit_prepared',
  claimOwnerId: CURRENT_OWNER,
  providerCallStartedAt: null
}
update: {
  $set: {
    status: 'provider_inflight',
    providerCallStartedAt: now,   // ONLY written here; immutable thereafter
    claimOwnerId: CURRENT_OWNER,
    claimExpiresAt: now + PREP_CLAIM_LEASE_MS  // diagnostic only; does not authorize release
  }
}
```

Loser must **not** invoke Resend. Winner calls Resend immediately with the already-validated payload.

##### Conservative `provider_inflight` recovery (required)

**Unsafe (forbidden):** automatically re-invoke Resend merely because status remains `provider_inflight` or local `providerMessageId` is missing. Absence of a locally persisted message ID does **not** prove Resend did not accept the request.

**Default after crash / ambiguous outcome once `provider_inflight` was claimed:**

```text
CAS provider_inflight → uncertain
  (set reconcileNotes; retain quota)
Then run commit settle E if holding still present (consume capacity),
or if marker already committed → align status only.
```

**Reconcile using evidence (preferred before any resend):**

1. If `providerMessageId` already on reservation → treat as accepted path → E + `committed` / `provider_accepted`.
2. Else match webhook `email.sent` via sequential `providerMessageId` then `cl_rid` fallback (§ W) → same.
3. Else remain `uncertain` with quota retained (commit settle E so inflight is not stuck forever).

**When a Resend retry may be safe (narrow):**

| Condition | Allowed? |
|---|---|
| Still `submit_prepared`, never `provider_inflight` | Yes — normal first call |
| `provider_inflight` / `uncertain` / missing local messageId | **No automatic resend** |
| Same `idempotencyKey`, within Resend ~24h retention, **and** reconciler has positive reason to believe provider never accepted (e.g. definitive provider error recorded *before* any accept ambiguity — product-defined allowlist) **and** explicit ops/reconciler approval path | Optional controlled retry only; still prefer webhook confirmation |
| After ~24h idempotency window | Do **not** assume provider dedupe still protects a blind resend; require human/ops policy; default remain consumed/`uncertain` |

Controlled retry, if ever approved, must reuse the **same** `idempotencyKey` / `dedupeKey` and must not release quota first.

##### W: Webhook correlation when `providerMessageId` was not persisted

**Problem:** After `provider_inflight`, the app may crash before storing Resend’s `email_id`. A later `email.sent` webhook still carries `data.email_id`, but the reservation has no `providerMessageId` yet — lookup by message id alone fails.

**Verified (public Resend docs + current app send path):**

| Identifier | On `emails.send` | On `email.sent` webhook `data` | Suitable as durable correlation? |
|---|---|---|---|
| HTTP `Idempotency-Key` (`idempotencyKey` SDK option) | Yes (~24h) | **Not documented / not assumed present** | **No** for webhook join unless separately verified in production payloads |
| Resend `email_id` | Returned in send response | Yes (`data.email_id`) | Yes **after** local persist; missing if crash before save |
| Email `tags` | Yes (`tags: [{ name, value }]`) | Yes (`data.tags` as string map per Resend docs) | **Yes** — primary fallback correlation |
| `svix-id` | n/a | Delivery header | Dedupes webhook deliveries; does not identify reservation |

**Durable correlation id (built and validated while still `submit_prepared`)**

1. `reservationId` already exists on `ResendQuotaReservation` (required before prep).
2. While status is still `submit_prepared` (**before** any `provider_inflight` CAS), build the final provider-bound payload:
   - Merge caller-supplied tags.
   - Remove/replace **all** caller-supplied `cl_rid` entries.
   - Attach exactly one internal `cl_rid` whose value equals the persisted `reservationId`.
   - Optionally also tag `cl_dkh` = hex SHA-256 of `dedupeKey` (do not send raw `dedupeKey`).
3. Validate that final payload (reserved-tag rules below). On failure: stay pre-provider; do **not** CAS to `provider_inflight`; do **not** set `providerCallStartedAt`; use pre-provider failure/release path.
4. Only after validation succeeds: CAS `submit_prepared` → `provider_inflight` (sets immutable `providerCallStartedAt`).
5. Winner calls Resend immediately with the **already-validated** payload — no tag mutation/rebuild between validation and `emails.send`.

**Reserved internal tag `cl_rid`**

| Rule | Requirement |
|---|---|
| Reserved | `cl_rid` is for internal quota correlation only |
| No override | Caller-supplied `tags` **cannot** override it; strip/replace any caller `cl_rid` while building the payload |
| Exactly one | Attach exactly one `cl_rid` entry |
| Value | Must equal the persisted `reservationId` |
| Mandatory | Every quota-guarded provider call must contain it |
| Gate | Missing / invalid `cl_rid` **must prevent** the `provider_inflight` CAS and Resend call while still `submit_prepared`. Prefer `QUOTA_RESERVE_FAILED` (or dedicated code) and allow `release_pending` |
| Ordering | Payload construction + `cl_rid` validation happen **before** the irreversible `provider_inflight` CAS (§6.1) |

**Attach to Resend:** force-set `cl_rid` = `reservationId` on the final `emailPayload.tags` during pre-provider validation. Do **not** rely on the HTTP Idempotency-Key appearing in webhooks.

**Webhook retrieve + validate (sequential fallback — required)**

```text
On email.sent (after existing svixId claim / fingerprint auth):
1. email_id := data.email_id (may be present even when local providerMessageId was never saved)
2. rid := data.tags.cl_rid   # normalize map/array tag shapes

3. Lookup (sequential — NOT else-if that skips cl_rid when email_id is present):
   a. byMsg := null
      If email_id present: byMsg := findOne({ providerMessageId: email_id })
   b. byRid := null
      If rid present: byRid := findOne({ reservationId: rid })
      # Run this even when email_id was present but byMsg is null
      # (crash before local providerMessageId persist).

4. Resolve reservation from lookups:
   a. If byMsg and byRid both non-null:
      - If byMsg.reservationId == byRid.reservationId (same doc): reservation := that doc
      - Else CONFLICT: quarantine webhook effect / mark reconcile_needed on involved rows;
        settle NEITHER reservation from this event; retain quota; stop
   b. Else if byMsg non-null: reservation := byMsg
   c. Else if byRid non-null: reservation := byRid
   d. Else: no reliable correlation → stop quota side effects;
      leave uncertain rows alone; retain quota; do NOT claim reconciled

5. Validate reservation before any settle (any failure → reconcile_needed / quarantine;
   do NOT automatic-settle):
   - If rid present: reservation.reservationId MUST equal rid
   - If reservation.providerMessageId already stored: it MUST equal email_id
     (when email_id present)
   - Provider-boundary proof (authoritative, **required**):
     providerCallStartedAt != null
     - Set only by successful submit_prepared → provider_inflight CAS
     - Immutable once set; never set during payload build, tag validation,
       submit_prepared, release, or pre-provider reconciliation
     - Status alone is NOT proof — especially reconcile_needed, which can arise
       pre-provider (e.g. class mismatch on adopt). reconcile_needed with
       providerCallStartedAt == null must NOT be auto-settled by webhook
     - If timestamp absent/inconsistent: quarantine / reconcile_needed; retain quota;
       do not infer provider submission from status
     - already committed with providerCallStartedAt set → idempotent no-op
   - Identifier mismatch of any kind → reconciliation, not settlement
   - Future: if timestamp cannot be relied upon, a separate immutable
     provider-boundary marker would be a new design decision — not introduced here

6. CAS set providerMessageId = email_id when email_id present and field is null
7. Run commit settle E if needed; CAS toward committed (idempotent if marker exists)
```

**Why sequential fallback matters:** Resend always includes `email_id` on `email.sent`. After a crash before local persist, step 3a returns null. An `else if rid` would never run if written as “if email_id … else if rid”. The algorithm above **always** attempts `cl_rid` lookup when `byMsg` is null.

**Duplicates, delayed, out-of-order**

- Webhook delivery dedupe: existing unique `svixId` + claim lifecycle on `ResendWebhookEvent`.
- Quota side effects: idempotent via `settledReservations` + reservation status CAS; repeat `email.sent` must not double-commit.
- Out-of-order: may attach `providerMessageId` via `cl_rid` match when still null **only if** `providerCallStartedAt != null`; bounce/delivery must **not** free quota.
- Delayed webhook after local commit: lookup by message id and/or `cl_rid` → no-op success (still requires boundary proof for any settle).
- Conflicting message-id vs `cl_rid` resolutions → quarantine; settle neither.

**If reliable correlation is impossible** (neither lookup succeeds, or conflict):

- Affected reservation(s) remain `uncertain` / `reconcile_needed`.
- Quota stays retained.
- **Do not** claim automatic webhook reconciliation is guaranteed.
- No blind resend.

---

#### E: Atomic commit settlement — read-and-CAS procedure

```text
1. Read day D holding for reservationId.
   - Absent → if settledReservations[id].outcome == committed: align status only.
     Else if settlement released: reconcile_needed.
     Else: reconcile_needed (do not invent counters).
2. cls := holding.quotaClass  // immutable; do not trust caller-supplied class alone
3. Build update paths from cls.
4. findOneAndUpdate with filter including:
     holding exists,
     holding.quotaClass == cls,
     settledReservations[id] absent,
     inflightCount >= 1,
     byClass[cls].inflight >= 1
   and update: move inflight→committed for cls, unset holding, set settledReservations committed.
5. If null: re-read.
   - marker committed → status only
   - holding absent / class changed / $gte failed → reconcile_needed; NO silent counter writes
6. CAS reservation → committed / keep uncertain until evidence, as appropriate
```

**Local positive-counter guards** (`$gte: 1` on paths being decremented) prevent negatives from a single bad settle. They are **not** full aggregate verification.

**Reconciler aggregate checks (alert / reconcile_needed, do not auto-rewrite blindly):**

- `inflightCount === count(keys of inflightHoldings)`
- `committedCount + inflightCount === sum over classes (committed + inflight)`
- Per-class: `byClass[c].inflight === count(holdings with quotaClass c)` (within tolerance of in-flight settles)
- Any mismatch → alert; manual/ops repair playbook — **no** silent compensating `$inc` in the hot path

---

#### F: Atomic pre-submit release settlement

Same read-and-CAS pattern as E, but `$inc` only decrements inflight (no committed++), marker `outcome: released`, `neverHeld: false`. Only after `release_pending` with current `claimOwnerId`.

---

#### Crash matrix (boundaries)

| Crash / race | Recovery |
|---|---|
| Before hold claim | Retry B1 |
| `hold_pending` before day hold | Reclaim / B2 / G |
| Stale B2 after lease takeover | At most one holding; new owner adopts; stale cannot promote/submit/release |
| `intent` + existing holding | B3-intent-with-holding → adopt → B3 |
| G1 vs B2 | Settlement vs holding mutual exclusion |
| Capacity fail | `capacity_denied` (not bare `intent`) |
| `capacity_denied` + existing holding | B2-exhaust-holding-recover; no `$inc`; no G1 |
| Prep vs release | One CAS wins |
| Provider-call vs release | Release needs `providerCallStartedAt: null` |
| After `provider_inflight` before Resend | Default → `uncertain` + retain quota + E; **no auto-resend** |
| After possible accept before local persist | Sequential webhook lookup: messageId then `cl_rid` fallback (§ W); **no auto-resend** |
| `email_id` present, local messageId miss, `cl_rid` hit | Fallback lookup succeeds; validate then settle |
| MessageId and `cl_rid` resolve different reservations | Quarantine; settle neither; retain quota |
| Missing/invalid `cl_rid` | Fail while `submit_prepared`; no `provider_inflight` CAS; pre-provider release |
| Caller-supplied `cl_rid` | Stripped/overridden before validation; never reaches Resend |
| Webhook match but `providerCallStartedAt == null` | No auto-settle; quarantine/reconcile; retain quota |
| After settle before status | Marker drives status |
| Class/counter inconsistency | `reconcile_needed` |

#### Guarantees

- Late hold after never-held terminal blocked by G1 settlement.
- Stale hold creators cannot promote/submit/release after claim takeover; holdings are adoptable without second `$inc`.
- `capacity_denied` + holding has an explicit recover path (B2-exhaust-holding-recover).
- Prep reversible (payload/`cl_rid` validated before CAS); provider claim irreversible; crash after provider claim defaults to `uncertain`, not blind resend.
- `cl_rid` is validated before `provider_inflight` CAS; webhook settle requires immutable `providerCallStartedAt`; sequential messageId then `cl_rid` fallback; reserved tag cannot be overridden; idempotency key is not assumed in webhooks.
- Exhaustion uses `capacity_denied`, not ambiguous `intent`.
- Settlement uses holding class + local `$gte` guards; aggregate drift is reconciler-detected.

### 3.5 Pin `utcDay` before first hold claim (immutable)

```text
1. Create/load reservation (status intent if new).
2. CAS-assign utcDay once:
   findOneAndUpdate(
     { reservationId, $or: [{ utcDay: null }, { utcDay: { $exists: false } }] },
     { $set: { utcDay: utcDayKey(now) } },
     { new: true }
   )
   Losers reload existing utcDay.
3. All hold / G1 / settle / retry / reconcile ops use reservation.utcDay only
   (including after UTC midnight).
```

**Two-day hold prevention:** holds and G1 only on pinned day; settlement on that day blocks other attempts; alert if id appears on a second day doc (should be impossible).

### 3.6 Settlement marker retention

**Decision: retain `settledReservations` for the lifetime of the day document.**

| Policy | Rule |
|---|---|
| Default | **No cleanup.** Markers stay as long as `ResendAccountQuotaDay` exists (≤100 keys/day — acceptable). |
| Why | Markers fence late holds (G1/B2) and provide settle/webhook/reconcile idempotency. |
| Terminal reservation status alone | **Insufficient** to delete a marker — delayed workers/webhooks may still attempt hold/settle. |
| Cleanup | **Not part of Q1.** A future design would need a hard retry horizon plus a durable reservation-level ops fence that rejects all later hold/settle — until approved, do not delete markers. |

Removing a marker without a stronger fence would make “no holding + no settlement” ambiguous and could allow a second hold.

## 4. Reservation state machine

### 4.1 States

| Status | Meaning | Day capacity | Lease reclaim / release |
|---|---|---|---|
| `intent` | Pinned; not hold-claimed | If holding exists → adopt/promote path | G only via G1 fence; or B3-intent-with-holding |
| `hold_pending` | Hold claimed | Inflight iff holding | L1 reclaim; G if no holding; adopt+B3 if holding |
| `capacity_denied` | Hold attempted; expected no holding | None, **unless** stale B2 created a holding → B2-exhaust-holding-recover | Retry → `hold_pending`; G if no holding; **recover** if holding (§ B2-exhaust-holding-recover) |
| `account_reserved` | Holding owned for send/release | Inflight | → prep or release |
| `submit_prepared` | Reversible prep (incl. payload/`cl_rid` validation) | Inflight | L2 reclaim; → release **or** provider_inflight after validated payload |
| `release_pending` | Release claimed | Inflight until F | L3 reclaim; retry F (marker-safe) |
| `provider_inflight` | Provider call claimed | Until commit settle | **No release**; crash → **uncertain** (not auto-resend) |
| `provider_accepted` | Clear local success | Until E | **No** |
| `committed` | Marker committed | Committed | **No** |
| `released` | Marker released | None | n/a |
| `uncertain` | Ambiguous provider; quota retained | Consumed via E | **No** auto-resend |
| `reconcile_needed` | Repair (may be pre- or post-provider) | Per markers | **No** release if `providerCallStartedAt != null`. Webhook settle requires the timestamp, not this status alone |

### 4.2 Happy paths

```text
intent → hold_pending → (B2 or adopt) → account_reserved
  → submit_prepared → (build+validate cl_rid) → provider_inflight → provider_accepted → (E) → committed

# Crash after provider_inflight
provider_inflight → uncertain → (E retain) → webhook via providerMessageId and/or cl_rid
  (requires providerCallStartedAt != null) → committed

# Pre-provider abort
account_reserved|submit_prepared → release_pending → (F) → released

# Exhaustion
hold_pending → capacity_denied → (later) hold_pending …  OR  G → released
# Stale hold after capacity_denied
capacity_denied (+ holding) → hold_pending → account_reserved  # B2-exhaust-holding-recover

# Never-held
intent|hold_pending|capacity_denied (no holding) → G1 → released
```

### 4.3 Transitions (allowed)

```text
intent → hold_pending
intent → hold_pending → …          # B3-intent-with-holding when holding exists
intent → released                   # ONLY after G1

hold_pending → account_reserved
hold_pending → capacity_denied      # B2 exhausted, no holding
hold_pending → released             # ONLY after G1 (no holding)

capacity_denied → hold_pending      # retry OR holding-recover claim
capacity_denied → account_reserved  # via adopt+B3 after recover claim
capacity_denied → released          # ONLY after G1 (no holding)

account_reserved → submit_prepared | release_pending

submit_prepared → provider_inflight | release_pending   # provider_inflight only after validated cl_rid/payload

release_pending → released

provider_inflight → provider_accepted   # clear local success only
provider_inflight → uncertain           # default crash/ambiguity
provider_inflight → reconcile_needed
provider_inflight → release_*           # FORBIDDEN
uncertain → committed                   # evidence
uncertain → reconcile_needed
uncertain → released                    # FORBIDDEN by default
uncertain → provider_inflight           # FORBIDDEN as auto-resend
```

**Ownership:** All mutating claims filter on status + `claimOwnerId` where applicable. `providerCallStartedAt != null` blocks release.

### 4.4 Idempotency key

- `idempotencyKey === dedupeKey`.
- Retries of one logical send reuse the same key.
- After `provider_inflight`, do not mint a new key or auto-resend; see §3.4 C–D conservative recovery.
- After Resend ~24h window, do not assume provider dedupe still makes blind resend safe.

## 5. Exact quota formulas

Let for UTC day `D`:

```text
P  = 100
S  = 15
Oc = 85                    // operational ceiling
Cc = 75                    // campaign hard cap (Q2)

T_n = byClass.transactional_normal.committed + inflight
T_c = byClass.transactional_critical.committed + inflight
C   = byClass.campaign.committed + inflight

total = T_n + T_c + C      // == committedCount + inflightCount
```

### 5.1 Atomic reservation predicates

Hold on pinned day `D` only after `hold_pending` claim (§3.4 B2): `$inc` + `inflightHoldings` iff holding **and** settlement absent and `total < L`.

| Class | Capacity filter `L` / extra |
|---|---|
| `transactional_normal` | `total < 85` |
| `transactional_critical` | `total < 100` |
| `campaign` (Q2) | `total < 85` **and** `C < 75` |

See §3.4 B2 for exact filter/update. Never-held abandon uses §3.4 G1 (settlement only, no `$inc`).

### 5.2 Commit / release (settlement)

Exact procedure: §3.4 E / F read-and-CAS.

- Read holding → use immutable `quotaClass` for update paths and filter.
- Require holding + class match + local `$gte: 1` guards.
- Marker in same update; retries are marker-idempotent.
- Class mismatch / guard failure → `reconcile_needed`; no silent counter writes.
- Aggregate invariant checks are reconciler-side (§3.4 E), distinct from local `$gte` guards.
- Release only from `release_pending` after claim; never after `provider_inflight`.

### 5.3 Priority and campaign interaction — exact guarantee (and limits)

**Preserved bands**

| Band | Value | Role |
|---|---|---|
| Provider absolute | 100/day | Hard ceiling |
| Operational ceiling | 85/day | Shared by normal transactional + campaign |
| Critical reserve | 15/day | `transactional_critical` only (initially forgot-password) |
| Campaign hard cap | 75/day | Campaign class only (Q2); cannot use reserve |
| Routine planning allowance | 10/day | Monitoring / pacing baseline — **not** an absolute reserved floor |

**What is guaranteed**

1. While operational capacity remains (`total < 85`), a **new** `transactional_normal` reservation competes for that remaining capacity and is **not** blocked merely because unused Cap-75 campaign headroom exists (`75 - C` still positive).
2. Campaign reservations **must yield** to routine when both contend for **still-available** operational slots: campaign uses `total < 85` and `C < 75`; it never enters the 15 critical reserve.
3. Critical (forgot-password) may use remaining capacity up to 100.
4. If `T_n + T_c > 10`, alert; forward campaign remaining shrinks as `min(75 - C, 85 - total)`.

**What is not guaranteed (explicit limitation)**

- This design **does not** claw back or preempt **already consumed** campaign inflight/committed slots for later routine traffic.
- If campaign batches reserve early and fill most of the 85 pool, routine volume **above** the ~10/day planning baseline can be denied with `QUOTA_EXHAUSTED` until the next UTC day (or until pre-submit campaign releases — post-submit campaign slots stay consumed).
- Therefore: **do not claim** that normal transactional email has absolute priority over campaign capacity that has **already been reserved or sent**.
- The 10/day figure protects expected routine load **only when** campaign pacing leaves headroom; it is a **planning baseline**, not a hard guarantee for higher routine demand.

**If stronger routine protection is required (product decision)**

- Prefer **pacing campaign batches** (spread Cap-75 across the day / leave explicit operational headroom) rather than exhausting campaign allocation early.
- Do **not** invent automatic eviction of committed/submitted campaign quota in Q1/Q2 without a separate approved design.

### 5.4 Classification → quota class

| QuotaClass | Who |
|---|---|
| `transactional_critical` | **Only** `category=CRITICAL_TRANSACTIONAL` **and** `eventType=password_reset` (forgot-password) until further approval |
| `transactional_normal` | All other non-campaign sends, including `SYSTEM`, `IMPORTANT_TRANSACTIONAL`, `USER_NOTIFICATION`, and any other `CRITICAL_TRANSACTIONAL` eventTypes if introduced without approval (should not exist; alert if seen) |
| `campaign` | Future campaign waves only |

**Mapping function (Q1-B):** `resolveQuotaClass({ category, eventType })` — centralised; campaign sender must call through `sendEmail` with explicit class or eventTypes reserved for campaign.

---

## 6. Integration sequence for `sendEmail`

Preserve public return shape and extend when compatible:

```text
{ success: boolean; messageId?: string; error?: string; code?: QuotaErrorCode }
```

Compatibility: existing callers that only read `success` / `error` / `messageId` keep working. Add optional `code` (§6.4).

### 6.1 Exact order

```text
1. Validate recipient / content eligibility.
2. canSendEmail; if suppressed → success, no reservation/hold/settlement.
3. Resolve quotaClass + dedupeKey.
4. connectDB; ensure reservation; pin utcDay.
5. Hold-claim → B2 or adopt → account_reserved.
   Exhaustion → capacity_denied + QUOTA_EXHAUSTED (no bare intent).
6. CAS → submit_prepared (or lose to release).
7. While still submit_prepared (REVERSIBLE / pre-provider):
   a. Build final email payload (html/text/subject/from/…).
   b. Merge caller-supplied tags.
   c. Remove/replace all caller-supplied cl_rid entries.
   d. Attach exactly one internal cl_rid = persisted reservationId.
   e. Validate final provider-bound tags/payload (§ W):
      exactly one cl_rid; name exact; value non-empty == reservationId.
   f. If validation fails → do NOT CAS provider_inflight; do NOT set
      providerCallStartedAt; do NOT call Resend; use pre-provider
      failure path (release_pending → F) as appropriate.
8. Clear other pre-provider failures → release_pending → F → released.
9. Only after payload+cl_rid validation succeeds:
   CAS submit_prepared → provider_inflight (sets immutable providerCallStartedAt).
   Loser must not call Resend.
10. Winner calls Resend immediately with the already-validated payload
    and idempotencyKey = dedupeKey. Do not mutate/rebuild tags after the CAS.
11. Clear success → persist providerMessageId → provider_accepted → E → committed.
12. Timeout / crash / ambiguity after provider_inflight →
      CAS → uncertain; E retain quota; reconcile later via sequential webhook
      lookup requiring providerCallStartedAt != null (§ W); do NOT auto-resend;
      return QUOTA_UNCERTAIN / send failure. If correlation impossible or
      identifiers conflict → remain uncertain / quarantine; retain quota.
13. Soft rate limit: metrics-only.
```

**Boundary rule:** The successful `provider_inflight` CAS is the irreversible provider boundary. All deterministic payload construction and `cl_rid` validation happen **before** it. Failures after that CAS are never treated as ordinary pre-provider release cases.

### 6.2 Compatibility risks

| Caller expectation | Risk | Mitigation |
|---|---|---|
| Suppress → `success: true` | Must remain | No reserve / no hold on suppress |
| Quota / DB down → historically might still attempt Resend | **Breaking** by design (fail closed) | `code: QUOTA_DB_UNAVAILABLE`; critical retryable; alert |
| `success: false` on provider error | Unchanged | |
| Optional new `code` field | Low — additive | Only set on quota-related failures |
| Async fire-and-forget ignores failure | Exhaustion silent to end user | Existing limitation; log + metrics; forgot-password is sync and checks `result.success` |
| Missing `dedupeKey` | Double-consume on naive retry | §6.3 |

### 6.3 `dedupeKey` derivation

| Priority | Rule |
|---|---|
| 1 | Caller-supplied `idempotencyKey` / new optional `dedupeKey` on `SendEmailOptions` |
| 2 | Campaign (Q2): ledger `dedupeKey` |
| 3 | Q1 default for unspecified: `tx:${category}:${eventType}:${userId|anon}:${stableRecipientKey}:${randomUUID}` — **unique per call** (safe capacity; **not** safe against unintentional double-click retries) |

#### Password reset (recommended)

- Mint a unique logical reset request id (prefer JWT **`jti`** on the reset token, or an equivalent request UUID created once per forgot-password attempt).
- `dedupeKey` / `idempotencyKey` = `password_reset:${jti}` (or `password_reset:${requestId}`).
- **Retries** of the same reset request (same token/jti) reuse that key.
- A **new** legitimate reset request mints a **new** jti/request id → **new** key, even on the same UTC day for the same user.
- **Do not** use `userId + UTC day` as the sole key.

### 6.4 Retryable errors (quota unavailable / exhausted)

**Decision:** add machine-readable `code` on the send result when compatibility permits (additive optional field):

```text
type QuotaErrorCode =
  | 'QUOTA_DB_UNAVAILABLE'
  | 'QUOTA_EXHAUSTED'
  | 'QUOTA_RESERVE_FAILED'
  | 'QUOTA_UNCERTAIN'
```

- `QUOTA_DB_UNAVAILABLE` — fail closed; alert; forgot-password maps to 500 “try again later”
- `QUOTA_EXHAUSTED` — class/ceiling hit
- `QUOTA_RESERVE_FAILED` — transient CAS / unexpected reserve failure
- `QUOTA_UNCERTAIN` — provider ambiguous after `provider_inflight`; quota retained; **no auto-resend**; reconcile via evidence

Keep a human `error` string for logs/UI. Do **not** bypass quota for critical.

### 6.5 Q2 guard

Campaign enablement must call `sendEmail` (or a thin wrapper that only adds template/idempotency then calls `sendEmail`) with `quotaClass=campaign`. No direct Resend client.

---

## 7. Complete email classification (verified call sites)

### 7.1 `transactional_critical`

| Path | Category | eventType |
|---|---|---|
| `app/api/auth/forgot-password/route.ts` | `CRITICAL_TRANSACTIONAL` | `password_reset` |

### 7.2 `transactional_normal`

| Path | Category | eventType (as coded) |
|---|---|---|
| `app/api/auth/register/route.ts` | IMPORTANT | (registration mail) |
| `lib/nextAuth.ts` | IMPORTANT | `user_welcome` |
| `app/api/applications/route.ts` | IMPORTANT | (apply / notify variants) |
| `app/api/applications/[id]/route.ts` | IMPORTANT | status updates |
| `app/api/applications/[id]/withdraw/route.ts` | IMPORTANT | withdraw |
| `app/api/applications/[id]/contact/route.ts` | IMPORTANT | contact |
| `lib/email/sendJobValidityConfirmation.ts` | IMPORTANT | post-confirm notice |
| `lib/email/sendReferenceVerificationEmail.ts` | IMPORTANT | reference request |
| `lib/email/sendReferenceVerificationReminder.ts` | IMPORTANT | reference reminder |
| `lib/email/sendReferenceRequestFyi.ts` | IMPORTANT | FYI |
| `lib/email/sendReferenceReminderSent.ts` | IMPORTANT | seeker notice |
| `lib/email/sendReferenceEmailBounced.ts` | IMPORTANT | bounce notice |
| `lib/email/sendJobPostedConfirmation.ts` | SYSTEM | job posted |
| `lib/email/sendJobFollowUp.ts` | SYSTEM | follow-up |
| `lib/email/sendAdminPostedJobEmail.ts` | SYSTEM | admin posted |
| `app/api/contact/route.ts` | SYSTEM | contact form |
| `lib/email.ts` `sendTestEmail` / `app/api/email/test` | SYSTEM | `test_email` |
| `app/api/cron/job-alerts/route.ts` | USER_NOTIFICATION | `job_alert`, `job_alert_heartbeat` |
| `lib/talentAlerts/processTalentAlertEvents.ts` | USER_NOTIFICATION | talent alert events |
| `lib/email/sendTalentMatchEmail.ts` | USER_NOTIFICATION | `talent_match` |
| `lib/email/sendCertificateVerificationRejected.ts` | USER_NOTIFICATION | certificate rejected |

### 7.3 `campaign` (future only)

| Wave | Preference category (planned) | QuotaClass |
|---|---|---|
| `cat3_confirm` / `cat3_reminder` | CRITICAL_TRANSACTIONAL | **campaign** |
| `announcement` | IMPORTANT_TRANSACTIONAL | **campaign** |

### 7.4 Production restriction

- **Decision:** `/api/email/test` is **admin-only in production**; still counts toward quota when used.

---

## 8. Failure and recovery matrix

| # | Scenario | Behaviour |
|---|---|---|
| 1 | Before hold claim | Retry B1 |
| 2 | `hold_pending` before B2 | L1 reclaim / B2 / G |
| 3 | G vs worker hold | G1 ⨯ B2 mutual exclusion |
| 4 | Stale worker creates holding after takeover | Adopt; stale cannot promote/submit/release |
| 5 | New owner finds existing holding | B2-adopt + B3; no `$inc` |
| 6 | `intent` + existing holding | B3-intent-with-holding → adopt → B3 |
| 7 | Quota exhaustion | `capacity_denied` when no holding |
| 7b | `capacity_denied` + holding (stale B2) | B2-exhaust-holding-recover; stale cannot promote/submit/release |
| 8 | L1/L2/L3 reclaim | Exact CAS §3.4 L; previous owner fenced |
| 9 | Prep vs release | One winner |
| 10 | Provider-call vs release | Release blocked if `providerCallStartedAt` set |
| 11 | Crash after `provider_inflight` before Resend | → `uncertain` + retain; **no auto-resend** |
| 12 | Crash after possible accept before local persist | Sequential lookup: `providerMessageId` then `cl_rid` (§ W) |
| 12b | `email_id` present but messageId lookup empty; `cl_rid` present | Fallback to reservationId; validate; settle if OK |
| 12c | Both identifiers present, same reservation | Validate equality; settle once |
| 12d | Both identifiers conflict | Quarantine; settle neither |
| 12e | Webhook without reliable correlation | Remain uncertain; retain quota; no guaranteed auto-reconcile |
| 12f | Missing/invalid `cl_rid` during prep | Stay `submit_prepared`; no provider CAS; pre-provider release |
| 12g | Webhook with match but `providerCallStartedAt == null` | No auto-settle; quarantine/reconcile; retain quota |
| 12h | `cl_rid` validated only after provider CAS (forbidden ordering) | Must not occur — §6.1 requires validation first |
| 13 | Uncertain with evidence later | → committed via E/marker |
| 14 | Settle class/counter inconsistency | `reconcile_needed` |
| 15 | Duplicate/delayed/out-of-order webhook | svixId dedupe + settle/status idempotency |
| 16 | Lease expiry post-provider | Never releases |

**Reconciler**

- Never bare `intent` → `released` without G1.
- `intent`/`hold_pending`/`capacity_denied` + no holding → G1 then G2 (abandon) **or** wait/retry capacity.
- `intent` + holding → B3-intent-with-holding → adopt → B3 (exact CAS in §3.4).
- **`capacity_denied` + holding → B2-exhaust-holding-recover** (exact CAS in §3.4); never G1 while holding exists.
- Expired `hold_pending` → L1 then adopt or B2 or G.
- Expired `submit_prepared` → L2 then release **xor** provider claim (not both).
- Expired `release_pending` → L3 then F (marker-safe).
- `provider_inflight` aged → CAS → `uncertain`; E retain; **do not** call Resend.
- `uncertain` / webhook: sequential `providerMessageId` then `cl_rid` (§ W); **require `providerCallStartedAt != null` before settle**; `reconcile_needed` alone is not proof; conflict → quarantine; no correlation → remain consumed/uncertain.
- Class/aggregate drift → `reconcile_needed` / alert; no silent `$inc`.
- `providerCallStartedAt != null` → never release.

## 9. Implementation phases (Q1-B+)

| Phase | Work | Gate |
|---|---|---|
| **Q1-A** | This design | Your review |
| **Q1-B1** | Models + indexes (dev); `resolveQuotaClass`; reserve/commit/release/reconcile API module (e.g. `lib/email/resendAccountQuota.ts`) | Design approval |
| **Q1-B2** | Wire `sendEmail` order (§6); metrics/alerts; fail-closed | Unit + memory-mongo tests |
| **Q1-B3** | Reconciler dry-run + webhook hook (`providerMessageId` + `cl_rid` tag correlation § W) | Staging verification |
| **Q1-B4** | Explicit dedupeKeys on critical sync paths; prod test-route policy | Approval |
| **Q2** | Dual campaign+account reserve; campaign 75 | Separate plan / approval |
| **Q3+** | Reminders / sender audit | Parent architecture plan |

Live campaign sender and `JOB_EXPIRY_ENFORCE` remain untouched.

---

## 10. Test plan and acceptance criteria

### 10.1 Harness

| Kind | Tool | Proves |
|---|---|---|
| **Real atomicity** | Jest + `mongodb-memory-server` (real Mongo ops) | Hold/G1, adoption, lease reclaim, capacity_denied, conservative provider_inflight, class settle |
| **Transaction-specific** | Memory RS or skip | Optional |
| **Mocked** | Mock quota inside `sendEmail` only | Suppress-before-reserve |
| **Forbidden** | Production Atlas | — |

### 10.2 Cases

- [ ] Concurrent capacity caps; holdings key count vs `inflightCount`.
- [ ] G1 vs B2 mutual exclusion; no orphan hold after released.
- [ ] **Stale hold worker after lease takeover creates holding:** adopted; stale cannot promote/submit/release.
- [ ] **Adoption of existing holding** by new owner without second `$inc`.
- [ ] **Promotion of `intent` with existing holding** via B3-intent-with-holding CAS.
- [ ] **Lease reclaim** of `hold_pending`, `submit_prepared`, `release_pending` (L1–L3); previous owner fenced.
- [ ] Reclaimed `submit_prepared` can release **or** provider-call, not both.
- [ ] Reclaimed `release_pending` retries F; marker prevents double-decrement.
- [ ] **Quota exhaustion → `capacity_denied`** when no holding.
- [ ] **`capacity_denied` + stale holding:** B2-exhaust-holding-recover (claim → adopt → promote); no second `$inc`; stale cannot promote/submit/release.
- [ ] Prep vs release; provider-call vs release.
- [ ] **Crash after provider_inflight before Resend:** → uncertain; no auto-resend; quota retained.
- [ ] **Crash after possible provider accept before local persist:** → uncertain; no auto-resend; sequential messageId then `cl_rid` reconcile.
- [ ] **`email_id` present, `providerMessageId` lookup misses, `cl_rid` fallback succeeds** (real Mongo).
- [ ] **Both identifiers resolve to the same reservation** → single settle.
- [ ] **Both identifiers conflict** → quarantine; neither reservation settled.
- [ ] **`cl_rid` built/validated while `submit_prepared` before `provider_inflight` CAS.**
- [ ] **Missing/invalid `cl_rid`** → no provider CAS / no Resend; pre-provider release path.
- [ ] **Caller-supplied `cl_rid` cannot override** internal reservationId.
- [ ] **Webhook settle requires `providerCallStartedAt != null`**; `reconcile_needed` alone does not settle.
- [ ] **No tag mutation** between successful validation and Resend after winning provider CAS.
- [ ] **Duplicate/delayed webhook** remains idempotent (svixId + settle markers).
- [ ] **No reliable webhook correlation:** remains uncertain; quota retained; no false “reconciled”.
- [ ] **No automatic resend** from `provider_inflight` / `uncertain` recovery.
- [ ] Settle/reconcile with **class mismatch** and **zero/inconsistent inflight**; aggregate drift detection.
- [ ] Duplicate settle; midnight pinned day; suppress; fail-closed; regressions.

### 10.3 Acceptance (Q1-B done)

1. Quota guard on all `sendEmail` paths; campaign still refused.
2. Conservative provider_inflight recovery: default uncertain, no auto-resend, quota retained.
3. Hold adoption + claim fencing; exact intent-with-holding and **capacity_denied+holding** recover CAS.
4. L1–L3 reclaim CAS documented and tested; `capacity_denied` for exhaustion.
5. Settlement read-and-CAS with class + local guards; reconciler aggregate checks.
6. `cl_rid` validated before irreversible `provider_inflight` CAS; webhook join uses sequential messageId then `cl_rid` and requires `providerCallStartedAt != null`; conflicts settle neither; idempotency key not assumed in webhooks.
7. Real Mongo concurrency tests cover §10.2 atomicity cases.

## 11. Rollout and monitoring

1. Provision collections/indexes on **dev** Atlas DB first.
2. Deploy Q1-B behind metrics: log would-be denials in shadow mode **only if** approved; default design is enforce-on-deploy for correctness — confirm in §12.
3. Alerts: `QUOTA_DB_UNAVAILABLE`, `total > 10`, `total >= 80`, critical reserve usage, `uncertain`/`reconcile_needed` backlog, counter drift.
4. Dashboard: committed + inflight by class vs 100/85/75/15.
5. Enforce `/api/email/test` **admin-only** in production.
6. No campaign enablement as part of Q1. If stronger routine protection is needed at campaign time, **pace batches** (§5.3) rather than early Cap-75 exhaustion.

---

## 12. Open questions requiring approval

### 12.1 Recorded decisions (proposed — confirm to lock for Q1-B)

| Topic | Decision |
|---|---|
| Hold-claim + G1 fence | `hold_pending` before day hold; G1 settlement before never-held `released` (§3.4 B/G) |
| Stale hold | Adoptable; promote/submit/release require current `claimOwnerId` (§3.4 B2-adopt) |
| Exhaustion | `capacity_denied` — not bare return to `intent` (§3.4 B2-exhaust) |
| Lease reclaim | Exact L1–L3 CAS for hold_pending / submit_prepared / release_pending (§3.4 L) |
| Durable settlement | Read holding class → filter+update; local `$gte` guards; aggregate checks in reconciler (§3.4 E) |
| Prep vs provider | Payload+`cl_rid` validated before CAS; `provider_inflight` irreversible (§3.4 C–D / §6.1) |
| Provider crash | Default `uncertain` + retain quota; **no auto-resend** |
| Webhook correlation | Reserved `cl_rid`; sequential messageId then `cl_rid`; settle only if `providerCallStartedAt != null` (§ W) |
| `capacity_denied`+holding | B2-exhaust-holding-recover (§3.4) |
| Release fence | Only from `account_reserved`\|`submit_prepared`; ⨯ provider claim |
| Pinned `utcDay` | Before hold-claim; immutable (§3.5) |
| Settlement retention | Lifetime of day document; no Q1 cleanup (§3.6) |
| Password-reset key | `password_reset:${jti\|requestId}` — not userId+UTC day alone |
| `/api/email/test` | Admin-only in production |
| `email.sent` webhook | May idempotently reconcile provider acceptance |
| Prefs DB vs quota DB | Prefs fail-open (existing); quota fail-closed |
| Send result | Additive optional `code` for quota errors |
| Transactional priority | Remaining operational capacity only; no clawback; 10/day planning baseline |

### 12.2 Still open

1. **Shadow vs enforce-on-deploy** for first production cut of Q1-B.
2. **Manual Atlas confirmation:** tier + multi-doc transactions on `chickenloop-db` (optional txn tightening only).
3. **Optional txn optimization** after Atlas verification — implement in Q1-B1 or defer (hold design remains mandatory either way).
4. **Campaign pacing policy** for Q2 (how much operational headroom to leave for routine above ~10/day).
5. Exact JWT `jti` issuance change in forgot-password (implementation detail under the recommended key shape).

---

## 13. Explicit non-goals (Q1-A / until Q1-B approval)

- Application / test code changes
- Env / feature-flag changes
- Production Mongo reads/writes/indexes
- Sending email; campaign tokens; cron/backfill
- Campaign budget 75 implementation; reminder DB predicate
- Enabling campaign sender or `JOB_EXPIRY_ENFORCE`
- Git stage / commit / push

---

## 14. Files inspected (Q1-A)

- `lib/email.ts`, `lib/emailRateLimit.ts`, `lib/db.ts`
- `lib/email/campaignEmailLedger.ts`, `models/CampaignEmailBudgetDay.ts`, `models/CampaignEmailLedger.ts`
- `lib/email/processResendWebhook.ts`, `models/ResendWebhookEvent.ts`, `models/ResendWebhookEffectDedup.ts`
- `lib/email/sendLegacyValidityCampaign.ts`
- Callers: `app/api/internal/send-email/route.ts`, `app/api/auth/forgot-password/route.ts`, `app/api/auth/register/route.ts`, `app/api/contact/route.ts`, `app/api/email/test/route.ts`, `app/api/cron/job-alerts/route.ts`, `app/api/applications/**`, `lib/nextAuth.ts`, `lib/talentAlerts/processTalentAlertEvents.ts`, `lib/email/send*.ts` helpers
- `lib/jobs/jobConfirmToken.ts` (transaction fallback pattern)
- `__tests__/lib/sendEmailIdempotency.test.ts`, `__tests__/lib/email.test.ts`
- `jest.setup.js`, `package.json` (mongodb-memory-server)
- `doc/LEGACY_VALIDITY_CAMPAIGN_ARCHITECTURE_PLAN.md`, `doc/DOCS_INDEX.md`, `doc/MONGODB_SETUP.md`, `doc/DEPLOYMENT.md`, `SESSION_MEMORY.md`, `.env.example`
- Env **names** only from local env files (secret values not recorded here)
