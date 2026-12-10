# Final provider-boundary safety audit — legacy validity campaign

**Date:** 10 December 2026  
**Scope:** Read-only source audit of the complete legacy validity campaign email path (runner → shared sender → Resend).  
**Restrictions observed:** No production/shared DB access, no Resend calls, no campaign execution, no code/test/env/git mutations.

## Verdict

**PASS — no unresolved P0/P1 launch blockers found**

Every production campaign send that reaches Resend must pass through `lib/email.ts` → `client.emails.send`. The prepared ledger path enforces poster identity, eligibility, preferences (Cat3 fail-closed), health suppression, ledger claim, campaign budget, account quota, submission fencing, and emergency-stop checks before that call. Residual races and platform-wide preference fail-open for non-Cat3 mail are documented as informational / P2 and do not authorize unauthorized, misdirected, duplicate, over-quota, or uncontrolled campaign delivery under the production runner.

---

## 1. Source inventory (inspected)

| Area | Path | Status |
|------|------|--------|
| Runner entry | `scripts/runLegacyValidityCampaign.ts` | Inspected |
| Runner CLI | `scripts/lib/legacyValidityCampaignRunnerCli.ts` | Inspected |
| Runner core | `lib/email/legacyValidityCampaignRunner.ts` | Inspected |
| Canary caller | `scripts/canaryPreparedCampaignSend.ts` | Inspected |
| Shared sender | `lib/email/sendLegacyValidityCampaign.ts` | Inspected (complete) |
| Provider choke | `lib/email.ts` (1205 lines) | Inspected (complete) |
| Poster email | `lib/email/resolveCampaignPosterEmail.ts` | Inspected |
| Cat2 eligibility | `lib/jobs/cat2EligibleJobs.ts` | Inspected |
| Cat3 eligibility | `lib/jobs/cat3EligibleJobs.ts` | Inspected |
| Cat3 prepare/mint | `lib/email/prepareCat3CampaignEmail.ts` | Inspected |
| Preferences | `lib/email/legacyValidityCampaignPreferences.ts` | Inspected |
| Health | `lib/email/recruiterEmailHealth.ts` + model | Inspected |
| Ledger | `lib/email/campaignEmailLedger.ts` + model | Inspected |
| Stop / gates | `lib/email/campaignSendControls.ts` + model | Inspected |
| Account quota | `lib/email/resendAccountQuota.ts` + models | Inspected |
| Webhook | `app/api/webhooks/resend/route.ts` + `processResendWebhook.ts` | Inspected |
| Admin stop/resume | `app/api/admin/campaign-send-control/**` | Inspected |
| Campaign constants | `lib/jobs/legacyValidityCampaign.ts` | Inspected |

**Repository-wide Resend send search:** the only `client.emails.send` / `emails.send` production call site is `lib/email.ts` (~line 980). Confirmed by source grep and `__tests__/lib/legacyCampaignLaunchControls.audit.test.ts`.

**Production callers of `runCampaignSendBatch` / `executePreparedCampaignLedgerSend`:**

1. `lib/email/legacyValidityCampaignRunner.ts` → production runner (fixed `LEGACY_VALIDITY_CAMPAIGN_ID`)
2. `scripts/canaryPreparedCampaignSend.ts` → temporary canary (not the launch runner)
3. Tests under `__tests__/lib/`

No API or cron route imports these functions (audit test enforced).

---

## 2. Call graph (send mode)

```
scripts/runLegacyValidityCampaign.ts
  → scripts/lib/legacyValidityCampaignRunnerCli.ts (parse argv; CAMPAIGN_RUN_CONFIRM)
  → lib/email/legacyValidityCampaignRunner.ts :: runLegacyValidityCampaign
       [async | Mongo R for stop/eligibility | fail-closed stop | no provider]
       → runCampaignSendBatch
            → executePreparedCampaignLedgerSend (per recipient, sequential)
                 → assertCampaignSendAuthorized
                 → evaluateCat2AnnouncementSendEligibility (announcement only)
                 → resolveCampaignPosterEmail
                 → isEmailSuppressedForCampaignSend
                 → evaluateCat3CampaignApplicationUpdates (Cat3 waves)
                 → prepareCampaignSendAttempt (ledger claim + campaign budget)
                 → guardCampaignProviderSubmission (wall clock)
                 → prepareCat3DigestEmailUnderClaim + acquireCampaignSubmissionFence (Cat3)
                 → sendEmail (lib/email.ts)
                      → Cat3 preference re-check (fail-closed)
                      → canSendEmail
                      → ensureReservationAndPinDay + reserveQuotaSlot (account quota)
                      → claimSubmitPrepared + build immutable payload
                      → assertCampaignProviderSubmissionAuthorized
                      → markProviderInflight (provider boundary CAS)
                      → isCampaignGloballyStopped (final pre-Resend)
                      → client.emails.send  ★ sole Resend choke
                      → markProviderAccepted | markProviderUncertain
                 → markCampaignLedgerSubmitted | Uncertain | Failed
```

