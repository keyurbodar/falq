#!/usr/bin/env bash
set -euo pipefail

# Interleaved, stock-vs-stock Harbor 0.31+ benchmark runner:
# Falq (native pure-Blood) vs Claude Code vs Pi vs OpenCode vs Oh My Pi (omp)
# Suites: Terminal-Bench 2.0 + DeepSWE (local Docker isolation)
# Supports direct Anthropic API OR unified OpenCode Go Anthropic-compatible endpoint
# (`https://opencode.ai/inference/go/anthropic` + OPENCODE_API_KEY) across ALL 5 harnesses!

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"

SUITE="terminal-bench"
MODELS="anthropic/deepseek-v4-pro"
REASONING="medium"
HARNESSES="falq,claude-code,pi,opencode,omp"
TRIALS=3
CONCURRENCY=4
LIMIT=""
OUT_DIR=""
BASE_URL="${EVAL_BASE_URL:-}"
API_KEY_NAME="${EVAL_API_KEY_NAME:-}"
API_FORMAT="${EVAL_API_FORMAT:-anthropic_messages}"

usage() {
  cat <<'EOF'
Usage: ./benchmark/run_eval.sh [options]
  --suite <terminal-bench|deep-swe|all>   Benchmark suite(s) (default: terminal-bench)
  --models <csv>                          Model IDs (e.g. anthropic/deepseek-v4-pro,anthropic/kimi-k3.1-pro)
  --reasoning <csv>                       low,medium,high,xhigh,max (default: medium)
  --harnesses <csv>                       falq,claude-code,pi,opencode,omp (default: all 5)
  --base-url <url>                        Shared inference base URL (auto-defaults to OpenCode Go when OPENCODE_API_KEY is set)
  --api-key-name <env_var>                Env var name holding API key (e.g. OPENCODE_API_KEY or ANTHROPIC_API_KEY)
  --api-format <fmt>                      Harbor api format (default: anthropic_messages)
  --trials <N>                            Interleaved trials per task (default: 3)
  --concurrency <N>                       Parallel Docker containers (default: 4)
  --limit <N>                             Limit number of tasks per suite
  --smoke                                 Shortcut: --trials 1 --limit 5
  --full                                  Shortcut: --trials 3 --limit ""
  --out <dir>                             Output directory (default: benchmark/results/<timestamp>)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --suite) SUITE="$2"; shift 2 ;;
    --models) MODELS="$2"; shift 2 ;;
    --reasoning) REASONING="$2"; shift 2 ;;
    --harnesses) HARNESSES="$2"; shift 2 ;;
    --base-url) BASE_URL="$2"; shift 2 ;;
    --api-key-name) API_KEY_NAME="$2"; shift 2 ;;
    --api-format) API_FORMAT="$2"; shift 2 ;;
    --trials) TRIALS="$2"; shift 2 ;;
    --concurrency) CONCURRENCY="$2"; shift 2 ;;
    --limit) LIMIT="$2"; shift 2 ;;
    --smoke) TRIALS=1; LIMIT=5; shift ;;
    --full) TRIALS=3; LIMIT=""; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

# Auto-select OpenCode Go Anthropic-compatible endpoint when OPENCODE_API_KEY is set and no custom base URL was given.
if [[ -z "$BASE_URL" && -n "${OPENCODE_API_KEY:-}" && -z "${ANTHROPIC_API_KEY:-}" ]]; then
  BASE_URL="https://opencode.ai/inference/go/anthropic"
  API_KEY_NAME="${API_KEY_NAME:-OPENCODE_API_KEY}"
  API_FORMAT="${API_FORMAT:-anthropic_messages}"
fi

command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required." >&2; exit 1; }
if ! docker info >/dev/null 2>&1; then
  if sudo -n docker info >/dev/null 2>&1; then
    echo "NOTE: current shell lacks docker group; re-execing under 'sg docker'..."
    exec sg docker -c "$(printf '%q ' "$0" "$@")"
  fi
  echo "ERROR: docker daemon is not reachable." >&2
  exit 1
fi
command -v harbor >/dev/null 2>&1 || { echo "ERROR: harbor CLI not found (install with: uv tool install harbor)." >&2; exit 1; }

if [[ ",$HARNESSES," == *",falq,"* && ! -x "$ROOT_DIR/bin/falq" ]]; then
  echo "Building release bin/falq..."
  BLOOD_CC="${BLOOD_CC:-clang-20}" \
    blood build falq.main --release --opt z --lto full -o "$ROOT_DIR/bin/falq"
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/benchmark/results/$STAMP}"
mkdir -p "$OUT_DIR"
ln -sfn "$OUT_DIR" "$ROOT_DIR/benchmark/results/latest"

