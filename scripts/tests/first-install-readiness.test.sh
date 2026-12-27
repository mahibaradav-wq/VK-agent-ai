#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT/scripts/lib/vps-common.sh"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
CALLS="$TMP/health-calls"
SLEEPS="$TMP/sleeps"
export CALLS SLEEPS
COMPOSE_FILE="$TMP/compose.yml"
ENV_FILE="$TMP/env"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

reset_state() {
  rm -f "$CALLS" "$SLEEPS"
  : >"$CALLS"
  : >"$SLEEPS"
}

vps_internal_health() {
  local calls
  calls="$(wc -l <"$CALLS" | tr -d ' ')"
  calls=$((calls + 1))
  printf '%s\n' "$calls" >>"$CALLS"
  if ((calls >= READY_ON)); then
    return 0
  fi
  return 1
}

sleep() {
  printf '%s\n' "$1" >>"$SLEEPS"
}

assert_file_lines() {
  local file="$1" expected="$2" actual
  actual="$(wc -l <"$file" | tr -d ' ')"
  [[ "$actual" == "$expected" ]] || fail "expected $expected lines in $file, got $actual"
}

reset_state
READY_ON=3 HEALTHCHECK_ATTEMPTS=5 HEALTHCHECK_INTERVAL_SECONDS=2
export READY_ON HEALTHCHECK_ATTEMPTS HEALTHCHECK_INTERVAL_SECONDS
output="$(vps_wait_for_internal_health 2>&1)" || fail "readiness should pass on third attempt: $output"
[[ "$output" == *"passed on attempt 3/5"* ]] || fail "success output does not report actual attempt"
assert_file_lines "$CALLS" 3
assert_file_lines "$SLEEPS" 2
[[ "$(cat "$SLEEPS")" == $'2\n2' ]] || fail "retry delays differ from configured interval"

reset_state
READY_ON=1 HEALTHCHECK_ATTEMPTS=4 HEALTHCHECK_INTERVAL_SECONDS=1
export READY_ON HEALTHCHECK_ATTEMPTS HEALTHCHECK_INTERVAL_SECONDS
output="$(vps_wait_for_internal_health 2>&1)" || fail "immediate readiness should pass: $output"
[[ "$output" == *"passed on attempt 1/4"* ]] || fail "immediate success attempt is incorrect"
assert_file_lines "$CALLS" 1
[[ ! -s "$SLEEPS" ]] || fail "sleep must not run after immediate success"

reset_state
READY_ON=99 HEALTHCHECK_ATTEMPTS=3 HEALTHCHECK_INTERVAL_SECONDS=4
export READY_ON HEALTHCHECK_ATTEMPTS HEALTHCHECK_INTERVAL_SECONDS
if output="$(vps_wait_for_internal_health 2>&1)"; then
  fail "readiness timeout must return non-zero"
fi
[[ "$output" == *"did not become ready"* ]] || fail "timeout message is missing"
assert_file_lines "$CALLS" 3
assert_file_lines "$SLEEPS" 2
[[ "$(cat "$SLEEPS")" == $'4\n4' ]] || fail "timeout retry delays are incorrect"

for invalid in 0 -1 abc 1.5; do
  reset_state
  HEALTHCHECK_ATTEMPTS="$invalid" HEALTHCHECK_INTERVAL_SECONDS=1
  export HEALTHCHECK_ATTEMPTS HEALTHCHECK_INTERVAL_SECONDS
  if vps_wait_for_internal_health >/dev/null 2>&1; then
    fail "invalid attempt count '$invalid' must be rejected"
  fi
  [[ ! -s "$CALLS" ]] || fail "health check ran with invalid attempt count '$invalid'"
done

for invalid in 0 -1 abc 1.5; do
  reset_state
  HEALTHCHECK_ATTEMPTS=2 HEALTHCHECK_INTERVAL_SECONDS="$invalid"
  export HEALTHCHECK_ATTEMPTS HEALTHCHECK_INTERVAL_SECONDS
  if vps_wait_for_internal_health >/dev/null 2>&1; then
    fail "invalid interval '$invalid' must be rejected"
  fi
  [[ ! -s "$CALLS" ]] || fail "health check ran with invalid interval '$invalid'"
done

echo "Initial-install readiness behavior: PASS (success, retry, timeout, invalid configuration)"
