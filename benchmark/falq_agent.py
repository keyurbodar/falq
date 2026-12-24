"""Harbor BaseInstalledAgent adapter for Falq's native pure-Blood harness (`bin/falq`).

Usage with Harbor CLI (from repository root with PYTHONPATH=.):
    PYTHONPATH=. harbor run \\
      --env docker \\
      --dataset terminal-bench@2.0 \\
      --agent-import-path benchmark.falq_agent:FalqAgent \\
      --model anthropic/claude-opus-5-6 \\
      --agent-kwarg reasoning_effort=medium
"""

from __future__ import annotations

import json
import os
import shlex
import time
from pathlib import Path
from typing import Any

try:
    from harbor.agents.installed.base import BaseInstalledAgent, ExecInput
    from harbor.environments.base import BaseEnvironment
    from harbor.models.agent.context import AgentContext
except ImportError:  # Allows syntax checks and unit tests without Harbor installed.
    class BaseInstalledAgent:  # type: ignore[no-redef]
        def __init__(self, logs_dir: Path, model_name: str | None = None, **kwargs: Any) -> None:
            self.logs_dir = logs_dir
            self.model_name = model_name

    class ExecInput:  # type: ignore[no-redef]
        def __init__(self, command: str, env: dict[str, str] | None = None) -> None:
            self.command = command
            self.env = env or {}

    BaseEnvironment = Any  # type: ignore[misc, assignment]
    AgentContext = Any  # type: ignore[misc, assignment]


VALID_REASONING_LEVELS = frozenset({"low", "medium", "high", "xhigh", "max"})


def _infer_provider(model_name: str) -> tuple[str, str]:
    """Split '<provider>/<model>' into (provider_kind, bare_model)."""
    if "/" in model_name:
        provider, bare = model_name.split("/", 1)
        return provider.strip().lower(), bare.strip()
    lower = model_name.lower()
    if lower.startswith("claude"):
        return "anthropic", model_name
    if lower.startswith("gemini"):
        return "gemini", model_name
    return "openai", model_name


def _render_falq_config(
    model_name: str,
    reasoning_effort: str,
    provider_kind_override: str = "",
    base_url_override: str = "",
) -> str:
    provider, bare_model = _infer_provider(model_name)
    kind = provider_kind_override or provider
    if base_url_override:
        base_url = base_url_override
    elif kind == "anthropic":
        base_url = "https://api.anthropic.com"
    elif kind == "openrouter":
        base_url = "https://openrouter.ai/api/v1"
    elif kind == "gemini":
        base_url = "https://generativelanguage.googleapis.com/v1beta"
    else:
        base_url = "https://api.openai.com/v1"

    api_key_env = {
        "anthropic": "ANTHROPIC_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "gemini": "GEMINI_API_KEY",
    }.get(kind, "OPENAI_API_KEY")
    if os.environ.get("FALQ_API_KEY"):
        api_key_env = "FALQ_API_KEY"

    lines = [
        "[llm]",
        f'default_model = "{kind}/{bare_model}"',
        f'reasoning_effort = "{reasoning_effort}"',
        "",
        "[[providers]]",
        f'name = "{kind}"',
        f'kind = "{kind}"',
        f'base_url = "{base_url}"',
        f'api_key_env = "{api_key_env}"',
        f'default_model = "{bare_model}"',
        f'reasoning_effort = "{reasoning_effort}"',
        "",
    ]
    return "\n".join(lines)


def parse_falq_ask_output(raw_stdout: str) -> dict[str, Any]:
    """Extract the final JSON AskReply emitted by `falq ask --json`."""
    for line in reversed(raw_stdout.splitlines()):
        stripped = line.strip()
        if not stripped.startswith("{"):
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and "phase" in obj and "usage" in obj:
            return obj
    return {}


