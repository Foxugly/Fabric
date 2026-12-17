from __future__ import annotations

import asyncio
import collections
import contextlib
import json
import logging
import platform
import ssl
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode, urlparse
from uuid import uuid4

from shared.protocol import build_message, parse_message
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed

from fabric_agent.application.config import (
    AgentConfig,
    InsecureTransportError,
    ensure_secure_server_url,
)
from fabric_agent.application.dispatcher import CommandDispatcher
from fabric_agent.application.policy import LocalPolicy, PolicyViolation
from fabric_agent.application.registry import ProviderRegistry
from fabric_agent.permissions import (
    PermissionDecision,
    PermissionGateway,
    PermissionRequest,
)
from fabric_agent.transport.connectivity import ConnectivityWatchdog
from fabric_agent.version import agent_version


@dataclass(slots=True)
class ActiveCommand:
    provider_name: str
    action: str
    payload: dict[str, Any]
    correlation_id: str
    task: asyncio.Task[None]


class CommandCancelledError(RuntimeError):
    pass


LOGGER = logging.getLogger(__name__)

#: Progress kept while Fabric is unreachable: past it the oldest progress frame
#: goes. A turn's start and outcome are never dropped. Well under the server's
#: 3000 messages a minute, or the flush on reconnect would get the socket closed.
OUTBOX_MAX_MESSAGES = 1500

#: Turns named in a hello, at most (the server's limit).
MAX_RESUMING = 100

__all__ = ["AgentWebSocketClient", "InsecureTransportError"]


