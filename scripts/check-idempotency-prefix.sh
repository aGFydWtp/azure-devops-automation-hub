#!/usr/bin/env bash
# CI guard: enforce that the Powertools Idempotency `keyPrefix` is set ONLY
# inside `shared/src/idempotency-config.ts` (the factory) — never directly in
# Lambda or Infra code.
#
# Required by:
#   - requirements.md sections 4.1, 4.2, 4.3, 4.4, 9.4
#   - design.md line 952 ("factory 外で `keyPrefix:` リテラルや
#     'router|' / 'dispatcher|' / 'notifier|' の prefix 文字列リテラルが
#     使われていないことを CI の grep スクリプト ... で検出")
#
# Detection:
#   (1) `keyPrefix:` literal occurrences (object property syntax)
#   (2) `'router|'` / `'dispatcher|'` / `'notifier|'` direct string literals
#       (and their double-quoted equivalents)
#
# Exclusions:
#   - The factory file itself + its test file (sole legitimate sites)
#   - Generated/checked-in artifacts: node_modules/, dist/, cdk.out/,
#     coverage/, .git/, pnpm-lock.yaml, *.tsbuildinfo
#   - Spec / documentation prose: tasks.md, design.md, requirements.md,
#     research.md (these mention prefixes as design specification text)
#   - This script itself (it must contain the literals to detect them)
#
# Tooling: prefers `rg` (ripgrep) per design.md line 270; falls back to
# `grep -RE` with the equivalent exclusions if `rg` is unavailable.
# Compatible with bash 3.2 (default macOS shell).

set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

FACTORY_FILE="shared/src/idempotency-config.ts"
FACTORY_TEST="shared/src/idempotency-config.test.ts"
SELF_FILE="scripts/check-idempotency-prefix.sh"

# Patterns to detect (POSIX ERE; usable by both rg and grep -E).
PATTERN_KEYPREFIX='keyPrefix[[:space:]]*:'
PATTERN_LITERAL="['\"](router|dispatcher|notifier)\\|['\"]"

# Path-prefix exclusions (directories pruned during traversal).
EXCLUDE_DIRS="node_modules dist build coverage cdk.out .cdk.staging .git .pnpm-store"

# Files that legitimately contain the literals (factory itself, its test, this
# script, the lockfile, and spec / docs prose).
is_excluded_path() {
  case "$1" in
    "${FACTORY_FILE}"|"${FACTORY_TEST}"|"${SELF_FILE}") return 0 ;;
    pnpm-lock.yaml|*.tsbuildinfo|*.log) return 0 ;;
    AGENTS.md|CLAUDE.md|feature.md|deep-research-report.md) return 0 ;;
    .kiro/specs/event-router-platform/tasks.md) return 0 ;;
    .kiro/specs/event-router-platform/design.md) return 0 ;;
    .kiro/specs/event-router-platform/requirements.md) return 0 ;;
    .kiro/specs/event-router-platform/research.md) return 0 ;;
    .kiro/specs/event-router-platform/brief.md) return 0 ;;
    .kiro/specs/event-router-platform/spec.json) return 0 ;;
    *) return 1 ;;
  esac
}

# Run a search for $1 = pattern, $2 = label. Print violations and return
# non-zero if any factory-external matches were found.
run_search() {
  pattern="$1"
  label="$2"

  raw_output=""
  if command -v rg >/dev/null 2>&1; then
    rg_args="--no-messages --hidden --line-number --color never"
    for d in ${EXCLUDE_DIRS}; do
      rg_args="${rg_args} --glob !**/${d}/**"
    done
    # shellcheck disable=SC2086
    raw_output="$(rg ${rg_args} -e "${pattern}" 2>/dev/null || true)"
  else
    grep_args=""
    for d in ${EXCLUDE_DIRS}; do
      grep_args="${grep_args} --exclude-dir=${d}"
    done
    # shellcheck disable=SC2086
    raw_output="$(grep -RInE ${grep_args} --exclude='*.tsbuildinfo' --exclude='*.log' -e "${pattern}" . 2>/dev/null || true)"
    # Strip leading "./" produced by grep -R . ; rg already prints relative paths.
    raw_output="$(printf '%s\n' "${raw_output}" | sed -e 's|^\./||')"
  fi

  filtered=""
  if [ -n "${raw_output}" ]; then
    while IFS= read -r line; do
      [ -z "${line}" ] && continue
      path_part="${line%%:*}"
      if is_excluded_path "${path_part}"; then
        continue
      fi
      filtered="${filtered}${line}
"
    done <<EOF
${raw_output}
EOF
  fi

  if [ -n "${filtered}" ]; then
    printf '%s violation (%s):\n%s\n' "${label}" "${pattern}" "${filtered}"
    return 1
  fi
  return 0
}

violations=0
if ! run_search "${PATTERN_KEYPREFIX}" "keyPrefix literal"; then
  violations=$((violations + 1))
fi
if ! run_search "${PATTERN_LITERAL}" "prefix string literal"; then
  violations=$((violations + 1))
fi

if [ "${violations}" -gt 0 ]; then
  echo "" >&2
  echo "ERROR: factory-external Powertools Idempotency keyPrefix literals detected." >&2
  echo "       The keyPrefix MUST be derived ONLY in ${FACTORY_FILE}" >&2
  echo "       via createIdempotencyConfig(role). See requirements.md 4.1-4.4 / 9.4" >&2
  echo "       and design.md line 952." >&2
  exit 1
fi

exit 0
