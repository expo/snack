#!/usr/bin/env bash

set -euo pipefail

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$DIR/.."

export REDIS_ENVIRONMENT="${REDIS_ENVIRONMENT:-staging}"
tunnel_pid=""

kill_tree() {
  local pid="$1"
  local child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

cleanup() {
  if [[ -n "$tunnel_pid" ]]; then
    kill_tree "$tunnel_pid"
    tunnel_pid=""
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

if nc -w 1 -z localhost 6379 >/dev/null 2>&1; then
  echo "Error: localhost:6379 is already in use; stop the existing Redis process or tunnel before starting Snackager (${REDIS_ENVIRONMENT})." >&2
  exit 1
fi

echo
echo "Starting the Redis port tunnel (${REDIS_ENVIRONMENT}) and waiting for it to become available"

"$DIR/port-forward-redis" --environment "$REDIS_ENVIRONMENT" \
  > >(sed "s/^/[Redis] /") \
  2> >(sed "s/^/[Redis] /" >&2) &
tunnel_pid=$!

until nc -w 10 -z localhost 6379 >/dev/null 2>&1; do
  if ! kill -0 "$tunnel_pid" 2>/dev/null; then
    echo "Error: Redis port tunnel exited before port 6379 became available" >&2
    exit 1
  fi
  sleep 1
done

echo
echo "Starting the Snackager server"

../node_modules/.bin/env-cmd -e development bun --inspect=9212 --watch api/src/index.ts | ../node_modules/.bin/bunyan --output simple