### Stage table

| Stage | File::function | Async | Mongo | Fail mode | State transition | Provider? |
|-------|----------------|-------|-------|-----------|------------------|-----------|
| Runner stop peek | `legacyValidityCampaignRunner.ts::runLegacyValidityCampaign` | Y | R `CampaignSendControl` | Closed (treat stopped on throw) | Summary only | N |
| Auth gate | `campaignSendControls.ts::assertCampaignSendAuthorized` | Y | R stop latch | Closed | None | N |
| Cat2 eligibility | `cat2EligibleJobs` via send path | Y | R `Job` (+ Cat3 exclusion query) | Closed on lookup error | None | N |
| Poster email | `resolveCampaignPosterEmail` | Y | R `User` | Closed | None | N |
| Health suppress | `isEmailSuppressedForCampaignSend` | Y | R health | No row → allow; throw → aborts send | **No ledger write** (F4) | N |
| Cat3 prefs | `evaluateCat3CampaignApplicationUpdates` | Y | R prefs | Suppress / fail_closed | **No ledger write** pre-claim | N |
| Ledger+budget | `prepareCampaignSendAttempt` | Y | W ledger + budget day | Closed | → `claimed` + budget hold | N |
| Cat3 fence | `acquireCampaignSubmissionFence` | Y | W ledger | Closed | → `submit_fenced` | N |
| Account quota | `reserveQuotaSlot` / `markProviderInflight` | Y | W quota models | Closed | → reserved → `provider_inflight` | Boundary |
| Final stop | `isCampaignGloballyStopped` after inflight | Y | R | Closed (DB error → stopped) | May → uncertain (no Resend) | N if stopped |
| Resend | `lib/email.ts` `client.emails.send` | Y | — | Uncertain on throw/ambiguous | HTTP to provider | **Y** |
| Finalize | `markCampaignLedgerSubmitted` / Uncertain / Failed | Y | W | See §5 | Terminal ledger | N |

---

## 3. Recipient identity and destination integrity

| Check | Result | Evidence |
|-------|--------|----------|
| `job.recruiter` authoritative | Pass | Cat2/Cat3 filters use `{ recruiter: recruiterId }` only; no company owner gate |
| Resolver loads User by recruiterId | Pass | `resolveCampaignPosterEmail` → `User.findById(recruiterId).select('email')` |
| Destination from User.email | Pass | Normalized User email returned; never Company/contact |
| Caller email mismatch-only | Pass | `suppliedEmail` compared after normalize; never assigned to `to` |
| Missing/invalid/mismatch fail closed | Pass | Codes `POSTER_*`; retryable only for lookup failure |
| No company/operator fallback | Pass | Explicit comments + implementation; no alternate fields |
| Final Resend `to` = resolved poster | Pass | `sendEmail({ to: resolvedRecruiterEmail, ... })`; payload built from that `to` before inflight; frozen after validation |
| No later replacement | Pass | Payload immutable after `markProviderInflight`; sole send site uses frozen `emailPayload` |

**Canary:** recipients are poster User IDs only; email resolved inside the shared sender (same resolver). Operators cannot pair an arbitrary email with a poster ID.

---

## 4. Eligibility and suppression gates

### Cat2 (announcement)

- Send-time predicate in `lib/jobs/cat2EligibleJobs.ts` (published, not draft, null `validThrough`, no confirm/expire, age &lt; 90d at campaign start, live `closesAt`).
- Poster identity via `recruiter`.
- Cat3-first exclusion: `queryCat3EligibleJobIdsForRecruiter` — any Cat3 job → announcement ineligible.
- Invoked inside `executePreparedCampaignLedgerSend` **before** claim/budget/Resend.
- Lookup errors fail closed (`retryable` → `failed`, not submit).

