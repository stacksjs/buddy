#!/bin/sh
set -e

ROOT_DIR=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
PANTRY_LOCAL_BIN="${ROOT_DIR}/pantry/.bin"
USER_LOCAL_BIN="${HOME}/.local/bin"
PANTRY_GLOBAL_BIN="${HOME}/.local/share/pantry/global/bin"

is_usable_bin() {
  [ -n "$1" ] && [ -x "$1" ] && "$1" --version >/dev/null 2>&1
}

resolve_home() {
  if [ "${BUDDY_RUNTIME:-${HARNESS_RUNTIME:-}}" = "bun" ]; then
    return 1
  fi
  for candidate in \
    "${BUDDY_HOME_BIN:-}" \
    "${HARNESS_HOME_BIN:-}" \
    "${PANTRY_LOCAL_BIN}/home" \
    "$(command -v home 2>/dev/null || true)" \
    "${USER_LOCAL_BIN}/home" \
    "${PANTRY_GLOBAL_BIN}/home" \
  ; do
    if is_usable_bin "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_pantry() {
  for candidate in \
    "${PANTRY_LOCAL_BIN}/pantry" \
    "$(command -v pantry 2>/dev/null || true)" \
    "${USER_LOCAL_BIN}/pantry" \
    "${PANTRY_GLOBAL_BIN}/pantry" \
  ; do
    if is_usable_bin "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_bun() {
  for candidate in \
    "${PANTRY_LOCAL_BIN}/bun" \
    "$(command -v bun 2>/dev/null || true)" \
    "${USER_LOCAL_BIN}/bun" \
    "${PANTRY_GLOBAL_BIN}/bun" \
  ; do
    if is_usable_bin "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

if HOME_BIN=$(resolve_home); then
  exec "$HOME_BIN" "$@"
fi

SUBCMD="${1:-}"
case "$SUBCMD" in
  install|add|remove|update|outdated|audit)
    if PANTRY_BIN=$(resolve_pantry); then
      exec "$PANTRY_BIN" "$@"
    fi
    ;;
  x|exec)
    shift
    if PANTRY_BIN=$(resolve_pantry); then
      exec "$PANTRY_BIN" panx "$@"
    fi
    if BUN_BIN=$(resolve_bun); then
      exec "$BUN_BIN" x --bun "$@"
    fi
    ;;
  tsc)
    shift
    if [ -x "${ROOT_DIR}/node_modules/.bin/tsc" ]; then
      if BUN_BIN=$(resolve_bun); then
        exec "$BUN_BIN" x --bun tsc "$@"
      fi
      exec "${ROOT_DIR}/node_modules/.bin/tsc" "$@"
    fi
    if PANTRY_BIN=$(resolve_pantry); then
      exec "$PANTRY_BIN" panx tsc "$@"
    fi
    if BUN_BIN=$(resolve_bun); then
      exec "$BUN_BIN" x --bun tsc "$@"
    fi
    ;;
  *)
    if BUN_BIN=$(resolve_bun); then
      exec "$BUN_BIN" "$@"
    fi
    ;;
esac

echo "home-exec: could not locate the Home runtime (or a Pantry/Bun fallback)." >&2
echo "  Install Home from https://home-lang.org or set BUDDY_HOME_BIN=/path/to/home." >&2
exit 1
