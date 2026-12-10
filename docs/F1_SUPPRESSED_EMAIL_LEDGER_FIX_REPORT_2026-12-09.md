# F1 — Suppressed Email Results and Campaign Ledger Accounting

**Date:** 2026-12-09  
**Scope:** Fix false `submitted` ledger finalisation when `sendEmail` suppresses on recipient preferences.  
**Status:** Implementation + isolated unit tests complete. No campaign launch, DB, Resend, or Git operations performed.

---

## 1. Root cause

`lib/email.ts` `sendEmail()` returned `{ success: true }` when `canSendEmail()` suppressed delivery (e.g. `applicationUpdates === false`). No Resend call occurred and no `messageId` was set.

`lib/email/sendLegacyValidityCampaign.ts` treated `sendResult.success === true` as proof of provider acceptance and called `markCampaignLedgerSubmitted()`. The campaign ledger could therefore record `submitted` for emails Resend never received.

---

## 2. Files changed

| File | Change |
|------|--------|
| `lib/email.ts` | Added `SendEmailOutcome`, `SendEmailResult.outcome` / `code`, `isProviderAcceptedSendResult()`. Preference suppress returns `success: true` (legacy) **plus** `outcome: 'suppressed'`, `code: 'EMAIL_SUPPRESSED'`. Other return paths tagged with `submitted` / `failed` / `uncertain`. |
| `lib/email/sendLegacyValidityCampaign.ts` | Before submit finalisation: handle suppress via `markCampaignLedgerFailed({ status: 'suppressed', releaseBudgetIfPreSubmit: true })`. Submit only when `isProviderAcceptedSendResult(sendResult)`. |
| `__tests__/lib/sendEmailOutcome.test.ts` | **New** — helper semantics for suppress vs submit vs uncertain/failed vs legacy. |
| `__tests__/lib/sendEmail.quota.test.ts` | Preference suppress + missing-pref default; assert `outcome`; mock `EmailPreferences` / `User`; retain ordinary transactional expectations. |
| `__tests__/lib/sendCampaignLedger.quota.test.ts` | Mock `isProviderAcceptedSendResult`; F1 cases for preference suppress, accepted submit, definite failure, success-without-messageId. |
| `docs/F1_SUPPRESSED_EMAIL_LEDGER_FIX_REPORT_2026-12-09.md` | This report. |

No unrelated working-tree files were edited for F1. No Git staging/commit/push.

---

## 3. New / adjusted result semantics

### `SendEmailResult` (additive)

| Field | Meaning |
|-------|---------|
| `success` | **Unchanged for legacy callers.** Preference suppress still returns `success: true` so ordinary transactional callers do not treat opt-out as a hard error. |
| `outcome` | Explicit: `submitted` \| `suppressed` \| `failed` \| `uncertain`. |
| `code` | Includes `EMAIL_SUPPRESSED` and existing quota/gate codes. |
| `messageId` | Present only when a provider (or prior idempotent accept) message id exists. |

### `isProviderAcceptedSendResult(result)`

Returns true only when provider acceptance is established:

- `outcome === 'suppressed'` / `code === 'EMAIL_SUPPRESSED'` → **false** (even if `success === true`)
- `outcome === 'failed' | 'uncertain'` → **false**
- `outcome === 'submitted'` → **true**
- Legacy (no `outcome`): requires `success && messageId`

Campaign accounting must use this helper (or explicit `outcome`), never `success` alone.

---

## 4. Ledger behaviour by outcome

| Outcome | Ledger action | Budget / quota |
|---------|---------------|----------------|
| **Submitted** | `markCampaignLedgerSubmitted` with provider message id; `submittedAt` / provider fields as before | Reservation commit path unchanged; campaign budget remains held as for a real send |
| **Suppressed** | `markCampaignLedgerFailed({ status: 'suppressed', errorCode: 'EMAIL_SUPPRESSED', releaseBudgetIfPreSubmit: true })`; return `skipped_suppressed` | Releases pre-submit campaign budget; **no** account-wide quota reservation/consumption (suppress returns before quota); **no** campaign quota consumption; no retry as provider submit |
| **Failed** (definite, pre-accept) | Existing `markCampaignLedgerFailed` paths (`failed` / `budget_deferred` / gates / deadline) | Release only when code path already released on certainty that provider was not called |
| **Uncertain** | `markCampaignLedgerUncertain`; no auto-retry | **Does not** release capacity; reconciliation / manual review preserved |

