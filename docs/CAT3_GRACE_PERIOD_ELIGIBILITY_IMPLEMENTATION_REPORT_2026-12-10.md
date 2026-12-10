# Cat3 Grace-Period Eligibility — Implementation Report

**Date (UTC):** 2026-12-10  
**Mode:** Code + isolated Jest / MongoMemoryServer only  

**No production/shared DB access, backfill execution, campaign preparation, tokens, Resend, ledger/quota mutation, env/flag changes, deployment, or Git mutations.**

---

## 1. Original eligibility defect

### Current predicate (before)

`buildCat3EligibleJobsMongoFilter` required:

```text
validThrough absent OR validThrough === null
```

plus published/status hygiene, no `lastConfirmedAt`, no `expiredAt`, Cat3 age, live `closesAt`, poster `recruiter`.

`evaluateCat3CampaignConfirmEligibility` / confirm CAS mirrored the same “VT must be absent” rule.

### Exact backfill values for an unconfirmed Cat3 job

From `lib/jobs/legacyValidityBackfill.ts` (inspected, not executed):

| Field | Value written |
|-------|----------------|
| Classification | `cat3_grace_campaign` when VT absent/null and age ≥ 90d at `LEGACY_VALIDITY_CAMPAIGN_START` |
| Proposed / written `validThrough` | **`LEGACY_VALIDITY_GRACE_END`** = `addDaysUtc(LEGACY_VALIDITY_CAMPAIGN_START, 15)` = **`2026-12-24T00:00:00.000Z`** |
| Write update | `{ $set: { validThrough: proposedValidThrough } }` only |
| `lastConfirmedAt` | **not set** |
| Write filter | only when `validThrough` still absent/null (idempotent re-run) |

**Defect:** After backfill, State B jobs fail the prepare/confirm VT-absent filter and disappear from the Cat3 confirmation/reminder audience even though they remain unconfirmed.

Backfill semantics matched the assumptions above — no backfill code change was required.

---

## 2. Exact new predicate

Outstanding Cat3 `validThrough` (shared helper):

- **State A:** `validThrough` absent or `null`
- **State B:** `validThrough.getTime() === LEGACY_VALIDITY_GRACE_END.getTime()`

Mongo clause:

```js
{
  $or: [
    { validThrough: null },
    { validThrough: { $exists: false } },
    { validThrough: LEGACY_VALIDITY_GRACE_END }, // exact Date
  ]
}
```

All other gates unchanged (poster `recruiter`, published/status, `lastConfirmedAt` absent, `expiredAt` absent, Cat3 age, `closesAt > now`).

Applied in:

1. `lib/jobs/cat3EligibleJobs.ts` (prepare / refresh / Cat2 exclusion query)
2. `lib/jobs/confirmCat3CampaignJob.ts` (peek eligibility + CAS update filter)

Arbitrary other `validThrough` values remain **excluded**. Grace-end **with** `lastConfirmedAt` remains **excluded**.

---

## 3. Before / after examples

| Job state | Before | After |
|-----------|--------|-------|
| VT absent, no confirmation | Eligible | Eligible (State A) |
| VT null, no confirmation | Eligible | Eligible (State A) |
| VT = grace end, no confirmation | **Ineligible** | **Eligible (State B)** |
| VT = grace end + `lastConfirmedAt` | Ineligible | Ineligible |
| VT = other future date | Ineligible | Ineligible |
| VT earlier/later than grace end by 1ms | Ineligible | Ineligible |

Poster-based identity unchanged (no Company.ownerRecruiter / companyId requirement).

---

## 4. Backfill compatibility

- Predicate matches `$set: { validThrough: LEGACY_VALIDITY_GRACE_END }` with no `lastConfirmedAt`.
- Re-running backfill does not rewrite State B (write filter requires VT still missing); eligibility stays State B.
- Explicit confirmation sets `lastConfirmedAt` + new `validThrough` via `buildConfirmationUpdate` → leaves State B.
- Pre-backfill State A jobs remain evaluable without running backfill.
- **Backfill itself was not modified or executed.**

---

## 5. Files changed

| File | Change |
|------|--------|
| `lib/jobs/cat3EligibleJobs.ts` | State A/B helpers + filter + app-side belt |
| `lib/jobs/confirmCat3CampaignJob.ts` | Matching evaluate + CAS clause |
| `lib/email/campaignEmailLedger.ts` | Comment only |
| `__tests__/lib/cat3EligibleJobs.test.ts` | Edge matrix + Cat2 mixed regression |
| `__tests__/lib/cat3CampaignHarden.test.ts` | Confirm grace-end + pure evaluate cases |
| `docs/CAT3_GRACE_PERIOD_ELIGIBILITY_IMPLEMENTATION_REPORT_2026-12-10.md` | This report |

---

## 6. Tests actually run

### Focused (run)

```bash
npx jest __tests__/lib/cat3EligibleJobs.test.ts --no-coverage
```

**Result:** 1 suite, **25 passed**.

### Related (run)

```bash
npx jest \
  __tests__/lib/cat3EligibleJobs.test.ts \
  __tests__/lib/cat3CampaignHarden.test.ts \
  __tests__/lib/cat2EligibleJobs.test.ts \
  __tests__/lib/legacyValidityBackfill.test.ts \
  __tests__/lib/prepareCat3CampaignEmail.test.ts \
  --no-coverage
```

**Result:** 5 suites, **108 passed**.

```bash
npx jest \
  __tests__/lib/legacyValidityCampaign.test.ts \
  __tests__/lib/campaignEmailLedger.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  --no-coverage
```

**Result:** 3 suites, **74 passed**.

### Inspected only

- `scripts/backfillLegacyJobValidity.ts` (write shape confirmation; not executed)
- Digest token / campaign runner suites beyond the related runs above

---

## 7. Remaining limitations

1. Eligibility uses **exact** equality to the configured `LEGACY_VALIDITY_GRACE_END` constant — intentional; other historical VT values are not reinterpreted as grace.
2. Confirm overwrite of grace-end VT still uses existing `buildConfirmationUpdate` / `calculateValidityEnd` (confirmedAt + 90d) — unchanged.
3. Production backfill and campaign execution remain separately unauthorized.
4. `JOB_EXPIRY_ENFORCE` was not enabled.

---

## 8. Source-review package

See `docs/CAT3_GRACE_PERIOD_ELIGIBILITY_SOURCE_REVIEW_2026-12-10.zip` with `SHA256SUMS.txt`.
