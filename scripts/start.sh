#!/usr/bin/env sh
# Production entrypoint.
#  - LITESTREAM_REPLICA_URL set  -> restore the DB from backup (only if the
#    local file is missing, i.e. after a Render restart), then run the app
#    under `litestream replicate` so every write is backed up.
#  - not set                      -> plain `node dist/index.js` (local dev).
# Credentials come from LITESTREAM_ACCESS_KEY_ID / LITESTREAM_SECRET_ACCESS_KEY
# (read by Litestream itself, never written to disk or logged).
set -e
DB="${DB_PATH:-data/sales.db}"
case "$DB" in /*) ;; *) DB="$(pwd)/$DB" ;; esac
export DB_PATH="$DB"
mkdir -p "$(dirname "$DB")"
LS="$(pwd)/bin/litestream"

# Backblaze B2 / any S3-compatible storage, set as separate values
# (bucket + endpoint) — clearer than one long URL. Region = the endpoint's
# middle part (s3.eu-central-003.backblazeb2.com -> eu-central-003).
if [ -z "$LITESTREAM_REPLICA_URL" ] && [ -n "$LITESTREAM_BUCKET" ] && [ -n "$LITESTREAM_ENDPOINT" ]; then
  EP="${LITESTREAM_ENDPOINT#https://}"; EP="${EP#http://}"; EP="${EP%/}"
  REGION="${LITESTREAM_REGION:-$(echo "$EP" | sed -n 's/^s3\.\([^.]*\)\..*/\1/p')}"
  B2_REPLICA="yes"
fi

if [ -n "$LITESTREAM_REPLICA_URL" ] || [ -n "$B2_REPLICA" ]; then
  if [ ! -x "$LS" ]; then
    echo "[start] WARNING: LITESTREAM_REPLICA_URL is set but bin/litestream is missing — running WITHOUT backup."
    exec node dist/index.js
  fi
  CFG="${TMPDIR:-/tmp}/litestream.yml"
  if [ -n "$B2_REPLICA" ]; then
    cat > "$CFG" <<YML
dbs:
  - path: $DB
    replicas:
      - type: s3
        bucket: $LITESTREAM_BUCKET
        path: sales.db
        endpoint: https://$EP
        region: ${REGION:-us-east-1}
        force-path-style: true
        sync-interval: ${LITESTREAM_SYNC_INTERVAL:-10s}
        snapshot-interval: 24h
        retention: 168h
YML
    echo "[start] backup target: bucket $LITESTREAM_BUCKET at $EP (region ${REGION:-us-east-1})"
  else
    cat > "$CFG" <<YML
dbs:
  - path: $DB
    replicas:
      - url: $LITESTREAM_REPLICA_URL
        sync-interval: ${LITESTREAM_SYNC_INTERVAL:-10s}
        snapshot-interval: 24h
        retention: 168h
YML
  fi
  echo "[start] restoring database from backup (if the local file is missing)…"
  "$LS" restore -config "$CFG" -if-db-not-exists -if-replica-exists "$DB"
  echo "[start] backup ON — replicating $DB"
  exec "$LS" replicate -config "$CFG" -exec "node dist/index.js"
fi

echo "[start] backup OFF (LITESTREAM_REPLICA_URL not set) — data lives only on local disk."
exec node dist/index.js
