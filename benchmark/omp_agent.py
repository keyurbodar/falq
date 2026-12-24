"""Harbor 0.31+ BaseInstalledAgent adapter for Oh My Pi (`can1357/oh-my-pi`, `omp`).

Usage with Harbor CLI (from repository root with PYTHONPATH=.):
    PYTHONPATH=. harbor run \\
      --env docker \\
      --dataset terminal-bench@2.0 \\
      --agent benchmark.omp_agent:OmpAgent \\
      --model anthropic/deepseek-v4-pro \\
      --base-url https://opencode.ai/inference/go/anthropic \\
      --api-key-name OPENCODE_API_KEY \\
      --api-format anthropic_messages \\
      --effort medium
"""

from __future__ import annotations

import json
import os
import shlex
import time
from pathlib import Path
from typing import Any, Literal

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

CUSTOM_PROVIDER_ID = "harbor-custom"


class OmpOptions(InstalledAgentOptions):
    reasoning_effort: Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"] | None = Field(
        default="medium",
        validation_alias=AliasChoices("reasoning_effort", "effort", "thinking"),
        description="Thinking/reasoning effort level forwarded to `omp --thinking`.",
    )
    omp_version: str | None = Field(
        default=None,
        description="Optional pinned oh-my-pi release tag (e.g. v1.2.3) for omp.sh installer.",
    )


def _split_model(model_name: str) -> tuple[str, str]:
    if "/" in model_name:
        provider, bare = model_name.split("/", 1)
        return provider.strip().lower(), bare.strip()
    return "anthropic", model_name.strip()


def _omp_api_kind(api_format: str | None, provider: str) -> str:
    fmt = (api_format or "").strip().lower()
    if fmt == "anthropic_messages":
        return "anthropic-messages"
    if fmt == "openai_chat_completions":
        return "openai-completions"
    if fmt == "openai_responses":
        return "openai-responses"
    if fmt == "google_generate_content":
        return "google-generative-ai"
    if provider == "anthropic":
        return "anthropic-messages"
    if provider in ("gemini", "google"):
        return "google-generative-ai"
    return "openai-completions"


def parse_omp_json_usage(raw_stdout: str) -> dict[str, Any]:
    """Sum token usage & cost across `omp --print --mode json` JSONL stream events."""
    total_in = 0
    total_out = 0
    total_cache = 0
    total_cost = 0.0
    turns = 0
    last_error = ""

    for line in raw_stdout.splitlines():
        s = line.strip()
        if not s.startswith("{"):
            continue
        try:
            ev = json.loads(s)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue

        ev_type = str(ev.get("type") or "")
        if ev_type == "error":
            last_error = str(ev.get("message") or ev.get("error") or "")

        # Pi / OMP emit assistant usage on both message_end and turn_end; count message_end once.
        msg = ev.get("message") if isinstance(ev.get("message"), dict) else None
        usage = None
        if ev_type == "message_end" and msg and msg.get("role") == "assistant":
            usage = msg.get("usage")
            turns += 1
        elif ev_type == "agent_end" and isinstance(ev.get("usage"), dict) and turns == 0:
            usage = ev.get("usage")

        if isinstance(usage, dict):
            raw_in = int(usage.get("input") or usage.get("input_tokens") or 0)
            raw_out = int(usage.get("output") or usage.get("output_tokens") or 0)
            raw_cache_read = int(
                usage.get("cacheRead")
                or usage.get("cache_read_tokens")
                or usage.get("cache_read_input_tokens")
                or 0
            )
            raw_cache_write = int(
                usage.get("cacheWrite")
                or usage.get("cache_write_tokens")
                or usage.get("cache_creation_input_tokens")
                or 0
            )
            # Match Harbor's universal convention (opencode.py, pi.py, falq_agent.py):
            # n_input_tokens = total prompt tokens (uncached + cache_read + cache_write).
            total_in += raw_in + raw_cache_read + raw_cache_write
            total_out += raw_out
            total_cache += raw_cache_read
            cost = usage.get("cost")
            if isinstance(cost, dict):
                total_cost += float(cost.get("total") or 0.0)
            elif isinstance(cost, (int, float)):
                total_cost += float(cost)

    return {
        "input_tokens": total_in,
        "output_tokens": total_out,
        "cache_tokens": total_cache,
        "cost_usd": total_cost,
        "turns": turns,
        "error": last_error,
    }


