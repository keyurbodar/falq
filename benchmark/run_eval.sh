#!/usr/bin/env bash
set -euo pipefail

# Capture original args BEFORE parsing so `exec sg docker` preserves every flag.
ORIG_ARGS=("$@")

# Fast, disk-safe, resumable, stock-vs-stock Harbor 0.31+ 5-way benchmark runner:
#   Falq (native pure-Blood) vs Claude Code vs Pi vs OpenCode vs Oh My Pi (omp)
# Runs all selected harnesses inside ONE shared-image Harbor JobConfig per chunk
# so Docker pulls/builds each task image ONCE, prunes between chunks to avoid
# ENOSPC on moderate disks, and refreshes report.md/report.csv live after every chunk.
#
# Locked OpenCode Go models & official reasoning levels:
#   - deepseek-v4.1-flash : low, high, max            (Chat Completions / Anthropic for claude-code)
#   - muse-ember-1.1      : minimal..max              (Responses / Anthropic for claude-code)
# Suites: Terminal-Bench 2.0 (89 tasks) + DeepSWE (113 tasks) = 202 tasks.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"

SUITE="terminal-bench"
MODELS="deepseek-v4.1-flash"
REASONING="high"
HARNESSES="falq,claude-code,pi,opencode,omp"
TRIALS=1
CONCURRENCY=10
CHUNK_SIZE=8
AGENT_TIMEOUT_MULT="1.0"
AGENT_SETUP_TIMEOUT_MULT="2.5"
APT_CONCURRENCY=3
LIMIT=""
TASK_NAMES=""
TASK_PATH=""
OUT_DIR=""
PRUNE_BETWEEN=1
RESUME=0
SKIP_COMPLETED=0

usage() {
  cat <<'EOF'
Usage: ./benchmark/run_eval.sh [options]
  --suite <terminal-bench|deep-swe|all>   Benchmark suite(s) (default: terminal-bench)
  --models <csv>                          Bare model IDs (default: deepseek-v4.1-flash)
  --reasoning <auto|csv>                  'auto' runs every official level for each model,
                                          or explicit CSV (default: high)
  --harnesses <csv>                       falq,claude-code,pi,opencode,omp (default: all 5)
  --trials <N>                            Interleaved trials per task (default: 1)
  --concurrency <N>                       Parallel Docker containers (default: 10)
  --apt-concurrency <N>                   Shared concurrency cap for apt/node agents (default: 3)
  --chunk-size <N>                        Tasks per shared-image chunk (0 = no chunking, default: 8)
  --agent-timeout-mult <float>            Multiplier for agent execution timeout (default: 1.0)
  --limit <N>                             Limit number of tasks per suite
  --task-names <csv>                      Run specific task names (comma-separated)
  --task <path>                           Run a single local task directory (overrides --suite)
  --resume                                Skip chunks already marked .done in --out dir
  --skip-completed                        Exclude tasks that already have all harnesses' result.json in --out dir
  --no-prune                              Skip docker image pruning between chunks
  --smoke                                 Shortcut: --trials 1 --limit 5
  --full                                  Shortcut: --trials 1 --suite all --limit ""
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
    --apt-concurrency) APT_CONCURRENCY="$2"; shift 2 ;;
    --chunk-size) CHUNK_SIZE="$2"; shift 2 ;;
    --agent-timeout-mult) AGENT_TIMEOUT_MULT="$2"; shift 2 ;;
    --limit) LIMIT="$2"; shift 2 ;;
    --task-names) TASK_NAMES="$2"; shift 2 ;;
    --task) TASK_PATH="$2"; shift 2 ;;
    --resume) RESUME=1; shift ;;
    --skip-completed) SKIP_COMPLETED=1; shift ;;
    --no-prune) PRUNE_BETWEEN=0; shift ;;
    --smoke) TRIALS=1; LIMIT=5; shift ;;
    --full) TRIALS=1; SUITE="all"; LIMIT=""; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required." >&2; exit 1; }
if ! docker info >/dev/null 2>&1; then
  if sudo -n docker info >/dev/null 2>&1; then
    exec sg docker -c "$(printf '%q ' "$0" "${ORIG_ARGS[@]}")"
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
  echo "concurrency=$CONCURRENCY"
  echo "chunk_size=$CHUNK_SIZE"
  echo "agent_timeout_mult=$AGENT_TIMEOUT_MULT"
  echo "limit=${LIMIT:-all}"
  echo "task_names=${TASK_NAMES:-all}"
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

