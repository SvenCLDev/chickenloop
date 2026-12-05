#!/bin/bash

# MongoDB Restore Script for Chickenloop
# This script restores a backup to a DEVELOPMENT MongoDB database only.
# Never targets production: the target database must be chickenloop_dev and the
# production Atlas host / "chickenloop" database name are refused.
#
# Target: MONGODB_RESTORE_URI if set (explicit), otherwise mongodb://localhost:27017.
# MONGODB_URI is intentionally not read here.

set -e

# Configuration
DB_NAME="chickenloop_dev"
PROD_HOST="chickenloop-db.iskyisd.mongodb.net"
PROD_DB_NAME="chickenloop"
RESTORE_URI="${MONGODB_RESTORE_URI:-mongodb://localhost:27017}"

# Refuse production targets (never print the URI: it may contain credentials)
RESTORE_URI_LOWER=$(printf '%s' "$RESTORE_URI" | tr '[:upper:]' '[:lower:]')
case "$RESTORE_URI_LOWER" in
    *"$PROD_HOST"*)
        echo "Error: refusing to restore to the production host." >&2
        exit 1
        ;;
esac
# Reject a URI that names the production database in its path
RESTORE_URI_PATH=$(printf '%s' "$RESTORE_URI" | sed -E 's#^[a-zA-Z+]+://[^/]*/?##; s#\?.*$##')
if [ "$RESTORE_URI_PATH" = "$PROD_DB_NAME" ]; then
    echo "Error: refusing to restore into the production database name '$PROD_DB_NAME'." >&2
    exit 1
fi
if [ -n "$RESTORE_URI_PATH" ] && [ "$RESTORE_URI_PATH" != "$DB_NAME" ]; then
    echo "Error: MONGODB_RESTORE_URI database must be '$DB_NAME' (or omit the database)." >&2
    exit 1
fi

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

echo -e "${GREEN}🔄 MongoDB Restore Script${NC}"
echo "================================"
echo ""

# Check if backup file is provided
if [ -z "$1" ]; then
    echo -e "${RED}❌ Error: No backup file specified${NC}"
    echo ""
    echo "Usage: ./scripts/restore-mongodb.sh <backup-file.tar.gz>"
    echo ""
    echo "Example:"
    echo "  ./scripts/restore-mongodb.sh ./backups/chickenloop_backup_20240101_120000.tar.gz"
    exit 1
fi

BACKUP_FILE="$1"

# Check if backup file exists
if [ ! -f "$BACKUP_FILE" ]; then
    echo -e "${RED}❌ Error: Backup file not found: $BACKUP_FILE${NC}"
    exit 1
fi

# Check if mongorestore is installed
if ! command -v mongorestore &> /dev/null; then
    echo -e "${RED}❌ Error: mongorestore is not installed${NC}"
    echo ""
    echo "Install MongoDB Database Tools:"
    echo "  macOS:   brew install mongodb-database-tools"
    echo "  Linux:   sudo apt-get install mongodb-database-tools"
    exit 1
fi

# Extract backup
TEMP_DIR=$(mktemp -d)
echo "📦 Extracting backup..."
tar -xzf "$BACKUP_FILE" -C "$TEMP_DIR"

# Find the extracted backup directory
EXTRACTED_DIR=$(find "$TEMP_DIR" -type d -name "chickenloop_backup_*" | head -n 1)
if [ -z "$EXTRACTED_DIR" ]; then
    EXTRACTED_DIR="$TEMP_DIR/$(ls "$TEMP_DIR" | head -n 1)"
fi

echo ""
echo -e "${YELLOW}⚠️  WARNING: This will replace all data in the '$DB_NAME' database!${NC}"
read -p "Are you sure you want to continue? (yes/no): " CONFIRM

if [ "$CONFIRM" != "yes" ]; then
    echo "Restore cancelled."
    rm -rf "$TEMP_DIR"
    exit 0
fi

echo ""
echo "🔄 Restoring backup..."
echo "   Database: $DB_NAME"
echo ""

# Locate the dumped database directory inside the backup (any name) and remap it
# into the development database.
SOURCE_DB_DIR=$(find "$EXTRACTED_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)
if [ -z "$SOURCE_DB_DIR" ]; then
    echo -e "${RED}❌ Error: no database directory found in backup${NC}"
    rm -rf "$TEMP_DIR"
    exit 1
fi
SOURCE_DB_NAME=$(basename "$SOURCE_DB_DIR")

# Restore the backup into chickenloop_dev only
mongorestore \
    --uri="$RESTORE_URI" \
    --nsInclude="${SOURCE_DB_NAME}.*" \
    --nsFrom="${SOURCE_DB_NAME}.*" \
    --nsTo="${DB_NAME}.*" \
    --drop \
    "$EXTRACTED_DIR"

# Cleanup
rm -rf "$TEMP_DIR"

echo ""
echo -e "${GREEN}✅ Restore completed successfully!${NC}"










