#!/bin/bash

# Check if STORAGE_DIR is set
if [ -z "$STORAGE_DIR" ]; then
    echo "================================================================"
    echo "⚠️  ⚠️  ⚠️  WARNING: STORAGE_DIR environment variable is not set! ⚠️  ⚠️  ⚠️"
    echo ""
    echo "Not setting this will result in data loss on container restart since"
    echo "the application will not have a persistent storage location."
    echo "It can also result in weird errors in various parts of the application."
    echo ""
    echo "Please run the container with the official docker command at"
    echo "https://docs.anythingllm.com/installation-docker/quickstart"
    echo ""
    echo "⚠️  ⚠️  ⚠️  WARNING: STORAGE_DIR environment variable is not set! ⚠️  ⚠️  ⚠️"
    echo "================================================================"
fi

(
  cd /app/server/ &&
    # Disable Prisma CLI telemetry (https://www.prisma.io/docs/orm/tools/prisma-cli#how-to-opt-out-of-data-collection)
    export CHECKPOINT_DISABLE=1 &&
    npx prisma generate --schema=./prisma/schema.prisma &&
    npx prisma migrate deploy --schema=./prisma/schema.prisma &&
    node /app/server/index.js
) &
server_pid=$!

(
  collector_loop() {
    local collector_pid=""
    local collector_status

    trap 'if [ -n "$collector_pid" ]; then kill "$collector_pid" 2>/dev/null || true; fi; exit 0' TERM INT
    while true; do
      node /app/collector/index.js &
      collector_pid=$!
      wait "$collector_pid"
      collector_status=$?
      collector_pid=""
      echo "Collector exited with status ${collector_status}; restarting in 2 seconds."
      sleep 2
    done
  }

  collector_loop
) &
collector_supervisor_pid=$!

shutdown() {
  trap - TERM INT
  kill "$server_pid" "$collector_supervisor_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true
  wait "$collector_supervisor_pid" 2>/dev/null || true
}
trap shutdown TERM INT

wait "$server_pid"
server_status=$?
shutdown
exit "$server_status"
