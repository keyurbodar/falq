# Falq Harness Evaluation Suite (`benchmark/`)

Reproducible, Docker-isolated **Harbor** evaluation comparing **`falq` (native pure-Blood harness)** head-to-head against **`claude-code`**, **`pi` (`oh-my-pi`)**, and **`opencode`** across:
- **Terminal-Bench 2.0** (`terminal-bench@2.0`) — multi-step CLI, Linux systems, debugging, build, and recovery tasks.
- **DeepSWE** (`datacurve-ai/deep-swe`, 113 contamination-free maintainer-authored long-horizon tasks across TS/Go/Python/JS/Rust in 91 OSS repos).

## Scientific Rules (Publish-Grade)
1. **Same Model Pinned Across All 4 Harnesses:** Primary **`claude-opus-5-6`** + secondary **`claude-sonnet-5-6`**. Never compare different models across harnesses.
2. **Full Reasoning Sweep:** Supports all 5 reasoning levels — `low`, `medium`, `high`, `xhigh`, `max` (default full run at `medium`, stratified sweep across all 5).
3. **Stock-vs-Stock Container Isolation:** Fresh Docker containers per task with **zero** host dotfiles (`~/.claude`, `~/.pi`, `~/.config/opencode`, `~/.falq/extensions` never mounted).
4. **Interleaved Multi-Trial Execution:** `k = 3` trials per task interleaved across harnesses (`falq`, `claude-code`, `pi`, `opencode`) so API latency and rate-limit variance hit all 4 equally.
5. **4-Axis Pareto Reporting:** Never report Pass@1 alone. `aggregate.py` reports:
   - **Accuracy:** Pass@1 + mean ± std across `k` trials.
   - **Token & Cost Efficiency:** `$ / solved task`, input/output tokens, **prompt cache hit %**.
   - **Latency:** `p50` / `p95` wall-clock time per task.
   - **Harness Footprint & Error Taxonomy:** cold start / container setup time, peak RSS, and **infra errors** (429/5xx/timeout/OOM) separated from genuine task failures.

## Prerequisites (Linux Docker Host)
```bash
# 1. Build portable release binary of falq
PATH="$HOME/.blood/bin:$PATH" BLOOD_CC=clang-20 blood build falq.main --release --opt z --lto full -o bin/falq

# 2. Install Harbor CLI via uv
uv tool install harbor

# 3. Clone DeepSWE tasks (Harbor task format)
git clone --depth 1 https://github.com/datacurve-ai/deep-swe.git benchmark/datasets/deep-swe
```

## Authentication
For the cleanest apples-to-apples 4-way run (identical API endpoint, cache semantics, and exact token/dollar billing):
```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```
Optional per-harness overrides if testing a gateway or native CLI auth:
- `CLAUDE_CODE_OAUTH_TOKEN` — native Claude Code subscription token (for the `claude-code` arm only)
- `FALQ_API_KEY` / `FALQ_BASE_URL` / `FALQ_PROVIDER_KIND` — override Falq's provider endpoint (e.g. OpenRouter or custom Anthropic/OpenAI-compatible gateway)

## Running Evaluations
```bash
# 10-task calibration smoke (all 4 harnesses, k=1, medium reasoning)
./benchmark/run_eval.sh --smoke --suite terminal-bench --models claude-opus-5-6 --reasoning medium

# Full 4-way run on Terminal-Bench 2.0 + DeepSWE (k=3 interleaved)
./benchmark/run_eval.sh --full --suite all --models claude-opus-5-6,claude-sonnet-5-6 --reasoning medium --trials 3

# 5-level reasoning effort sweep (low, medium, high, xhigh, max)
./benchmark/run_eval.sh --suite deep-swe --models claude-opus-5-6 --reasoning low,medium,high,xhigh,max --trials 1 --limit 20

# Aggregate Harbor results into Pareto markdown + CSV tables
python3 benchmark/aggregate.py benchmark/results/latest --out benchmark/results/latest/report.md
```
