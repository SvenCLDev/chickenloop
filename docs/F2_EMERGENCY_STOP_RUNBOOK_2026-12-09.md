# F2 — Legacy Campaign Emergency Stop Runbook

**Audience:** Administrators / on-call  
**Control key:** `legacy_validity_campaign_global_stop`  
**Scope:** Stops new legacy validity **campaign** provider submissions (announcement + Cat3). Does not stop ordinary transactional email.

---

## Check status

```http
GET /api/admin/campaign-send-control
Cookie: <admin session>
```

Interpret:

| Field | Meaning |
|-------|---------|
| `dbStopped` | Mongo latch `stopped: true` |
| `envStopped` | `CAMPAIGN_SENDS_STOPPED=true` |
| `effectivelyStopped` | Either of the above |
| `resumeBlockedByEnv` | DB resume alone would not fully unblock if env is still set |
| `stoppedAt` / `stoppedByEmail` | Who activated the DB latch |

---

## Activate stop

```http
POST /api/admin/campaign-send-control/stop
Origin: https://<your-production-host>
Content-Type: application/json

{ "note": "optional reason" }
```

- Admin session required.
- Same-origin `Origin` header required.
- Idempotent: repeated calls keep the **original** `stoppedAt` / `stoppedBy*`.

**Verify:** GET again → `dbStopped: true`, `effectivelyStopped: true`. Confirm a dry canary/batch attempt refuses with `campaign_stopped` / `CAMPAIGN_STOPPED` (do not send live mail to verify in production unless authorised).

---

## Resume

```http
POST /api/admin/campaign-send-control/resume
Origin: https://<your-production-host>
Content-Type: application/json

{
  "note": "required non-empty reason",
  "confirm": "RESUME_CAMPAIGN_SENDS"
}
```

- Clears **DB latch only**.
- If `resumeBlockedByEnv` is true, also clear/redeploy without `CAMPAIGN_SENDS_STOPPED=true`.
- Never auto-resumes on restart or reconnect.

---

## Environment fallback (admin API unavailable)

1. Set `CAMPAIGN_SENDS_STOPPED=true` (may require Vercel redeploy/restart), **or**
2. Ensure `CAMPAIGN_SENDS_ENABLED` is not exactly `true`, **or**
3. As last resort with Mongo access: upsert `CampaignSendControl` with `key: legacy_validity_campaign_global_stop`, `stopped: true` (prefer the admin API when available).

---

## When MongoDB is unavailable

`isCampaignGloballyStopped()` **fail-closes**: campaign sends are treated as stopped. Ordinary non-campaign mail is unaffected by this latch read.

---

## Already-inflight submissions

- Stop **cannot cancel** a Resend HTTP request already in flight.
- If stop is seen **after** account-quota `provider_inflight` but **before** Resend is called: Resend is skipped; account reservation is marked **uncertain** (release forbidden); campaign ledger maps `CAMPAIGN_STOPPED` and may release pre-submit campaign budget.
- Residual race: stop flipped after the final DB check but during the Resend round-trip → treat outcome as accepted or uncertain per normal provider handling; do not assume cancel.

---

## What this does not do

- Does not change Cat3 eligibility or preference policy.
- Does not send or recall email via Resend.
- Does not clear env gates.
- Webhooks remain reconciliation-only.
