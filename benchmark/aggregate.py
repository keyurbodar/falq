#!/usr/bin/env python3
"""Aggregate Harbor job outputs under benchmark/results/<run> into a 4-axis Pareto table."""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

# Official OpenCode Go rates ($ per 1M tokens, from models.dev) used when an
# agent's own pricing catalog does not know the custom model (cost_usd == 0).
MODEL_PRICING_PER_M: dict[str, tuple[float, float, float]] = {
    # bare_model: (input, cache_read, output)
    "deepseek-v4.1-flash": (0.15, 0.003, 0.60),
    "muse-ember-1.1": (0.07, 0.002, 0.35),
}


def _parse_ts(val: Any) -> float | None:
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, str) and val.strip():
        try:
            return datetime.fromisoformat(val.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    k = (len(ordered) - 1) * p
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return ordered[int(k)]
    return ordered[f] * (c - k) + ordered[c] * (k - f)


def _is_infra_error(rec: dict[str, Any]) -> bool:
    exc = rec.get("exception_info")
    if isinstance(exc, dict) and exc:
        return True
    text = str(exc or rec.get("error") or "").lower()
    if not text or text == "none":
        return False
    return True


def _estimate_cost(model: str, total_in: int, cache_read: int, total_out: int) -> float:
    bare = model.split("/")[-1]
    rates = MODEL_PRICING_PER_M.get(bare)
    if not rates:
        return 0.0
    in_rate, cache_rate, out_rate = rates
    uncached_in = max(0, total_in - cache_read)
    return (
        uncached_in * in_rate + cache_read * cache_rate + total_out * out_rate
    ) / 1_000_000.0


def _resolve_harness(rec: dict[str, Any], rel: tuple[str, ...]) -> str:
    agent_info = rec.get("agent_info")
    if isinstance(agent_info, dict) and agent_info.get("name"):
        return str(agent_info["name"])
    cfg_agent = (rec.get("config") or {}).get("agent") or {}
    name = str(cfg_agent.get("name") or cfg_agent.get("import_path") or "")
    if "FalqAgent" in name:
        return "falq"
    if "OmpAgent" in name:
        return "omp"
    if name:
        return name
    if len(rel) >= 6:
        return rel[4]
    return "unknown"


def _collect_trials(root: Path) -> dict[tuple[str, str, str, str], dict[str, list[dict[str, Any]]]]:
    """Return {(suite, model, reasoning, harness): {trial_id: [task_records...]}}."""
    grouped: dict[tuple[str, str, str, str], dict[str, list[dict[str, Any]]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for result_file in sorted(root.rglob("result.json")):
        rel = result_file.relative_to(root).parts
        # Supports both:
        #   - Unified 5-agent job: <suite>/<model>/<reasoning>/trial-<N>/<job>/<trial>/result.json
        #   - Per-harness job:     <suite>/<model>/<reasoning>/trial-<N>/<harness>/<job>/<trial>/result.json
        if len(rel) < 5:
            continue
        suite, model, reasoning, trial = rel[0], rel[1], rel[2], rel[3]
        if not trial.startswith("trial-"):
            continue
        try:
            data = json.loads(result_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        # Skip job-level summary result.json (trial records always have task_name).
        if not data.get("task_name"):
            continue
        harness = _resolve_harness(data, rel)
        grouped[(suite, model, reasoning, harness)][trial].append(data)
    return grouped


def _summarize(model: str, trials: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    pass_rates: list[float] = []
    solved = 0
    total = 0
    infra_errors = 0
    timeouts = 0
    total_cost = 0.0
    total_in = 0
    total_out = 0
    total_cache = 0
    durations_s: list[float] = []

    for records in trials.values():
        t_solved = 0
        t_total = 0
        for rec in records:
            t_total += 1
            total += 1
            verifier = rec.get("verifier_result") or {}
            rewards = verifier.get("rewards") or {}
            reward = float(rewards.get("reward", 0.0) or 0.0)
            if reward >= 1.0:
                t_solved += 1
                solved += 1
            elif _is_infra_error(rec):
                infra_errors += 1
                exc_type = str((rec.get("exception_info") or {}).get("exception_type") or "")
                if "Timeout" in exc_type:
                    timeouts += 1

            agent = rec.get("agent_result") or {}
            n_in = int(agent.get("n_input_tokens") or 0)
            n_out = int(agent.get("n_output_tokens") or 0)
            n_cache = int(agent.get("n_cache_tokens") or 0)
            total_in += n_in
            total_out += n_out
            total_cache += n_cache
            rec_cost = float(agent.get("cost_usd") or 0.0)
            if rec_cost <= 0.0 and (n_in or n_out):
                rec_cost = _estimate_cost(model, n_in, n_cache, n_out)
            total_cost += rec_cost

            started = _parse_ts((rec.get("agent_execution") or {}).get("started_at"))
            finished = _parse_ts((rec.get("agent_execution") or {}).get("finished_at"))
            if started is not None and finished is not None and finished >= started:
                durations_s.append(finished - started)

        if t_total > 0:
            pass_rates.append(100.0 * t_solved / t_total)

    mean_pass = statistics.mean(pass_rates) if pass_rates else 0.0
    std_pass = statistics.stdev(pass_rates) if len(pass_rates) > 1 else 0.0
    # Harbor's n_input_tokens is total prompt tokens (including cache_read) across all 5 agents.
    denom_tokens = max(total_in, total_cache)
    cache_pct = (100.0 * total_cache / denom_tokens) if denom_tokens > 0 else 0.0
    cost_per_solve = (total_cost / solved) if solved > 0 else 0.0

    return {
        "trials": len(trials),
        "tasks": total,
        "solved": solved,
        "pass_mean_pct": round(mean_pass, 2),
        "pass_std_pct": round(std_pass, 2),
        "cost_usd": round(total_cost, 4),
        "cost_per_solve_usd": round(cost_per_solve, 4),
        "input_tokens": total_in,
        "output_tokens": total_out,
        "cache_tokens": total_cache,
        "cache_hit_pct": round(cache_pct, 1),
        "p50_wall_s": round(_percentile(durations_s, 0.50), 1),
        "p95_wall_s": round(_percentile(durations_s, 0.95), 1),
        "infra_errors": infra_errors,
        "timeouts": timeouts,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Aggregate Harbor evaluation outputs.")
    parser.add_argument("results_dir", type=Path)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    grouped = _collect_trials(args.results_dir)
    rows: list[dict[str, Any]] = []
    for (suite, model, reasoning, harness), trials in sorted(grouped.items()):
        summary = _summarize(model, trials)
        rows.append(
            {
                "suite": suite,
                "model": model,
                "reasoning": reasoning,
                "harness": harness,
                **summary,
            }
        )

    lines = [
        "# Falq Harness Evaluation Report",
        "",
        "| Suite | Model | Reasoning | Harness | Pass@1 (mean ± std) | Solved/Tasks | Total $ | $/Solve | Cache Hit % | p50 / p95 (s) | Errors (Timeouts) |",
        "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in rows:
        lines.append(
            f"| {r['suite']} | `{r['model']}` | `{r['reasoning']}` | **{r['harness']}** | "
            f"{r['pass_mean_pct']:.2f}% ± {r['pass_std_pct']:.2f}% | {r['solved']}/{r['tasks']} | "
            f"${r['cost_usd']:.4f} | ${r['cost_per_solve_usd']:.4f} | {r['cache_hit_pct']:.1f}% | "
            f"{r['p50_wall_s']:.1f}s / {r['p95_wall_s']:.1f}s | {r['infra_errors']} ({r['timeouts']}) |"
        )
    if not rows:
        lines.append("| *(no completed Harbor result.json files found yet)* | — | — | — | — | — | — | — | — | — | — |")

    report = "\n".join(lines) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(report, encoding="utf-8")
        csv_path = args.out.with_suffix(".csv")
        if rows:
            with csv_path.open("w", newline="", encoding="utf-8") as fh:
                writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
                writer.writeheader()
                writer.writerows(rows)
    else:
        print(report)


if __name__ == "__main__":
    main()
