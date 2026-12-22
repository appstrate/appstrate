#!/usr/bin/env bash
# End-to-end contract for the production platform image and compose topology.
#
# Public seams only:
#   - GET /health from the built image
#   - Docker's health state for that running container
#
# The positive instance uses the real Docker socket and must be healthy. The
# negative instance points the same image at a socket path that does not exist
# yet; boot completes in degraded mode and the image healthcheck must mark the
# container unhealthy. The socket then appears at that path inside the SAME
# running container, and the background retry of the orchestrator's
# initialization must bring /health and Docker health back to healthy with no
# restart.
#
# Usage: health-container-e2e.sh [oss|ee]
#
# The `ee` mode boots the SAME image and topology with the billing module
# enabled and adds the "EE module" phase below (loaded, sweeping). The "EE
# tables" and "Billing route" phases run in both modes and assert the opposite
# outcome in each. With no argument the image is built once and both modes run
# at the same time, each under its own Compose project and host port.

set -euo pipefail

readonly E2E_IMAGE="${HEALTH_E2E_IMAGE:-appstrate-health-e2e:local}"
readonly COMPOSE_FILE="test/setup/docker-compose.health-e2e.yml"

export HEALTH_E2E_IMAGE="$E2E_IMAGE"

if [ "${HEALTH_E2E_SKIP_BUILD:-0}" != "1" ]; then
  docker build \
    --build-arg APP_VERSION=health-container-e2e \
    --build-arg "GIT_SHA=$(git rev-parse HEAD)" \
    -t "$E2E_IMAGE" \
    .
  export HEALTH_E2E_SKIP_BUILD=1
fi

if [ "$#" -eq 0 ]; then
  pids=()
  for mode in oss ee; do
    (bash "$0" "$mode" 2>&1 | awk -v mode="$mode" '{ print "[" mode "] " $0; fflush() }') &
    pids+=("$!")
  done
  failed=0
  for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
  exit "$failed"
fi

case "$1" in
  oss)
    readonly E2E_EE=0
    readonly E2E_PORT=3317
    ;;
  ee)
    readonly E2E_EE=1
    readonly E2E_PORT=3318
    ;;
  *)
    echo "usage: $0 [oss|ee]" >&2
    exit 2
    ;;
esac
readonly E2E_PROJECT="appstrate-health-e2e-$1"

# The operator's `.env` of this run, delivered the way docker-compose.yml delivers
# one: interpolated by Compose and handed whole to the platform container.
HEALTH_E2E_ENV_FILE=$(mktemp "${TMPDIR:-/tmp}/appstrate-health-e2e.XXXXXX")
readonly HEALTH_E2E_ENV_FILE
export HEALTH_E2E_ENV_FILE
cat >"$HEALTH_E2E_ENV_FILE" <<EOF
POSTGRES_USER=e2e
POSTGRES_PASSWORD=e2e-postgres-password
MINIO_ROOT_USER=e2e-minio
MINIO_ROOT_PASSWORD=e2e-minio-password
BETTER_AUTH_SECRET=e2e-auth-secret-that-is-at-least-32-characters
CONNECTION_ENCRYPTION_KEY=Y2FzgQmlgIRocYT1VUWM+73fQ5zOTPB8sHJxTh1x4qI=
UPLOAD_SIGNING_SECRET=e2e-upload-signing-secret
RUN_TOKEN_SECRET=e2e-run-token-secret
CONNECT_SESSION_SECRET=e2e-connect-session-secret
APP_URL=http://127.0.0.1:${E2E_PORT}
PORT=${E2E_PORT}
EOF

