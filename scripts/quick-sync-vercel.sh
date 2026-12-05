#!/usr/bin/env bash
#
# Quick sync of local Mongo env to ONE explicit non-default Vercel target.
# Production is refused by default (same guards as sync-vercel-env.sh).
#
# Usage:
#   ./scripts/quick-sync-vercel.sh --target=preview
#   ./scripts/quick-sync-vercel.sh --target=development
#
# This script will not run without --target. It will not push chickenloop_dev
# to Production.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/vercel-mongo-sync-common.sh
source "$SCRIPT_DIR/lib/vercel-mongo-sync-common.sh"

echo "Quick Sync: local env → Vercel (explicit target only)"
echo "===================================================="
echo ""

vercel_mongo_sync_parse_args "$@"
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

echo "Done. Prefer the Vercel dashboard for Production MongoDB secrets."
