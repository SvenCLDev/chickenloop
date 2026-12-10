# Final Legacy Validity Campaign — Launch Rehearsal

**Rehearsal UTC:** 2026-12-10T11:41:49.310Z (controls) / 2026-12-10T11:41:20.064Z (audience)  
**Mode:** Read-only operational verification  
**URI:** `MONGODB_AUDIT_URI` only (`chickenloop-audit` → `chickenloop` on `chickenloop-db.iskyisd.mongodb.net`)  
**Aggregates:** `docs/_final_campaign_launch_rehearsal_aggregates_2026-12-10.json` (no PII)  
**Correction note (same day):** Schedule arithmetic corrected to treat `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` as a **campaign-lifetime** authorised-recipient cap, not a daily rate. Original rehearsal evidence files were not deleted.

---

## 1. Overall recommendation

**Conditional GO** for a **separately authorised first Cat3 confirm batch of at most 10 recipients** (the current lifetime pilot authorised-recipient total). This is **not** a general campaign authorisation.

**NO-GO** for completing the full eligible audience (191 Cat3 + 46 Cat2) under the **current lifetime authorised-recipient cap of 10**, without an explicitly approved increase of `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP`.

### Conditions for first-send GO

1. Separate explicit ops authorization for `--send` (this rehearsal does **not** authorize execution).
2. Enable `CAMPAIGN_SENDS_ENABLED=true` and `LEGACY_VALIDITY_CAT3_APPROVED=true` only for the approved send window.
3. Keep the first batch ≤ the lifetime authorised-recipient cap (currently **10** while `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` is unset). After those 10 recipients are authorised, the campaign cannot progress further without a separate, explicit cap raise.
4. Separate approval is required before increasing the lifetime cap or executing any live send beyond the pilot.

No unresolved implementation P0/P1 blockers were found in this rehearsal. Prior provider-boundary audit remains **PASS**.

---

## 2. Configuration verification

| Check | Result | Evidence class |
|-------|--------|----------------|
| Production campaign ID fixed `legacy-validity-2026-12` | **PASS** | Source + planning output `campaignId` |
| CLI cannot select alternate `--campaign-id` | **PASS** | Live refuse: `Refused: --campaign-id is not allowed…` |
| Intended DB `chickenloop` on Atlas `chickenloop-db.iskyisd.mongodb.net` | **PASS** | Audit URI redacted parse + connect |
| Runner uses approved `connectDB({ uri })` pin | **PASS** | Source (`runLegacyValidityCampaign.ts` / CLI helpers) |
| Read-only checks use `MONGODB_AUDIT_URI` | **PASS** | Dry-run evaluate path; rehearsal scripts via `requireAuditMongoUri()` |
| Audit URI ≠ production write URI | **PASS** | Distinct credentials; `auditDistinctFromWriteUri: true` |
| Write probe refused on audit user | **PASS** | `insertOne` refused |
| Runner output free of URIs / emails / secrets | **PASS** | Planning-only JSON summary inspected |

Redacted config snapshot:

- Host: `chickenloop-db.iskyisd.mongodb.net`
- DB: `chickenloop`
- Audit user: `chickenloop-audit`
- `CAMPAIGN_SENDS_ENABLED`: unset (not `true`)
- `LEGACY_VALIDITY_CAT3_APPROVED`: unset (not `true`)
- `CAMPAIGN_SENDS_STOPPED`: unset (not `true`)
- `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP`: unset → effective **lifetime** pilot authorised-recipient cap **10** (not a daily allowance)

---

## 3. Planning-only verification

**PASS** — proceeded to DB-backed rehearsal.

### Commands

```bash
npx tsx scripts/runLegacyValidityCampaign.ts \
  --dry-run --planning-only --wave cat3_confirm \
  --report scripts/output/legacy-validity-backfill-dry-run-2026-12-07T14-24-35-612Z.json

npx tsx scripts/runLegacyValidityCampaign.ts \
  --dry-run --planning-only --wave announcement \
  --report scripts/output/legacy-validity-backfill-dry-run-2026-12-07T14-24-35-612Z.json
```

### Observed (Cat3 / announcement)

