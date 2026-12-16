from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import tempfile
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fabric_agent.permissions.gateway import (
    MCP_SERVER_NAME,
    PERMISSION_PROMPT_TOOL,
)

# Claude Code emits one JSON document per line in `stream-json` mode. A single
# line can carry a full tool result, which easily exceeds the 64 KiB default
# limit of `asyncio.StreamReader`.
STREAM_LINE_LIMIT = 8 * 1024 * 1024

#: Batch launchers run through `cmd.exe`, which re-parses every argument
#: (`&`, `|`, `%VAR%`): a prompt would escape the approval bridge.
BATCH_SUFFIXES = frozenset({".bat", ".cmd"})

PERMISSION_MODES = frozenset(
    {"acceptEdits", "auto", "bypassPermissions", "manual", "plan", "default"}
)


class ClaudeCodeCliError(RuntimeError):
    """Raised when the Claude Code CLI returns an unusable result."""


ProcessObserver = Callable[[asyncio.subprocess.Process], None]

#: Seconds this turn has spent blocked on a human approval so far, including a
#: wait still in progress. That time does not count against the turn's cap.
PausedSeconds = Callable[[], float]

#: Kinds of `activity` progress events: Claude started a tool, or a thinking
#: block. They carry no tool input, only the tool name.
ACTIVITY_TOOL = "tool"
ACTIVITY_THINKING = "thinking"


@dataclass(slots=True, frozen=True)
class PermissionPrompt:
    """Where the CLI should send permission questions instead of prompting."""

    port: int
    token: str
    command_id: str

    def mcp_config(self) -> str:
        return json.dumps(
            {
                "mcpServers": {
                    MCP_SERVER_NAME: {
                        "type": "stdio",
                        "command": sys.executable,
                        "args": ["-m", "fabric_agent.permission_broker"],
                        "env": {
                            "FABRIC_PERMISSION_PORT": str(self.port),
                            "FABRIC_PERMISSION_TOKEN": self.token,
                            "FABRIC_PERMISSION_COMMAND_ID": self.command_id,
                        },
                    }
                }
            }
        )


@dataclass(slots=True, frozen=True)
class ClaudeCodeExecutionRequest:
    prompt: str
    session_id: str | None = None
    working_directory: Path | None = None
    #: Caps the turn's active time (approval waits excluded). Silence is not
    #: a reason to stop: a long tool call or long thinking streams nothing.
    timeout_seconds: int = 3600
    permission_mode: str | None = None
    model: str | None = None
    allowed_tools: tuple[str, ...] = field(default_factory=tuple)
    disallowed_tools: tuple[str, ...] = field(default_factory=tuple)
    permission_prompt: PermissionPrompt | None = None
    paused_seconds: PausedSeconds | None = field(default=None, compare=False)


@dataclass(slots=True, frozen=True)
class ClaudeCodeExecutionResult:
    text: str
    session_id: str | None
    raw_payload: dict[str, Any]


@dataclass(slots=True, frozen=True)
class StreamDeltaEvent:
    """A piece of the answer. Deltas only: the server rebuilds the text."""

    sequence: int
    delta: str
    event: str = "message.delta"

    def to_progress_event(self) -> dict[str, Any]:
        return {
            "event": self.event,
            "sequence": self.sequence,
            "delta": self.delta,
        }


@dataclass(slots=True, frozen=True)
class StreamActivityEvent:
    """What Claude is busy with while no text flows (never answer text)."""

    sequence: int
    kind: str
    name: str = ""

    def to_progress_event(self) -> dict[str, Any]:
        event: dict[str, Any] = {
            "event": "activity",
            "sequence": self.sequence,
            "kind": self.kind,
        }
        if self.name:
            event["name"] = self.name
        return event


StreamChunk = StreamDeltaEvent | StreamActivityEvent | ClaudeCodeExecutionResult


def is_batch_launcher(path: Path) -> bool:
    return path.suffix.lower() in BATCH_SUFFIXES