### Cat3 (confirm / reminder)

- State A (`validThrough` null) ∨ State B (`validThrough === LEGACY_VALIDITY_GRACE_END`) in `cat3EligibleJobs.ts`.
- Poster-based; confirmed jobs excluded (`lastConfirmedAt` null); draft/expired/invalid date/closesAt gated.
- Content + eligibility re-checked under claim via `prepareCat3DigestEmailUnderClaim` (wall-clock; no caller `now`).
- Confirmed jobs drop out → `no_jobs` → ledger failed with budget release (pre-submit).

### Preferences

- Cat3 confirm/reminder: `evaluateCat3CampaignApplicationUpdates` **before claim** and again inside `sendEmail` (F3). Explicit `applicationUpdates: false` suppresses; missing doc → allow (documented default); lookup errors → `fail_closed` / `PREFERENCE_LOOKUP_FAILED`.
- Cat3 remains `CRITICAL_TRANSACTIONAL` so generic `canSendEmail` would always allow; F3 closes that hole for campaign events only. Unrelated CRITICAL mail unchanged.
- Cat2 announcement: `IMPORTANT_TRANSACTIONAL` → `canSendEmail` respects `applicationUpdates`. Preference DB errors in `canSendEmail` **fail open** (platform-wide behaviour). Not Cat3-scope; see finding I-02.

### Health

- Model statuses: `active`, `soft_bounce`, `hard_bounce`, `suppressed`, `needs_review`.
- Campaign suppress: `hard_bounce` | `suppressed` | `needs_review` (`soft_bounce` does **not** suppress until threshold promotes status).
- Pre-claim check returns `skipped_suppressed` **without** ledger mutation (F4) — cannot clear another worker’s claim.
- Residual race: health can flip after check / during provider HTTP — unavoidable; documented.

---

## 5. Ledger, budget, quota

| Property | Result |
|----------|--------|
| Fixed `LEGACY_VALIDITY_CAMPAIGN_ID` (`legacy-validity-2026-12`) | Production runner hardcodes; rejects item mismatch |
| Injectable `campaignId` on shared sender | Optional `input.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID` — see P2-01 |
| Claim ownership / dedupe | `buildCampaignDedupeKey(campaignId, wave, recruiterId)`; terminal statuses short-circuit |
| Duplicate invoke | Second invoke sees terminal / foreign claim; account reservation short-circuits `committed` / blocks `uncertain` |
| `submit_fenced` / `provider_inflight` | Cat3 digest fence; account quota CAS before Resend |
| Account quota before provider | `reserveQuotaSlot` → `claimSubmitPrepared` → `markProviderInflight` then Resend |
| Campaign budget vs account quota | Separate (`CampaignEmailBudgetDay` vs `ResendAccountQuotaDay`); linked via reservation / ledger release rules |
| Suppressed consume zero quota | Pre-claim suppress returns before `prepareCampaignSendAttempt`; post-claim suppress releases with `releaseBudgetIfPreSubmit` |
| Uncertain never auto-retried | `provider_inflight` / `uncertain` → `QUOTA_UNCERTAIN`; no second Resend |
| Provider accept classification | Requires Resend `data.id`; missing id → uncertain (not submitted) |
| Ledger finalize gap | If ledger write fails after accept, retry hits `committed` short-circuit (no second Resend); webhook can settle |
| Webhooks send mail? | **No** — reconcile ledger/health/quota only |

**Limits (enforced in `resendAccountQuota.ts` / gates):**

- Campaign hard cap: **75**/day (`CAMPAIGN_DAILY_HARD_CAP`)
- Operational ceiling: **85**/day (`ACCOUNT_OPERATIONAL_CEILING`)
- Critical reserve: **15**/day (`ACCOUNT_CRITICAL_RESERVE`)
- No operator override of these constants; pilot lifetime cap separate (`CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` / default 10)

**Check-then-act races (non-atomic but mitigated):**

1. Health/prefs between check and inflight → may send after late suppress (informational).
2. Stop after final check during HTTP → in-flight cannot be cancelled (informational).
3. Provider accept vs ledger `submitted` write → idempotent quota short-circuit + webhook reconcile (informational).

---

## 6. Emergency-stop and provider boundary

