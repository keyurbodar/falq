# Terminal-Bench 2.0 5-Way Harness Evaluation Report

- **Date:** 2026-12-25 UTC
- **Model & Reasoning:** `deepseek-v4.1-flash` @ `high` (OpenCode Go, `k = 1`, stock `1.0×` Harbor task timeouts)
- **Strict Paired Tasks:** **30** identical Terminal-Bench 2.0 tasks (150 trials; 34 total tasks touched)
- **Harnesses:** `falq` (`bin/falq`, Blood v0.0.22 native), `omp` (`can1357/oh-my-pi`), `pi`, `claude-code`, `opencode`

## 1. Strict Paired Ranking (`n = 30` identical tasks, `k = 1`)

| Rank | Harness | Pass@1 | Solved | Total $ | $/Solve | Cache Hit % | p50 / Mean Wall (s) | p50 Setup (s) | Timeouts |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **#1** | **`falq`** | **80.0%** | 24/30 | $0.5266 | $0.0219 | 96.6% | 398.2s / 532.9s | 0.7s | 5 |
| **#2** | **`omp`** | **76.7%** | 23/30 | $1.2907 | $0.0561 | 93.6% | 289.0s / 484.0s | 24.1s | 3 |
| **#3** | **`pi`** | **66.7%** | 20/30 | $0.3486 | $0.0174 | 93.1% | 123.5s / 272.6s | 168.1s | 2 |
| **#4** | **`claude-code`** | **66.7%** | 20/30 | $0.5519 | $0.0276 | 96.5% | 233.1s / 529.9s | 118.9s | 6 |
| **#5** | **`opencode`** | **56.7%** | 17/30 | $0.3359 | $0.0198 | 92.9% | 198.1s / 430.6s | 186.5s | 4 |

## 2. Efficiency on Common Solved Tasks (`n = 12` tasks solved by all 5 harnesses)

| Harness | p50 Wall (s) | Mean Wall (s) | p50 Setup (s) | Total In | Uncached In | Output | Cost $ |
|---|---:|---:|---:|---:|---:|---:|---:|
| `falq` | 157.4s | 269.9s | 0.7s | 6.01M | 0.22M | 206.5k | $0.1745 |
| `omp` | 185.2s | 250.6s | 24.0s | 7.20M | 0.52M | 157.0k | $0.3847 |
| `pi` | 73.9s | 103.1s | 113.6s | 2.07M | 0.22M | 107.2k | $0.1025 |
| `claude-code` | 129.9s | 262.1s | 105.8s | 4.72M | 0.21M | 164.0k | $0.1428 |
| `opencode` | 133.6s | 279.8s | 186.5s | 3.93M | 0.23M | 46.3k | $0.1356 |

## 3. Key Findings for Tuning `falq` v2

1. **Accuracy:** `falq` ranked **#1** on strict-paired Pass@1 and **#1** on prompt cache hit rate. Its only unique failure (`custom-memory-heap-crash`) was a verifier-side GitHub `uv` download timeout (not a `falq` bug).
2. **15s `bash` default timeout bug (`apps/falq/tools_layer.blood:1424`, `pkg/agent/tools.blood:767`):** Overrides `clamp_tool_timeout`'s `120s` default down to `15s`, causing wasted retries and timeouts on `apt-get`/`make`/`Rscript`.
3. **Zero backoff sleep on 429/5xx retries (`pkg/agent/agent.blood:295-305`):** Retries immediately in a `0ms` loop instead of exponential backoff.
4. **37 built-in tool schemas (`17.8 KB` / ~4.5k tokens/turn in `pkg/agent/tool_specs.blood`):** ~3× `pi`'s prompt volume on the same 12 solved tasks (`6.01M` vs `2.07M`).
5. **32 KiB head-only `bash` preview (`pkg/agent/tools.blood:248`):** Dumps verbose command heads into history instead of compact head+tail previews.
6. **No incremental trace on timeout:** `falq ask --json` writes only on exit, losing token/step diagnostics when a task hits `AgentTimeoutError`.

See [tasks.md](./tasks.md) for the complete per-task 5-way matrix, tool-call profiles, and failure/verifier excerpts, and [trajectories.jsonl](./trajectories.jsonl) for structured per-trial data.