class ClaudeCodeCliRunner:
    def __init__(self, executable_path: Path) -> None:
        if is_batch_launcher(executable_path):
            raise ClaudeCodeCliError(
                f"Refusing to run {executable_path}: .cmd/.bat launchers go through "
                "cmd.exe, which would interpret the prompt. Point "
                "FABRIC_CLAUDE_CODE_EXECUTABLE at claude.exe (native installer)."
            )
        self._executable_path = executable_path

    async def execute(
        self,
        request: ClaudeCodeExecutionRequest,
        *,
        on_start: ProcessObserver | None = None,
    ) -> ClaudeCodeExecutionResult:
        with _mcp_config_file(request.permission_prompt) as mcp_config:
            process = await self._spawn(
                self._build_json_command(request, mcp_config), request
            )
            if on_start is not None:
                on_start(process)

            clock = _TurnClock(request)
            try:
                stdout, stderr = await clock.run(process.communicate())
            except TimeoutError as exc:
                await _terminate(process)
                raise clock.cap_error() from exc

        if process.returncode != 0:
            raise ClaudeCodeCliError(
                f"Claude Code CLI failed with exit code {process.returncode}: "
                f"{stderr.decode('utf-8', errors='replace').strip()}"
            )

        payload = _parse_json_payload(
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )
        return ClaudeCodeExecutionResult(
            text=_extract_result_text(payload),
            session_id=_extract_session_id(payload),
            raw_payload=payload,
        )

    async def stream(
        self,
        request: ClaudeCodeExecutionRequest,
        *,
        on_start: ProcessObserver | None = None,
    ) -> AsyncGenerator[StreamChunk, None]:
        """Yield deltas as the CLI produces them, then the final result."""
        with _mcp_config_file(request.permission_prompt) as mcp_config:
            # `aclosing` kills the CLI before the config file is removed, even
            # when the consumer stops early.
            async with contextlib.aclosing(
                self._stream(request, mcp_config, on_start)
            ) as chunks:
                async for chunk in chunks:
                    yield chunk

    async def _stream(
        self,
        request: ClaudeCodeExecutionRequest,
        mcp_config: Path | None,
        on_start: ProcessObserver | None,
    ) -> AsyncGenerator[StreamChunk, None]:
        process = await self._spawn(
            self._build_stream_command(request, mcp_config), request
        )
        if on_start is not None:
            on_start(process)

        if process.stdout is None or process.stderr is None:
            await _terminate(process)
            raise ClaudeCodeCliError("Claude Code CLI stream has no output pipes")

        # stderr must be drained concurrently: a full stderr pipe blocks the CLI
        # and would deadlock a stdout-only reader.
        stderr_task = asyncio.create_task(process.stderr.read())
        clock = _TurnClock(request)
        sequence = 0
        result_payload: dict[str, Any] | None = None

        try:
            while True:
                line = await _read_line(process.stdout, clock)
                if line is None:
                    break
                event = _decode_stream_line(line)
                if event is None:
                    continue

                if event.get("type") == "result":
                    result_payload = event
                    continue

                activity = _extract_activity(event)
                if activity is not None:
                    sequence += 1
                    kind, name = activity
                    yield StreamActivityEvent(sequence=sequence, kind=kind, name=name)

                for delta, kind in _extract_progress(event):
                    sequence += 1
                    yield StreamDeltaEvent(sequence=sequence, delta=delta, event=kind)

            returncode = await clock.run(process.wait())
            stderr_output = (await stderr_task).decode("utf-8", errors="replace")
        except TimeoutError as exc:
            raise clock.cap_error() from exc
        finally:
            stderr_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await stderr_task
            await _terminate(process)

        if returncode != 0:
            raise ClaudeCodeCliError(
                f"Claude Code CLI stream failed with exit code {returncode}: "
                f"{stderr_output.strip()}"
            )
        if result_payload is None:
            raise ClaudeCodeCliError(
                "Claude Code CLI stream ended without result event"
            )

        yield ClaudeCodeExecutionResult(
            text=_extract_result_text(result_payload),
            session_id=_extract_session_id(result_payload),
            raw_payload=result_payload,
        )

    async def _spawn(
        self,
        args: list[str],
        request: ClaudeCodeExecutionRequest,
    ) -> asyncio.subprocess.Process:
        return await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=STREAM_LINE_LIMIT,
            cwd=(
                str(request.working_directory) if request.working_directory else None
            ),
        )

    def _build_json_command(
        self,
        request: ClaudeCodeExecutionRequest,
        mcp_config: Path | None = None,
    ) -> list[str]:
        args = [
            str(self._executable_path),
            "-p",
            "--output-format",
            "json",
        ]
        args.extend(self._build_session_args(request, mcp_config))
        args.extend(_prompt_args(request.prompt))
        return args

    def _build_stream_command(
        self,
        request: ClaudeCodeExecutionRequest,
        mcp_config: Path | None = None,
    ) -> list[str]:
        args = [
            str(self._executable_path),
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]
        args.extend(self._build_session_args(request, mcp_config))
        args.extend(_prompt_args(request.prompt))
        return args

    def _build_session_args(
        self,
        request: ClaudeCodeExecutionRequest,
        mcp_config: Path | None = None,
    ) -> list[str]:
        # Each value is glued to its option (`--opt=value`): the CLI then never
        # reads it as an option of its own, even if it starts with `-`. Tools
        # are passed one per option, the CLI accumulates repeated options.
        args: list[str] = []
        if request.session_id:
            args.append(f"--resume={request.session_id}")
        if request.permission_mode:
            args.append(f"--permission-mode={request.permission_mode}")
        if request.model:
            args.append(f"--model={request.model}")
        args.extend(f"--allowed-tools={tool}" for tool in request.allowed_tools)
        args.extend(f"--disallowed-tools={tool}" for tool in request.disallowed_tools)
        if request.permission_prompt is not None and mcp_config is not None:
            # Routes every approval to the Fabric UI instead of denying it
            # outright, which is what `-p` does without a prompt tool. The config
            # is a file path: inline JSON would put the gateway token in argv,
            # readable by any process on the machine.
            args.extend(
                [
                    "--mcp-config",
                    str(mcp_config),
                    "--permission-prompt-tool",
                    PERMISSION_PROMPT_TOOL,
                ]
            )
        return args