if [ "$E2E_EE" = "1" ]; then
  # Derived from the schema, never restated: pinning the other members here
  # would leave this job booting yesterday's module set the day one is added
  # (the same reason the compose file pins no MODULES).
  default_modules=$(bun -e '
    import { envSchema } from "./packages/env/src/index.ts";
    console.log(envSchema.shape.MODULES.parse(undefined));
  ')
  # `Module loaded` and `billing sweeper started` are info-level.
  export HEALTH_E2E_LOG_LEVEL=info
  # No database variable of its own: the module reads DATABASE_URL, which
  # docker-compose.yml already points at the platform database.
  #
  # The STRIPE_* values are never called — nothing in this e2e reaches Stripe.
  # They exist because the module's own Zod schema refuses to initialize without
  # them.
  cat >>"$HEALTH_E2E_ENV_FILE" <<EOF
MODULES=${default_modules},@appstrate/module-billing
STRIPE_SECRET_KEY=sk_test_health_e2e
STRIPE_WEBHOOK_SECRET=whsec_test_health_e2e
STRIPE_PRICE_ID_STARTER=price_test_starter
STRIPE_PRICE_ID_PRO=price_test_pro
EOF
fi

# Exported too: a variable of the calling shell wins over the file when Compose
# interpolates, so a developer's own `.env` in it must not leak in.
set -a
# shellcheck source=/dev/null
. "$HEALTH_E2E_ENV_FILE"
set +a

compose() {
  docker compose \
    --project-name "$E2E_PROJECT" \
    --env-file "$HEALTH_E2E_ENV_FILE" \
    -f docker-compose.yml \
    -f "$COMPOSE_FILE" \
    "$@"
}

cleanup() {
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap 'cleanup; rm -f "$HEALTH_E2E_ENV_FILE"' EXIT

wait_for_health_body() {
  local expected="$1"
  local timeout_s="${2:-90}"
  local body=""
  for _ in $(seq 1 "$timeout_s"); do
    body=$(curl -fsS "http://127.0.0.1:${E2E_PORT}/health" 2>/dev/null || true)
    if jq -e --arg expected "$expected" '.status == $expected' <<<"$body" >/dev/null 2>&1; then
      printf '%s' "$body"
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for /health status=$expected; last body: $body" >&2
  compose logs --no-color appstrate >&2 || true
  return 1
}

wait_for_docker_health() {
  local container_id="$1"
  local expected="$2"
  local actual=""
  for _ in $(seq 1 120); do
    actual=$(docker inspect "$container_id" --format '{{.State.Health.Status}}')
    if [ "$actual" = "$expected" ]; then
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for Docker health=$expected; actual=$actual" >&2
  docker inspect "$container_id" --format '{{json .State.Health}}' >&2
  return 1
}

cleanup

health_config=$(docker image inspect "$E2E_IMAGE" --format '{{json .Config.Healthcheck}}')
bun -e '
  const health = JSON.parse(Bun.argv[1]);
  const command = health.Test?.join(" ") ?? "";
  if (
    !command.includes("/health") ||
    !command.includes("status===\x27healthy\x27") ||
    health.Interval !== 30_000_000_000 ||
    health.Timeout !== 10_000_000_000 ||
    health.StartPeriod !== 15_000_000_000 ||
    health.Retries !== 3
  ) {
    throw new Error("Unexpected image healthcheck: " + JSON.stringify(health));
  }
' "$health_config"

echo "==> Healthy sandbox backend"
export HEALTH_E2E_DOCKER_SOCKET=/var/run/docker.sock
compose up -d appstrate
positive_body=$(wait_for_health_body healthy)
jq -e '
  .status == "healthy" and
  .checks.database.status == "healthy" and
  .checks.agents.status == "healthy" and
  .checks.realtime.status == "healthy"
' <<<"$positive_body" >/dev/null
positive_id=$(compose ps -q appstrate)
wait_for_docker_health "$positive_id" healthy
echo "$positive_body" | jq -c '{status, checks}'
echo "docker_health=healthy"

if [ "$E2E_EE" = "1" ]; then
  # A healthy /health says nothing about the module: an image that silently
  # never loaded it is healthy too. Only a loaded, initialized module prints
  # these two lines, and the first must carry the module id on the same line.
  echo "==> EE module"
  positive_logs=$(compose logs --no-color appstrate)
  # Two greps over a variable rather than one pipeline, for the SIGPIPE reason
  # spelled out at the negative-phase grep below.
  module_lines=$(grep -F 'Module loaded' <<<"$positive_logs" || true)
  if ! grep -q '"id":"billing"' <<<"$module_lines"; then
    echo 'No `Module loaded` line with "id":"billing" — the billing module never loaded' >&2
    exit 1
  fi
  if ! grep -q 'billing sweeper started' <<<"$positive_logs"; then
    echo 'EE module loaded but its billing sweeper never started' >&2
    exit 1
  fi
  echo "ee_module=loaded"
fi

# Where the module put its tables, read from the platform database rather than
# from a log line. The module migrates its seven `ee_*` tables into the database
# DATABASE_URL names, under a journal of its own — `drizzle.ee_migrations` —
# leaving the platform's `drizzle.__drizzle_migrations` alone. Asserted in BOTH
# modes off ONE image, so the measurement discriminates: with EE on the journal
# exists and carries the whole chain; with EE off the platform database holds no
# `ee_` table at all. `appstrate` is the POSTGRES_DB of docker-compose.yml.
echo "==> EE tables"
if [ "$E2E_EE" = "1" ]; then
  ee_journal=$(compose exec -T appstrate-postgres \
    psql -U "$POSTGRES_USER" -d appstrate -tAc \
    "select count(*) from drizzle.ee_migrations")
  if ! [[ "$ee_journal" =~ ^[0-9]+$ ]] || [ "$ee_journal" -lt 6 ]; then
    echo "drizzle.ee_migrations holds '$ee_journal' rows, expected at least 6 — the module did not migrate the platform database" >&2
    exit 1
  fi
  echo "ee_migrations=$ee_journal"
else
  ee_tables=$(compose exec -T appstrate-postgres \
    psql -U "$POSTGRES_USER" -d appstrate -tAc \
    "select count(*) from pg_tables where tablename like 'ee\_%'")
  if [ "$ee_tables" != "0" ]; then
    echo "The platform database holds $ee_tables ee_ table(s) with the module absent" >&2
    exit 1
  fi
  echo "ee_tables=$ee_tables"
fi

# The log lines above prove init ran; only a request proves the module's routers
# are mounted. This probe runs in BOTH modes off ONE image, which is what makes
# it a zero-footprint measurement rather than a claim: the module declares
# `/api/billing/webhooks` a public path, so with EE on the auth pipeline steps
# aside and the route rejects the missing `stripe-signature` with 400 (unsigned,
# so Stripe is never reached); with EE off nothing declares it public, the
# platform's `/api/*` auth guard answers 401 for the unauthenticated request and
# the route never exists. Either status appearing in the other mode is the
# regression.
echo "==> Billing route"
if [ "$E2E_EE" = "1" ]; then
  expected_webhook_status=400
else
  expected_webhook_status=401
fi
webhook_status=$(curl -s -o /dev/null -w '%{http_code}' \
  -X POST "http://127.0.0.1:${E2E_PORT}/api/billing/webhooks")
if [ "$webhook_status" != "$expected_webhook_status" ]; then
  echo "POST /api/billing/webhooks returned $webhook_status, expected $expected_webhook_status (EE=$E2E_EE)" >&2
  exit 1
fi
echo "billing_webhook_status=$webhook_status"

compose down --volumes --remove-orphans >/dev/null

echo "==> Unavailable sandbox backend"
# Absent inside the container at boot; the recovery phase below creates it.
readonly LATE_DOCKER_SOCKET=/tmp/appstrate-health-e2e-docker.sock
export HEALTH_E2E_DOCKER_SOCKET="$LATE_DOCKER_SOCKET"
# info, so recovery can be shown to re-detect the platform network (below).
export HEALTH_E2E_LOG_LEVEL=info
compose up -d appstrate
negative_body=$(wait_for_health_body degraded)
jq -e '
  .status == "degraded" and
  .checks.database.status == "healthy" and
  .checks.agents.status == "degraded"
' <<<"$negative_body" >/dev/null
negative_id=$(compose ps -q appstrate)
negative_start=$(docker inspect "$negative_id" --format '{{.State.StartedAt}} restarts={{.RestartCount}}')

# Docker runs health probes every five seconds during start-period. The old
# compose-level `wget /` override therefore turned healthy almost immediately,
# even while the public health contract said degraded. Fail fast on that exact
# regression before waiting for the image's three post-start failures.
sleep 7
early_health=$(docker inspect "$negative_id" --format '{{.State.Health.Status}}')
if [ "$early_health" = "healthy" ]; then
  echo "Docker reported healthy while GET /health reported degraded" >&2
  docker inspect "$negative_id" --format '{{json .Config.Healthcheck}}' >&2
  exit 1
fi

wait_for_docker_health "$negative_id" unhealthy
# Read the log into a variable first, then match. Piping straight into `grep -q`
# makes the pipeline's exit status a race: grep leaves on its first match, and
# under `pipefail` the SIGPIPE that kills `docker compose logs` mid-write fails
# the whole script. Invisible while the container logged at `warn` (too little
# output to still be writing), fatal the moment EE mode raised it to `info`.
negative_logs=$(compose logs --no-color appstrate)
if ! grep -q 'Sandbox backend initialize failed' <<<"$negative_logs"; then
  echo 'Degraded without logging the failed sandbox backend initialize' >&2
  exit 1
fi
echo "$negative_body" | jq -c '{status, checks}'
echo "docker_health=unhealthy"

# The platform retries a failed backend initialize() after 5s, 10s, 20s, 40s, then
# every 60s (apps/api/src/services/orchestrator/agent-runtime-readiness.ts).
# No delay exceeds that 60s ceiling, so whenever the socket appears the next
# retry is at most one ceiling away; the margin covers the successful
# initialize() itself (ping + image checks against the real daemon).
# Docker then needs a single passing probe, one interval (3s here) plus its 10s
# timeout, which the 120s default of wait_for_docker_health covers.
echo "==> Sandbox backend recovers"
readonly RETRY_CEILING_S=60
readonly RECOVERY_BUDGET_S=$((RETRY_CEILING_S + 30))
# docker-compose.yml bind-mounts the host socket at /var/run/docker.sock in
# every mode, and the positive phase proved it usable. A running container
# takes no new mount, so the late socket is a symlink to that one. Permissions
# hold: with DOCKER_SOCKET absent at start, docker-entrypoint.sh skips its drop
# to `bun` and the process runs as root, like `docker exec`.
docker exec "$negative_id" ln -s /var/run/docker.sock "$LATE_DOCKER_SOCKET"
recovered_body=$(wait_for_health_body healthy "$RECOVERY_BUDGET_S")
jq -e '
  .status == "healthy" and
  .checks.database.status == "healthy" and
  .checks.agents.status == "healthy"
' <<<"$recovered_body" >/dev/null
wait_for_docker_health "$negative_id" healthy

# A restart would also turn it healthy (a fresh boot finds the socket), and
# would prove nothing about the background retry.
recovered_id=$(compose ps -q appstrate)
recovered_start=$(docker inspect "$recovered_id" --format '{{.State.StartedAt}} restarts={{.RestartCount}}')
if [ "$recovered_id" != "$negative_id" ] || [ "$recovered_start" != "$negative_start" ]; then
  echo "The container was replaced or restarted during recovery:" >&2
  echo "  before: $negative_id $negative_start" >&2
  echo "  after:  $recovered_id $recovered_start" >&2
  exit 1
fi
# A healthy agents check alone would also pass with a stale "not in Docker"
# network cache; only a successful detection after recovery logs this line.
recovered_logs=$(compose logs --no-color appstrate)
if ! grep -q 'Detected platform Docker network' <<<"$recovered_logs"; then
  echo 'Recovered without re-detecting the platform Docker network' >&2
  exit 1
fi
echo "$recovered_body" | jq -c '{status, checks}'
echo "docker_health=healthy (same container, $recovered_start)"

echo "Platform container health E2E passed"