prune_docker_if_enabled() {
  # Always prune unused Docker bridge networks so Harbor never hits Docker's 31-network default pool cap.
  docker network prune -f >/dev/null 2>&1 || true
  [[ "$PRUNE_BETWEEN" -eq 0 ]] && return
  local avail_kb
  avail_kb="$(df --output=avail / | tail -n 1 | tr -d ' ')"
  # Prune unused images & build cache whenever free space < 14 GiB so 202-task runs never hit ENOSPC.
  if [[ -n "$avail_kb" && "$avail_kb" -lt 14680064 ]]; then
    echo ">>> Disk headroom $((avail_kb / 1024)) MiB — pruning unused Docker images..."
    docker image prune -af >/dev/null 2>&1 || true
    docker builder prune -af >/dev/null 2>&1 || true
  fi
}

list_suite_tasks() {
  local suite="$1"
  if [[ -n "$TASK_NAMES" ]]; then
    printf '%s\n' "$TASK_NAMES" | tr ',' '\n' | sed '/^$/d'
    return
  fi
  if [[ "$suite" == "deep-swe" ]]; then
    local ds_dir="$ROOT_DIR/benchmark/datasets/deep-swe/tasks"
    if [[ ! -d "$ds_dir" ]]; then
      echo "ERROR: DeepSWE tasks missing at $ds_dir." >&2
      exit 1
    fi
    find "$ds_dir" -mindepth 2 -maxdepth 2 -name "task.toml" -printf '%h\n' | xargs -r -n1 basename | sort
    return
  fi
  if [[ "$suite" == "terminal-bench" ]]; then
    if [[ -d "$HOME/.cache/harbor/tasks" ]]; then
      local count
      count="$(find "$HOME/.cache/harbor/tasks" -mindepth 2 -maxdepth 2 -type d | wc -l)"
      if [[ "$count" -ge 80 ]]; then
        find "$HOME/.cache/harbor/tasks" -mindepth 2 -maxdepth 2 -type d -printf '%f\n' | sort -u
        return
      fi
    fi
    # Fallback: ask Harbor to resolve task names from registry.
    /home/ubuntu/.local/share/uv/tools/harbor/bin/python - <<'PY'
import asyncio
from harbor.models.job.config import DatasetConfig
tasks = asyncio.run(DatasetConfig(name="terminal-bench", version="2.0").get_task_configs())
for t in sorted({t.path.name for t in tasks}):
    print(t)
PY
    return
  fi
}

IFS=',' read -r -a MODEL_ARR <<< "$MODELS"

SUITES_TO_RUN=()
if [[ -n "$TASK_PATH" ]]; then
  SUITES_TO_RUN=("single-task")
elif [[ "$SUITE" == "all" ]]; then
  SUITES_TO_RUN=("terminal-bench" "deep-swe")
else
  SUITES_TO_RUN=("$SUITE")
fi

