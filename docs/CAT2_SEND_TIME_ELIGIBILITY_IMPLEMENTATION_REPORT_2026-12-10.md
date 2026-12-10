# Cat2 Send-Time Eligibility Re-Query — Implementation Report

**Date (UTC):** 2026-12-10  
**Mode:** Code + isolated Jest / MongoMemoryServer only  

**No production DB, shared-dev DB, Resend, email sends, canary, tokens, ledger claims, quota reservations, campaign enablement, deployment, or Git mutations.**

---

## 1. Existing Cat2 path and identified gap

### Classification
`classifyLegacyValidityJob` (`lib/jobs/legacyValidityBackfill.ts`) assigns `cat2_young_legacy` when:
- `published === true`
- `validThrough` absent/null
- `closesAt` absent or `> LEGACY_VALIDITY_CAMPAIGN_START` (not Cat4)
- valid `datePosted`
- age at campaign start **&lt;** 90 days

Classification does **not** apply company ownership or `status` draft gates.

### Planning audience
`selectLegacyValidityCampaignAudiences` buckets by `job.recruiter`:
- **audienceA** = Cat2-only posters (no Cat3 jobs in the proposed set)
- **audienceB** = any poster with ≥1 Cat3 job (mixed receive Cat3 only)

`buildKickoffMessages` emits `wave: 'announcement'` for audienceA with planner `jobIds`.

### Send path (before this change)
`executePreparedCampaignLedgerSend` for `announcement` trusted caller content + poster email resolve, then claim/budget/send. It did **not** re-query whether the poster still had qualifying Cat2 jobs (or newly had Cat3 jobs). Caller `jobIds` were optional and **not** treated as proof for Cat3; for Cat2 they were also not re-validated at send time.

Cat3 confirm/reminder already re-query via `queryCat3EligibleJobsForRecruiter` under claim.

Live `sendLegacyValidityCampaignMessage` remains hard-refused. No other production Cat2 announcement path bypasses `executePreparedCampaignLedgerSend` / `runCampaignSendBatch` (launch-controls audit).

**Gap:** planning-time Cat2 population could send after jobs no longer qualify or after the poster became Cat3-eligible.

---

## 2. Current Cat2 classification semantics (unchanged)

Campaign-wide age boundary remains fixed at `LEGACY_VALIDITY_CAMPAIGN_START` (2026-12-09). Cat2 is not redefined; send-time adds the same publication/lifecycle hygiene Cat3 prepare already uses (draft exclusion, `lastConfirmedAt` / `expiredAt` absent, live `closesAt > now`), while keeping Cat2 age (`datePosted > campaignStart − 90d`).

This does not invent a new Cat2 category; it refuses draft-shaped / inactive rows that classification alone would still label Cat2.

---

## 3. New send-time eligibility predicate

**Helper:** `lib/jobs/cat2EligibleJobs.ts`

| Layer | Behaviour |
|-------|-----------|
| `buildCat2EligibleJobsMongoFilter` | Poster `recruiter`; published + status hygiene; VT / lastConfirmedAt / expiredAt absent; Cat2 age (`datePosted >` Cat3 max boundary); `closesAt` absent/null/`> now` |
| `queryCat2EligibleJobsForRecruiter` | Fresh find + age belt |
| `evaluateCat2AnnouncementSendEligibility` | Cat3 Option A exclusion first, then Cat2 existence |

**Eligible** only if: ≥1 Cat2-qualifying job **and** 0 Option A Cat3 jobs.

No company ownership / Company record / `User.companyId` requirements. No owner fallback. Caller job arrays ignored.

---

## 4. Cat3 mixed-audience exclusion

Uses **current** `queryCat3EligibleJobIdsForRecruiter` (Option A poster-based), not owner-only.

If any Cat3 job qualifies → Cat2 announcement returns `CAT2_EXCLUDED_HAS_CAT3` (`skipped_terminal`). Poster remains Cat3-wave eligible via the separate Cat3 prepare path.

---

## 5. Sender integration and exact ordering

In `executePreparedCampaignLedgerSend` (`wave === 'announcement'` only):

```
assertCampaignSendAuthorized
  → resolveEffectiveCampaignDailyLimit
  → evaluateCat2AnnouncementSendEligibility   ← NEW (announcement only)
  → resolveCampaignPosterEmail
  → F4 health
  → F3 prefs (Cat3 waves only — skipped for announcement)
  → terminal ledger skip
  → prepareCampaignSendAttempt (claim + budget)
  → … provider …
```

Cat3 confirm/reminder **do not** call the Cat2 helper (wave-gated).

Pre-claim ineligible outcomes perform **no** ledger mutation (same pattern as F4 pre-claim suppress).

---

## 6. Failure and retry semantics