| Checkpoint | Behaviour |
|------------|-----------|
| Env `CAMPAIGN_SENDS_STOPPED=true` | Sync stop |
| DB `CampaignSendControl` latch | Async; **fail closed** on read error (`isCampaignGloballyStopped` → `true`) |
| Runner initial | Send mode returns `campaign_stopped` if active |
| Per-recipient `assertCampaignSendAuthorized` | Blocks before claim |
| `prepareCampaignSendAttempt` unauthorized | `campaign_stopped` |
| Pre-inflight `assertCampaignProviderSubmissionAuthorized` | Releases pre-provider quota if owned |
| Post-`provider_inflight` stop re-check | Marks **uncertain**, does **not** call Resend, does **not** release account quota (`providerCallStartedAt` set) |
| In-flight HTTP after check | Cannot cancel; outcome must not be forged as cancelled |

**Admin API:**

- `POST .../stop` — `requireRole(admin)` + `assertAdminSameOrigin`; body `{ note? }`
- `POST .../resume` — same auth; requires `confirm: 'RESUME_CAMPAIGN_SENDS'` + non-empty note; clears DB latch only; does **not** reset quota/ledger; env stop may still block

**Distinction:** pre-boundary refusals release campaign budget when safe; post-`provider_inflight` refusals retain account quota and mark uncertain.

---

## 7. Provider response and webhooks

| Question | Answer from code |
|----------|------------------|
| Provider acceptance | Resend result with no `error` **and** non-empty `data.id` → `markProviderAccepted` → outcome `submitted` |
| Missing message id | `QUOTA_UNCERTAIN` — not submitted |
| Timeout / connection reset after transmit | `catch` → `markProviderUncertain` — terminal for auto-send |
| Uncertain auto-retry? | No — subsequent `sendEmail` returns uncertain for inflight/uncertain rows |
| Webhook reconcile uncertain? | Yes via `markCampaignLedgerSettledFromWebhook` / `reconcileWebhookEmailSent` — **no outbound send** |
| Webhook idempotency | Svix id + event lease + effect dedupe; mismatches quarantined |
| Webhook can send email? | **No** (`processResendWebhook.ts` has no `sendEmail` / `emails.send`) |
| Failed webhook → duplicate send? | No — outbound path independent; uncertain blocks auto Resend |

**Gap:** durable ledger `submitted` can lag provider accept; mitigated by quota `committed` short-circuit + webhook settlement. Not a duplicate-send path.

**Not verifiable without live provider:** actual Resend HTTP timing, Svix delivery latency, idempotency-key behaviour under Resend outages.

---

## 8. Findings

| ID | Severity | File / function | Evidence | Failure scenario | Blocks launch? | Minimum correction |
|----|----------|-----------------|----------|------------------|----------------|--------------------|
| P2-01 | P2 | `sendLegacyValidityCampaign.ts::executePreparedCampaignLedgerSend` | `campaignId = input.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID` | Non-runner caller (e.g. canary `CANARY_CAMPAIGN_ID`) can use alternate ledger/budget namespace while still gated by campaign auth + account quota | No | Keep runner hardcode; delete canary post-rehearsal; optionally assert fixed ID inside sender for launch |
| P2-02 | P2 | `lib/email.ts` Resend call | No explicit request timeout wrapper | Hung HTTP stalls worker; on eventual failure → uncertain (safe) | No | Optional AbortSignal/timeout → uncertain |
| P2-03 | P2 | `scripts/canaryPreparedCampaignSend.ts` | Uses `mongoose.connect` without runner URI pin pattern | Wrong DB if misconfigured env (canary already refuses prod URI path) | No | Align with runner pin or delete canary |
| P2-04 | P2 | `recruiterEmailHealth.ts::isEmailSuppressedForCampaignSend` | No try/catch around health Mongo read | DB error throws out of `executePreparedCampaignLedgerSend` (send aborts, but outcome is unclean vs typed `failed`) | No | Wrap lookup → typed fail-closed `failed` / retryable |
| P2-05 | P2 | `executePreparedCampaignLedgerSend` Cat2 gate | Announcement eligibility accepts caller `input.now` | Clock skew on shared API (Cat3 mint forces wall-clock) | No | Ignore caller `now` in production announcement path |
| I-01 | Informational | `lib/email.ts` post-inflight stop | Documented residual race | Stop flips during Resend RTT → email may still send | No | Accept; operational monitoring |
| I-02 | Informational | `canSendEmail` catch | Fail-open on preference DB errors for non-Cat3 | Cat2 announcement could send during prefs outage despite opt-out | No | Accepted platform behaviour; Cat3 separately fail-closed (F3) |
| I-03 | Informational | Health pre-claim vs inflight | TOCTOU | Late hard-bounce after check | No | Accept |
| I-04 | Informational | Accept vs ledger finalize | `markCampaignLedgerSubmitted` after Resend | Transient ledger lag; retry does not re-call Resend | No | Webhook reconcile |
| I-05 | Informational | Announcement path | No digest `acquireCampaignSubmissionFence` | Relies on ledger claim + account quota fence | No | By design |
| I-06 | Informational | Soft bounce | Not campaign-suppressed until status promotion | Soft-bounce recipients may still receive campaign mail | No | By design (threshold) |
| I-07 | Informational | `processResendWebhook.ts` → reference bounce | Webhook may call `sendEmail` for `reference_email_bounced` only | Not a campaign blast path; campaign ledger/quota reconcile never calls Resend | No | Out of campaign-send scope; keep separated |

