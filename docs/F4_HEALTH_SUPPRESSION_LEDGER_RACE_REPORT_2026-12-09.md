# F4 — Health-Suppression Ledger Race Report

**Date:** 2026-12-09  
**Status:** Fixed and isolated-tested.  
**No** database, Resend, campaign, environment, deployment, or Git operations.

---

## 1. Root cause

In `executePreparedCampaignLedgerSend`, after `isEmailSuppressedForCampaignSend` returned true, the code ran:

```ts
CampaignEmailLedger.updateOne(
  {
    dedupeKey,
    status: { $nin: ['submitted', 'delivered', 'sent', 'suppressed', 'uncertain'] },
  },
  {
    $set: {
      status: 'suppressed',
      lastErrorCode: 'RECIPIENT_SUPPRESSED',
      ...
      claimId: null,
      claimExpiresAt: null,
    },
  },
);
```

That `$nin` still matched active ownership states **`claimed`** and **`submit_fenced`**, so a concurrent health-suppression check could overwrite another worker’s claim/fence and clear `claimId` / `claimExpiresAt` while a submit was underway.

Health-suppression **policy** (bounce/complaint helper) was not wrong — only the pre-claim ledger write was unsafe.

---

## 2. Ledger states inspected

From `models/CampaignEmailLedger.ts` / `campaignEmailLedger.ts`:

| Kind | States |
|------|--------|
| Active ownership | `claimed`, `submit_fenced` |
| Provider / uncertain | `submit_fenced` (exclusive submit right); `submitted` / `uncertain` after provider boundary; account-quota `provider_inflight` is **not** a campaign-ledger status |
| Terminal / skip | `submitted`, `delivered`, `sent`, `suppressed`, `uncertain` |
| Safely mutable without claim (in principle) | `pending`, `failed`, `budget_deferred` — but F4 prefers **no** pre-claim write |

---

## 3. Fix

**Same safe pattern as F3 preference opt-out:** on health suppression before claim ownership, return `skipped_suppressed` with the existing reason string and **do not** call `CampaignEmailLedger.updateOne`.

- Policy / decision: unchanged (`isEmailSuppressedForCampaignSend`).
- Reason text: unchanged (`Recipient suppressed for campaign sends`).
- No Resend; no prepare/budget; no account quota; no fabricated submitted record.

Durable claim-owned suppression (e.g. via later F1 paths under claim) is unchanged.

---

## 4. Files changed

| File | Change |
|------|--------|
| `lib/email/sendLegacyValidityCampaign.ts` | Remove unsafe pre-claim health-suppress ledger update |
| `__tests__/lib/sendCampaignLedger.quota.test.ts` | F4 concurrency / skip regression tests |
| `docs/F4_HEALTH_SUPPRESSION_LEDGER_RACE_REPORT_2026-12-09.md` | This report |

---

## 5. Why active claims and submission states cannot be overwritten

The health-suppress branch no longer performs any ledger mutation. Therefore it cannot change `status`, `claimId`, `claimExpiresAt`, `submissionFenceAt`, or provider metadata on `claimed`, `submit_fenced`, `submitted`, or `uncertain` rows.

---

## 6. Suppression and quota behaviour

| Case | Behaviour |
|------|-----------|
| Health suppress, any/no ledger row | `skipped_suppressed`; no `updateOne`; no prepare; no `sendEmail` |
| Quota | Not reserved (never reaches quota path) |
| Campaign budget | Not reserved (never reaches prepare) |
| Uncertain / submitted | Untouched; no automatic retry |

---

## 7. Tests executed (actual)

```bash
cd chickenloop && npx jest \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/legacyValidityCampaignPreferences.test.ts \
  __tests__/lib/sendEmail.quota.test.ts \
  __tests__/lib/sendEmailOutcome.test.ts \
  __tests__/lib/campaignEmergencyStop.test.ts \
  __tests__/lib/adminSameOrigin.test.ts \
  __tests__/api/admin-campaign-send-control.test.ts \
  --runInBand --forceExit
```

**Result:** `Test Suites: 7 passed, 7 total` — `Tests: 89 passed, 89 total`

---

## 8. Remaining limitations

1. Pre-claim health suppress no longer persists a durable `suppressed` ledger row; the recipient remains health-suppressed via `RecruiterEmailHealth`, and each attempt continues to skip.
2. Bounce/health **policy** unchanged; this task only fixed ledger concurrency.
3. Mocked unit tests only — no live Mongo concurrency proof.

---

## 9. Safety confirmation

- No MongoDB / Resend / campaign / token / cron / canary / stop-resume calls.
- No env, deploy, or Git operations.
- F1 / F2 / F3 behaviour not intentionally changed beyond removing this unsafe write.
- Unrelated working-tree changes preserved.

**Stop after F4.**