Hard-bounce / complaint campaign health suppression (`isEmailSuppressedForCampaignSend`) remains an early skip **before** `sendEmail` / prepare — unchanged.

---

## 5. Email preference policy — unchanged

Confirmed preserved:

- `IMPORTANT_TRANSACTIONAL` still gates on `applicationUpdates`.
- Missing preference documents still **allow** send (existing default).
- No initial-campaign preference override or exception.
- No global change to `IMPORTANT_TRANSACTIONAL` / `CRITICAL_TRANSACTIONAL` classification.
- Campaign wave → category mapping unchanged (`resolveCampaignEmailCategory` / `getLegacyValidityCampaignEmailCategory`).
- Bounce / complaint / email-health suppression unchanged.
- Unrelated transactional categories unchanged.

---

## 6. Production / provider safety

During this task:

- **No** MongoDB (production or development) connections for F1 work.
- **No** Resend API calls or real/test email sends.
- **No** campaign tokens, batches, quota reservation against live stores, cron, migrations, deploys, or Git operations.

Tests used mocks / isolated fixtures only.

---

## 7. Tests added and executed

### Command (actual)

```bash
cd chickenloop && npx jest \
  __tests__/lib/sendEmailOutcome.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/sendEmail.quota.test.ts \
  --runInBand --forceExit
```

### Result (actual)

```
Test Suites: 3 passed, 3 total
Tests:       30 passed, 30 total
```

### Coverage mapped to required scenarios

| # | Scenario | Covered by |
|---|----------|------------|
| 1 | `applicationUpdates = false` suppressed | `sendEmail.quota` F1 suppress |
| 2 | Suppress not treated as provider submission | `sendEmailOutcome` + campaign F1 suppress |
| 3 | Ledger ends `suppressed`, not `submitted` | campaign F1 suppress → `markCampaignLedgerFailed` status `suppressed` |
| 4 | No Resend message id / submit path on suppress | campaign F1 suppress asserts |
| 5 | Pre-submit campaign budget released | `releaseBudgetIfPreSubmit: true` on suppress failed call |
| 6–7 | No account / campaign quota consume on suppress | suppress returns before quota in `sendEmail`; campaign never submits |
| 8 | Accepted Resend → `submitted` | campaign F1 accepted submission |
| 9 | Definite failure path | campaign F1 definite provider failure |
| 10 | Uncertain not auto-retried | existing uncertain test (`markCampaignLedgerUncertain`, no failed release) |
| 11 | Hard-bounce / complaint health suppress | existing `skips suppressed recipients without calling sendEmail` |
| 12 | Missing preference doc default allow | `sendEmail.quota` + `canSendEmail` |
| 13 | Ordinary transactional callers | existing quota suite cases; suppress keeps `success: true` |

**Not claimed:** integration or real-provider coverage. These are mocked unit tests only.

---

## 8. Remaining limitations

1. **Preference lookup fail-open (out of F1):** `canSendEmail` catch still returns `{ canSend: true }` on DB/preference errors. That is **not** misclassified as opt-out suppress, and is **not** treated as provider submission without a message id / `outcome: 'submitted'`. Changing fail-open globally was explicitly out of scope; a campaign-only fail-closed was not required to make F1 safe once suppress ≠ submit.
2. Mocked tests do not prove live Resend or Mongo ledger atomicity.
3. Pre-existing unrelated suite failures (e.g. some `campaignSendControls` / budget filter assertions) were **not** modified and are outside F1.

---

## 9. Issues discovered outside F1

1. **`canSendEmail` fail-open on preference lookup errors** — allows send when preference DB read throws; separate hardening candidate (campaign-scoped fail-closed or metrics), not changed here.
2. Cat3 waves remain `CRITICAL_TRANSACTIONAL` and therefore bypass `applicationUpdates` by existing classification (documented in sender comments). F1 did not alter classification per policy preservation rules.
3. Unrelated test noise: `campaignSendControls` digest peek expectation; `campaignEmailLedger.budget` status filter `$in: ['claimed','submit_fenced']` vs older expect — not part of this fix.

---

## Final verdict

**Fixed and adequately tested** for the F1 defect (suppress mis-recorded as submitted), using isolated mocked Jest coverage.

Stopped after F1. No F2 / F3 / Cat3 eligibility / campaign activation work performed.