class FalqAgent(BaseInstalledAgent):
    """Runs Falq's pure-Blood native agent (`falq ask --harness adk --json`) inside a Harbor container."""

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        reasoning_effort: str = "medium",
        falq_binary: str | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        effort = (reasoning_effort or "medium").strip().lower()
        if effort not in VALID_REASONING_LEVELS:
            raise ValueError(
                f"Invalid reasoning_effort={effort!r}; expected one of {sorted(VALID_REASONING_LEVELS)}"
            )
        self.reasoning_effort = effort
        repo_root = Path(__file__).resolve().parent.parent
        self.falq_binary = Path(
            falq_binary or os.environ.get("FALQ_BINARY", str(repo_root / "bin" / "falq"))
        )
        self._setup_ms: float = 0.0
        self._run_ms: float = 0.0

    @staticmethod
    def name() -> str:
        return "falq"

    def version(self) -> str | None:
        return os.environ.get("FALQ_VERSION", "v2-blood-0.0.22")

    @property
    def _install_agent_template_path(self) -> Path:
        # Unused because we override setup() to upload our single native binary directly.
        return Path(__file__).resolve()

    async def setup(self, environment: BaseEnvironment) -> None:
        if not self.falq_binary.is_file():
            raise FileNotFoundError(
                f"Missing compiled Falq binary at {self.falq_binary}. "
                "Build it with: blood build falq.main --release --opt z --lto full -o bin/falq"
            )
        t0 = time.monotonic()
        await environment.upload_file(str(self.falq_binary), "/usr/local/bin/falq")
        await environment.exec("chmod +x /usr/local/bin/falq && mkdir -p /tmp/falq-eval")

        model = self.model_name or "anthropic/claude-opus-5-6"
        cfg_text = _render_falq_config(
            model_name=model,
            reasoning_effort=self.reasoning_effort,
            provider_kind_override=os.environ.get("FALQ_PROVIDER_KIND", ""),
            base_url_override=os.environ.get("FALQ_BASE_URL", ""),
        )
        local_cfg = self.logs_dir / "falq-container-config.toml"
        local_cfg.write_text(cfg_text, encoding="utf-8")
        await environment.upload_file(str(local_cfg), "/tmp/falq-eval/config.toml")
        self._setup_ms = (time.monotonic() - t0) * 1000.0

    def create_run_agent_commands(self, instruction: str) -> list[ExecInput]:
        model = self.model_name or "anthropic/claude-opus-5-6"
        provider, bare = _infer_provider(model)
        kind = os.environ.get("FALQ_PROVIDER_KIND", "") or provider
        model_arg = f"{kind}/{bare}"

        env: dict[str, str] = {
            "FALQ_CONFIG": "/tmp/falq-eval/config.toml",
            "FALQ_DB": "/tmp/falq-eval/falq.db",
            "HOME": "/tmp/falq-eval/home",
            "FALQ_TRUST_WORKSPACE_PLUGINS": "0",
            "FALQ_TRUST_WORKSPACE_MCP": "0",
        }
        for key in (
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "OPENROUTER_API_KEY",
            "GEMINI_API_KEY",
            "FALQ_API_KEY",
            "FALQ_BASE_URL",
        ):
            val = os.environ.get(key)
            if val:
                env[key] = val

        # Wrap with wall-clock + peak RSS measurement when GNU time is present.
        quoted_model = shlex.quote(model_arg)
        quoted_prompt = shlex.quote(instruction)
        cmd = (
            "mkdir -p /tmp/falq-eval/home && "
            f"if command -v /usr/bin/time >/dev/null 2>&1; then "
            f"/usr/bin/time -f 'FALQ_TIME_WALL=%e FALQ_TIME_RSS_KB=%M' -o /tmp/falq-eval/metrics.txt "
            f"falq ask --harness adk --model {quoted_model} --json -- {quoted_prompt} "
            f"| tee /tmp/falq-eval/ask.json; "
            f"else "
            f"falq ask --harness adk --model {quoted_model} --json -- {quoted_prompt} "
            f"| tee /tmp/falq-eval/ask.json; "
            f"fi"
        )
        return [ExecInput(command=cmd, env=env)]

    def populate_context_post_run(self, context: AgentContext) -> None:
        raw = ""
        for candidate in (
            self.logs_dir / "agent" / "command-0" / "stdout.txt",
            self.logs_dir / "command-0" / "stdout.txt",
        ):
            if candidate.is_file():
                raw = candidate.read_text(encoding="utf-8", errors="replace")
                break

        reply = parse_falq_ask_output(raw)
        usage = reply.get("usage") if isinstance(reply.get("usage"), dict) else {}
        if usage:
            context.n_input_tokens = int(usage.get("input_tokens", 0))
            context.n_output_tokens = int(usage.get("output_tokens", 0))
            context.n_cache_tokens = int(usage.get("cache_read_tokens", 0))
            try:
                context.cost_usd = float(usage.get("cost_usd", "0") or 0.0)
            except (TypeError, ValueError):
                context.cost_usd = 0.0

        meta = getattr(context, "metadata", None)
        if not isinstance(meta, dict):
            meta = {}
        meta.update(
            {
                "falq_phase": reply.get("phase", ""),
                "falq_error": reply.get("error", ""),
                "falq_harness": reply.get("harness", "adk"),
                "falq_reasoning_effort": self.reasoning_effort,
                "falq_setup_ms": round(self._setup_ms, 2),
            }
        )
        context.metadata = meta
