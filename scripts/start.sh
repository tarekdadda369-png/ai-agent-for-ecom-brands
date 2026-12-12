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

if [ -n "$LITESTREAM_REPLICA_URL" ]; then
  if [ ! -x "$LS" ]; then
    echo "[start] WARNING: LITESTREAM_REPLICA_URL is set but bin/litestream is missing — running WITHOUT backup."
    exec node dist/index.js
  fi
  CFG="${TMPDIR:-/tmp}/litestream.yml"
  cat > "$CFG" <<YML
dbs:
  - path: $DB
    replicas:
      - url: $LITESTREAM_REPLICA_URL
        sync-interval: ${LITESTREAM_SYNC_INTERVAL:-10s}
        snapshot-interval: 24h
        retention: 168h
YML
  echo "[start] restoring database from backup (if the local file is missing)…"
  "$LS" restore -config "$CFG" -if-db-not-exists -if-replica-exists "$DB"
  echo "[start] backup ON — replicating $DB"
  exec "$LS" replicate -config "$CFG" -exec "node dist/index.js"
fi

echo "[start] backup OFF (LITESTREAM_REPLICA_URL not set) — data lives only on local disk."
exec node dist/index.js
