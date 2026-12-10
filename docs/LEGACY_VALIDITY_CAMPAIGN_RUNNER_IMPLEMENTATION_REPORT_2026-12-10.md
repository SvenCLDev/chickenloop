# Legacy Validity Campaign Runner — Implementation Report

**Date (UTC):** 2026-12-10  
**Mode:** Implementation + isolated Jest only  
**Revision:** Final runner safety correction — planning-only must not connect; explicit-URI pin fail-closed

**No production DB access, shared-dev DB access, Resend calls, canary execution, confirmation tokens, live email, feature-flag / env enablement, deployment, or Git mutations.**

---

## 1. Objective

Smallest safe production-capable legacy validity campaign runner, with source-review P0 corrections applied. This report does **not** authorize production execution.

---

## 2. Files delivered / changed

| File | Role |
|------|------|
| `lib/db.ts` | Explicit URI pin; `assertExplicitUriPinAllowed`; refuse unpinned reuse; clear pin on failed connect |
| `lib/email/legacyValidityCampaignRunner.ts` | Runner; planning-only skips DB stop check; fixed campaign ID; full-audience send |
| `scripts/lib/legacyValidityCampaignRunnerCli.ts` | CLI; Mongo URI fail-closed; `connectCampaignRunnerDatabase` |
| `scripts/runLegacyValidityCampaign.ts` | Entry via shared `connectDB` pin |
| `__tests__/lib/legacyValidityCampaignRunner.test.ts` | Runner safety tests |
| `__tests__/lib/connectDB.uriSelection.test.ts` | URI pin / fail-closed tests |
| `docs/LEGACY_VALIDITY_CAMPAIGN_RUNNER_IMPLEMENTATION_REPORT_2026-12-10.md` | This report |

---

## 3. Latest P0 corrections (this revision)

### A. Planning-only must not touch Mongo

**Problem:** `runLegacyValidityCampaign` called `isGloballyStopped()` unconditionally. That helper calls `connectDB()` → `MONGODB_URI` when no runner URI is pinned. `--dry-run --planning-only` selects no Mongo URI, so this could open the wrong database.

**Fix:**

- When `mode === 'dry-run'` and `evaluateEligibility === false`, return immediately **without** calling `isGloballyStopped` or any DB-backed eligibility / poster-email / ledger / quota / token / control helpers.
- `emergencyStopActive` stays **`null`** (unchecked).
- Eligibility dry-run and send mode still call `isGloballyStopped` (fail closed → `true` on DB error). Send mode still refuses to batch when stop is active / check fails.

### B. Connection-cache URI hardening

**Problem:** `connectDB({ uri })` could pin a URI and reuse an already-open unpinned connection without proving that connection used that URI.

**Fix:**

- `assertExplicitUriPinAllowed` refuses when readyState is connected/connecting/disconnecting or an unpinned cache conn/promise exists.
- Matching existing pin may reuse.
- Conflicting pin refuses.
- Failed explicit connect clears selected URI, promise, conn, and restores autoIndex/autoCreate defaults.
- Bare `connectDB()` (no uri) still uses `MONGODB_URI` when nothing is pinned.

---

## 4. Earlier P0 corrections (still in force)

- Shared `connectDB({ uri })` pin for audit/write (never bare `mongoose.connect`).
- `--campaign-id` rejected; always `LEGACY_VALIDITY_CAMPAIGN_ID`.
- Send mode enqueues full deterministic audience; ledger skips terminals; refuses `--batch-size`.
- Dry-run disables mongoose autoIndex/autoCreate; read-only audit credentials still required.

---

## 5. Production callers of the shared sender

1. `scripts/canaryPreparedCampaignSend.ts` (dev canary)
2. `lib/email/legacyValidityCampaignRunner.ts` → `runCampaignSendBatch` only
3. `scripts/runLegacyValidityCampaign.ts` (CLI → runner)

No `app/` API/cron callers. `sendLegacyValidityCampaignMessage` remains hard-refused.

---

## 6. Tests actually run

### Focused (run)

```bash
npx jest __tests__/lib/legacyValidityCampaignRunner.test.ts __tests__/lib/connectDB.uriSelection.test.ts --no-coverage
```

**Result:** 2 suites, **64 passed**.

### Related (run)

```bash
npx jest \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/campaignEmergencyStop.test.ts \
  __tests__/lib/campaignSendControls.test.ts \
  __tests__/lib/resolveCampaignPosterEmail.test.ts \
  __tests__/scripts/canaryPreparedCampaignSend.test.ts \
  __tests__/lib/legacyCampaignLaunchControls.audit.test.ts \
  --no-coverage
```

**Result:** 6 suites, **90 passed**.

### Inspected only

- Cat2 eligibility suite / prior Cat2 report artifacts
- Full `__tests__/lib/legacyValidityCampaign.test.ts`

---

## 7. Launch blockers (unchanged)

1. No production send authorization from this task.
2. `CAMPAIGN_SENDS_ENABLED` / Cat3 approval / pilot cap remain ops decisions.
3. Planning report JSON still required (`--report`).
4. Audit dry-run needs read-only `MONGODB_AUDIT_URI` credentials.
5. `JOB_EXPIRY_ENFORCE` was not enabled.

---

## 8. Source-review package

See `docs/LEGACY_VALIDITY_CAMPAIGN_RUNNER_SOURCE_REVIEW_2026-12-10.zip` with `SHA256SUMS.txt`.