**No P0 findings.**  
**No P1 findings requiring launch deferral.**

---

## 9. Tests and evidence

### Tests run (local, 10 Dec 2026)

```bash
cd chickenloop && npx jest \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/campaignSendControls.test.ts \
  __tests__/lib/campaignEmergencyStop.test.ts \
  __tests__/lib/legacyCampaignLaunchControls.audit.test.ts \
  __tests__/lib/resolveCampaignPosterEmail.test.ts \
  __tests__/lib/legacyValidityCampaignPreferences.test.ts \
  __tests__/lib/legacyValidityCampaignRunner.test.ts \
  __tests__/lib/cat3EligibleJobs.test.ts \
  __tests__/lib/cat2EligibleJobs.test.ts \
  __tests__/scripts/canaryPreparedCampaignSend.test.ts \
  --no-coverage
```

**Result:** `Test Suites: 10 passed, 10 total` · `Tests: 190 passed, 190 total`

### Safety property → test map

| Property | Primary tests |
|----------|---------------|
| Sole Resend choke in `lib/email.ts` | `legacyCampaignLaunchControls.audit.test.ts` |
| Live `sendLegacyValidityCampaignMessage` refuses | same |
| No API/cron imports prepared send | same |
| Caps 75 / 85 / 15 | same + `resendAccountQuota` / ledger quota suites |
| Poster email integrity | `resolveCampaignPosterEmail.test.ts` |
| Cat3 prefs fail-closed / suppress | `legacyValidityCampaignPreferences.test.ts` |
| Stop fail-closed + resume token | `campaignEmergencyStop.test.ts`, `campaignSendControls.test.ts` |
| Ledger / uncertain / suppress / quota | `sendCampaignLedger.quota.test.ts` |
| Runner fixed campaign ID / full audience | `legacyValidityCampaignRunner.test.ts` |
| Cat2 / Cat3 predicates | `cat2EligibleJobs.test.ts`, `cat3EligibleJobs.test.ts` |
| Canary auth documentation | `canaryPreparedCampaignSend.test.ts` |

### Inspected but not run in this pass

- `__tests__/lib/campaignEmailLedger.test.ts`
- `__tests__/lib/resendAccountQuota.test.ts`
- `__tests__/lib/sendEmail.quota.test.ts`
- `__tests__/lib/cat3CampaignHarden.test.ts`
- `__tests__/lib/sendEmailIdempotency.test.ts`

### Verification classes

| Class | Coverage |
|-------|----------|
| Tests actually run | 190 across 10 suites above |
| Tests inspected, not run | Ledger/quota/idempotency/harden suites listed |
| Source-only | Webhook non-send, payload freeze, sole `emails.send` |
| Needs live provider | Resend RTT, Svix delivery, real idempotency under outage |

---

## 10. Deliverables

- This report: `docs/FINAL_CAMPAIGN_PROVIDER_BOUNDARY_AUDIT_2026-12-10.md`
- Source package: `docs/FINAL_CAMPAIGN_PROVIDER_BOUNDARY_SOURCE_REVIEW_2026-12-10.zip`  
  (complete critical sources, tests, inventory, SHA256 manifest; secrets/PII redacted where present)

---

## 11. Explicit non-actions

No production execution, canary send, token mint, ledger/quota mutation, emergency-stop change, env/`JOB_EXPIRY_ENFORCE` change, deploy, or git operations were performed. Production send remains separately unauthorized.
