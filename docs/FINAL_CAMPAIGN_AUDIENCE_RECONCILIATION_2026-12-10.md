# Final Campaign Audience Reconciliation — Read-Only Audit

**Snapshot UTC:** 2026-12-10T10:58:24.354Z  
**URI mode:** `MONGODB_AUDIT_URI` via `requireAuditMongoUri()` only  
**Host / DB:** `chickenloop-db.iskyisd.mongodb.net` / `chickenloop`  
**Raw aggregates:** `docs/_final_campaign_audience_reconciliation_raw_2026-12-10.json` (no PII)  
**Audit runner:** `.tmp/finalCampaignAudienceAudit.ts` (packaged)

**No mutations.** No backfill, campaign preparation, tokens, ledger/quota claims, Resend, canary, env/flag changes, deployment, or Git operations.

---

## 1. Executive summary

| Audience | Unique posters | Eligible jobs |
|----------|---------------:|--------------:|
| **Cat3 confirm/reminder (prepare)** | **191** | **279** |
| **Cat2 announcement (send-time, after mixed exclusion)** | **46** | **56** |
| **Combined unique (no double-count)** | **237** | **335** |
| Historical classification cohort (265) | 265 | — |

- Classification reconstruction still matches historical **265** (220 Cat3 incl. mixed / 45 Cat2-only / 12 mixed).
- Send-time eligible combined audience is **237** (−28 vs classification 265).
- All 279 Cat3-eligible jobs are **State A** (unbackfilled). **State B = 0** (backfill not executed).
- Preference opt-outs: **0**. Health suppressions: **0**. All final posters have valid User emails.
- Theoretical sendable ≈ eligibility today (**191 Cat3 / 46 Cat2**). **Not a frozen send list.**
- Final waves have **zero** poster overlap (mixed assigned to Cat3 only: **4**).

---

## 2. Connection verification

| Check | Result |
|-------|--------|
| Helper | `requireAuditMongoUri()` |
| Host | `chickenloop-db.iskyisd.mongodb.net` |
| Database | `chickenloop` |
| Audit user (URI + authenticated) | `chickenloop-audit` |
| Same as write URI | **false** |
| Write probe (`insertOne`) | **refused** |
| Read preference | `secondaryPreferred` |
| Credentials / URIs / PII in artifacts | **none** |

---

## 3. Source predicates verified (working tree)

Inspected before querying. Audit filters compose **exported** builders:

| Rule | Implementation |
|------|----------------|
| Cat3 identity | `job.recruiter` (`$type: 'objectId'`) |
| Ownership / Company required | **No** |
| Publication / status | `buildPublishedJobFilter()` + absent/null/`published` |
| Cat3 `validThrough` | `buildOutstandingCat3ValidThroughMongoClause()` → absent/null **or** exact `LEGACY_VALIDITY_GRACE_END` |
| Cat3 confirm markers | `lastConfirmedAt` / `expiredAt` absent/null |
| Cat3 age | `datePosted` Date ≤ `2026-09-10T00:00:00.000Z` |
| Cat3/Cat2 `closesAt` | absent/null **or** `> now` (audit now = snapshot) |
| Cat2 `validThrough` | absent/null only |
| Cat2 age | `datePosted` Date **>** Cat3 max boundary |
| Mixed | Any Cat3-eligible poster excluded from Cat2 |
| Reminder | Same Cat3 prepare cohort; confirmed jobs already out via `lastConfirmedAt` |

No discrepancy that blocked the audit. Confirm CAS (`confirmCat3CampaignJob`) matches the same State A/B VT rule but was not executed.

---

## 4. Cat3 detailed counts

| Metric | Count |
|--------|------:|
| Eligible jobs (filter ≡ fetch) | **279** |
| Unique eligible posters | **191** |
| Cat3-only (no Cat2 send-time jobs) | 187 |
| Mixed (also have Cat2 send-time jobs → Cat3 wave) | 4 |
| Posters with >1 eligible Cat3 job | 42 |
| Jobs/poster: 1 / 2 / 3 / 4 / 5+ | 149 / 24 / 11 / 1 / 6 |
| State A (`validThrough` absent/null) | **279** |
| State B (exact grace end) | **0** |
| Confirmed classification Cat3 posters (any job `lastConfirmedAt`) | 0 |
| Unconfirmed eligible posters | 191 |

### Exclusion diagnostics (not mutually exclusive)

| Diagnostic | Count |
|------------|------:|
| Not published | 33 |
| Draft-like status among published | 50 |
| Other populated VT among age-eligible published | 0 |
| Confirmed among published | 0 |
| Expired among published | 0 |
| Missing/invalid `datePosted` among published | 0 |
| `closesAt` ≤ now among published | 0 |
| Missing/invalid recruiter among published | 0 |
| Age too young for Cat3 (would be Cat2-shaped outstanding VT) | 69 |

**Reminder:** same 191 / 279 outstanding prepare population until confirmations accumulate.

---

## 5. Cat2 detailed counts

| Metric | Count |
|--------|------:|
| Qualifying Cat2 jobs before mixed exclusion | 60 |
| Unique posters before mixed exclusion | 50 |
| Posters excluded (also Cat3-eligible) | 4 |
| **Final Cat2-eligible jobs** | **56** |
| **Final Cat2-eligible unique posters** | **46** |
| Cat2-only posters | 46 |