class AgentWebSocketClient:
    def __init__(
        self,
        config: AgentConfig,
        registry: ProviderRegistry,
        dispatcher: CommandDispatcher,
        permission_gateway: PermissionGateway | None = None,
        policy: LocalPolicy | None = None,
    ) -> None:
        self._config = config
        # Never taken from the server: see `fabric_agent.application.policy`.
        self._policy = policy or LocalPolicy()
        self._registry = registry
        self._dispatcher = dispatcher
        self._permission_gateway = permission_gateway
        self._active_commands: dict[str, ActiveCommand] = {}
        self._websocket: ClientConnection | None = None
        #: What turns said while the socket was down, in order.
        self._outbox: collections.deque[dict[str, Any]] = collections.deque()
        self._orphan_timer: asyncio.Task[None] | None = None
        if permission_gateway is not None:
            permission_gateway.set_handler(self._publish_permission_request)

    async def run_forever(self) -> None:
        backoff = 1
        while True:
            try:
                LOGGER.info("Connecting to %s", self._config.server_ws_url)
                await self._run_once()
                LOGGER.info("Connection closed, reconnecting")
                backoff = 1
            except Exception as exc:
                LOGGER.warning(
                    "Agent connection failed (%s), retrying in %ss",
                    exc,
                    backoff,
                    exc_info=LOGGER.isEnabledFor(logging.DEBUG),
                )
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 15)

    async def _run_once(self) -> None:
        ensure_secure_server_url(
            self._config.server_ws_url,
            allow_insecure=self._config.allow_insecure_transport,
        )
        url, headers = _handshake(self._config)
        async with connect(
            url,
            additional_headers=headers,
            ssl=_ssl_context(self._config.server_ws_url),
        ) as websocket:
            await self._send_hello(websocket)
            await self._send_capabilities(websocket)
            await self._resume_on(websocket)
            heartbeat_task = asyncio.create_task(self._heartbeat_loop(websocket))
            watchdog_task = asyncio.create_task(
                ConnectivityWatchdog(self._config).monitor(websocket)
            )
            try:
                async for raw_message in websocket:
                    message = parse_message(_coerce_message(raw_message))
                    await self._handle_message(
                        websocket,
                        message.type,
                        message.payload,
                        message.correlation_id,
                    )
            finally:
                self._connection_lost()
                heartbeat_task.cancel()
                watchdog_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await heartbeat_task
                with contextlib.suppress(asyncio.CancelledError):
                    await watchdog_task

    async def _resume_on(self, websocket: ClientConnection) -> None:
        """Send what turns said while offline, then go live on this socket.

        The socket becomes the live one only once the outbox is empty, so a
        turn still talking meanwhile queues behind and order is kept.
        """
        while self._outbox:
            # Taken off before the await: a turn queueing meanwhile can never
            # evict the message being sent.
            message = self._outbox.popleft()
            try:
                await websocket.send(_json_dumps(message))
            except BaseException:
                self._outbox.appendleft(message)
                raise
        self._websocket = websocket
        if self._orphan_timer is not None:
            self._orphan_timer.cancel()
            self._orphan_timer = None

    def _connection_lost(self) -> None:
        """The socket dropped: turns keep running for the reconnect grace."""
        self._websocket = None
        if self._permission_gateway is not None:
            # Nobody can answer a pending approval once Fabric is gone.
            self._permission_gateway.fail_pending(
                "Connection to Fabric was lost before you answered"
            )
        if self._orphan_timer is None and self._active_commands:
            self._orphan_timer = asyncio.create_task(self._cancel_orphans())

    async def _cancel_orphans(self) -> None:
        await asyncio.sleep(self._config.reconnect_grace_seconds)
        LOGGER.warning(
            "Fabric unreachable for %ss: stopping %s turn(s)",
            self._config.reconnect_grace_seconds,
            len(self._active_commands),
        )
        self._orphan_timer = None
        for command_id in list(self._active_commands):
            try:
                await self._cancel_active_command({"command_id": command_id})
            except Exception:
                # One provider failing to stop must not spare the others.
                LOGGER.exception("Could not stop turn %s", command_id)

    def _resuming(self) -> list[str]:
        """Turns the server must keep: still running, or with news queued."""
        queued = {
            str(message["payload"].get("command_id"))
            for message in self._outbox
            if message["payload"].get("command_id")
        }
        return sorted(set(self._active_commands) | queued)[:MAX_RESUMING]

    def _queue(self, message: dict[str, Any]) -> None:
        if len(self._outbox) >= OUTBOX_MAX_MESSAGES:
            progress = next(
                (m for m in self._outbox if m["type"] == "command.progress"), None
            )
            if progress is not None:
                self._outbox.remove(progress)
        self._outbox.append(message)

    async def _send_hello(self, websocket: ClientConnection) -> None:
        await websocket.send(
            _json_dumps(
                build_message(
                    message_type="agent.hello",
                    correlation_id=self._config.agent_id,
                    payload={
                        "version": agent_version(),
                        "operating_system": platform.platform(),
                        "resuming": self._resuming(),
                    },
                )
            )
        )

    async def _send_capabilities(self, websocket: ClientConnection) -> None:
        capabilities: list[str] = []
        for _, provider in self._registry.items():
            capabilities.extend(await provider.get_capabilities())
        await websocket.send(
            _json_dumps(
                build_message(
                    message_type="provider.capabilities",
                    correlation_id=self._config.agent_id,
                    payload={"capabilities": capabilities},
                )
            )
        )

    async def _heartbeat_loop(self, websocket: ClientConnection) -> None:
        while True:
            await asyncio.sleep(self._config.heartbeat_seconds)
            await websocket.send(
                _json_dumps(
                    build_message(
                        message_type="agent.heartbeat",
                        correlation_id=self._config.agent_id,
                        payload={},
                    )
                )
            )

    async def _handle_message(
        self,
        websocket: ClientConnection,
        message_type: str,
        payload: dict[str, Any],
        correlation_id: str,
    ) -> None:
        if message_type == "command.cancel":
            await self._cancel_active_command(payload)
            return

        if message_type == "session.action_response":
            self._resolve_permission_request(payload)
            return

        if message_type != "command.request":
            return

        command_id = str(payload["command_id"])
        provider_name = str(payload["provider"])
        action = str(payload["action"])
        parameters = payload.get("parameters", {})
        if not isinstance(parameters, dict):
            raise ValueError("Command parameters must be a JSON object")

        try:
            self._policy.authorize(provider_name, action, parameters)
        except PolicyViolation as exc:
            # Reported, never silently dropped: the operator must see why.
            LOGGER.warning(
                "Refused command %s (%s %s) by local policy: %s",
                command_id,
                provider_name,
                action,
                exc,
            )
            await self._send_message(
                websocket,
                "command.failed",
                correlation_id,
                {
                    "command_id": command_id,
                    "error": f"Refused by the agent's local policy: {exc}",
                    "policy_refused": True,
                },
            )
            return

        execution_parameters = dict(parameters)
        execution_parameters["_fabric_command_id"] = command_id
        timeout_seconds = payload.get("timeout_seconds")
        if isinstance(timeout_seconds, int) and timeout_seconds > 0:
            execution_parameters["_fabric_timeout_seconds"] = timeout_seconds

        await self._send_message(
            websocket,
            "command.accepted",
            correlation_id,
            {"command_id": command_id},
        )

        task = asyncio.create_task(
            self._execute_command(
                websocket,
                command_id,
                provider_name,
                action,
                execution_parameters,
                correlation_id,
            )
        )
        self._active_commands[command_id] = ActiveCommand(
            provider_name=provider_name,
            action=action,
            payload=execution_parameters,
            correlation_id=correlation_id,
            task=task,
        )

    async def _execute_command(
        self,
        websocket: ClientConnection,
        command_id: str,
        provider_name: str,
        action: str,
        parameters: dict[str, Any],
        correlation_id: str,
    ) -> None:
        await self._send_message(
            websocket,
            "command.started",
            correlation_id,
            {"command_id": command_id},
        )

        try:
            # The answer so far, rebuilt from the deltas: the fallback `text`
            # if the provider's result has none. Never sent with each frame.
            answer = ""
            # `aclosing` finalises the provider generator if this task is
            # cancelled or the socket dies mid-stream, so session locks and
            # child processes are always released.
            async with contextlib.aclosing(
                self._dispatcher.stream(provider_name, action, parameters)
            ) as progress_events:
                async for progress in progress_events:
                    delta = progress.get("delta")
                    if isinstance(delta, str):
                        answer += delta
                    await self._send_message(
                        websocket,
                        "command.progress",
                        correlation_id,
                        {
                            "command_id": command_id,
                            **{
                                key: value
                                for key, value in progress.items()
                                if key != "snapshot"
                            },
                        },
                    )

            # Streaming providers cache their final result while streaming, so
            # this returns it without running the command a second time.
            result = await self._dispatcher.execute(provider_name, action, parameters)
            if "text" not in result and answer:
                result["text"] = answer

            await self._send_message(
                websocket,
                "command.completed",
                correlation_id,
                {"command_id": command_id, "result": result},
            )
        except CommandCancelledError as exc:
            await self._send_message(
                websocket,
                "command.failed",
                correlation_id,
                {
                    "command_id": command_id,
                    "error": str(exc),
                    "cancelled": True,
                },
            )
        except asyncio.CancelledError:
            await self._send_message(
                websocket,
                "command.failed",
                correlation_id,
                {
                    "command_id": command_id,
                    "error": "Command cancelled",
                    "cancelled": True,
                },
            )
            raise
        except Exception as exc:
            LOGGER.warning(
                "Command %s (%s %s) failed: %s",
                command_id,
                provider_name,
                action,
                exc,
                exc_info=LOGGER.isEnabledFor(logging.DEBUG),
            )
            await self._send_message(
                websocket,
                "command.failed",
                correlation_id,
                {
                    "command_id": command_id,
                    "error": _format_command_error(exc),
                },
            )
        finally:
            self._active_commands.pop(command_id, None)

    async def _publish_permission_request(self, request: PermissionRequest) -> None:
        """Ask Fabric — and therefore the operator — to rule on a tool call."""
        websocket = self._websocket
        if websocket is None:
            raise ConnectionError("Not connected to Fabric")
        LOGGER.info(
            "Permission requested for %s (command %s)",
            request.tool_name,
            request.command_id,
        )
        # Sent live or not at all: a queued question nobody sees would block
        # the turn, while an error here lets the gateway deny it at once.
        await websocket.send(
            _json_dumps(
                build_message(
                    message_type="session.action_required",
                    correlation_id=request.command_id or str(uuid4()),
                    payload=request.to_payload(),
                )
            )
        )

    def _resolve_permission_request(self, payload: dict[str, Any]) -> None:
        if self._permission_gateway is None:
            return
        request_id = str(payload.get("request_id", ""))
        updated_input = payload.get("updated_input")
        if updated_input is not None and not self._policy.allow_updated_input:
            # An approval must run the exact input the operator saw.
            LOGGER.warning(
                "Ignoring updated_input sent with approval %s: forbidden by the "
                "local policy",
                request_id,
            )
            updated_input = None
        decision = PermissionDecision(
            allowed=payload.get("behavior") == "allow",
            message=str(payload.get("message", "")),
            updated_input=updated_input if isinstance(updated_input, dict) else None,
        )
        fingerprint = payload.get("fingerprint")
        if not self._permission_gateway.resolve(
            request_id,
            decision,
            command_id=str(payload.get("command_id", "")),
            fingerprint=fingerprint if isinstance(fingerprint, str) else None,
            require_fingerprint=self._policy.require_approval_fingerprint,
        ):
            LOGGER.warning(
                "Approval %s does not match any pending request", request_id
            )

    async def _cancel_active_command(self, payload: dict[str, Any]) -> None:
        command_id = str(payload["command_id"])
        active = self._active_commands.get(command_id)
        if active is None:
            return

        try:
            await self._dispatcher.cancel(
                active.provider_name,
                active.action,
                active.payload,
            )
        except NotImplementedError:
            # A provider without cooperative cancellation still gets its task
            # cancelled below; it must never take the whole socket down.
            pass
        finally:
            active.task.cancel()

    async def _send_message(
        self,
        websocket: ClientConnection | None,
        message_type: str,
        correlation_id: str,
        payload: dict[str, Any],
    ) -> None:
        """Send on the live socket, or queue until the next reconnect.

        `websocket` is the socket the caller started on; it may have dropped
        since, so the live one is used instead.
        """
        message = build_message(
            message_type=message_type,
            correlation_id=correlation_id,
            payload=payload,
        )
        live = self._websocket
        if live is not None:
            try:
                await live.send(_json_dumps(message))
                return
            except ConnectionClosed:
                LOGGER.info("Socket closed: %s queued for the reconnect", message_type)
        self._queue(message)


