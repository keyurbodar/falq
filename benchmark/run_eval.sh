#!/usr/bin/env bash
set -euo pipefail

# Interleaved, stock-vs-stock Harbor 0.31+ 5-way benchmark runner:
#   Falq (native pure-Blood) vs Claude Code vs Pi vs OpenCode vs Oh My Pi (omp)
# Locked OpenCode Go models & official reasoning levels:
#   - deepseek-v4.1-flash : low, high, max
#   - muse-ember-1.1      : minimal, low, medium, high, xhigh, max
# Suites: Terminal-Bench 2.0 + DeepSWE (local Docker isolation)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"

SUITE="terminal-bench"
MODELS="deepseek-v4.1-flash,muse-ember-1.1"
REASONING="auto"
HARNESSES="falq,claude-code,pi,opencode,omp"
TRIALS=1
CONCURRENCY=4
LIMIT=""
TASK_PATH=""
OUT_DIR=""

usage() {
  cat <<'EOF'
Usage: ./benchmark/run_eval.sh [options]
  --suite <terminal-bench|deep-swe|all>   Benchmark suite(s) (default: terminal-bench)
  --models <csv>                          Bare model IDs (default: deepseek-v4.1-flash,muse-ember-1.1)
  --reasoning <auto|csv>                  'auto' runs every official level for each model,
                                          or explicit CSV (minimal,low,medium,high,xhigh,max)
  --harnesses <csv>                       falq,claude-code,pi,opencode,omp (default: all 5)
  --trials <N>                            Interleaved trials per task (default: 1)
  --concurrency <N>                       Parallel Docker containers (default: 4)
  --limit <N>                             Limit number of tasks per suite
  --task <path>                           Run a single local task directory (overrides --suite)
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
    --trials) TRIALS="$2"; shift 2 ;;
    --concurrency) CONCURRENCY="$2"; shift 2 ;;
    --limit) LIMIT="$2"; shift 2 ;;
    --task) TASK_PATH="$2"; shift 2 ;;
    --smoke) TRIALS=1; LIMIT=5; shift ;;
    --full) TRIALS=3; LIMIT=""; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required." >&2; exit 1; }
if ! docker info >/dev/null 2>&1; then
  if sudo -n docker info >/dev/null 2>&1; then
    exec sg docker -c "$(printf '%q ' "$0" "$@")"
  fi
  echo "ERROR: docker daemon is not reachable." >&2
  exit 1
fi
command -v harbor >/dev/null 2>&1 || { echo "ERROR: harbor CLI not found (install with: uv tool install harbor)." >&2; exit 1; }
if [[ -z "${OPENCODE_API_KEY:-}" && -z "${ANTHROPIC_API_KEY:-}" ]]; then
  echo "ERROR: export OPENCODE_API_KEY (for OpenCode Go) or ANTHROPIC_API_KEY before running." >&2
  exit 1
fi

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
  echo "suites=${TASK_PATH:-$SUITE}"
  echo "models=$MODELS"
  echo "reasoning=$REASONING"
  echo "harnesses=$HARNESSES"
  echo "trials=$TRIALS"
  echo "limit=${LIMIT:-all}"
} > "$OUT_DIR/manifest.env"

efforts_for_model() {
  local bare="$1"
  if [[ "$REASONING" != "auto" ]]; then
    echo "$REASONING"
    return
  fi
  case "$bare" in
    deepseek-v4.1-flash*) echo "low,high,max" ;;
    muse-ember-1.1*) echo "minimal,low,medium,high,xhigh,max" ;;
    *) echo "low,medium,high,xhigh,max" ;;
  esac
}

IFS=',' read -r -a MODEL_ARR <<< "$MODELS"
IFS=',' read -r -a HARNESS_ARR <<< "$HARNESSES"

SUITES_TO_RUN=()
if [[ -n "$TASK_PATH" ]]; then
  SUITES_TO_RUN=("single-task")
elif [[ "$SUITE" == "all" ]]; then
  SUITES_TO_RUN=("terminal-bench" "deep-swe")
else
  SUITES_TO_RUN=("$SUITE")
fi