| Field | Cat3 confirm | Announcement |
|-------|-------------:|-------------:|
| `environmentLabel` | `planning-only-no-mongo` | same |
| `emergencyStopActive` | `null` | `null` |
| `stoppedReason` | `dry_run_planning_only` | same |
| `campaignSendsEnabled` | `false` | `false` |
| Candidates examined | 220 | 45 |
| Mongo connect | **none** | **none** |

`emergencyStopActive: null` correctly signals that planning-only **does not check** the stop latch (does not imply stop inactive).

Planning output `dailyLimitEffective: 10` reflects the runner clamping the requested dailyLimit parameter to the **lifetime authorised-recipient cap** (default 10). It is **not** evidence of a 10-emails-per-day campaign policy.

No tokens, ledger, quota, sender, or Resend activity.

---

## 4. Current production audience (read-only)

Measured with current Cat2/Cat3 source predicates via `MONGODB_AUDIT_URI` (`.tmp/finalCampaignAudienceAudit.ts`).

| Metric | Count | vs prior recon (10 Dec) |
|--------|------:|--------------------------:|
| Cat3 eligible posters | **191** | 0 |
| Cat3 eligible jobs | **279** | 0 |
| Cat2 posters (after Cat3 exclusion) | **46** | 0 |
| Cat2 eligible jobs | **56** | 0 |
| Combined unique posters | **237** | 0 |
| Total eligible jobs | **335** | 0 |
| Cat3 multi-job posters | 42 | — |
| Wave overlap | 0 | — |
| State A / State B jobs | 279 / **0** | unchanged (backfill not executed) |
| Explicit `applicationUpdates:false` | **0** | — |
| Health-suppressed | **0** | — |
| Missing/invalid poster email | **0** | — |

Material differences vs last accepted reconciliation (**191 / 46 / 237 / 335**): **none**.

Exclusion diagnostics (not mutually exclusive; published-job context) include draft-status (~50) and age too young for Cat3 (~69). Poster identity remains `job.recruiter` only — no Company ownership requirement.

---

## 5. Emergency-stop status

| Source | Active? |
|--------|---------|
| Env `CAMPAIGN_SENDS_STOPPED=true` | **No** |
| DB latch `CampaignSendControl` (`legacy_validity_campaign_global_stop`) | **No** (document absent) |
| Sources agree | **Yes** (both inactive) |
| Effectively stopped | **No** |

Fail-closed on DB read error: **verified by source** (`isCampaignGloballyStopped` catch → `true`). Not re-broken live.

**Would production runner refuse to send right now?**

- Due to emergency stop: **No**
- Due to `CAMPAIGN_SENDS_ENABLED` not true: **Yes** (expected pre-authorization)
- Cat3 additionally requires `LEGACY_VALIDITY_CAT3_APPROVED=true`

Stop state was **not** modified.

---

## 6. Remaining quota and capacity

### Lifetime authorised-recipient cap (campaign-level)

- `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` is a **campaign-lifetime** authorised-recipient cap, **not** a daily sending limit.
- When unset, the effective default is **10** recipients for the pilot.
- Once 10 recipients have been authorised, the campaign **cannot** progress beyond that total without an explicitly approved increase.
- Raising the lifetime cap does **not** raise daily quota limits.
- The current pilot does **not** allow repeated batches of 10 each day.

### Daily sending limits (separate)

| Limit | Value |
|-------|------:|
| Provider hard limit | 100/day |
| Operational ceiling | 85/day |
| Critical reserve | 15/day |
| Campaign daily hard cap | 75/day |

**UTC day `2026-12-10`:** no `ResendAccountQuotaDay` document → treated as **0 used**.

| Capacity | Value |
|----------|------:|
| Campaign used | 0 |
| Total used | 0 |
| `min(75 − campaign_used, 85 − total_used)` | **75** |
| Campaign budget day / pilot budget / ledger rows | none |

The **75/day** figure is only the theoretical campaign daily hard-cap maximum. Actual daily capacity may be lower due to existing account usage, campaign usage, operational limits, or other gates. Minimum sending-day calculations below assume the full 75/day is available on each sending day.

### Schedule: lifetime authorisation vs daily throughput

| Scenario | Lifetime authorised-recipient cap required | Minimum sending days at 75/day (theoretical) |
|----------|-------------------------------------------:|---------------------------------------------:|
| Initial pilot | **10** | **1** |
| Full Cat3 audience | **191** | **3** |
| Combined Cat3 + Cat2 audience | **237** | **4** |

Notes:

- The 10-recipient lifetime pilot cap permits the **initial batch only**.
- It does **not** permit repeated batches of 10 each day.
- Full Cat3 delivery requires the lifetime authorised-recipient cap to be raised to **at least 191**.
- Full combined delivery requires it to be raised to **at least 237**.
- Do **not** interpret 191 (or 237) recipients as sendable at “10 per day” under the current lifetime cap of 10.

Remaining calendar time at rehearsal: ~**13.5 days** until 2026-12-24T00:00:00.000Z. Theoretical throughput at 75/day fits that window **only if** the lifetime cap is raised appropriately; the current lifetime cap of 10 does not unlock that schedule.

---

## 7. Proposed first batch (for separate approval)

| Item | Proposal |
|------|----------|
| Wave | **`cat3_confirm`** (Cat3 first; do not mix with Cat2 announcement) |
| Recipients | **10** (= current **lifetime** authorised-recipient pilot total) |
| Jobs represented | Determined at send-time prepare for those posters (subset of 279 Cat3 jobs) |
| Daily campaign hard cap (theoretical) | **75**/day (account/campaign quota); first pilot batch is limited by the **lifetime** cap of 10, not by a 10/day policy |
| Expected sending days for this batch | **1** (10 lifetime-authorised recipients fit in one day under theoretical daily capacity) |
| Remaining time to deadline | **~13.5 days** (to 2026-12-24T00:00:00.000Z); last confirmation day copy: **23 December 2026** |
| Dependencies | Enable send + Cat3 approval flags; separate `--send` authorization; monitor stop latch |
| Risks | Further sends require an approved lifetime-cap raise; all jobs State A (eligible); residual stop/health TOCTOU after provider boundary (accepted) |

This proposal does **not** reserve recipients, claim ledger rows, mint tokens, or send mail. First-batch GO is **not** general campaign authorisation.

---

## 8. Deadline and wording assessment

| Fact | Value |
|------|-------|
| Absolute deadline | **24 December 2026, 00:00 UTC** |
| Rehearsal remaining | ~13.51 days (~324 hours) |
| Last confirmation day (copy) | 23 December 2026 |

### Template review (source; not sent)

**Cat3 confirm / reminder** (`jobValidityCat3Campaign.ts`):

| Required meaning | Present? |
|------------------|----------|
| Explicit confirm of listed jobs | **Yes** |
| Confirmation extends validity by 90 days from confirm | **Yes** |
| Shared absolute deadline / expiry from 24 Dec | **Yes** (confirm-by + expire-from labels) |
| Later recipients have less calendar time | **Implied** by absolute dates (not a relative “14 days from receipt”) |
| Refresh/republish ≠ confirmation | **Not stated** — wording gap (informational) |
| Misleading “full 14-day response period” | **Not present** in templates (absolute dates used) |

**Cat2 announcement** (`jobValidityPolicyAnnouncement.ts`): policy notice only; no confirm links; no absolute campaign deadline (appropriate for announcement wave).

No templates were edited or sent.

---

## 9. Unresolved P0/P1 / incomplete checks

| Item | Severity | Notes |
|------|----------|-------|
| Implementation P0/P1 from this rehearsal | **None** | — |
| Full audience under lifetime pilot cap 10 | **Operational NO-GO** | Raise `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` (separate approval) |
| Republish ≠ confirm not in Cat3 copy | Informational | Optional copy fix outside this task |
| Stop fail-closed under live DB outage | Source-only | Not re-induced |
| Live Resend / send path | Not verified | By design (no provider calls) |

---

## 10. Verification class legend

| Finding | Class |
|---------|-------|
| Audience counts, stop latch absence, quota day absence, write refuse | **Verified by read-only production inspection** (`MONGODB_AUDIT_URI`) |
| URI pin, fixed campaign ID, stop fail-closed catch, caps 75/85/15, lifetime authorised-recipient cap semantics | **Verified by source-code inspection** |
| Planning-only no Mongo / stop null semantics | **Verified by live planning-only run** + prior tests |
| Provider acceptance / webhook reconcile under outage | **Not verified** (no Resend) |

---

## 11. Required final statement

No emails were sent. No tokens were minted. No campaign ledger or quota records were created or modified. No job records were changed. No emergency-stop state was changed. No source code, environment configuration or deployment was changed. This rehearsal does not authorise campaign execution.