run_chunk() {
  local suite="$1" bare_model="$2" effort="$3" trial="$4" chunk_label="$5" chunk_tasks_csv="$6"
  local safe_model="${bare_model//\//_}"
  local job_dir="$OUT_DIR/${suite}/${safe_model}/${effort}/trial-${trial}/${chunk_label}"

  if [[ "$RESUME" -eq 1 && -f "$job_dir/.done" ]]; then
    echo ">>> [skip done] suite=$suite model=$bare_model reasoning=$effort trial=$trial $chunk_label"
    return
  fi
  if [[ "$RESUME" -eq 1 && -d "$job_dir" && ! -f "$job_dir/.done" ]]; then
    rm -rf "$job_dir"
  fi
  mkdir -p "$job_dir"
  local cfg_path="$job_dir/job_config.json"

  python3 - "$cfg_path" "$job_dir" "$ROOT_DIR" "$suite" "$bare_model" "$effort" "$trial" \
    "$HARNESSES" "$CONCURRENCY" "$AGENT_TIMEOUT_MULT" "$AGENT_SETUP_TIMEOUT_MULT" "$APT_CONCURRENCY" \
    "$chunk_tasks_csv" "$TASK_PATH" <<'PY'
import json, os, sys

(
    cfg_path,
    job_dir,
    root_dir,
    suite,
    bare_model,
    effort,
    trial,
    harnesses_csv,
    concurrency_s,
    timeout_mult_s,
    setup_timeout_mult_s,
    apt_conc_s,
    chunk_tasks_csv,
    task_path,
) = sys.argv[1:]

use_opencode = bool(os.environ.get("OPENCODE_API_KEY"))
harnesses = [h.strip() for h in harnesses_csv.split(",") if h.strip()]
concurrency = int(concurrency_s)
apt_conc = max(1, min(int(apt_conc_s), concurrency))
agents = []

for h in harnesses:
    session_id = f"harbor-{h}-{bare_model}-{effort}-t{trial}"
    if use_opencode:
        if h == "falq":
            agents.append({
                "import_path": "benchmark.falq_agent:FalqAgent",
                "model_name": f"opencode-go/{bare_model}",
                "model_api_key_name": "OPENCODE_API_KEY",
                "kwargs": {
                    "falq_binary": f"{root_dir}/bin/falq",
                    "max_tool_steps": 128,
                    "reasoning_effort": effort,
                },
            })
        elif h == "claude-code":
            cc_effort = "low" if effort == "minimal" else effort
            agents.append({
                "name": "claude-code",
                "model_name": f"anthropic/{bare_model}",
                "base_url": "https://opencode.ai/inference/go/anthropic",
                "model_api_key_name": "OPENCODE_API_KEY",
                "model_api_format": "anthropic_messages",
                "concurrency_group": "node-apt",
                "n_concurrent": apt_conc,
                "env": {"ANTHROPIC_CUSTOM_HEADERS": f"x-opencode-session: {session_id}"},
                "kwargs": {"reasoning_effort": cc_effort},
            })
        elif h == "pi":
            agents.append({
                "name": "pi",
                "model_name": f"opencode-go/{bare_model}",
                "model_api_key_name": "OPENCODE_API_KEY",
                "concurrency_group": "node-apt",
                "n_concurrent": apt_conc,
                "kwargs": {"reasoning_effort": effort},
            })
        elif h == "opencode":
            agents.append({
                "name": "opencode",
                "model_name": f"opencode-go/{bare_model}",
                "model_api_key_name": "OPENCODE_API_KEY",
                "concurrency_group": "node-apt",
                "n_concurrent": apt_conc,
                "kwargs": {"reasoning_effort": effort},
            })
        elif h == "omp":
            omp_fmt = "openai_responses" if bare_model.startswith("muse-") else "openai_chat_completions"
            agents.append({
                "import_path": "benchmark.omp_agent:OmpAgent",
                "model_name": f"opencode-go/{bare_model}",
                "base_url": "https://opencode.ai/inference/go/openai/v1",
                "model_api_key_name": "OPENCODE_API_KEY",
                "model_api_format": omp_fmt,
                "kwargs": {"reasoning_effort": effort},
            })
        else:
            raise SystemExit(f"Unknown harness: {h}")
    else:
        if h == "falq":
            agents.append({
                "import_path": "benchmark.falq_agent:FalqAgent",
                "model_name": f"anthropic/{bare_model}",
                "kwargs": {
                    "falq_binary": f"{root_dir}/bin/falq",
                    "max_tool_steps": 128,
                    "reasoning_effort": effort,
                },
            })
        elif h == "omp":
            agents.append({
                "import_path": "benchmark.omp_agent:OmpAgent",
                "model_name": f"anthropic/{bare_model}",
                "kwargs": {"reasoning_effort": effort},
            })
        else:
            agents.append({
                "name": h,
                "model_name": f"anthropic/{bare_model}",
                "concurrency_group": "node-apt",
                "n_concurrent": apt_conc,
                "kwargs": {"reasoning_effort": effort},
            })

datasets = []
tasks = []
if task_path:
    tasks.append({"path": task_path})
else:
    ds: dict = {}
    if suite == "terminal-bench":
        ds["name"] = "terminal-bench"
        ds["version"] = "2.0"
    elif suite == "deep-swe":
        ds["path"] = f"{root_dir}/benchmark/datasets/deep-swe/tasks"
    else:
        raise SystemExit(f"Unknown suite: {suite}")
    if chunk_tasks_csv:
        ds["task_names"] = [t.strip() for t in chunk_tasks_csv.split(",") if t.strip()]
    datasets.append(ds)

cfg = {
    "schema_version": 2,
    "jobs_dir": job_dir,
    "n_samples": 1,
    "n_concurrent_trials": concurrency,
    "agent_timeout_multiplier": float(timeout_mult_s),
    "agent_setup_timeout_multiplier": float(setup_timeout_mult_s),
    "retry": {
        "max_retries": 5,
        "wait_multiplier": 2.0,
        "min_wait_sec": 15.0,
        "max_wait_sec": 120.0,
        "include_exceptions": [
            "AgentSetupTimeoutError",
            "EnvironmentStartTimeoutError",
            "ApiRateLimitError",
        ],
    },
    "environment": {
        "type": "docker",
        "delete": True,
    },
    "agents": agents,
    "datasets": datasets,
    "tasks": tasks,
}
with open(cfg_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
PY

  prune_docker_if_enabled
  echo ">>> [trial $trial/$TRIALS] suite=$suite model=$bare_model reasoning=$effort $chunk_label harnesses=$HARNESSES concurrency=$CONCURRENCY apt_pool=$APT_CONCURRENCY"
  local pruner_pid=""
  if [[ "$PRUNE_BETWEEN" -eq 1 && "$CHUNK_SIZE" -le 0 ]]; then
    (
      while true; do
        sleep 600
        docker network prune -f >/dev/null 2>&1 || true
        avail_kb="$(df --output=avail / | tail -n 1 | tr -d ' ')"
        if [[ -n "$avail_kb" && "$avail_kb" -lt 12582912 ]]; then
          docker image prune -af >/dev/null 2>&1 || true
        fi
      done
    ) &
    pruner_pid=$!
  fi
  set +e
  PYTHONPATH="$ROOT_DIR" harbor run --config "$cfg_path" 2>&1 | tee "$job_dir/harbor.log"
  local rc="${PIPESTATUS[0]}"
  set -e
  if [[ -n "$pruner_pid" ]]; then
    kill "$pruner_pid" >/dev/null 2>&1 || true
    wait "$pruner_pid" 2>/dev/null || true
  fi
  [[ "$rc" -ne 0 ]] && return "$rc"
  touch "$job_dir/.done"
  # Refresh live leaderboard after every completed chunk.
  python3 "$ROOT_DIR/benchmark/aggregate.py" "$OUT_DIR" --out "$OUT_DIR/report.md"
  prune_docker_if_enabled
}

filter_completed_tasks() {
  local suite="$1" bare_model="$2" effort="$3" trial="$4"
  shift 4
  local safe_model="${bare_model//\//_}"
  local trial_dir="$OUT_DIR/${suite}/${safe_model}/${effort}/trial-${trial}"
  python3 - "$trial_dir" "$HARNESSES" "$@" <<'PY'
import json, sys
from collections import defaultdict
from pathlib import Path

trial_dir = Path(sys.argv[1])
harnesses = {h.strip() for h in sys.argv[2].split(",") if h.strip()}
tasks = sys.argv[3:]
done = defaultdict(set)
if trial_dir.exists():
    for rf in trial_dir.rglob("result.json"):
        try:
            d = json.loads(rf.read_text())
        except Exception:
            continue
        t = d.get("task_name")
        h = (d.get("agent_info") or {}).get("name")
        if t and h:
            done[t].add(h)
for t in tasks:
    if not harnesses.issubset(done.get(t, set())):
        print(t)
PY
}

for (( trial=1; trial<=TRIALS; trial++ )); do
  for suite in "${SUITES_TO_RUN[@]}"; do
    mapfile -t ALL_TASKS < <(list_suite_tasks "$suite")
    if [[ -n "$LIMIT" && -z "$TASK_PATH" ]]; then
      ALL_TASKS=("${ALL_TASKS[@]:0:$LIMIT}")
    fi

    for raw_model in "${MODEL_ARR[@]}"; do
      bare_model="${raw_model#*/}"
      eff_csv="$(efforts_for_model "$bare_model")"
      IFS=',' read -r -a EFFORT_ARR <<< "$eff_csv"
      for effort in "${EFFORT_ARR[@]}"; do
        RUN_TASKS=("${ALL_TASKS[@]}")
        if [[ "$SKIP_COMPLETED" -eq 1 && -z "$TASK_PATH" ]]; then
          mapfile -t RUN_TASKS < <(filter_completed_tasks "$suite" "$bare_model" "$effort" "$trial" "${ALL_TASKS[@]}")
          echo ">>> --skip-completed: ${#RUN_TASKS[@]}/${#ALL_TASKS[@]} tasks remaining for $suite/$bare_model/$effort"
          [[ "${#RUN_TASKS[@]}" -eq 0 ]] && continue
        fi
        total_tasks="${#RUN_TASKS[@]}"
        if [[ -n "$TASK_PATH" || "$CHUNK_SIZE" -le 0 || "$total_tasks" -le "$CHUNK_SIZE" ]]; then
          csv="$(IFS=','; echo "${RUN_TASKS[*]}")"
          clabel="chunk-01"
          [[ "$SKIP_COMPLETED" -eq 1 ]] && clabel="chunk-rem-$(date -u +%H%M%S)"
          run_chunk "$suite" "$bare_model" "$effort" "$trial" "$clabel" "$csv"
        else
          idx=0
          cnum=1
          while [[ "$idx" -lt "$total_tasks" ]]; do
            slice=("${RUN_TASKS[@]:$idx:$CHUNK_SIZE}")
            csv="$(IFS=','; echo "${slice[*]}")"
            printf -v clabel "chunk-%02d" "$cnum"
            run_chunk "$suite" "$bare_model" "$effort" "$trial" "$clabel" "$csv"
            idx=$((idx + CHUNK_SIZE))
            cnum=$((cnum + 1))
          done
        fi
      done
    done
  done
done

python3 "$ROOT_DIR/benchmark/aggregate.py" "$OUT_DIR" --out "$OUT_DIR/report.md"
echo "Done. Report written to $OUT_DIR/report.md"