{
  echo "timestamp_utc=$STAMP"
  echo "git_head=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
  echo "uname=$(uname -a)"
  echo "nproc=$(nproc)"
  echo "harbor_version=$(harbor --version 2>&1 | head -n1 || echo unknown)"
  echo "docker_version=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
  echo "falq_binary_bytes=$(stat -c %s "$ROOT_DIR/bin/falq" 2>/dev/null || echo 0)"
  echo "suites=$SUITE"
  echo "models=$MODELS"
  echo "reasoning=$REASONING"
  echo "harnesses=$HARNESSES"
  echo "base_url=${BASE_URL:-default}"
  echo "api_key_name=${API_KEY_NAME:-default}"
  echo "api_format=${API_FORMAT:-default}"
  echo "trials=$TRIALS"
  echo "limit=${LIMIT:-all}"
} > "$OUT_DIR/manifest.env"

IFS=',' read -r -a MODEL_ARR <<< "$MODELS"
IFS=',' read -r -a EFFORT_ARR <<< "$REASONING"
IFS=',' read -r -a HARNESS_ARR <<< "$HARNESSES"

SUITES_TO_RUN=()
if [[ "$SUITE" == "all" ]]; then
  SUITES_TO_RUN=("terminal-bench" "deep-swe")
else
  SUITES_TO_RUN=("$SUITE")
fi

run_one() {
  local suite="$1" model="$2" effort="$3" harness="$4" trial="$5"
  local safe_model="${model//\//_}"
  local job_dir="$OUT_DIR/${suite}/${safe_model}/${effort}/trial-${trial}/${harness}"
  mkdir -p "$job_dir"

  local suite_args=()
  if [[ "$suite" == "terminal-bench" ]]; then
    suite_args=(--dataset "terminal-bench@2.0")
  elif [[ "$suite" == "deep-swe" ]]; then
    local ds_dir="$ROOT_DIR/benchmark/datasets/deep-swe/tasks"
    if [[ ! -d "$ds_dir" ]]; then
      echo "ERROR: DeepSWE tasks missing at $ds_dir." >&2
      exit 1
    fi
    suite_args=(--path "$ds_dir")
  else
    echo "ERROR: unknown suite '$suite'" >&2; exit 2
  fi

  local agent_args=()
  case "$harness" in
    falq)
      agent_args=(
        --agent "benchmark.falq_agent:FalqAgent"
        --effort "$effort"
        --ak "falq_binary=${ROOT_DIR}/bin/falq"
        --ak "max_tool_steps=128"
      )
      ;;
    omp)
      agent_args=(
        --agent "benchmark.omp_agent:OmpAgent"
        --effort "$effort"
      )
      ;;
    claude-code|pi|opencode)
      agent_args=(--agent "$harness" --effort "$effort")
      ;;
    *)
      echo "ERROR: unknown harness '$harness'" >&2; exit 2
      ;;
  esac

  local endpoint_args=()
  if [[ -n "$BASE_URL" ]]; then
    endpoint_args+=(--base-url "$BASE_URL")
  fi
  if [[ -n "$API_KEY_NAME" ]]; then
    endpoint_args+=(--api-key-name "$API_KEY_NAME")
  fi
  if [[ -n "$BASE_URL" && -n "$API_FORMAT" ]]; then
    endpoint_args+=(--api-format "$API_FORMAT")
  fi

  local extra_args=()
  if [[ -n "$LIMIT" ]]; then
    extra_args+=(--n-tasks "$LIMIT")
  fi

  echo ">>> [trial $trial/$TRIALS] suite=$suite model=$model reasoning=$effort harness=$harness"
  PYTHONPATH="$ROOT_DIR" harbor run \
    --env docker \
    "${suite_args[@]}" \
    "${agent_args[@]}" \
    "${endpoint_args[@]}" \
    --model "$model" \
    --n-concurrent "$CONCURRENCY" \
    --jobs-dir "$job_dir" \
    "${extra_args[@]}" \
    2>&1 | tee "$job_dir/harbor.log"
}

for (( trial=1; trial<=TRIALS; trial++ )); do
  for suite in "${SUITES_TO_RUN[@]}"; do
    for model in "${MODEL_ARR[@]}"; do
      for effort in "${EFFORT_ARR[@]}"; do
        for harness in "${HARNESS_ARR[@]}"; do
          run_one "$suite" "$model" "$effort" "$harness" "$trial"
        done
      done
    done
  done
done

python3 "$ROOT_DIR/benchmark/aggregate.py" "$OUT_DIR" --out "$OUT_DIR/report.md"
echo "Done. Report written to $OUT_DIR/report.md"
