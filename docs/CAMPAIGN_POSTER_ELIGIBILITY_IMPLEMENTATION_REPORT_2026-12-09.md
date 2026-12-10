# Campaign Poster Eligibility — Implementation Report (Option A)

**Date:** 2026-12-09  
**Plan:** `docs/CAMPAIGN_POSTER_ELIGIBILITY_IMPLEMENTATION_PLAN_2026-12-09.md`  
**Status:** Implemented and locally tested. **Not deployed. No campaign launch.**

---

## 1. Files changed

| File | Change |
|------|--------|
| `lib/jobs/cat3EligibleJobs.ts` | Poster-only eligibility; removed ownership helper and company `$in` filter |
| `lib/jobs/confirmCat3CampaignJob.ts` | Removed company ownership from confirm eligibility; kept CAS `companyId` pin |
| `lib/jobs/campaignDigestConfirmToken.ts` | Digest peek uses poster-based `evaluateCat3CampaignConfirmEligibility` |
| `lib/email/campaignEmailLedger.ts` | Comment only (predicate description) |
| `__tests__/lib/cat3EligibleJobs.test.ts` | Extended matrix for poster policy |
| `__tests__/lib/cat3CampaignHarden.test.ts` | Non-owner confirm succeeds; recruiter mismatch still fails |
| `__tests__/lib/prepareCat3CampaignEmail.test.ts` | Non-owner jobs consolidated into one digest |
| `docs/CAMPAIGN_POSTER_ELIGIBILITY_IMPLEMENTATION_REPORT_2026-12-09.md` | This report |

---

## 2. Exact behavioural changes

### Cat3 eligibility (`queryCat3EligibleJobsForRecruiter` / filter)

**Before:** Required `companyId ∈` companies where `ownerRecruiter = recruiter`; returned `[]` if the recruiter owned no companies.

**After:** Filters only by `recruiter =` poster plus unchanged published / status / VT / lastConfirmedAt / expiredAt / age / closesAt gates. `companyId` remains optional metadata on results.

Removed: `listOwnedCompanyIdsForRecruiter` (no remaining imports).

### Cat3 confirmation + digest peek

**Before:** `isCompanyOwnedByRecruiter` → `company_not_owned` blocked non-owner posters.

**After:** Authorization is `job.recruiter === token recruiterId` plus the same publication/status/validity checks. Peek and confirm share `evaluateCat3CampaignConfirmEligibility` without a companyOwned flag.

**Preserved:** Bound job IDs; CAS on `recruiter` + pin of current `companyId` value (including null) for concurrency — not a company-existence requirement; no owner email fallback.

### Unchanged (safeguards)

Cat2 architecture/classification; draft exclusion; validity/date rules; F3 prefs; F4 health; ledger/budget/quota; emergency stop; fences/uncertain; unsubscribe; mixed-audience dedupe (`selectLegacyValidityCampaignAudiences`).

---

## 3. Required scenario coverage

| Scenario | Covered by |
|----------|------------|
| Owner poster eligible | `cat3EligibleJobs` include when poster owns company |
| Non-owner poster eligible | `cat3EligibleJobs` non-owner company; `prepareCat3` non-owner digest |
| Poster without `User.companyId` | Query never reads `User` — eligible solely via `job.recruiter` |
| Job without `companyId` | `cat3EligibleJobs` missing companyId (`$unset`) |
| Orphan `companyId` | `cat3EligibleJobs` orphan ObjectId |
| Company missing / no valid owner | Orphan + unset `ownerRecruiter` cases |
| Wrong recruiter excluded | Query + `evaluate…` `not_owned` |
| Missing/invalid recruiter identity | Invalid ObjectId → `[]` |
| `published:true` + `status:'draft'` excluded | Explicit + combined exclusion tests |
| Validity/expiry exclusions unchanged | VT / lastConfirmed / expired / young / closesAt tests |
| Non-owner can confirm | Harden test expects `ok: true` for non-owner company job |
| Recruiter mismatch fails confirm | Pure evaluate `not_owned` |
| Multiple jobs → one email | Prepare consolidates jobIds; eligibility sort/consolidate |
| Mixed audience / dedupe intact | `legacyValidityCampaign.test.ts` (unchanged suite, passed) |

---

## 4. Tests executed and results

Command (local Jest / MongoMemoryServer only):

```bash
npx jest \
  __tests__/lib/cat3EligibleJobs.test.ts \
  __tests__/lib/prepareCat3CampaignEmail.test.ts \
  __tests__/lib/cat3CampaignHarden.test.ts \
  __tests__/lib/legacyValidityCampaign.test.ts \
  --no-coverage
```

**Result:** **4 suites passed, 74 tests passed**, exit code 0.

No production or shared-development database was used.

---

## 5. Deviations from the approved plan

None material.

- `company_not_owned` removed from the skip-reason union (cleaner than leaving a dead reason).  
- `User.companyId` absence is not seeded as a User document case because eligibility/confirm never load `User`; covered by design + report note.  
- Comment-only touch on `campaignEmailLedger.ts` as anticipated in the plan.

---

## 6. Operational / safety confirmation

| Check | Result |
|-------|--------|
| Production / shared-dev Mongo | Not accessed |
| Production-write URI | Not used |
| Campaign prepare / tokens / Resend / cron / canary | Not run |
| Env / feature flags / deploy | Unchanged |
| Git staging / commit / push | Not performed |
| Production data / campaign state / email activity | Untouched |

**Stop.** Awaiting separate approval for any deploy or campaign launch.
