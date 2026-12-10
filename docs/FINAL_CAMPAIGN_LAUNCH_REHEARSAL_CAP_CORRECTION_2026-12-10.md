# Change report — Launch rehearsal cap vs daily quota correction

**Date:** 10 December 2026  
**Scope:** Documentation-only correction of the final launch rehearsal artifacts.

## Files modified

1. `docs/FINAL_CAMPAIGN_LAUNCH_REHEARSAL_2026-12-10.md`
2. `docs/_final_campaign_launch_rehearsal_aggregates_2026-12-10.json`

## What was corrected

1. **Lifetime vs daily distinction** — Documented that `CAMPAIGN_AUTHORIZED_RECIPIENT_CAP` (default **10** when unset) is a **campaign-lifetime** authorised-recipient total, not a daily sending allowance.
2. **Removed incorrect schedule arithmetic** — Deleted the misleading “191 @ 10/day = 20 days” and “237 @ 10/day = 24 days” calculations.
3. **Replaced schedule table** — Lifetime authorisation required vs minimum sending days at theoretical **75/day**:
   - Initial pilot: lifetime cap **10**, **1** day
   - Full Cat3: lifetime cap **191**, **3** days
   - Combined: lifetime cap **237**, **4** days
4. **Clarified 75/day** — Labelled as theoretical campaign daily hard-cap maximum; not a guaranteed available rate.
5. **GO / NO-GO language** — Retained conditional GO for a first Cat3 batch of ≤10 lifetime recipients; NO-GO for full audience under lifetime cap 10; stated that first-batch GO is not general campaign authorisation; separate approval required to raise the cap or send beyond pilot.
6. **JSON `capacityPlan` / `recommendation` / `proposedFirstBatch`** — Replaced `daysForCat3AtPilot10` / `daysForCombinedAtPilot10` / `maxDailySends` with explicit lifetime-cap fields (`authorizedRecipientCapType: "campaign_lifetime"`, `cat3LifetimeCapRequired`, `combinedLifetimeCapRequired`, `daysForCat3At75PerDay`, etc.).
7. **Planning `dailyLimitEffective: 10` note** — Clarified that the observed planning output clamps dailyLimit to the lifetime cap and is not a 10/day policy.

## Preserved unchanged

- Audience counts (191 / 46 / 237 / 335)
- Rehearsal timestamps
- Quota readings (remaining capacity 75; zero usage on 2026-12-10)
- Emergency-stop readings
- Connection / configuration evidence
- Original companion evidence files (controls JSON, audience raw JSON, prior ZIP)

## Not performed

No application source, tests, env/flags, database access, campaign runner, Resend, deploy, or Git operations.
