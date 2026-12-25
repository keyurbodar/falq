"""Harbor 0.31+ BaseInstalledAgent adapter for Falq's native pure-Blood harness (`bin/falq`).

Usage with Harbor CLI (from repository root with PYTHONPATH=.):
    PYTHONPATH=. harbor run \\
      --env docker \\
      --dataset terminal-bench@2.0 \\
      --agent benchmark.falq_agent:FalqAgent \\
      --model anthropic/claude-opus-5-6 \\
      --effort medium
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import time
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, Field

from harbor.agents.agent_auth_resolution import (
    ModelConnectionSpec,
    ProviderAccess,
)
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import (
    BaseInstalledAgent,
    InstalledAgentOptions,
)
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat

VALID_REASONING_LEVELS = frozenset({"minimal", "low", "medium", "high", "xhigh", "max"})

# Official OpenCode Go model pricing ($ per 1M tokens, from models.dev)
KNOWN_MODEL_PRICING: dict[str, dict[str, str]] = {
    "deepseek-v4.1-flash": {"input": "0.15", "cache_read": "0.003", "output": "0.60"},
    "muse-ember-1.1": {"input": "0.07", "cache_read": "0.002", "output": "0.35"},
}


class FalqOptions(InstalledAgentOptions):
    reasoning_effort: Literal["minimal", "low", "medium", "high", "xhigh", "max"] | None = Field(
        default="medium",
        validation_alias=AliasChoices("reasoning_effort", "effort", "thinking"),
        description="Reasoning effort forwarded to Falq's native LLM providers.",
    )
    max_tool_steps: Annotated[int, Field(ge=16, le=512)] = Field(
        default=128,
        description="Maximum tool loop steps per turn inside the sandbox.",
    )
    falq_binary: str | None = Field(
        default=None,
        description="Path to compiled Linux bin/falq binary on the host.",
    )


def _infer_provider(model_name: str) -> tuple[str, str]:
    """Split '<provider>/<model>' into (provider_name, bare_model)."""
    if "/" in model_name:
        provider, bare = model_name.split("/", 1)
        return provider.strip().lower(), bare.strip()
    lower = model_name.lower()
    if lower.startswith("claude"):
        return "anthropic", model_name
    if lower.startswith("gemini"):
        return "gemini", model_name
    return "openai", model_name


def _default_base_url(provider: str) -> str:
    return {
        "anthropic": "https://api.anthropic.com/v1",
        "openai": "https://api.openai.com/v1",
        "openrouter": "https://openrouter.ai/api/v1",
        "opencode-go": "https://opencode.ai/inference/go/openai/v1",
        "opencode": "https://opencode.ai/inference/go/openai/v1",
        "opencode-zen": "https://opencode.ai/zen/v1",
        "gemini": "https://generativelanguage.googleapis.com/v1beta",
    }.get(provider, "https://api.openai.com/v1")


def _api_key_env_name(provider: str) -> str:
    if os.environ.get("FALQ_API_KEY"):
        return "FALQ_API_KEY"
    return {
        "anthropic": "ANTHROPIC_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "opencode-go": "OPENCODE_API_KEY",
        "opencode": "OPENCODE_API_KEY",
        "opencode-zen": "OPENCODE_API_KEY",
        "gemini": "GEMINI_API_KEY",
    }.get(provider, "OPENAI_API_KEY")


def _render_falq_config(
    model_name: str,
    reasoning_effort: str,
    api_key_placeholder: str = "__FALQ_API_KEY__",
    provider_override: str = "",
    wire_kind_override: str = "",
    base_url_override: str = "",
    max_tool_steps: int = 128,
) -> str:
    """Render valid Falq config.toml matching pkg/store/config.blood."""
    provider, bare_model = _infer_provider(model_name)
    prov_name = (provider_override or provider).strip().lower()
    base_url = base_url_override or _default_base_url(prov_name)
    wire_kind = wire_kind_override or (
        "anthropic" if prov_name == "anthropic" else ("gemini" if prov_name == "gemini" else "")
    )

    lines = [
        "[agent]",
        'approval_mode = "never"',
        f'reasoning_effort = "{reasoning_effort}"',
        f"max_tool_steps = {max_tool_steps}",
        "",
        "[models]",
        f'default = "{prov_name}/{bare_model}"',
        "",
        f"[models.providers.{prov_name}]",
    ]
    if wire_kind:
        lines.append(f'kind = "{wire_kind}"')
    if prov_name.startswith("opencode") or "opencode.ai" in base_url:
        lines.append('session_header = "x-opencode-session"')
    lines.extend(
        [
            f'base_url = "{base_url}"',
            f'api_key = "{api_key_placeholder}"',
            "",
        ]
    )
    price = KNOWN_MODEL_PRICING.get(bare_model)
    if price:
        lines.extend(
            [
                f'[pricing."{bare_model}"]',
                f'input = "{price["input"]}"',
                f'cache_read = "{price["cache_read"]}"',
                f'output = "{price["output"]}"',
                "",
            ]
        )
    return "\n".join(lines)


# Where the event stream of `falq ask` is kept inside the sandbox while the turn runs.
TRACE_PATH = "/tmp/falq-eval/trace.jsonl"
# Where the exit status of `falq ask` is kept until its output has passed through tee.
RC_PATH = "/tmp/falq-eval/rc"
# How long a run that failed or timed out may take to fetch its trace.
TRACE_FETCH_TIMEOUT_SEC = 20.0


def _json_objects(raw: str) -> list[dict[str, Any]]:
    """The JSON objects in `raw`, one per line. Other lines, and one cut off mid-write, are skipped."""
    out: list[dict[str, Any]] = []
    # Not splitlines(): it also splits at characters such as U+2028, which JSON strings may hold as they are.
    for line in raw.split("\n"):
        stripped = line.strip()
        if not stripped.startswith("{"):
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            out.append(obj)
    return out


def parse_falq_ask_output(raw_stdout: str) -> dict[str, Any]:
    """Sum up the output of `falq ask --stream-json`, whether or not the turn got to its end.

    The result has the fields of the final `turn_end` event, plus `steps` (model steps finished) and `tool_counts`
    (calls started, by tool). A turn that was cut short has the phase "interrupted" and the usage of its last finished
    step. The single object that `falq ask --json` prints is understood too. Empty when there is neither.
    """
    reply: dict[str, Any] = {}
    seen_events = False
    steps = 0
    tool_counts: dict[str, int] = {}
    cumulative: dict[str, Any] = {}
    for obj in _json_objects(raw_stdout):
        kind = obj.get("type")
        if kind is None:
            if "phase" in obj and "usage" in obj:
                reply = obj
            continue
        seen_events = True
        if kind == "turn_start":
            reply = {**reply, "harness": obj.get("harness", ""), "model": obj.get("model", "")}
        elif kind == "tool_start":
            name = str(obj.get("name", ""))
            tool_counts[name] = tool_counts.get(name, 0) + 1
        elif kind == "step_end":
            steps = max(steps, int(obj.get("step") or 0))
            if isinstance(obj.get("cumulative"), dict):
                cumulative = obj["cumulative"]
        elif kind == "turn_end":
            reply = {k: v for k, v in obj.items() if k != "type"}
    if not reply and not seen_events:
        return {}
    if not isinstance(reply.get("usage"), dict):
        reply = {**reply, "usage": cumulative}
    if seen_events:
        reply = {"phase": "interrupted", **reply, "steps": steps, "tool_counts": tool_counts}
    return reply


def _cost_usd(usage: dict[str, Any]) -> float:
    try:
        return float(usage.get("cost_usd") or 0.0)
    except (TypeError, ValueError):
        return 0.0


class FalqAgent(BaseInstalledAgent):
    """Runs Falq's pure-Blood native agent (`falq ask --harness adk --stream-json`) inside a Harbor container."""

    capabilities = AgentCapabilities(
        base_url=True,
        reasoning_effort=True,
    )
    MODEL_CONNECTION = ModelConnectionSpec(
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "FALQ_API_KEY"],
            base_url_candidate_names=["FALQ_BASE_URL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"],
        ),
        api_key_destination_names={"default": "FALQ_API_KEY"},
        base_url_destination_names={"default": "FALQ_BASE_URL"},
        supported_api_formats=[
            ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            ModelApiFormat.OPENAI_RESPONSES,
            ModelApiFormat.ANTHROPIC_MESSAGES,
            ModelApiFormat.GOOGLE_GENERATE_CONTENT,
        ],
    )
    options_model = FalqOptions
    options: FalqOptions

    def __init__(self, logs_dir: Path, model_name: str | None = None, **kwargs: Any) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        repo_root = Path(__file__).resolve().parent.parent
        self._falq_binary = Path(
            self.options.falq_binary
            or os.environ.get("FALQ_BINARY", str(repo_root / "bin" / "falq"))
        )
        self._setup_ms: float = 0.0

    @staticmethod
    def name() -> str:
        return "falq"

    def version(self) -> str | None:
        return os.environ.get("FALQ_VERSION", "v2-blood-0.0.22")

    async def install(self, environment: BaseEnvironment) -> None:
        if not self._falq_binary.is_file():
            raise FileNotFoundError(
                f"Missing compiled Falq binary at {self._falq_binary}. "
                "Build it with: blood build falq.main --release --opt z --lto full -o bin/falq"
            )
        t0 = time.monotonic()
        await self.exec_as_root(
            environment,
            "mkdir -p /opt/falq-rt /tmp/falq-eval/home && chmod -R 0777 /tmp/falq-eval",
        )
        await environment.upload_file(str(self._falq_binary), "/opt/falq-rt/falq")

        # Bundle host glibc loader + libc/libm privately under /opt/falq-rt so bin/falq runs
        # on older Debian/Ubuntu and musl/Alpine containers without setting LD_LIBRARY_PATH
        # (so bash subprocesses spawned by falq keep using the container's native libc).
        rt_libs = [
            ("/lib64/ld-linux-x86-64.so.2", "/opt/falq-rt/ld-linux-x86-64.so.2"),
            ("/lib/x86_64-linux-gnu/libc.so.6", "/opt/falq-rt/libc.so.6"),
            ("/lib/x86_64-linux-gnu/libm.so.6", "/opt/falq-rt/libm.so.6"),
        ]
        bundled = True
        for host_path, dest_path in rt_libs:
            p = Path(host_path)
            if p.exists():
                await environment.upload_file(str(p.resolve()), dest_path)
            else:
                bundled = False
                break

        if bundled:
            wrapper = (
                "#!/bin/sh\n"
                'exec /opt/falq-rt/ld-linux-x86-64.so.2 --library-path /opt/falq-rt /opt/falq-rt/falq "$@"\n'
            )
            install_cmd = (
                "chmod 0755 /opt/falq-rt/falq /opt/falq-rt/ld-linux-x86-64.so.2 && "
                f"printf %s {shlex.quote(wrapper)} > /usr/local/bin/falq && "
                "chmod 0755 /usr/local/bin/falq"
            )
        else:
            install_cmd = "chmod 0755 /opt/falq-rt/falq && ln -sf /opt/falq-rt/falq /usr/local/bin/falq"

        # Bundle host CA certificates so minimal containers without ca-certificates
        # (e.g. adaptive-rejection-sampler) complete TLS handshakes immediately.
        host_ca = Path("/etc/ssl/certs/ca-certificates.crt")
        if host_ca.is_file():
            await environment.upload_file(str(host_ca), "/opt/falq-rt/ca-certificates.crt")
            install_cmd += (
                " && if [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then "
                "mkdir -p /etc/ssl/certs && cp /opt/falq-rt/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt; "
                "fi"
            )

        await self.exec_as_root(environment, install_cmd)
        self._setup_ms = (time.monotonic() - t0) * 1000.0

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        model = self.model_name or "anthropic/claude-opus-5-6"
        effort = (self.options.reasoning_effort or "medium").strip().lower()
        provider, bare = _infer_provider(model)
        prov_name = (os.environ.get("FALQ_PROVIDER", "") or provider).strip().lower()

        access = getattr(self, "model_connection", None)
        access_env = dict(getattr(access, "env", None) or {})
        harbor_base_url = (
            getattr(access, "execution_base_url", None)
            or getattr(self, "_base_url", None)
            or access_env.get("FALQ_BASE_URL")
            or os.environ.get("FALQ_BASE_URL", "")
        )
        harbor_fmt = (
            getattr(access, "model_api_format", None)
            or getattr(self, "_model_api_format", None)
        )
        harbor_fmt_str = getattr(harbor_fmt, "value", harbor_fmt) if harbor_fmt is not None else ""
        wire_kind = os.environ.get("FALQ_PROVIDER_KIND", "")
        if not wire_kind:
            if harbor_fmt_str == "anthropic_messages":
                wire_kind = "anthropic"
            elif harbor_fmt_str == "openai_responses":
                wire_kind = "openai-responses"
            elif harbor_fmt_str == "openai_chat_completions":
                wire_kind = "openai"
            elif harbor_fmt_str == "google_generate_content":
                wire_kind = "gemini"

        # Claude Code / Harbor pass Anthropic base URLs without trailing /v1 (e.g. .../anthropic),
        # whereas Falq appends /messages directly to base_url (expecting .../v1).
        resolved_base_url = harbor_base_url.rstrip("/")
        if resolved_base_url and (wire_kind == "anthropic" or prov_name == "anthropic"):
            if not resolved_base_url.endswith("/v1"):
                resolved_base_url = f"{resolved_base_url}/v1"
        elif not resolved_base_url and prov_name == "opencode-go":
            # Use each OpenCode Go model's native recommended wire format when no explicit base_url was forced.
            if not wire_kind and bare.startswith("muse-"):
                wire_kind = "openai-responses"
            elif not wire_kind and bare.startswith("claude-"):
                wire_kind = "anthropic"
                resolved_base_url = "https://opencode.ai/inference/go/anthropic/v1"

        model_arg = f"{prov_name}/{bare}"
        key_env = (
            "FALQ_API_KEY"
            if access_env.get("FALQ_API_KEY")
            else (getattr(self, "_model_api_key_name", None) or _api_key_env_name(prov_name))
        )

        cfg_template = _render_falq_config(
            model_name=model,
            reasoning_effort=effort,
            provider_override=prov_name,
            wire_kind_override=wire_kind,
            base_url_override=resolved_base_url,
            max_tool_steps=self.options.max_tool_steps,
        )
        local_tpl = self.logs_dir / "falq-config-template.toml"
        local_tpl.write_text(cfg_template, encoding="utf-8")
        await environment.upload_file(str(local_tpl), "/tmp/falq-eval/config.template.toml")

        env: dict[str, str] = {
            **access_env,
            "FALQ_CONFIG": "/tmp/falq-eval/config.toml",
            "FALQ_DB": "/tmp/falq-eval/falq.db",
            "HOME": "/tmp/falq-eval/home",
            "FALQ_TRUST_WORKSPACE_PLUGINS": "0",
            "FALQ_TRUST_WORKSPACE_MCP": "0",
            "FALQ_KEY_ENV": key_env,
        }
        for key in (
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "OPENROUTER_API_KEY",
            "OPENCODE_API_KEY",
            "GEMINI_API_KEY",
            "FALQ_API_KEY",
            "FALQ_BASE_URL",
            key_env,
        ):
            val = os.environ.get(key)
            if val:
                env[key] = val

        quoted_model = shlex.quote(model_arg)
        quoted_prompt = shlex.quote(instruction)
        # POSIX-only materializer (works even in Alpine without python3) with mode 0600.
        materialize = (
            'umask 077 && '
            'eval "KEY_VAL=\\${$FALQ_KEY_ENV:-}" && '
            'awk -v k="$KEY_VAL" \'{ gsub(/__FALQ_API_KEY__/, k); print }\' '
            '/tmp/falq-eval/config.template.toml > /tmp/falq-eval/config.toml'
        )
        # tee keeps what the turn has done so far for a run that is killed at its time limit. A pipeline ends with the
        # status of tee, and POSIX sh has no pipefail, so the status of falq takes the way through a file.
        cmd = (
            f"mkdir -p /tmp/falq-eval/home && rm -f {RC_PATH} && {materialize} && "
            f"(falq ask --harness adk --model {quoted_model} --stream-json -- {quoted_prompt}; "
            f"printf '%s\\n' \"$?\" > {RC_PATH}) | tee {TRACE_PATH}; "
            f'exit "$(cat {RC_PATH} || echo 1)"'
        )

        t0 = time.monotonic()
        stdout: str | None = None
        return_code: int | None = None
        try:
            result = await self.exec_as_agent(environment, cmd, env=env)
            stdout = getattr(result, "stdout", "") or ""
            return_code = getattr(result, "return_code", None)
            stderr = getattr(result, "stderr", "") or ""
            (self.logs_dir / "falq-stdout.txt").write_text(stdout, encoding="utf-8")
            if stderr:
                (self.logs_dir / "falq-stderr.txt").write_text(stderr, encoding="utf-8")
        finally:
            # Also reached when the turn failed, or when Harbor cancels the run at its time limit.
            wall_ms = (time.monotonic() - t0) * 1000.0
            trace = stdout if stdout is not None else await self._fetch_trace(environment)
            self._record_outcome(context, trace, effort=effort, wall_ms=wall_ms, return_code=return_code)

    async def _fetch_trace(self, environment: BaseEnvironment) -> str:
        """The events of a turn whose output never arrived, or "" when they cannot be had."""
        local = self.logs_dir / "falq-trace.jsonl"
        try:
            await asyncio.wait_for(environment.download_file(TRACE_PATH, local), TRACE_FETCH_TIMEOUT_SEC)
            return local.read_text(encoding="utf-8", errors="replace")
        except Exception as e:  # The error that ended the run matters more than this one.
            self.logger.warning("cannot fetch the Falq trace: %s", e)
            return ""

    def _record_outcome(
        self,
        context: AgentContext,
        trace: str,
        *,
        effort: str,
        wall_ms: float,
        return_code: int | None,
    ) -> None:
        reply = parse_falq_ask_output(trace)
        usage = reply.get("usage") or {}
        if usage:
            context.n_input_tokens = int(usage.get("input_tokens") or 0)
            context.n_output_tokens = int(usage.get("output_tokens") or 0)
            context.n_cache_tokens = int(usage.get("cache_read_tokens") or 0)
            context.cost_usd = _cost_usd(usage)

        context.metadata = {
            "falq_phase": reply.get("phase", ""),
            "falq_error": reply.get("error", ""),
            "falq_harness": reply.get("harness", "adk"),
            "falq_steps": reply.get("steps", 0),
            "falq_tool_counts": reply.get("tool_counts", {}),
            "falq_reasoning_effort": effort,
            "falq_max_tool_steps": self.options.max_tool_steps,
            "falq_setup_ms": round(self._setup_ms, 2),
            "falq_wall_ms": round(wall_ms, 2),
            "falq_return_code": return_code,
        }
