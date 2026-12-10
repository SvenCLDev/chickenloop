# F3 — Cat3 Preference Enforcement Report

**Date:** 2026-12-09  
**Status:** Implemented; follow-up race + explicit-false semantics corrected and isolated-tested.  
**No** database, Resend, campaign execution, environment, deployment, or Git operations.

---

## 1. Root cause (original F3)

Cat3 confirm and reminder waves are classified as `CRITICAL_TRANSACTIONAL` via `getLegacyValidityCampaignEmailCategory`.

`canSendEmail()` returns `{ canSend: true }` for **all** `CRITICAL_TRANSACTIONAL` mail before any preference lookup. Therefore Cat3 campaign emails bypassed recruiter `applicationUpdates`, while announcement (`IMPORTANT_TRANSACTIONAL`) already respected it.

### Follow-up findings (independent review)

1. **Pre-claim ledger race:** Early Cat3 opt-out used `CampaignEmailLedger.updateOne` with  
   `status: { $nin: ['submitted','delivered','sent','suppressed','uncertain'] }`, which still matched **`claimed`** and **`submit_fenced`**. That could clear another worker’s `claimId` / expiry and mark suppressed while a submit was in progress. (Campaign ledger has no `provider_inflight` status; the active provider-bound state is `submit_fenced`.)
2. **Falsy preference check:** `!preferences.applicationUpdates` treated `undefined`/missing as opt-out. Schema default is `true` / required; intended Cat3 rule is **explicit `=== false` only**.

---

## 2. Exact sending paths changed

| Path | Change |
|------|--------|
| `lib/email/legacyValidityCampaignPreferences.ts` | Cat3-only evaluation; **explicit `applicationUpdates === false`** |
| `lib/email.ts` `sendEmail` | Before quota: Cat3 events run F3 check; suppress or fail closed |
| `lib/email/sendLegacyValidityCampaign.ts` | Early Cat3 check **before** prepare; on opt-out return `skipped_suppressed` **without** ledger mutation |
| `lib/jobs/legacyValidityCampaign.ts` | Comment only — category mapping **unchanged** |

**Unchanged:** global CRITICAL behaviour; F1 submit semantics; F2 emergency stop; health-suppress path (out of this follow-up scope).

---

## 3. How initial Cat3 and reminders enforce `applicationUpdates`

- Waves: `cat3_confirm`, `cat3_reminder`
- Events: `job_validity_campaign_cat3`, `job_validity_campaign_cat3_reminder`

1. **Prepared sender (early):** preference check before `prepareCampaignSendAttempt` — no token/budget work on opt-out; **no ledger write**.
2. **After claim (defense in depth):** `sendEmail` Cat3 check → F1 `EMAIL_SUPPRESSED` → `markCampaignLedgerFailed({ status: 'suppressed', releaseBudgetIfPreSubmit: true })` under claim ownership.

Announcement continues to use IMPORTANT → existing `canSendEmail` / F1 path.

---

## 4. Preference semantics (explicit)

| Condition | Decision |
|-----------|----------|
| Missing preference document | **Allow** |
| `applicationUpdates === true` | **Allow** |
| `applicationUpdates === false` | **Suppress** |
| Existing doc, missing/`undefined` field | **Allow** (default-allow; schema default `true`) |
| Lookup / DB error | **Fail closed** (`PREFERENCE_LOOKUP_FAILED`) |
| Missing `userId` | **Fail closed** |

Global `canSendEmail` IMPORTANT truthiness behaviour was **not** changed.

---

## 5. Concurrency guarantees (early opt-out)

- Early Cat3 opt-out **does not** call `CampaignEmailLedger.updateOne`.
- Therefore it cannot overwrite `claimed` / `submit_fenced`, clear another worker’s claim, or flip a row to `suppressed` while another worker may be submitting.
- Durable suppression after a worker owns the claim remains the F1 `markCampaignLedgerFailed` path (claimId-scoped).
- Preference check still runs **before** prepare/budget/token mint.

---

## 6. Suppression and quota state transitions

**Early opt-out (pre-claim):**

- Return `skipped_suppressed` / `EMAIL_SUPPRESSED`.
- No Resend; no account quota; **no ledger mutation**.

**Opt-out after prepare (owning claim):**

- F1: `EMAIL_SUPPRESSED` → ledger `suppressed` + `releaseBudgetIfPreSubmit: true`.
- No provider message id / submitted-as-accepted.

**Lookup failure:**

- `PREFERENCE_LOOKUP_FAILED` / `failed`; retryable; not marked suppressed; no Resend.

---

## 7. Unrelated CRITICAL transactional emails

Non-Cat3 CRITICAL events (e.g. `password_reset`) never enter the Cat3 preference helper and remain unaffected.

---

## 8. Tests executed (actual)

```bash
cd chickenloop && npx jest \
  __tests__/lib/legacyValidityCampaignPreferences.test.ts \
  __tests__/lib/sendEmail.quota.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/sendEmailOutcome.test.ts \
  __tests__/lib/campaignEmergencyStop.test.ts \
  __tests__/lib/adminSameOrigin.test.ts \
  __tests__/api/admin-campaign-send-control.test.ts \
  --runInBand --forceExit
```

**Result:** `Test Suites: 7 passed, 7 total` — `Tests: 85 passed, 85 total`

Mocks only. Includes F1/F2 suites in this set. Full repo Jest not run.

Follow-up coverage added:

- Early Cat3 opt-out does not call `updateOne`.
- Existing `claimed` row: opt-out cannot mutate status/claimId/expiry.
- Existing `submit_fenced` row: same guarantee.
- Explicit `false` / `true` / missing field / missing doc / lookup failure.

---

## 9. Remaining limitations

1. Cat3 remains `CRITICAL_TRANSACTIONAL` for category/quota/footer; preference is additive.
2. Bounce/health early suppress still uses a wider `$nin` filter (not changed in this follow-up).
3. No live Mongo/Resend verification.

---

## 10. Safety confirmation

- No production or shared-development MongoDB connections / reads / writes.
- No Resend calls, emails, tokens, campaign/canary/cron execution.
- No production stop/resume calls.
- No env/feature-flag changes, deploy, or Git operations.
- Unrelated working-tree changes preserved.

**Stop after these F3 follow-up corrections.**