class OmpAgent(BaseInstalledAgent):
    """Runs Oh My Pi (`omp` from can1357/oh-my-pi) inside a Harbor Docker container."""

    capabilities = AgentCapabilities(
        base_url=True,
        reasoning_effort=True,
    )
    MODEL_CONNECTION = ModelConnectionSpec(
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
            base_url_candidate_names=["OMP_BASE_URL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"],
        ),
        api_key_destination_names={"default": "OMP_API_KEY"},
        base_url_destination_names={"default": "OMP_BASE_URL"},
        supported_api_formats=[
            ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            ModelApiFormat.OPENAI_RESPONSES,
            ModelApiFormat.ANTHROPIC_MESSAGES,
            ModelApiFormat.GOOGLE_GENERATE_CONTENT,
        ],
    )
    options_model = OmpOptions
    options: OmpOptions

    def __init__(self, logs_dir: Path, model_name: str | None = None, **kwargs: Any) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self._setup_ms: float = 0.0

    @staticmethod
    def name() -> str:
        return "omp"

    def version(self) -> str | None:
        return self.options.omp_version or "latest"

    async def install(self, environment: BaseEnvironment) -> None:
        t0 = time.monotonic()
        # Ensure curl + ca-certificates (and libstdc++/libgcc on Alpine) are present, then install prebuilt omp binary.
        ref_args = (
            f" -s -- --binary --ref {shlex.quote(self.options.omp_version)}"
            if self.options.omp_version
            else ""
        )
        install_cmd = (
            "if command -v apk >/dev/null 2>&1; then "
            "  apk add --no-cache curl ca-certificates libstdc++ libgcc >/dev/null 2>&1 || true; "
            "elif command -v apt-get >/dev/null 2>&1; then "
            "  if ! command -v curl >/dev/null 2>&1; then "
            "    apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null; "
            "  fi; "
            "fi && "
            f"PI_INSTALL_DIR=/usr/local/bin curl -fsSL https://omp.sh/install | sh{ref_args} && "
            "if [ ! -x /usr/local/bin/omp ] && [ -x \"$HOME/.local/bin/omp\" ]; then "
            "  cp \"$HOME/.local/bin/omp\" /usr/local/bin/omp; "
            "fi && "
            "chmod 0755 /usr/local/bin/omp && "
            "mkdir -p /tmp/omp-eval/home/.omp/agent && chmod -R 0777 /tmp/omp-eval"
        )
        await self.exec_as_root(environment, install_cmd)
        self._setup_ms = (time.monotonic() - t0) * 1000.0

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        model = self.model_name or "anthropic/claude-haiku-5-5"
        provider, bare_model = _split_model(model)
        effort = (self.options.reasoning_effort or "medium").strip().lower()

        access = getattr(self, "model_connection", None)
        access_env = dict(getattr(access, "env", None) or {})
        base_url = (
            getattr(access, "execution_base_url", None)
            or getattr(self, "_base_url", None)
            or access_env.get("OMP_BASE_URL")
            or os.environ.get("OMP_BASE_URL")
            or ""
        )
        api_key_name = (
            "OMP_API_KEY"
            if access_env.get("OMP_API_KEY")
            else (
                getattr(self, "_model_api_key_name", None)
                or (
                    "OPENCODE_API_KEY"
                    if "opencode.ai" in base_url
                    else ("ANTHROPIC_API_KEY" if provider == "anthropic" else "OPENAI_API_KEY")
                )
            )
        )
        api_fmt = getattr(access, "model_api_format", None) or getattr(self, "_model_api_format", None)
        api_fmt_str = getattr(api_fmt, "value", api_fmt) if api_fmt is not None else None

        env: dict[str, str] = {
            **access_env,
            "HOME": "/tmp/omp-eval/home",
            "OMP_CONFIG_DIR": "/tmp/omp-eval/home/.omp",
        }
        for key in (
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "OPENROUTER_API_KEY",
            "OPENCODE_API_KEY",
            "GEMINI_API_KEY",
            api_key_name,
        ):
            val = os.environ.get(key)
            if val:
                env[key] = val

        provider_arg = provider
        if base_url:
            model_entry: dict[str, Any] = {
                "id": bare_model,
                "reasoning": effort != "off",
            }
            prov_obj: dict[str, Any] = {
                "baseUrl": base_url.rstrip("/"),
                "apiKey": api_key_name,
                "api": _omp_api_kind(api_fmt_str, provider),
                "models": [model_entry],
            }
            if "opencode.ai" in base_url:
                prov_obj["headers"] = {"x-opencode-session": f"harbor-omp-{int(time.time())}-{os.getpid()}"}
            models_doc = {"providers": {CUSTOM_PROVIDER_ID: prov_obj}}
            local_models = self.logs_dir / "omp-models.json"
            local_models.write_text(json.dumps(models_doc, indent=2), encoding="utf-8")
            await environment.upload_file(
                str(local_models), "/tmp/omp-eval/home/.omp/agent/models.json"
            )
            provider_arg = CUSTOM_PROVIDER_ID

        cmd_parts = [
            "omp",
            "--print",
            "--mode",
            "json",
            "--no-session",
            "--yolo",
            "--no-extensions",
            "--no-skills",
            "--no-rules",
            "--provider",
            shlex.quote(provider_arg),
            "--model",
            shlex.quote(bare_model),
        ]
        if effort and effort != "off":
            cmd_parts.extend(["--thinking", shlex.quote(effort)])
        cmd_parts.extend(["--", shlex.quote(instruction)])
        cmd = "mkdir -p /tmp/omp-eval/home/.omp/agent && " + " ".join(cmd_parts)

        t0 = time.monotonic()
        result = await self.exec_as_agent(environment, cmd, env=env)
        wall_ms = (time.monotonic() - t0) * 1000.0

        stdout = getattr(result, "stdout", "") or ""
        stderr = getattr(result, "stderr", "") or ""
        return_code = getattr(result, "return_code", None)
        (self.logs_dir / "omp-stdout.txt").write_text(stdout, encoding="utf-8")
        if stderr:
            (self.logs_dir / "omp-stderr.txt").write_text(stderr, encoding="utf-8")

        parsed = parse_omp_json_usage(stdout)
        if parsed["input_tokens"] or parsed["output_tokens"] or parsed["cache_tokens"]:
            context.n_input_tokens = parsed["input_tokens"]
            context.n_output_tokens = parsed["output_tokens"]
            context.n_cache_tokens = parsed["cache_tokens"]
            context.cost_usd = parsed["cost_usd"]

        context.metadata = {
            "omp_turns": parsed["turns"],
            "omp_error": parsed["error"],
            "omp_reasoning_effort": effort,
            "omp_setup_ms": round(self._setup_ms, 2),
            "omp_wall_ms": round(wall_ms, 2),
            "omp_return_code": return_code,
        }
