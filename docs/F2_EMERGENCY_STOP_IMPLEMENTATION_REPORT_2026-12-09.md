# F2 — Emergency Stop Implementation Report

**Date:** 2026-12-09  
**Status:** Implemented and isolated-tested. No DB/Resend/campaign/Git/deploy activity.  
**Plan:** `docs/F2_EMERGENCY_STOP_IMPLEMENTATION_PLAN_2026-12-09.md`  
**Runbook:** `docs/F2_EMERGENCY_STOP_RUNBOOK_2026-12-09.md`

---

## 1. Summary

Operational emergency stop for the legacy validity campaign is now writable via admin APIs against the existing `CampaignSendControl` singleton. Existing per-recipient and pre-inflight stop reads are preserved. A final pre-Resend re-check was added for `explicitQuotaClass === 'campaign'`. Resume is explicit, confirmed, and audited on the control document.

---

## 2. Files changed

| File | Role |
|------|------|
| `models/CampaignSendControl.ts` | Additive actor/timestamp fields |
| `lib/email/campaignSendControls.ts` | `activate` / `clear` / `get` helpers; re-export key |
| `lib/adminSameOrigin.ts` | **New** — same-origin guard for admin POSTs |
| `app/api/admin/campaign-send-control/route.ts` | **New** — GET status |
| `app/api/admin/campaign-send-control/stop/route.ts` | **New** — POST activate |
| `app/api/admin/campaign-send-control/resume/route.ts` | **New** — POST resume |
| `lib/email.ts` | Post-`provider_inflight` stop re-check before Resend |
| `lib/email/campaignEmailLedger.ts` | Optional prepare-path stop refuse |
| `lib/email/sendLegacyValidityCampaign.ts` | Map prepare `campaign_unauthorized` → `campaign_stopped` |
| `__tests__/lib/campaignEmergencyStop.test.ts` | **New** helper tests |
| `__tests__/lib/adminSameOrigin.test.ts` | **New** |
| `__tests__/api/admin-campaign-send-control.test.ts` | **New** route tests |
| `__tests__/lib/sendEmail.quota.test.ts` | Post-inflight stop + ordinary email ignore stop |
| `__tests__/lib/sendCampaignLedger.quota.test.ts` | Stop / batch / recovery cases |
| `docs/F2_EMERGENCY_STOP_RUNBOOK_2026-12-09.md` | Ops runbook |
| `docs/F2_EMERGENCY_STOP_IMPLEMENTATION_REPORT_2026-12-09.md` | This report |

---

## 3. Endpoint behaviour

### `GET /api/admin/campaign-send-control`

- Auth: `requireRole(request, ['admin'])`
- Returns: `dbStopped`, `envStopped`, `effectivelyStopped`, `resumeBlockedByEnv`, activation/clear audit fields, `documentExists`
- No secrets

### `POST /api/admin/campaign-send-control/stop`

- Auth admin + **same-origin**
- Body: `{ note?: string }` only (max 500 chars)
- Atomic activate; idempotent without erasing original `stoppedAt` / `stoppedBy*`

### `POST /api/admin/campaign-send-control/resume`

- Auth admin + **same-origin**
- Body: `{ note: string, confirm: 'RESUME_CAMPAIGN_SENDS' }` only
- Clears DB latch; warns if env still blocks
- Single admin may resume; actor + reason persisted

---

## 4. Security controls

- Established admin session auth (`requireRole` + DB role reload).
- Same-origin: require `Origin`; reject `Sec-Fetch-Site: cross-site|none`; match request origin / host / configured site URL.
- Strict body allowlists; no credential leakage in 500 responses.
- Durable audit on `CampaignSendControl` (primary). AuditLog extension deferred (not sole record).

---

## 5. Provider-boundary behaviour (post-inflight)

**Invariant examined:** After `markProviderInflight`, `providerCallStartedAt` is set and `releaseQuotaReservation` refuses release.

**When stop is observed after inflight and before Resend:**

1. Do **not** call Resend.
2. Call `markProviderUncertain` (account quota cannot be released).
3. Return `code: CAMPAIGN_STOPPED`, `outcome: 'failed'` (provider was **not** contacted; campaign ledger may release pre-submit campaign budget via existing `CAMPAIGN_STOPPED` path).
4. Automatic campaign retry of `uncertain` ledger rows remains blocked (`skipped_terminal`). Account uncertain reservation also blocks re-send on the same dedupe key until reconciled.

**Unavoidable race:** Stop flipped after the final DB check but during/after the Resend HTTP call cannot be cancelled. Outcomes follow normal accepted / uncertain handling.

---

## 6. Sender coverage

| Path | Protected? |
|------|------------|
| Announcement | Yes (execute start + provider + pre-Resend + prepare hygiene) |
| Cat3 confirm / reminder | Yes (same; Cat3 still needs approval env when not stopped) |
| Batch | Yes (`stopBatch` / `stoppedReason: campaign_stopped`) |
| Canary prepared send | Yes (same helpers / `sendEmail` campaign class) |
| Retry of non-terminal rows | Yes (re-enters gates) |
| Uncertain “recovery” | No auto-resend; remains skipped |
| Webhooks | Unchanged reconciliation-only |
| Ordinary transactional | Unaffected (no campaign class → no latch check) |

---

## 7. Tests executed (actual)

```bash
cd chickenloop && npx jest \
  __tests__/lib/campaignEmergencyStop.test.ts \
  __tests__/lib/adminSameOrigin.test.ts \
  __tests__/api/admin-campaign-send-control.test.ts \
  __tests__/lib/sendEmail.quota.test.ts \
  __tests__/lib/sendCampaignLedger.quota.test.ts \
  __tests__/lib/sendEmailOutcome.test.ts \
  --runInBand --forceExit
```

**Result:** `Test Suites: 6 passed, 6 total` — `Tests: 55 passed, 55 total`

Mocks only — **no** real MongoDB concurrency or Resend coverage claimed. F1 suppression tests in the same suites still passed.

---

## 8. Review confirmations

- Preference policy unchanged.
- Cat3 eligibility unchanged.
- No campaign activation / batches / tokens.
- No Resend or Mongo connections during implementation.
- No feature-flag/env changes applied.
- No Git operations.
- No admin UI built.

---

## 9. Limitations and remaining risks

1. Cannot cancel in-flight Resend HTTP.
2. Post-inflight abort leaves **account quota uncertain** (by design of existing fence); may need manual reconciliation before the same dedupe key can send again after resume.
3. Env stop still needs process restart on typical Vercel deploys; DB latch is the no-redeploy path.
4. Same-origin depends on correct public URL / Host configuration.
5. AuditLog entity enum not extended; control document is the durable audit source.
6. Mocked tests do not prove multi-node Mongo upsert races.

---

## 10. Final verdict

**F2 implemented and adequately covered by isolated tests.** Ready for independent review. Stopped after F2 — no Cat3 eligibility, F3, or campaign testing performed.
