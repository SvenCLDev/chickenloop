#!/usr/bin/env bash
#
# Sync selected env vars from local .env.local to ONE explicit Vercel target.
# Production is refused by default.
#
# Usage:
#   ./scripts/sync-vercel-env.sh --target=preview
#   ./scripts/sync-vercel-env.sh --target=development
#   CONFIRM_VERCEL_PRODUCTION_MONGO=chickenloop \
#     ./scripts/sync-vercel-env.sh --target=production --i-understand-production-mongo-sync
#   CONFIRM_VERCEL_ENV_OVERWRITE=overwrite ./scripts/sync-vercel-env.sh --target=preview
#
# Does not print secret values. Does not run automatically against Production.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/vercel-mongo-sync-common.sh
source "$SCRIPT_DIR/lib/vercel-mongo-sync-common.sh"

echo "Syncing environment variables to Vercel"
echo "======================================="
echo "Production Mongo sync is refused unless explicitly authorised."
echo ""

vercel_mongo_sync_parse_args "$@"
vercel_mongo_sync_load_local_env ".env.local"
vercel_mongo_sync_resolve_cli

if ! $VERCEL_CMD whoami &>/dev/null; then
  echo "Error: not logged in to Vercel. Run: $VERCEL_CMD login" >&2
  exit 1
fi

# Validate URI + target (and production authorisation) before any Vercel mutation
vercel_mongo_sync_assert_uri false

echo "Target Vercel environment: $VERCEL_SYNC_TARGET"
echo "MONGODB_URI fingerprint will not be printed."
echo ""

vercel_mongo_sync_push_mongodb_uri "$VERCEL_SYNC_TARGET"
vercel_mongo_sync_push_jwt_optional "$VERCEL_SYNC_TARGET"

echo "Done. Verify hosts in the Vercel dashboard (Production must use chickenloop-db.iskyisd.mongodb.net)."
