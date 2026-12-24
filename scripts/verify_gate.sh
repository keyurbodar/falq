#!/usr/bin/env bash
set -euo pipefail

# falq continuous verification gate (see docs/goal.md §1).
# Usage:
#   scripts/verify_gate.sh          # fast wave gate (check, lint, uncached tests)
#   scripts/verify_gate.sh --full   # full release gate (+ dead code, TSan, size-opt LTO build, size budget, benches, CLI smoke, live e2e)
#   scripts/verify_gate.sh --tsan   # also run the tests under ThreadSanitizer (implied by --full)
#   scripts/verify_gate.sh --dead   # also fail on dead non-bench definitions (implied by --full)

export PATH="$HOME/.blood/bin:$PATH"
# workspace.blood is pinned to this toolchain; the host's default may be newer.
export BLOOD_TOOLCHAIN="${BLOOD_TOOLCHAIN:-0.0.22}"
if command -v clang-20 >/dev/null 2>&1; then
  export BLOOD_CC="${BLOOD_CC:-clang-20}"
fi

MODE="fast"
DEAD=0
TSAN=0
for arg in "$@"; do
  case "$arg" in
    --full) MODE="full" ;;
    --fast) MODE="fast" ;;
    --dead) DEAD=1 ;;
    --tsan) TSAN=1 ;;
    *) echo "Unknown flag: $arg" >&2; exit 2 ;;
  esac
done

FALQ_MAX_MIB="${FALQ_MAX_MIB:-17}"
NODE_MAX_MIB="${NODE_MAX_MIB:-5}"

echo "==> [Stage 1] blood check --all-errors"
blood check --all-errors

echo "==> [Stage 2] blood lint (0 findings required)"
blood lint pkg/durable pkg/realtime pkg/store pkg/agent apps/falq apps/falq-node

if [[ "$DEAD" -eq 1 || "$MODE" == "full" ]]; then
  echo "==> [Stage 2b] blood lint --dead (0 dead non-bench definitions required)"
  # `blood lint --dead` exits 1 for any dead definition, benches included, so its report decides instead.
  dead_rc=0
  dead_report="$(blood lint --dead --entry falq.main --entry falq_node.main pkg/ apps/ 2>&1)" || dead_rc=$?
  # Exits 0 only for a complete report without an offender: one entry per definition its header counts.
  if ! awk -v rc="$dead_rc" '
    /^dead \([0-9]+ definitions?,/ { inside = 1; want = substr($2, 2) + 0; next }
    /^[^ ]/ { inside = 0 }
    /^total: [0-9]+ dead / { total = $2 + 0; complete = 1 }
    inside && $2 ~ /\.blood:[0-9]+$/ {
      seen++
      name = $1
      sub(/^[^.]*\./, "", name)
      if (name !~ /^(bench_|Bench)/) { print "    dead: " $1 "  " $2; bad++ }
    }
    END {
      if (rc == 0 && !want) exit 0
      if (rc > 1 || !complete || seen != want || total != want) { print "    unreadable dead-code report (exit " rc ")"; exit 1 }
      if (bad) exit 1
      print "    " seen " dead benchmark definitions ignored"
    }' <<<"$dead_report"; then
    printf '%s\n' "$dead_report" | tail -n 5 >&2
    echo "FAIL: dead definitions outside benchmarks (see above)" >&2
    exit 1
  fi
fi

echo "==> [Stage 3] uncached tests & pkg/verify formal proofs"
BLOOD_NO_VERDICT_CACHE=1 blood test

if [[ "$TSAN" -eq 1 || "$MODE" == "full" ]]; then
  test_help="$(blood test --help 2>&1 || true)"
  if [[ "$test_help" == *--tsan* ]]; then
    echo "==> [Stage 3b] tests under ThreadSanitizer"
    # Blood's refcount release is `fetch_sub(Release); fence(Acquire); free`. That is sound, but TSan does
    # not model standalone fences and reports the free as a race. Only those std functions are exempt.
    # `shared_atomic_take` is the last owner's read before that free; `shared_dec` is inlined into its caller.
    tsan_supp="$(mktemp)"
    trap 'rm -f "$tsan_supp"' EXIT
    printf 'race:%s\n' std.sync.chan_unref std.sync.shared_dec std.sync.shared_atomic_take std.sys.wake_cell_dec >"$tsan_supp"
    BLOOD_NO_VERDICT_CACHE=1 TSAN_OPTIONS="suppressions=$tsan_supp" blood test --tsan
  else
    echo "FAIL: ThreadSanitizer is required, but this blood has no 'blood test --tsan'" >&2
    exit 1
  fi
fi

if [[ "$MODE" == "full" ]]; then
  echo "==> [Stage 4] size-optimal LTO release builds (--opt z)"
  mkdir -p bin
  blood build falq.main --release --opt z --lto full -o bin/falq
  blood build falq_node.main --release --opt z --lto full -o bin/falq-node

  falq_bytes=$(stat -c%s bin/falq)
  node_bytes=$(stat -c%s bin/falq-node)
  falq_max=$((FALQ_MAX_MIB * 1024 * 1024))
  node_max=$((NODE_MAX_MIB * 1024 * 1024))
  echo "    bin/falq:      $((falq_bytes / 1024)) KiB (budget <= ${FALQ_MAX_MIB} MiB)"
  echo "    bin/falq-node: $((node_bytes / 1024)) KiB (budget <= ${NODE_MAX_MIB} MiB)"
  if (( falq_bytes > falq_max )); then
    echo "FAIL: bin/falq exceeds ${FALQ_MAX_MIB} MiB budget" >&2
    exit 1
  fi
  if (( node_bytes > node_max )); then
    echo "FAIL: bin/falq-node exceeds ${NODE_MAX_MIB} MiB budget" >&2
    exit 1
  fi

  echo "==> [Stage 5] official blood bench"
  blood bench --samples 15

  echo "==> [Stage 6] macro bench & CLI smoke on release binary"
  ./bin/falq bench .
  ./bin/falq config >/dev/null
  ./bin/falq harnesses >/dev/null
  ./bin/falq skills >/dev/null
  ./bin/falq doctor >/dev/null
  ./bin/falq models >/dev/null
  ./bin/falq mcp list >/dev/null
  ./bin/falq ext list >/dev/null

  echo "==> [Stage 7] live end-to-end on the release binaries"
  ./scripts/e2e_live.sh
fi

echo "==> VERIFY GATE PASSED ($MODE)"
