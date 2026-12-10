# Poster Email Resolver — Implementation Report

**Date (UTC):** 2026-12-10 (implementation; report dated 2026-12-09 per request series)  
**Mode:** Code + isolated Jest only  
**Closes launch blocker from:** L5 audience audit + `CAMPAIGN_POSTER_EMAIL_AND_CAS_FOLLOWUP_AUDIT_2026-12-09.md`

**No production DB, shared-dev DB, Resend, email sends, canary execution, tokens, ledger reservations, campaign enablement, deployment, or Git mutations.**

---

## 1. Previous recipient-resolution behaviour

`executePreparedCampaignLedgerSend` / `runCampaignSendBatch` accepted caller `recruiterEmail` and passed it to:

- `isEmailSuppressedForCampaignSend(input.recruiterEmail)` (F4)
- `sendEmail({ to: input.recruiterEmail, userId: input.userId ?? input.recruiterId })`

There was **no** User lookup at the shared sender boundary. Cat3 job content was poster-scoped via `recruiterId`, but the provider `to:` address was whatever the caller supplied. The canary script accepted `CANARY_RECIPIENTS=id:email`, allowing an arbitrary email to be paired with a poster id.

---

## 2. Canonical User email field and validation

| Item | Value |
|------|--------|
| Model | `models/User.ts` |
| Field | **`email`** (required, unique, lowercase, trim) |
| Normalization | `normalizeRecruiterEmail` / `normalizeCampaignPosterEmail` → trim + lowercase |
| Validity | Same simple shape as the email stack: `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` |

---

## 3. New authoritative resolution path

**Helper:** `lib/email/resolveCampaignPosterEmail.ts` → `resolveCampaignPosterEmail({ recruiterId, suppliedEmail?, userId? })`

1. Validate `recruiterId` as ObjectId.  
2. If `userId` is provided and ≠ `recruiterId` → fail closed (`POSTER_USERID_MISMATCH`).  
3. `User.findById(recruiterId).select('email')` only — **no** Company / owner / `companyId` paths.  
4. Require present + valid email; normalize.  
5. If optional `suppliedEmail` present → must match normalized User email; **never** used as send target.  
6. On success return `{ ok: true, recruiterId, email }`.

**Sender wiring:** `lib/email/sendLegacyValidityCampaign.ts` → `executePreparedCampaignLedgerSend`

After auth + pilot-cap gates, **before** F4 health, F3 prefs, ledger claim/budget, Cat3 digest mint, account quota, or Resend:

- Resolve poster email.  
- On failure: return without prepare/send (no ledger mutation for these pre-claim failures).  
- On success: use `resolvedRecruiterEmail` for health + `sendEmail({ to })`.  
- `sendEmail` `userId` is always `input.recruiterId` (poster).  
- F3 prefs evaluate `applicationUpdates` for `input.recruiterId` only.

`PreparedCampaignSendInput.recruiterEmail` is now **optional** (legacy mismatch check only).

---

## 4. Campaign entry points covered

| Entry point | Coverage |
|-------------|----------|
| Cat2 announcement via `executePreparedCampaignLedgerSend` / batch | Shared resolver |
| Cat3 confirm via same | Shared resolver |
| Cat3 reminder via same | Shared resolver |
| `sendLegacyValidityCampaignMessage` | Still hard-refused (unchanged) |
| Canary script | Poster ID only; send path re-resolves |
| Direct Resend / non-campaign `sendEmail` | Out of scope (unchanged) |

No caller can bypass the shared resolver while using `executePreparedCampaignLedgerSend`. Audience eligibility (Option A) was **not** changed.

---

## 5. Canary changes

- `CANARY_RECIPIENTS` = `id[,id]` only (`scripts/lib/canaryPreparedCampaignRecipients.ts`).  
- `id:email` and bare emails are **rejected**.  
- Live/dry-run resolve via `resolveCampaignPosterEmail`; canary does **not** pass `recruiterEmail` into the sender.  
- Email addresses are not logged.  
- Existing campaign safety gates unchanged; script was **not** executed in this task.

---

## 6. Failure and retry semantics

| Condition | Code | Outcome status | Retryable? |
|-----------|------|----------------|------------|
| Invalid/missing recruiterId | `POSTER_ID_INVALID` | `skipped_terminal` | No |
| userId ≠ recruiterId | `POSTER_USERID_MISMATCH` | `skipped_terminal` | No |
| User not found | `POSTER_USER_NOT_FOUND` | `skipped_terminal` | No |
| Missing email | `POSTER_EMAIL_MISSING` | `skipped_terminal` | No |
| Invalid email | `POSTER_EMAIL_INVALID` | `skipped_terminal` | No |
| Supplied email mismatch | `POSTER_EMAIL_MISMATCH` | `skipped_terminal` | No |
| DB / lookup throw | `POSTER_EMAIL_LOOKUP_FAILED` | `failed` | **Yes** |
| Owner has email, poster does not | (missing/invalid) | Do not send; no owner fallback | No |

