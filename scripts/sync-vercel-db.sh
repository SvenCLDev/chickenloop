#!/usr/bin/env bash
#
# Sync local MongoDB-related env to ONE explicit Vercel target.
# Does NOT copy local chickenloop_dev into Production.
#
# Usage:
#   ./scripts/sync-vercel-db.sh --target=preview
#   ./scripts/sync-vercel-db.sh --target=development
#   CONFIRM_VERCEL_PRODUCTION_MONGO=chickenloop \
#     ./scripts/sync-vercel-db.sh --target=production --i-understand-production-mongo-sync
#
# Redeploy is opt-in: pass --redeploy (never implied for production).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/vercel-mongo-sync-common.sh
source "$SCRIPT_DIR/lib/vercel-mongo-sync-common.sh"

REDEPLOY=false
ARGS=()
for arg in "$@"; do
  if [ "$arg" = "--redeploy" ]; then
    REDEPLOY=true
  else
    ARGS+=("$arg")
  fi
done

echo "Syncing Vercel MongoDB env (single target)"
echo "========================================="
echo ""

vercel_mongo_sync_parse_args "${ARGS[@]}"
vercel_mongo_sync_load_local_env ".env.local"
vercel_mongo_sync_resolve_cli

if ! $VERCEL_CMD whoami &>/dev/null; then
  echo "Error: not logged in to Vercel. Run: $VERCEL_CMD login" >&2
  exit 1
fi

vercel_mongo_sync_assert_uri false

echo "Target: $VERCEL_SYNC_TARGET (secrets not printed)"
vercel_mongo_sync_push_mongodb_uri "$VERCEL_SYNC_TARGET"
vercel_mongo_sync_push_jwt_optional "$VERCEL_SYNC_TARGET"

if [ "$REDEPLOY" = true ]; then
  if [ "$VERCEL_SYNC_TARGET" = "production" ]; then
    echo "Error: refusing automatic production redeploy from this script. Redeploy from the Vercel dashboard." >&2
    exit 1
  fi
  echo "Triggering non-production redeploy..."
  $VERCEL_CMD
fi

echo "Done."
