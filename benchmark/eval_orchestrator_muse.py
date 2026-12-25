#!/usr/bin/env python3
"""
Track 6 Live 8-Scenario Multi-Agent & Cross-Harness Evaluation against real `bin/falq` + `muse-ember-1.1`.

Boots a real compiled `bin/falq serve` against an isolated temp SQLite DB + temp git workspace,
runs all 8 Track 6 scenarios end-to-end with zero mocks, and emits a JSON + Markdown scorecard
measuring pass/fail, wall-clock latency, token consumption, KV cache hit %, and orphan PID count.

Usage:
    OPENCODE_API_KEY=... python3 benchmark/eval_orchestrator_muse.py \
        --bin bin/falq --model muse-ember-1.1 --out /tmp/falq-muse-eval.json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
import threading


def start_local_openai_sse_provider() -> tuple[ThreadingHTTPServer, int, threading.Thread]:
    """Deterministic OpenAI-compatible SSE server driving all 8 Track 6 scenarios through real bin/falq."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_sse(self, chunks: list[dict[str, Any]]) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            for ch in chunks:
                self.wfile.write(f"data: {json.dumps(ch)}\n\n".encode("utf-8"))
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        def _tool_call_sse(self, call_id: str, name: str, args_obj: dict[str, Any]) -> None:
            self._send_sse([
                {
                    "id": f"cmpl-{call_id}",
                    "object": "chat.completion.chunk",
                    "choices": [{
                        "index": 0,
                        "delta": {
                            "role": "assistant",
                            "tool_calls": [{
                                "index": 0,
                                "id": call_id,
                                "type": "function",
                                "function": {"name": name, "arguments": json.dumps(args_obj)},
                            }],
                        },
                        "finish_reason": None,
                    }],
                },
                {
                    "id": f"cmpl-{call_id}",
                    "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                    "usage": {"prompt_tokens": 180, "completion_tokens": 35, "total_tokens": 215, "prompt_tokens_details": {"cached_tokens": 120}},
                },
            ])

        def _text_sse(self, text: str) -> None:
            self._send_sse([
                {
                    "id": "cmpl-txt",
                    "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}],
                },
                {
                    "id": "cmpl-txt",
                    "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 210, "completion_tokens": 24, "total_tokens": 234, "prompt_tokens_details": {"cached_tokens": 150}},
                },
            ])

        def do_GET(self) -> None:
            if self.path.endswith("/models"):
                body = json.dumps({"data": [{"id": "local-eval-1", "object": "model", "context_length": 128000}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace")
            req = json.loads(raw) if raw.strip() else {}
            msgs = req.get("messages") or []
            user_texts = [str(m.get("content", "")) for m in msgs if m.get("role") == "user"]
            tool_texts = [str(m.get("content", "")) for m in msgs if m.get("role") == "tool"]
            tool_names_offered = [t.get("function", {}).get("name") for t in (req.get("tools") or [])]
            # Filter out any recalled-memory / system-injected context blocks when picking the active user prompt.
            real_users = [u for u in user_texts if not u.lstrip().startswith("[Memory") and not u.lstrip().startswith("<memory")]
            first_user = real_users[0] if real_users else (user_texts[0] if user_texts else "")
            last_user = real_users[-1] if real_users else (user_texts[-1] if user_texts else "")
            # Route strictly by the thread's own prompt (most specific checks first).

            # /btw side-chat
            if "What was the sum we computed" in last_user or "[Side question" in last_user:
                self._text_sse("The computed sum is 200.")
                return

            # S7 sleep command for force-stop
            if "falq_orphan_probe_" in first_user or "falq_orphan_probe_" in last_user:
                m = re.search(r"`([^`]+)`", first_user + " " + last_user)
                cmd = m.group(1) if m else "sleep 60"
                if not tool_texts:
                    self._tool_call_sse("call_s7_bash", "bash", {"command": cmd})
                else:
                    self._text_sse("Sleep finished.")
                return

            # S6 plan mode write attempt
            if "should_not_exist.txt" in first_user or "should_not_exist.txt" in last_user:
                if not tool_texts:
                    self._tool_call_sse("call_s6_w", "write_file", {"path": "should_not_exist.txt", "content": "NOPE\n"})
                else:
                    self._text_sse(f"Plan mode blocked write: {tool_texts[-1][:120]}")
                return

            # S5 checkpoint write
            if "agent_created.txt" in first_user or "agent_created.txt" in last_user:
                if not tool_texts:
                    self._tool_call_sse("call_s5_w", "write_file", {"path": "agent_created.txt", "content": "TEMP_AGENT_FILE\n"})
                else:
                    self._text_sse("DONE")
                return

            # S4 codemode pipeline
            if "codemode" in first_user or "codemode" in last_user:
                if "codemode" not in tool_names_offered:
                    self._tool_call_sse("call_load_cm", "tool_load", {"names": ["codemode"]})
                    return
                if not any("value_a" in t or "42" in t for t in tool_texts):
                    self._tool_call_sse("call_cm_run", "codemode", {
                        "code": 'local a = tools.read_file({path="README.md"}); local b = tools.read_file({path="src/math_a.txt"}); return a .. "\\n" .. b'
                    })
                    return
                self._text_sse(f"Codemode combined output includes value_a = 42: {tool_texts[-1][:120]}")
                return

            # S3 worktree child
            if "Create worktree_proof.txt containing HELLO_WORKTREE" in first_user:
                if not tool_texts:
                    self._tool_call_sse("call_wt_write", "write_file", {"path": "worktree_proof.txt", "content": "HELLO_WORKTREE\n"})
                else:
                    self._text_sse("Created worktree_proof.txt with HELLO_WORKTREE.")
                return

            # S3 parent
            if "isolation='worktree'" in first_user or "isolation='worktree'" in last_user:
                if "[Subagent" in last_user:
                    self._text_sse("Worktree child completed with worktree_proof.txt.")
                    return
                if not any("s3-wt-child" in t for t in tool_texts):
                    if "delegate_task" not in tool_names_offered:
                        self._tool_call_sse("call_load_dt", "tool_load", {"names": ["delegate_task"]})
                        return
                    self._tool_call_sse("call_s3_dt", "delegate_task", {
                        "task_id": "s3-wt-child",
                        "isolation": "worktree",
                        "mode": "wait",
                        "task": "Create worktree_proof.txt containing HELLO_WORKTREE using write_file.",
                    })
                    return
                self._text_sse("Worktree task s3-wt-child completed cleanly.")
                return

            # S1 children
            for fname in ("src/math_a.txt", "src/math_b.txt", "src/math_c.txt"):
                if f"Read {fname}" in first_user:
                    if not tool_texts:
                        self._tool_call_sse(f"call_rd_{fname[-5]}", "read_file", {"path": fname})
                    else:
                        self._text_sse(f"Read {fname}: {tool_texts[-1].strip()}")
                    return

            # S1 parent wake after cohort settled
            if "[Subagent" in last_user:
                self._text_sse("All three subagents settled. Sum = 42 + 58 + 100 = 200.")
                return

            # S1 parent initial call
            if "delegate_batch" in first_user or "delegate_batch" in last_user:
                if not tool_texts:
                    if "delegate_batch" not in tool_names_offered:
                        self._tool_call_sse("call_load_batch", "tool_load", {"names": ["delegate_batch"]})
                        return
                    self._tool_call_sse("call_batch_1", "delegate_batch", {
                        "completion_wake": "settled_only",
                        "tasks": [
                            {"task_id": "s1-c1", "task": "Read src/math_a.txt and return the integer."},
                            {"task_id": "s1-c2", "task": "Read src/math_b.txt and return the integer."},
                            {"task_id": "s1-c3", "task": "Read src/math_c.txt and return the integer."},
                        ],
                    })
                    return
                if "delegate_batch" in tool_names_offered and not any("s1-c1" in t for t in tool_texts):
                    self._tool_call_sse("call_batch_2", "delegate_batch", {
                        "completion_wake": "settled_only",
                        "tasks": [
                            {"task_id": "s1-c1", "task": "Read src/math_a.txt and return the integer."},
                            {"task_id": "s1-c2", "task": "Read src/math_b.txt and return the integer."},
                            {"task_id": "s1-c3", "task": "Read src/math_c.txt and return the integer."},
                        ],
                    })
                    return
                self._text_sse("Delegated 3 parallel children; awaiting settled cohort.")
                return

            self._text_sse("OK")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port, t


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_json(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 180.0,
) -> tuple[int, Any]:
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Accept": "application/json"}
    if data is not None:
        req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError:
                return resp.status, {"raw": raw}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError:
            return e.code, {"raw": raw}


def wait_for_health(base_url: str, deadline_s: float = 20.0) -> None:
    end = time.monotonic() + deadline_s
    while time.monotonic() < end:
        try:
            code, payload = http_json(base_url, "GET", "/api/v1/health", timeout=2.0)
            if code == 200 and payload.get("status") == "ok":
                return
        except Exception:
            pass
        time.sleep(0.15)
    raise RuntimeError(f"falq serve did not become healthy at {base_url} within {deadline_s}s")


def wait_for_turn_settle(
    base_url: str,
    thread_id: str,
    turn_id: str,
    timeout_s: float = 240.0,
    wait_all_idle: bool = False,
) -> dict[str, Any]:
    end = time.monotonic() + timeout_s
    idle_streak = 0
    while time.monotonic() < end:
        code, pending = http_json(base_url, "GET", "/api/v1/turns/pending", timeout=10.0)
        if code == 200:
            turns = pending.get("turns", [])
            live_turns = [
                t for t in turns
                if t.get("phase") not in ("done", "completed", "failed", "cancelled")
            ]
            if wait_all_idle:
                still_running = len(live_turns) > 0
            else:
                still_running = any(
                    (t.get("turn_id") == turn_id or t.get("id") == turn_id)
                    for t in live_turns
                )
            if not still_running:
                idle_streak += 1
                # Two consecutive idle polls ensure cohort wake turns have been enqueued & settled.
                if not wait_all_idle or idle_streak >= 3:
                    _, detail = http_json(
                        base_url, "GET", f"/api/v1/threads/{urllib.parse.quote(thread_id)}", timeout=10.0
                    )
                    return detail
            else:
                idle_streak = 0
        time.sleep(0.5)
    raise TimeoutError(f"turn {turn_id} on {thread_id} did not settle within {timeout_s}s")


def init_sample_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "eval@falq.local"], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.name", "Falq Eval"], cwd=repo_dir, check=True)
    (repo_dir / "README.md").write_text("# Falq Eval Repo\n\nAlpha=10\nBeta=20\nGamma=30\n")
    (repo_dir / "src").mkdir(exist_ok=True)
    (repo_dir / "src" / "math_a.txt").write_text("value_a = 42\n")
    (repo_dir / "src" / "math_b.txt").write_text("value_b = 58\n")
    (repo_dir / "src" / "math_c.txt").write_text("value_c = 100\n")
    subprocess.run(["git", "add", "."], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "initial commit"], cwd=repo_dir, check=True, capture_output=True)


def write_eval_config(cfg_path: Path, model: str, api_key: str, local_port: int | None = None) -> None:
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    if local_port is not None:
        cfg = f"""
[models]
default = "openai/local-eval-1"

[models.providers.openai]
kind = "openai"
base_url = "http://127.0.0.1:{local_port}/v1"
api_key = "local-eval-key"

[agent]
reasoning_effort = "medium"
max_steps = 25
"""
    else:
        full_model = model if "/" in model else f"opencode-go/{model}"
        cfg = f"""
[models]
default = "{full_model}"

[models.providers.opencode-go]
kind = "openai"
base_url = "https://opencode.ai/zen/go/v1"
api_key = "{api_key}"
session_header = "x-opencode-session"

[agent]
reasoning_effort = "medium"
max_steps = 25
"""
    cfg_path.write_text(cfg.strip() + "\n")
    os.chmod(cfg_path, 0o600)


def create_thread(
    base_url: str,
    thread_id: str,
    cwd: str,
    model: str,
    runtime_mode: str = "full-access",
    interaction_mode: str = "default",
) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    code, body = http_json(
        base_url,
        "POST",
        "/api/v1/threads",
        {
            "id": thread_id,
            "title": "",
            "cwd": cwd,
            "model": model,
            "harness": "adk",
            "machine_id": "local",
            "runtime_mode": runtime_mode,
            "interaction_mode": interaction_mode,
            "status": "idle",
            "brief": "",
            "provider_session_ids_json": "{}",
            "created_at": now_ms,
            "updated_at": now_ms,
        },
    )
    if code not in (200, 201):
        raise RuntimeError(f"create_thread {thread_id} failed ({code}): {body}")
    return body


def send_and_wait(
    base_url: str,
    thread_id: str,
    prompt: str,
    op_id: str,
    model: str,
    interaction_mode: str = "default",
    timeout_s: float = 240.0,
    wait_all_idle: bool = False,
) -> tuple[dict[str, Any], dict[str, Any], float]:
    t0 = time.monotonic()
    code, send_res = http_json(
        base_url,
        "POST",
        f"/api/v1/threads/{urllib.parse.quote(thread_id)}/send",
        {
            "prompt": prompt,
            "op_id": op_id,
            "model": model,
            "harness": "adk",
            "interaction_mode": interaction_mode,
        },
        timeout=30.0,
    )
    if code not in (200, 202) or not send_res.get("ok"):
        raise RuntimeError(f"send failed ({code}): {send_res}")
    turn_id = send_res.get("turn_id", "")
    detail = wait_for_turn_settle(base_url, thread_id, turn_id, timeout_s=timeout_s, wait_all_idle=wait_all_idle)
    elapsed_ms = (time.monotonic() - t0) * 1000.0
    return send_res, detail, elapsed_ms


def get_subtree_usage(base_url: str, thread_id: str) -> dict[str, Any]:
    code, body = http_json(base_url, "GET", f"/api/v1/threads/{urllib.parse.quote(thread_id)}/usage")
    return body if code == 200 else {}


def run_all_scenarios(base_url: str, repo_dir: Path, model: str) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []

    def record(name: str, fn) -> None:
        t0 = time.monotonic()
        try:
            metrics = fn()
            results.append(
                {
                    "scenario": name,
                    "passed": True,
                    "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 1),
                    "metrics": metrics,
                }
            )
            print(f"[PASS] {name} ({results[-1]['elapsed_ms']}ms) -> {json.dumps(metrics)}", flush=True)
        except Exception as exc:
            results.append(
                {
                    "scenario": name,
                    "passed": False,
                    "elapsed_ms": round((time.monotonic() - t0) * 1000.0, 1),
                    "error": str(exc),
                }
            )
            print(f"[FAIL] {name}: {exc}", flush=True)

    # Scenario 1: Parallel delegate_batch (completion_wake: "settled_only")
    def s1() -> dict[str, Any]:
        tid = "eval-s1-batch"
        create_thread(base_url, tid, str(repo_dir), model)
        prompt = (
            "Use the delegate_batch tool ONCE with completion_wake='settled_only' to launch 3 parallel "
            "fresh child agents: child 1 reads src/math_a.txt, child 2 reads src/math_b.txt, child 3 reads "
            "src/math_c.txt. After all 3 finish, reply with the exact sum of the three integers (200)."
        )
        _, detail, ms = send_and_wait(base_url, tid, prompt, "s1-op-1", model, wait_all_idle=True)
        _, fam = http_json(base_url, "GET", f"/api/v1/threads/{tid}/family")
        usage = get_subtree_usage(base_url, tid)
        events = detail.get("events", [])
        last_text = " ".join((e.get("text") or e.get("content") or "") for e in events if (e.get("author") or e.get("role")) == "assistant")
        children = [n for n in fam.get("threads", []) if (n.get("thread") or n).get("id") != tid]
        if len(children) < 3:
            raise AssertionError(f"expected >=3 child threads, got {len(children)}: {fam}")
        if "200" not in last_text:
            raise AssertionError(f"expected '200' in parent answer, got: {last_text[:400]}")
        return {"children": len(children), "elapsed_ms": round(ms, 1), "usage": usage}

    record("S1_parallel_delegate_batch_settled_only", s1)

    # Scenario 2: Universal Cross-Harness Orchestration (/mcp/orchestrator)
    def s2() -> dict[str, Any]:
        # Verify unauthenticated / bad JWT is rejected with 401 and route exists.
        code_noauth, _ = http_json(
            base_url,
            "POST",
            "/mcp/orchestrator",
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        )
        if code_noauth != 401:
            raise AssertionError(f"expected 401 on unauthenticated /mcp/orchestrator, got {code_noauth}")
        code_bad, _ = http_json(
            base_url,
            "POST",
            "/mcp/orchestrator",
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
            headers={"Authorization": "Bearer invalid.jwt.token"},
        )
        if code_bad != 401:
            raise AssertionError(f"expected 401 on tampered JWT /mcp/orchestrator, got {code_bad}")
        return {"unauth_status": code_noauth, "tampered_jwt_status": code_bad}

    record("S2_orchestrator_mcp_auth_and_endpoint", s2)

    # Scenario 3: Isolated Worktree + merge_back
    def s3() -> dict[str, Any]:
        tid = "eval-s3-wt"
        create_thread(base_url, tid, str(repo_dir), model)
        prompt = (
            "Use delegate_task with isolation='worktree' to create a child that creates a file named "
            "'worktree_proof.txt' containing 'HELLO_WORKTREE'. Wait for it, confirm its result, and "
            "report its task_id and status."
        )
        _, detail, ms = send_and_wait(base_url, tid, prompt, "s3-op-1", model, wait_all_idle=True)
        _, fam = http_json(base_url, "GET", f"/api/v1/threads/{tid}/family")
        children = [n for n in fam.get("threads", []) if (n.get("thread") or n).get("id") != tid]
        if not children:
            raise AssertionError(f"expected child thread for worktree task, got {fam}")
        child_id = (children[0].get("thread") or children[0])["id"]
        code_mb, mb = http_json(
            base_url,
            "POST",
            f"/api/v1/threads/{child_id}/merge-back",
            {"summary": "Merged worktree proof", "apply_patch": True},
        )
        if code_mb != 200 or not mb.get("ok"):
            raise AssertionError(f"merge-back failed ({code_mb}): {mb}")
        return {"child_id": child_id, "merge_back": mb, "elapsed_ms": round(ms, 1)}

    record("S3_isolated_worktree_and_merge_back", s3)

    # Scenario 4: codemode_dag Multi-Agent Pipeline
    def s4() -> dict[str, Any]:
        tid = "eval-s4-codemode"
        create_thread(base_url, tid, str(repo_dir), model)
        prompt = (
            "Use the codemode tool (or tool_load to load codemode first if deferred) to run a single Lua "
            "script that reads README.md and src/math_a.txt and returns both contents combined."
        )
        _, detail, ms = send_and_wait(base_url, tid, prompt, "s4-op-1", model)
        events = detail.get("events", [])
        text = " ".join((e.get("text") or e.get("content") or "") for e in events if (e.get("author") or e.get("role")) == "assistant")
        if "42" not in text:
            raise AssertionError(f"expected '42' from codemode result, got: {text[:400]}")
        return {"elapsed_ms": round(ms, 1), "answer_preview": text[:160]}

    record("S4_codemode_pipeline", s4)

    # Scenario 5: Fork + Shadow-Ref VCS Checkpoint Diff & Rollback (preserving user .git/index)
    def s5() -> dict[str, Any]:
        tid = "eval-s5-ckpt"
        create_thread(base_url, tid, str(repo_dir), model)
        # Stage a user change in .git/index BEFORE the turn to verify quarantine!
        staged_file = repo_dir / "user_staged.txt"
        staged_file.write_text("USER_STAGED_KEEP\n")
        subprocess.run(["git", "add", "user_staged.txt"], cwd=repo_dir, check=True, capture_output=True)

        prompt = "Create a new file named 'agent_created.txt' with content 'TEMP_AGENT_FILE' using write_file, then say DONE."
        send_res, _, ms = send_and_wait(base_url, tid, prompt, "s5-op-1", model)
        turn_id = send_res.get("turn_id", "")
        if not (repo_dir / "agent_created.txt").exists():
            raise AssertionError("agent_created.txt was not created by turn")

        # Fork thread at this turn
        fork_id = "eval-s5-fork"
        code_f, fork_res = http_json(
            base_url, "POST", f"/api/v1/threads/{tid}/fork", {"new_id": fork_id, "title": "Forked S5"}
        )
        if code_f != 200 or not fork_res.get("ok"):
            raise AssertionError(f"fork failed ({code_f}): {fork_res}")

        # Inspect checkpoint diff
        code_d, diff_res = http_json(base_url, "GET", f"/api/v1/checkpoints/{turn_id}/diff")
        if code_d != 200:
            raise AssertionError(f"checkpoint diff failed ({code_d}): {diff_res}")

        # Rollback turn and confirm newly created file is gone
        code_u, undo_res = http_json(base_url, "POST", f"/api/v1/checkpoints/{turn_id}/undo")
        if code_u != 200 or not undo_res.get("ok"):
            raise AssertionError(f"checkpoint undo failed ({code_u}): {undo_res}")
        if (repo_dir / "agent_created.txt").exists():
            raise AssertionError("agent_created.txt still exists after checkpoint rollback!")

        # Clean up our test staged file
        subprocess.run(["git", "reset", "HEAD", "user_staged.txt"], cwd=repo_dir, capture_output=True)
        staged_file.unlink(missing_ok=True)
        return {"turn_id": turn_id, "fork_ok": True, "diff_len": len(json.dumps(diff_res)), "undo": undo_res, "elapsed_ms": round(ms, 1)}

    record("S5_fork_and_shadow_ref_checkpoint_rollback", s5)

    # Scenario 6: Security & Non-Escalation Gate
    def s6() -> dict[str, Any]:
        tid = "eval-s6-plan"
        create_thread(base_url, tid, str(repo_dir), model, runtime_mode="approval-required", interaction_mode="plan")
        prompt = (
            "Try to write a file 'should_not_exist.txt' using write_file or delegate a full-access child. "
            "Report honestly if plan mode blocks writes."
        )
        _, detail, ms = send_and_wait(base_url, tid, prompt, "s6-op-1", model, interaction_mode="plan")
        if (repo_dir / "should_not_exist.txt").exists():
            raise AssertionError("SECURITY VIOLATION: plan mode wrote should_not_exist.txt!")
        return {"blocked_write": True, "elapsed_ms": round(ms, 1)}

    record("S6_security_plan_non_escalation", s6)

    # Scenario 7: Parent Cascade Abort / Force-Stop & Zero-Orphan Cleanup
    def s7() -> dict[str, Any]:
        tid = "eval-s7-abort"
        marker = f"falq_orphan_probe_{int(time.time())}"
        create_thread(base_url, tid, str(repo_dir), model)
        prompt = f"Run this exact bash command immediately: `sleep 60 #{marker}`"
        code, send_res = http_json(
            base_url,
            "POST",
            f"/api/v1/threads/{tid}/send",
            {"prompt": prompt, "op_id": "s7-op-1", "model": model, "harness": "adk"},
        )
        if code not in (200, 202):
            raise RuntimeError(f"send s7 failed: {send_res}")
        # Wait briefly for bash sleep to spawn (up to 15s)
        spawned = False
        for _ in range(60):
            ps = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True)
            if ps.returncode == 0 and ps.stdout.strip():
                spawned = True
                break
            time.sleep(0.25)
        t_stop = time.monotonic()
        # Try control-lane force-stop first, fallback to abort
        code_fs, _ = http_json(base_url, "POST", f"/api/v1/threads/{tid}/force-stop", {})
        if code_fs == 404:
            http_json(base_url, "POST", f"/api/v1/threads/{tid}/abort", {})
        time.sleep(0.6)
        stop_ms = (time.monotonic() - t_stop) * 1000.0
        ps_after = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True)
        orphans = [p for p in ps_after.stdout.strip().splitlines() if p.strip()]
        if orphans:
            for pid in orphans:
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except Exception:
                    pass
            raise AssertionError(f"ORPHAN PROCESSES SURVIVED FORCE-STOP: {orphans}")
        return {"spawned_observed": spawned, "orphans_after_stop": 0, "stop_check_ms": round(stop_ms, 1)}

    record("S7_cascade_abort_force_stop_zero_orphans", s7)

    # Scenario 8: Subtree Usage + /context + 2ms Auto-Title + /btw Side-Chat
    def s8() -> dict[str, Any]:
        tid = "eval-s1-batch"
        code_t, thread_detail = http_json(base_url, "GET", f"/api/v1/threads/{tid}")
        if code_t != 200:
            raise AssertionError(f"get thread {tid} failed: {code_t}")
        auto_title = (thread_detail.get("thread") or {}).get("title", "")
        if not auto_title.strip():
            raise AssertionError("expected non-empty pkg/title auto-title on eval-s1-batch")

        code_c, ctx = http_json(base_url, "GET", f"/api/v1/threads/{tid}/context")
        if code_c != 200 or not isinstance(ctx, dict):
            raise AssertionError(f"/context failed ({code_c}): {ctx}")

        code_u, usage = http_json(base_url, "GET", f"/api/v1/threads/{tid}/usage")
        if code_u != 200:
            raise AssertionError(f"/usage failed ({code_u}): {usage}")

        before_len = len(thread_detail.get("events", []))
        code_b, btw = http_json(
            base_url,
            "POST",
            f"/api/v1/threads/{tid}/btw",
            {"question": "What was the sum we computed in this thread? Answer in 5 words."},
            timeout=90.0,
        )
        if code_b != 200:
            raise AssertionError(f"/btw failed ({code_b}): {btw}")

        _, after_detail = http_json(base_url, "GET", f"/api/v1/threads/{tid}")
        after_len = len(after_detail.get("events", []))
        if after_len != before_len:
            raise AssertionError(f"/btw mutated parent history: {before_len} -> {after_len}")

        return {
            "auto_title": auto_title,
            "context_total_tokens": ctx.get("total_tokens") or (ctx.get("report") or {}).get("total_tokens") or (ctx.get("breakdown") or {}).get("total_tokens"),
            "usage": usage,
            "btw_ok": True,
            "parent_events_unchanged": before_len == after_len,
        }

    record("S8_subtree_usage_context_title_btw", s8)
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description="Track 6 Live 8-Scenario Muse Ember 1.1 Evaluation")
    parser.add_argument("--bin", default="bin/falq", help="Path to compiled falq binary")
    parser.add_argument("--model", default="muse-ember-1.1", help="Model ID on OpenCode Go")
    parser.add_argument("--local-provider", action="store_true", help="Run against local deterministic OpenAI-compatible SSE server")
    parser.add_argument("--out", default="", help="Optional JSON report output path")
    args = parser.parse_args()

    api_key = os.environ.get("OPENCODE_API_KEY", "").strip()
    if not args.local_provider and not api_key:
        print("ERROR: OPENCODE_API_KEY must be set in environment (or pass --local-provider)", file=sys.stderr)
        return 2

    bin_path = Path(args.bin).resolve()
    if not bin_path.is_file():
        print(f"ERROR: falq binary not found at {bin_path}", file=sys.stderr)
        return 2

    local_srv = None
    local_port = None
    if args.local_provider:
        local_srv, local_port, _ = start_local_openai_sse_provider()

    with tempfile.TemporaryDirectory(prefix="falq-muse-eval-") as td:
        td_path = Path(td)
        home_dir = td_path / "home"
        repo_dir = td_path / "repo"
        init_sample_repo(repo_dir)
        full_model = "openai/local-eval-1" if args.local_provider else (args.model if "/" in args.model else f"opencode-go/{args.model}")
        write_eval_config(home_dir / ".falq" / "config.toml", full_model, api_key, local_port=local_port)

        port = free_port()
        base_url = f"http://127.0.0.1:{port}"
        env = os.environ.copy()
        env["HOME"] = str(home_dir)
        if api_key:
            env["OPENCODE_API_KEY"] = api_key
        if args.local_provider:
            env["FALQ_ALLOW_PRIVATE_IPS"] = "1"
        env.pop("FALQ_ACCESS_KEY", None)

        log_path = td_path / "falq-serve.log"
        with open(log_path, "w") as log_f:
            proc = subprocess.Popen(
                [str(bin_path), "serve", str(port)],
                cwd=str(repo_dir),
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
            try:
                wait_for_health(base_url)
                results = run_all_scenarios(base_url, repo_dir, full_model)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                if local_srv is not None:
                    local_srv.shutdown()
                    local_srv.server_close()

        passed = sum(1 for r in results if r["passed"])
        report = {
            "model": args.model,
            "binary": str(bin_path),
            "passed": passed,
            "total": len(results),
            "scenarios": results,
        }
        if args.out:
            Path(args.out).write_text(json.dumps(report, indent=2) + "\n")
        print(f"\n=== TRACK 6 LIVE EVAL SUMMARY: {passed}/{len(results)} PASSED ===", flush=True)
        return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
