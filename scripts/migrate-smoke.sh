#!/usr/bin/env bash
# Smoke-tests the migrate CLI against $DATABASE_URL, which must be a clean database:
# nothing applied → up applies all → down --all reverts all → up applies all again → up is a no-op.
set -euo pipefail
cd "$(dirname "$0")/.."

cli() { node packages/db/bin/migrate.js "$@"; }
fail() { echo "migrate smoke: $*" >&2; exit 1; }

expect_state() { # applied | pending
  local out
  out=$(cli status)
  echo "$out"
  [[ -n $out ]] || fail "status printed no migrations"
  if [[ $1 == applied ]]; then
    [[ $out != *'[ ]'* ]] || fail "expected every migration applied"
  else
    [[ $out != *'[x]'* ]] || fail "expected every migration pending"
  fi
}

expect_output() { # prefix, command...
  local prefix=$1 out
  shift
  out=$(cli "$@")
  echo "$out"
  [[ $out == "$prefix"* ]] || fail "'$*' printed '$out', expected '$prefix...'"
}

expect_state pending
expect_output 'applied: ' up
expect_state applied
expect_output 'reverted: ' down --all
expect_state pending
expect_output 'applied: ' up
expect_state applied
expect_output 'up to date' up
echo "migrate smoke: ok"