def _prompt_args(prompt: str) -> list[str]:
    """`--` ends option parsing: a prompt starting with `-` stays a prompt."""
    return ["--", prompt]


@contextlib.contextmanager
def _mcp_config_file(prompt: PermissionPrompt | None) -> Iterator[Path | None]:
    """A user-private temporary MCP config, removed once the CLI is done."""
    if prompt is None:
        yield None
        return
    # mkstemp creates the file 0600 on POSIX; on Windows it lands in the
    # per-user %TEMP%, which only that user (and admins) can read.
    fd, raw_path = tempfile.mkstemp(prefix="fabric-mcp-", suffix=".json")
    path = Path(raw_path)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(prompt.mcp_config())
        yield path
    finally:
        with contextlib.suppress(OSError):
            path.unlink()


class _TurnClock:
    """The turn's cap, on active time: approval waits are not counted.

    A single deadline fixed at spawn also counted the time a human took to
    answer a permission request. The remaining budget is recomputed whenever
    it seems spent, so a wait that happened meanwhile pushes the end back.
    """

    def __init__(self, request: ClaudeCodeExecutionRequest) -> None:
        self._loop = asyncio.get_running_loop()
        self._started = self._loop.time()
        self._timeout = request.timeout_seconds
        self._paused = request.paused_seconds

    def remaining(self) -> float:
        paused = self._paused() if self._paused is not None else 0.0
        return self._started + self._timeout + paused - self._loop.time()

    async def run[T](self, awaitable: Awaitable[T]) -> T:
        """Await `awaitable`, raising TimeoutError once the cap is spent."""
        task = asyncio.ensure_future(awaitable)
        try:
            while True:
                remaining = self.remaining()
                if remaining <= 0:
                    raise TimeoutError
                done, _ = await asyncio.wait({task}, timeout=remaining)
                if done:
                    return task.result()
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    def cap_error(self) -> ClaudeCodeCliError:
        label = _cap_label(self._timeout)
        return ClaudeCodeCliError(f"Tour arrêté après {label} (limite)")


def _cap_label(seconds: int) -> str:
    if seconds >= 60 and seconds % 60 == 0:
        return f"{seconds // 60} min"
    return f"{seconds} s"