Logging uses recruiterId + safe error message only (no email / User dump).

---

## 7. Ordering relative to ledger / budget / quota / suppression / provider

```
assertCampaignSendAuthorized (F2 gates)
  → resolveEffectiveCampaignDailyLimit (pilot)
  → resolveCampaignPosterEmail          ← NEW (fail closed here)
  → isEmailSuppressedForCampaignSend(resolved)  (F4)
  → evaluateCat3CampaignApplicationUpdates(recruiterId)  (F3, Cat3 only)
  → terminal ledger skip
  → prepareCampaignSendAttempt (claim + campaign budget)
  → guardCampaignProviderSubmission
  → Cat3 digest prepare + submission fence (Cat3)
  → sendEmail (account quota + provider)
  → mark submitted / failed / uncertain (F1 accounting)
```

Failed resolution does **not**: call Resend, create provider message IDs / submitted timestamps, consume campaign budget, reserve account quota, mint digest tokens, or leave a misleading `submitted` ledger state. Claim ownership / submission-fence / F1–F4 semantics preserved for the post-claim path.

---

## 8. Tests executed

### Focused (this change)

```text
npx jest __tests__/lib/resolveCampaignPosterEmail.test.ts \
  __tests__/scripts/canaryPreparedCampaignSend.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/campaignSendControls.test.ts \
  __tests__/lib/legacyValidityCampaignPreferences.test.ts \
  --runInBand
```

**Result:** 5 suites, **73** tests — **all passed**.

### Broader campaign-related

```text
npx jest …resolve… canary… sendCampaignLedger… campaignSendControls…
  legacyValidityCampaignPreferences… cat3EligibleJobs… prepareCat3…
  legacyCampaignLaunchControls… campaignSendGuard… campaignEmergencyStop…
  --runInBand
```

**Result:** 10 suites, **116** tests — **all passed**.

Also ran `campaignEmailLedger.budget.test.ts`: **1 pre-existing failure** unrelated to this change (`markSubmitted` filter expects `status: 'claimed'` only; implementation already allows `$in: ['claimed','submit_fenced']`). **Not modified** per task rules.

### Logging hardening follow-up (2026-12-10)

```text
npx jest __tests__/lib/resolveCampaignPosterEmail.test.ts \
  __tests__/scripts/canaryPreparedCampaignSend.test.ts \
  --runInBand
```

**Result:** 2 suites, **18** tests — **all passed**.

---

## 9. Files changed

| File | Change |
|------|--------|
| `lib/email/resolveCampaignPosterEmail.ts` | **New** helper; catch logs fixed category + recruiterId only |
| `lib/email/sendLegacyValidityCampaign.ts` | Wire resolver; optional `recruiterEmail`; poster `userId` |
| `scripts/canaryPreparedCampaignSend.ts` | ID-only recipients; resolve via helper |
| `scripts/lib/canaryPreparedCampaignRecipients.ts` | **New** parse helper; rejection errors do not echo input |
| `__tests__/lib/resolveCampaignPosterEmail.test.ts` | **New** (+ sensitive log assertion) |
| `__tests__/scripts/canaryPreparedCampaignSend.test.ts` | **New** (+ no-email-in-error assertion) |
| `__tests__/lib/sendCampaignLedger.quota.test.ts` | Mock resolver + fail-closed / multi-wave tests |
| `__tests__/lib/campaignSendControls.test.ts` | Mock resolver |
| `docs/POSTER_EMAIL_RESOLVER_IMPLEMENTATION_REPORT_2026-12-09.md` | This report |

---

## 10. Remaining limitations / launch blockers

| Item | Status |
|------|--------|
| Verified poster email at shared sender | **Closed** by this change |
| Cat2 missing send-time Mongo job re-query | Still open (planning ≠ prepare) |
| Draft-status exclusions (41 Cat3 jobs) | Unchanged / intentional |
| Campaign enable / Cat3 approval / stop latch | Still required for live send |
| Canary / campaign execution | Not run here — still gated |

---

## 11. Explicit safety confirmation

- No production or shared-development MongoDB access.  
- No `MONGODB_AUDIT_URI` / production-write URI use.  
- No Resend / email / canary / token mint / ledger claim / quota reservation.  
- No env/feature-flag enablement of campaigns.  
- No deploy.  
- No Git staging, commit, push, or branch changes.  
- Unrelated working-tree changes preserved.

---

## 12. Logging hardening correction

Architecture, sender ordering, eligibility, and fail-closed codes were **unchanged**.

| Area | Correction |
|------|------------|
| Canary parser | Rejection of `id:email`, bare emails, and invalid IDs uses **fixed** error strings; supplied input is never interpolated (may contain an email). |
| Resolver catch | Logs only `[CampaignPosterEmail] POSTER_EMAIL_LOOKUP_FAILED for recruiterId:` + poster id. No `error.message`, raw error, connection strings, emails, or User data. Result remains retryable `POSTER_EMAIL_LOOKUP_FAILED`. |

**Stop.** Await approval before canary, campaign prepare, or commit.