run_one() {
  local suite="$1" raw_model="$2" effort="$3" harness="$4" trial="$5"
  local bare_model="${raw_model#*/}"
  local safe_model="${bare_model//\//_}"
  local job_dir="$OUT_DIR/${suite}/${safe_model}/${effort}/trial-${trial}/${harness}"
  mkdir -p "$job_dir"

  local suite_args=()
  if [[ -n "$TASK_PATH" ]]; then
    suite_args=(--path "$TASK_PATH")
  elif [[ "$suite" == "terminal-bench" ]]; then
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

  local session_id="harbor-${harness}-${safe_model}-${effort}-t${trial}"
  local agent_args=()
  local model_arg=""

  if [[ -n "${OPENCODE_API_KEY:-}" ]]; then
    case "$harness" in
      falq)
        model_arg="opencode-go/${bare_model}"
        agent_args=(
          --agent "benchmark.falq_agent:FalqAgent"
          --effort "$effort"
          --ak "falq_binary=${ROOT_DIR}/bin/falq"
          --ak "max_tool_steps=128"
          --api-key-name OPENCODE_API_KEY
        )
        ;;
      claude-code)
        # Claude Code does not accept "minimal"; clamp minimal -> low only for claude-code CLI.
        local cc_effort="$effort"
        [[ "$cc_effort" == "minimal" ]] && cc_effort="low"
        model_arg="anthropic/${bare_model}"
        agent_args=(
          --agent claude-code
          --effort "$cc_effort"
          --base-url "https://opencode.ai/inference/go/anthropic"
          --api-key-name OPENCODE_API_KEY
          --api-format anthropic_messages
          --ae "ANTHROPIC_CUSTOM_HEADERS=x-opencode-session: ${session_id}"
        )
        ;;
      pi)
        model_arg="opencode-go/${bare_model}"
        agent_args=(
          --agent pi
          --effort "$effort"
          --api-key-name OPENCODE_API_KEY
        )
        ;;
      opencode)
        model_arg="opencode-go/${bare_model}"
        agent_args=(
          --agent opencode
          --effort "$effort"
          --api-key-name OPENCODE_API_KEY
        )
        ;;
      omp)
        local omp_fmt="openai_chat_completions"
        [[ "$bare_model" == muse-* ]] && omp_fmt="openai_responses"
        model_arg="opencode-go/${bare_model}"
        agent_args=(
          --agent "benchmark.omp_agent:OmpAgent"
          --effort "$effort"
          --base-url "https://opencode.ai/inference/go/openai/v1"
          --api-key-name OPENCODE_API_KEY
          --api-format "$omp_fmt"
        )
        ;;
      *)
        echo "ERROR: unknown harness '$harness'" >&2; exit 2
        ;;
    esac
  else
    model_arg="anthropic/${bare_model}"
    case "$harness" in
      falq)
        agent_args=(--agent "benchmark.falq_agent:FalqAgent" --effort "$effort" --ak "falq_binary=${ROOT_DIR}/bin/falq" --ak "max_tool_steps=128")
        ;;
      omp)
        agent_args=(--agent "benchmark.omp_agent:OmpAgent" --effort "$effort")
        ;;
      claude-code|pi|opencode)
        agent_args=(--agent "$harness" --effort "$effort")
        ;;
      *)
        echo "ERROR: unknown harness '$harness'" >&2; exit 2
        ;;
    esac
  fi

  local extra_args=()
  if [[ -n "$LIMIT" && -z "$TASK_PATH" ]]; then
    extra_args+=(--n-tasks "$LIMIT")
  fi

  echo ">>> [trial $trial/$TRIALS] suite=$suite model=$bare_model reasoning=$effort harness=$harness"
  PYTHONPATH="$ROOT_DIR" harbor run \
    --env docker \
    "${suite_args[@]}" \
    "${agent_args[@]}" \
    --model "$model_arg" \
    --n-concurrent "$CONCURRENCY" \
    --jobs-dir "$job_dir" \
    "${extra_args[@]}" \
    2>&1 | tee "$job_dir/harbor.log"
}

for (( trial=1; trial<=TRIALS; trial++ )); do
  for suite in "${SUITES_TO_RUN[@]}"; do
    for raw_model in "${MODEL_ARR[@]}"; do
      bare_model="${raw_model#*/}"
      eff_csv="$(efforts_for_model "$bare_model")"
      IFS=',' read -r -a EFFORT_ARR <<< "$eff_csv"
      for effort in "${EFFORT_ARR[@]}"; do
        for harness in "${HARNESS_ARR[@]}"; do
          run_one "$suite" "$bare_model" "$effort" "$harness" "$trial"
        done
      done
    done
  done
done

python3 "$ROOT_DIR/benchmark/aggregate.py" "$OUT_DIR" --out "$OUT_DIR/report.md"
echo "Done. Report written to $OUT_DIR/report.md"