async def _read_line(reader: asyncio.StreamReader, clock: _TurnClock) -> bytes | None:
    try:
        raw_line = await clock.run(reader.readline())
    except ValueError as exc:
        # A single JSON line exceeded STREAM_LINE_LIMIT.
        raise ClaudeCodeCliError(
            "Claude Code CLI emitted a stream line above the supported size limit"
        ) from exc
    return raw_line or None


async def _terminate(process: asyncio.subprocess.Process) -> None:
    if process.returncode is not None:
        return
    with contextlib.suppress(ProcessLookupError):
        process.kill()
    with contextlib.suppress(ProcessLookupError):
        await process.wait()


def _decode_stream_line(raw_line: bytes) -> dict[str, Any] | None:
    line = raw_line.decode("utf-8", errors="replace").strip()
    if not line:
        return None
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        # The CLI can interleave non-JSON diagnostics; skipping is safer than
        # failing a turn that is otherwise healthy.
        return None
    return event if isinstance(event, dict) else None


def _parse_json_payload(stdout: str, stderr: str) -> dict[str, Any]:
    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise ClaudeCodeCliError(
            f"Claude Code CLI returned invalid JSON. stderr={stderr.strip()}"
        ) from exc
    if not isinstance(payload, dict):
        raise ClaudeCodeCliError("Claude Code CLI JSON payload must be an object")
    return payload


def _extract_result_text(payload: dict[str, Any]) -> str:
    result = payload.get("result")
    if isinstance(result, str):
        return result
    raise ClaudeCodeCliError("Claude Code CLI payload does not contain a text result")


def _extract_session_id(payload: dict[str, Any]) -> str | None:
    session_id = payload.get("session_id")
    return session_id if isinstance(session_id, str) else None


_ACTIVITY_NAME_MAX_CHARS = 64


def _extract_progress(event: dict[str, Any]) -> list[tuple[str, str]]:
    """Turn one stream-json event into renderable (delta, event_type) pairs."""
    if event.get("type") == "stream_event":
        delta = _extract_text_delta(event)
        return [(delta, "message.delta")] if delta else []
    if event.get("type") == "assistant":
        return [
            (summary, "message.tool_use")
            for summary in _extract_tool_use_summaries(event)
        ]
    return []


def _extract_activity(event: dict[str, Any]) -> tuple[str, str] | None:
    """A tool or thinking block starting: its kind and tool name, no input."""
    event_payload = event.get("event")
    if not isinstance(event_payload, dict):
        return None
    if event_payload.get("type") != "content_block_start":
        return None
    block = event_payload.get("content_block")
    if not isinstance(block, dict):
        return None
    if block.get("type") in {"tool_use", "server_tool_use"}:
        name = block.get("name")
        return (
            ACTIVITY_TOOL,
            name[:_ACTIVITY_NAME_MAX_CHARS] if isinstance(name, str) else "",
        )
    if block.get("type") in {"thinking", "redacted_thinking"}:
        return (ACTIVITY_THINKING, "")
    return None


def _extract_text_delta(event: dict[str, Any]) -> str:
    event_payload = event.get("event")
    if not isinstance(event_payload, dict):
        return ""
    delta = event_payload.get("delta")
    if not isinstance(delta, dict):
        return ""
    if delta.get("type") != "text_delta":
        return ""
    text = delta.get("text")
    return text if isinstance(text, str) else ""


def _extract_tool_use_summaries(event: dict[str, Any]) -> list[str]:
    message = event.get("message")
    if not isinstance(message, dict):
        return []
    content = message.get("content")
    if not isinstance(content, list):
        return []

    summaries: list[str] = []
    for block in content:
        if not isinstance(block, dict) or block.get("type") != "tool_use":
            continue
        name = block.get("name")
        if not isinstance(name, str):
            continue
        summaries.append(f"\n· {name}{_format_tool_hint(block.get('input'))}\n")
    return summaries


def _format_tool_hint(tool_input: Any) -> str:
    if not isinstance(tool_input, dict):
        return ""
    for key in ("command", "file_path", "pattern", "path", "description"):
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            hint = value.strip().splitlines()[0]
            return f"({hint[:120]})"
    return ""
