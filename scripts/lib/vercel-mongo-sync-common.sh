#!/usr/bin/env bash
# Shared safeguards for Vercel Mongo env sync scripts.
# Does not print secret values. Sourced by sync-vercel-*.sh / quick-sync-vercel.sh.

vercel_mongo_sync_resolve_cli() {
  if command -v vercel &>/dev/null; then
    VERCEL_CMD="vercel"
  elif [ -f "node_modules/.bin/vercel" ]; then
    VERCEL_CMD="npx vercel"
  else
    echo "Error: Vercel CLI not found. Install with: npm install --save-dev vercel" >&2
    return 1
  fi
}

vercel_mongo_sync_load_local_env() {
  ENV_FILE="${1:-.env.local}"
  if [ ! -f "$ENV_FILE" ]; then
    echo "Error: $ENV_FILE not found." >&2
    return 1
  fi
  # Load without echoing values
  set -a
  # shellcheck disable=SC1090
  source <(grep -E '^(MONGODB_URI|JWT_SECRET)=' "$ENV_FILE" | sed 's/\r$//')
  set +a
  if [ -z "${MONGODB_URI:-}" ]; then
    echo "Error: MONGODB_URI is not set in $ENV_FILE" >&2
    return 1
  fi
}

vercel_mongo_sync_parse_args() {
  VERCEL_SYNC_TARGET=""
  VERCEL_SYNC_EXTRA_ARGS=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --target=*)
        VERCEL_SYNC_TARGET="${1#--target=}"
        ;;
      --target)
        shift
        VERCEL_SYNC_TARGET="${1:-}"
        ;;
      --i-understand-production-mongo-sync)
        VERCEL_SYNC_EXTRA_ARGS+=("$1")
        ;;
      *)
        echo "Error: unknown argument: $1" >&2
        echo "Usage: $0 --target=preview|development|production [--i-understand-production-mongo-sync]" >&2
        return 1
        ;;
    esac
    shift
  done
  if [ -z "$VERCEL_SYNC_TARGET" ]; then
    echo "Error: explicit --target=preview|development|production is required." >&2
    echo "Production changes are refused by default." >&2
    return 1
  fi
}

vercel_mongo_sync_assert_uri() {
  local check_overwrite="${1:-false}"
  npx tsx scripts/lib/assertVercelMongoSync.ts \
    --target="$VERCEL_SYNC_TARGET" \
    --check-overwrite="$check_overwrite" \
    "${VERCEL_SYNC_EXTRA_ARGS[@]}"
}

vercel_mongo_sync_var_exists() {
  local name="$1"
  local target="$2"
  # vercel env ls output may include the variable name; never print full values
  if $VERCEL_CMD env ls "$target" 2>/dev/null | grep -E "^${name}[[:space:]]" >/dev/null; then
    return 0
  fi
  if $VERCEL_CMD env ls 2>/dev/null | grep -E "^${name}[[:space:]].*${target}" >/dev/null; then
    return 0
  fi
  return 1
}

vercel_mongo_sync_push_mongodb_uri() {
  local target="$1"
  if vercel_mongo_sync_var_exists "MONGODB_URI" "$target"; then
    if [ "${CONFIRM_VERCEL_ENV_OVERWRITE:-}" != "overwrite" ]; then
      echo "Error: MONGODB_URI already exists on Vercel ($target)." >&2
      echo "Re-run with CONFIRM_VERCEL_ENV_OVERWRITE=overwrite after deliberate review." >&2
      return 1
    fi
    npx tsx scripts/lib/assertVercelMongoSync.ts \
      --target="$target" \
      --check-overwrite=true \
      "${VERCEL_SYNC_EXTRA_ARGS[@]}" >/dev/null
    $VERCEL_CMD env rm MONGODB_URI "$target" --yes >/dev/null 2>&1 || true
  fi
  # Pipe value without echoing it to the terminal
  printf '%s' "$MONGODB_URI" | $VERCEL_CMD env add MONGODB_URI "$target" >/dev/null
  echo "MONGODB_URI updated for Vercel target: $target (value not printed)."
}

vercel_mongo_sync_push_jwt_optional() {
  local target="$1"
  if [ -z "${JWT_SECRET:-}" ]; then
    return 0
  fi
  if vercel_mongo_sync_var_exists "JWT_SECRET" "$target"; then
    if [ "${CONFIRM_VERCEL_ENV_OVERWRITE:-}" != "overwrite" ]; then
      echo "Error: JWT_SECRET already exists on Vercel ($target)." >&2
      echo "Re-run with CONFIRM_VERCEL_ENV_OVERWRITE=overwrite after deliberate review." >&2
      return 1
    fi
    $VERCEL_CMD env rm JWT_SECRET "$target" --yes >/dev/null 2>&1 || true
  fi
  printf '%s' "$JWT_SECRET" | $VERCEL_CMD env add JWT_SECRET "$target" >/dev/null
  echo "JWT_SECRET updated for Vercel target: $target (value not printed)."
}
