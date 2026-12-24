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
    exc = str(rec.get("exception_info") or rec.get("error") or "").lower()
    if not exc:
        return False
    return any(
        needle in exc
        for needle in ("429", "rate limit", "502", "503", "504", "timeout", "oom", "docker", "connection")
    )


def _collect_trials(root: Path) -> dict[tuple[str, str, str, str], dict[str, list[dict[str, Any]]]]:
    """Return {(suite, model, reasoning, harness): {trial_id: [task_records...]}}."""
    grouped: dict[tuple[str, str, str, str], dict[str, list[dict[str, Any]]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for result_file in sorted(root.rglob("result.json")):
        rel = result_file.relative_to(root).parts
        # Expected layout: <suite>/<model>/<reasoning>/trial-<N>/<harness>/.../result.json
        if len(rel) < 6:
            continue
        suite, model, reasoning, trial, harness = rel[0], rel[1], rel[2], rel[3], rel[4]
        try:
            data = json.loads(result_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and ("verifier_result" in data or "agent_result" in data):
            grouped[(suite, model, reasoning, harness)][trial].append(data)
    return grouped


def _summarize(trials: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    pass_rates: list[float] = []
    solved = 0
    total = 0
    infra_errors = 0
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

            agent = rec.get("agent_result") or {}
            total_in += int(agent.get("n_input_tokens") or 0)
            total_out += int(agent.get("n_output_tokens") or 0)
            total_cache += int(agent.get("n_cache_tokens") or 0)
            total_cost += float(agent.get("cost_usd") or 0.0)

            started = _parse_ts((rec.get("agent_execution") or {}).get("started_at"))
            finished = _parse_ts((rec.get("agent_execution") or {}).get("finished_at"))
            if started is not None and finished is not None and finished >= started:
                durations_s.append(finished - started)

        if t_total > 0:
            pass_rates.append(100.0 * t_solved / t_total)

    mean_pass = statistics.mean(pass_rates) if pass_rates else 0.0
    std_pass = statistics.stdev(pass_rates) if len(pass_rates) > 1 else 0.0
    denom_tokens = total_in + total_cache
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
        "cache_hit_pct": round(cache_pct, 1),
        "p50_wall_s": round(_percentile(durations_s, 0.50), 1),
        "p95_wall_s": round(_percentile(durations_s, 0.95), 1),
        "infra_errors": infra_errors,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Aggregate Harbor evaluation outputs.")
    parser.add_argument("results_dir", type=Path)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    grouped = _collect_trials(args.results_dir)
    rows: list[dict[str, Any]] = []
    for (suite, model, reasoning, harness), trials in sorted(grouped.items()):
        summary = _summarize(trials)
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
        "| Suite | Model | Reasoning | Harness | Pass@1 (mean ± std) | Solved/Tasks | $/Solve | Cache Hit % | p50 / p95 (s) | Infra Errors |",
        "|---|---|---|---|---:|---:|---:|---:|---:|---:|",
    ]
    for r in rows:
        lines.append(
            f"| {r['suite']} | `{r['model']}` | `{r['reasoning']}` | **{r['harness']}** | "
            f"{r['pass_mean_pct']:.2f}% ± {r['pass_std_pct']:.2f}% | {r['solved']}/{r['tasks']} | "
            f"${r['cost_per_solve_usd']:.4f} | {r['cache_hit_pct']:.1f}% | "
            f"{r['p50_wall_s']:.1f}s / {r['p95_wall_s']:.1f}s | {r['infra_errors']} |"
        )
    if not rows:
        lines.append("| *(no completed Harbor result.json files found yet)* | — | — | — | — | — | — | — | — | — |")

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