### Exclusion diagnostics (not mutually exclusive)

| Diagnostic | Count |
|------------|------:|
| Draft-like status among published | 50 |
| Has `validThrough` among young published | 4 |
| Confirmed among young published | 0 |
| Expired among young published | 0 |
| `closesAt` ≤ now among young published | 0 |
| Missing/invalid recruiter among young published | 0 |
| Age too old for Cat2 (outstanding VT) | 320 |

---

## 6. Combined unique audience

| Metric | Count |
|--------|------:|
| Final Cat3 posters | 191 |
| Final Cat2 posters | 46 |
| **Combined unique posters** | **237** |
| Mixed posters (assigned Cat3 only) | 4 |
| Final wave intersection | **0** |
| Total eligible jobs | 335 |
| Ambiguous poster identities | 0 |

---

## 7. Preference and health suppression

### Cat3 (191)

| Layer | Count |
|-------|------:|
| Eligibility | 191 |
| Preference-allowed (missing doc default-allow or not false) | 191 |
| Explicit `applicationUpdates:false` | **0** |
| Missing preference documents (default allow) | 169 |
| Address-valid | 191 |
| Health-suppressed | **0** |
| **Theoretical sendable** | **191** |

### Cat2 (46)

| Layer | Count |
|-------|------:|
| Eligibility | 46 |
| Preference-allowed (reported for parity; Cat2 not F3-gated) | 46 |
| Explicit opt-out | **0** |
| Address-valid | 46 |
| Health-suppressed | **0** |
| **Theoretical sendable** | **46** |

Policy preserved: no override of `applicationUpdates:false`; missing prefs default-allow; lookup errors would fail closed (none observed). Theoretical sendable is **not** frozen.

---

## 8. Reconciliation vs historical 265

**Limitation:** Historical 265 is **not** a frozen ID list. It is reconstructed each time from `classifyLegacyValidityJob` + `selectLegacyValidityCampaignAudiences` (same method as L2/L5). This run’s classification reconstruction **still equals 265**.

| Cohort | Historical | Current classification | Current send-time eligible | Δ vs historical |
|--------|----------:|-----------------------:|---------------------------:|----------------:|
| Total unique posters | 265 | 265 | **237** | **−28** |
| Cat3 incl. mixed | 220 | 220 | **191** | **−29** |
| Cat2-only | 45 | 45 | **46** | **+1** |
| Mixed | 12 | 12 | **4** (send-time Cat2∩Cat3) | **−8** |

### Material change explanations

| Change | Direction | Cause |
|--------|-----------|-------|
| Classification still 265 | 0 | No classification drift since L2/L5 |
| Cat3 prepare 220 → 191 | −29 | Send-time prepare filters (notably draft-shaped `status`, age/closesAt hygiene) vs planning classification — same gap as L5 Option A |
| Poster-based vs owner gate | Already in L5 | Ownership not required; this audit continues poster-based rules |
| Grace-end State B support | 0 on this snapshot | **Backfill not run** (`State B = 0`); predicate ready but no count change yet |
| Cat2 classification 45 → send-time 46 | +1 | Send-time predicate + mixed exclusion (4) vs planning Cat2-only; 60→56 jobs after dropping mixed posters’ Cat2 jobs |
| Mixed 12 → 4 | −8 | Classification mixed ≠ send-time Cat2∩Cat3; stricter Cat3 prepare shrinks both sides of the intersection |
| Preference / health | 0 removals | No opt-outs or suppressions in final sets |
| Missing/invalid email | 0 | All final posters have valid User.email |

**Grace-end note:** After backfill, State A → State B should **preserve** the 279/191 Cat3 prepare counts under the corrected predicate (not executed here).

---

## 9. Backfill readiness (read-only)

| Item | Result |
|------|--------|
| State A eligible jobs | 279 |
| State B already grace-end | 0 |
| Backfill write shape | `$set: { validThrough: LEGACY_VALIDITY_GRACE_END }` only when VT still absent/null; no `lastConfirmedAt` |
| Compatible with corrected Cat3 predicate | **Yes** |
| Backfill executed | **No** |

No incompatibility found. No job fields modified.

---

## 10. Data integrity and limitations

| Item | Detail |
|------|--------|
| Query timestamp UTC | 2026-12-10T10:58:24.354Z |
| Host / DB | chickenloop-db.iskyisd.mongodb.net / chickenloop |
| Collections | `jobs`, `users`, `emailpreferences`, `recruiteremailhealths` |
| Method | Native find/countDocuments; filters from exported source builders; classification via `classifyLegacyValidityJob` |
| Cat3 filter ≡ fetch | 279 = 279 |
| Cat2 filter ≡ fetch (pre-mixed) | 60 = 60 |
| Incomplete / failed queries | None |
| Audit vs send-time | Job filters match prepare/send builders; preference/health evaluated with same semantics as helpers, batched (not per-call `connectDB`) |
| Historical 265 | Reconstructed, not a frozen ID set |
| ClosesAt “now” | Audit wall clock; send-time uses live clock |

---

## 11. Explicit non-mutation statement

This audit performed **read-only** operations only (`find`, `countDocuments`, `connectionStatus`, and a write probe that was **refused**). It did **not** prepare campaigns, mint tokens, claim ledger rows, reserve quota, run backfill, call Resend, send email, change flags/env, deploy, or mutate Git.

**Campaign execution remains separately unauthorized.**