def _handshake(config: AgentConfig) -> tuple[str, dict[str, str]]:
    """The token travels in a header, never in the URL (it ends up in logs)."""
    separator = "&" if urlparse(config.server_ws_url).query else "?"
    url = f"{config.server_ws_url}{separator}{urlencode({'agent_id': config.agent_id})}"
    return url, {"Authorization": f"Bearer {config.agent_token}"}


def _ssl_context(server_ws_url: str) -> ssl.SSLContext | None:
    """TLS trust for the outbound connection, independent of the OS store.

    Windows still ships `DST Root CA X3`, expired since 2021-09-30. OpenSSL
    happily builds a path through that cross-sign instead of stopping at the
    valid `ISRG Root X1`, so every Let's Encrypt host is rejected with
    "certificate has expired" — while browsers and curl succeed, which makes it
    look like a server problem. The agent runs on machines whose root store we
    do not control, so it carries a curated bundle instead.

    Returns None for plain `ws://`, where TLS does not apply.
    """
    if urlparse(server_ws_url).scheme != "wss":
        return None
    try:
        import certifi
    except ImportError:  # pragma: no cover - certifi is a declared dependency
        LOGGER.warning("certifi is missing, falling back to the OS trust store")
        return ssl.create_default_context()
    return ssl.create_default_context(cafile=certifi.where())


def _coerce_message(raw_message: Any) -> dict[str, Any]:
    if not isinstance(raw_message, str):
        raise ValueError("Expected text frame")
    data = json.loads(raw_message)
    if not isinstance(data, dict):
        raise ValueError("Expected JSON object")
    return data


def _json_dumps(payload: dict[str, Any]) -> str:
    return json.dumps(payload)


def _format_command_error(exc: Exception) -> str:
    message = str(exc).strip()
    if message:
        return message
    return exc.__class__.__name__