| Condition | Code | Status | Retryable |
|-----------|------|--------|-----------|
| ≥1 Cat2, 0 Cat3 | — | continue | — |
| No Cat2 jobs | `CAT2_NO_QUALIFYING_JOBS` | `no_jobs` | No |
| Has Cat3 jobs | `CAT2_EXCLUDED_HAS_CAT3` | `skipped_terminal` | No |
| Invalid poster id | `POSTER_ID_INVALID` | `skipped_terminal` | No |
| Query / DB failure | `CAT2_ELIGIBILITY_LOOKUP_FAILED` | `failed` | **Yes** |

Lookup failures log fixed category + recruiterId only (no error.message / PII).

---

## 7. Query count and performance

| Step | Queries per announcement recipient |
|------|-------------------------------------|
| Cat3 exclusion | 1 `Job.find` (via shared Cat3 helper) |
| Cat2 qualifying jobs | 1 `Job.find` (skipped if Cat3 already found — early return after first query when Cat3 non-empty) |
| **Typical Cat2-only poster** | **2** job queries |
| **Mixed / Cat3-present** | **1** job query |

Filters are keyed by `recruiter` + published/lifecycle fields. No dedicated compound index was added in this task; scans remain recruiter-scoped. Batching across recipients was not required for correctness; per-recipient queries preserve isolation and fail-closed behaviour.

Cat3 exclusion reuses the **actual** Option A predicate builder/query.

---

## 8. Concurrency / race analysis

| Risk | Assessment |
|------|------------|
| Stale planner list causing send | Mitigated: send-time re-query required before claim |
| Eligibility change after re-query, before provider submit | Residual race remains (job edited between re-query and Resend). Ledger claim + submission fence constrain concurrent **workers**, not job-document races. Same class of window as Cat3 prepare→submit. |
| Perfect atomicity with delivery | **Not claimed.** Honest remaining window after eligibility snapshot. |
| Overwriting another worker’s claim | Pre-claim skips do not mutate ledger |

---

## 9. Tests executed

```text
npx jest __tests__/lib/cat2EligibleJobs.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/campaignSendControls.test.ts \
  __tests__/lib/cat3EligibleJobs.test.ts \
  __tests__/lib/resolveCampaignPosterEmail.test.ts \
  __tests__/lib/legacyCampaignLaunchControls.audit.test.ts \
  __tests__/lib/campaignSendGuard.test.ts \
  --runInBand
```

**Result:** 7 suites, **109** tests — **all passed**.

Coverage includes: Cat2 eligible; no Cat2; mixed Cat3 exclusion; non-owner / missing / orphan companyId; draft exclusion; invalid id; Cat2/Cat3 lookup failures retryable without leaking error text; announcement skip without prepare/send/email resolve; Cat3 waves skip Cat2 helper; poster-email still authoritative on continue path.

### Boundary hardening follow-up (test-only)

```text
npx jest __tests__/lib/cat2EligibleJobs.test.ts --runInBand
```

**Result:** 1 suite, **22** tests — **all passed**.

Added send-time lifecycle / age boundary cases: `validThrough`, `lastConfirmedAt`, `expiredAt`, past/`now`/future `closesAt`, exact Cat2/Cat3 age boundary vs immediately newer, missing and invalid `datePosted`, plus a documentation assertion that campaign-start classification age is retained while live lifecycle gates are intentional send-time tightening. **No production code changes** in this pass; no defects found.

---

## 10. Files changed

| File | Change |
|------|--------|
| `lib/jobs/cat2EligibleJobs.ts` | **New** Cat2 filter, query, announcement evaluator |
| `lib/email/sendLegacyValidityCampaign.ts` | Announcement-wave send-time gate before email/claim |
| `__tests__/lib/cat2EligibleJobs.test.ts` | **New** (+ boundary hardening cases) |
| `__tests__/lib/sendCampaignLedger.quota.test.ts` | Mock Cat2 helper + integration cases |
| `__tests__/lib/campaignSendControls.test.ts` | Mock Cat2 helper |
| `docs/CAT2_SEND_TIME_ELIGIBILITY_IMPLEMENTATION_REPORT_2026-12-10.md` | This report |

---

## 11. Remaining limitations

1. Residual eligibility→submit race on job mutations (documented above).  
2. Cat2 announcement content still caller-supplied (subject/html); eligibility of the **recipient** is now re-queried, not the HTML body.  
3. Campaign enable / Cat3 approval / stop latch still required for live send.  
4. No production audience recount in this task.

---

## 12. Explicit safety confirmation

- No production or shared-development MongoDB access.  
- No audit/write URI use.  
- No Resend / email / canary / token mint / ledger claim / quota reservation.  
- No env/feature-flag campaign enablement.  
- No deploy.  
- No Git staging, commit, push, or branch changes.  
- Unrelated working-tree changes preserved.

**Stop.** Await source review before canary, campaign prepare, or commit.
