"""A turn survives a short agent disconnect (PC asleep briefly, daphne restart).

The socket dropping no longer fails the commands in flight. The agent gets
`FABRIC_AGENT_RECONNECT_GRACE_SECONDS` to come back and say, in its hello, which
commands it is still running (`resuming`); those carry on, the others fail. An
agent that never comes back has its commands failed by the reaper once the grace
has passed. An agent too old to send `resuming` keeps the old behaviour: every
command in flight fails when it reconnects.
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import Any
from uuid import uuid4

import pytest
from asgiref.sync import sync_to_async
from channels.testing.websocket import WebsocketCommunicator
from django.test import override_settings
from django.utils import timezone
from shared.protocol import build_message
from ws_helpers import agent_headers

from apps.agents.models import Agent, AgentStatus
from apps.commands.models import (
    Command,
    CommandStatus,
    PermissionDecision,
    PermissionRequest,
)
from apps.commands.services import reap_stale_commands
from config.asgi import application


async def _agent_with_command(
    status: str = CommandStatus.RUNNING,
) -> tuple[Agent, str, Command]:
    agent = await Agent.objects.acreate(name="resume-agent")
    token = await sync_to_async(agent.issue_development_token)()
    command = await Command.objects.acreate(
        agent=agent,
        provider="claude_code_local",
        action="claude_code_local.message.send",
        payload={"text": "hi"},
        status=status,
        started_at=timezone.now(),
        timeout_seconds=3600,
    )
    return agent, token, command


async def _connect(token: str) -> WebsocketCommunicator:
    communicator = WebsocketCommunicator(
        application, "/ws/v1/agent/", headers=agent_headers(token)
    )
    connected, _ = await communicator.connect()
    assert connected is True
    await communicator.receive_json_from()  # agent.authenticated
    return communicator


async def _hello(
    communicator: WebsocketCommunicator, agent: Agent, **extra: Any
) -> None:
    await communicator.send_json_to(
        build_message(
            message_type="agent.hello",
            correlation_id=str(agent.id),
            payload={"version": "0.2.0", "operating_system": "Windows", **extra},
        )
    )


async def _status_after(command: Command, expected: str) -> Command:
    for _ in range(40):
        await command.arefresh_from_db()
        if command.status == expected:
            break
        await asyncio.sleep(0.05)
    return command


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_dropped_socket_keeps_the_turn_running() -> None:
    agent, token, command = await _agent_with_command()
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=[str(command.id)])
    await communicator.disconnect()

    await asyncio.sleep(0.3)
    await command.arefresh_from_db()
    assert command.status == CommandStatus.RUNNING
    await agent.arefresh_from_db()
    assert agent.disconnected_at is not None


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_resumed_turn_takes_its_completion_after_the_reconnect() -> None:
    agent, token, command = await _agent_with_command()
    first = await _connect(token)
    await first.disconnect()

    second = await _connect(token)
    await _hello(second, agent, resuming=[str(command.id)])
    await second.send_json_to(
        build_message(
            message_type="command.completed",
            payload={"command_id": str(command.id), "result": {"text": "done"}},
        )
    )
    command = await _status_after(command, CommandStatus.SUCCEEDED)
    assert command.status == CommandStatus.SUCCEEDED
    await agent.arefresh_from_db()
    assert agent.disconnected_at is None
    await second.disconnect()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_turn_the_agent_no_longer_runs_fails_on_hello() -> None:
    agent, token, command = await _agent_with_command()
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=[])
    command = await _status_after(command, CommandStatus.FAILED)
    assert command.status == CommandStatus.FAILED
    assert "disconnected" in command.error
    await communicator.disconnect()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_an_old_agent_without_resuming_fails_every_turn_in_flight() -> None:
    agent, token, command = await _agent_with_command()
    communicator = await _connect(token)
    await _hello(communicator, agent)
    command = await _status_after(command, CommandStatus.FAILED)
    assert command.status == CommandStatus.FAILED
    await communicator.disconnect()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_an_approval_left_unanswered_expires_and_the_turn_runs_again() -> None:
    # The agent answered the approval itself (denied) when the socket dropped.
    agent, token, command = await _agent_with_command(CommandStatus.WAITING_USER_ACTION)
    request = await PermissionRequest.objects.acreate(
        command=command, request_id=uuid4(), tool_name="Bash"
    )
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=[str(command.id)])

    command = await _status_after(command, CommandStatus.RUNNING)
    assert command.status == CommandStatus.RUNNING
    await request.arefresh_from_db()
    assert request.decision == PermissionDecision.EXPIRED
    await communicator.disconnect()


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize(
    "resuming",
    ["not-a-list", ["not-a-uuid"], [str(uuid4()) for _ in range(101)]],
)
async def test_a_malformed_resuming_list_is_a_protocol_error(resuming: object) -> None:
    agent, token, command = await _agent_with_command()
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=resuming)
    reply = await communicator.receive_json_from()
    assert reply["type"] == "error"
    await command.arefresh_from_db()
    assert command.status == CommandStatus.RUNNING
    await communicator.disconnect()


@pytest.mark.django_db
@override_settings(FABRIC_AGENT_RECONNECT_GRACE_SECONDS=300)
def test_the_reaper_fails_turns_of_an_agent_gone_past_the_grace() -> None:
    gone = Agent.objects.create(
        name="gone", disconnected_at=timezone.now() - timedelta(seconds=301)
    )
    back_soon = Agent.objects.create(
        name="back-soon", disconnected_at=timezone.now() - timedelta(seconds=10)
    )
    commands = {
        agent.name: Command.objects.create(
            agent=agent,
            provider="claude_code_local",
            action="claude_code_local.message.send",
            payload={"text": "hi"},
            status=status,
            started_at=timezone.now(),
            timeout_seconds=3600,
        )
        for agent, status in (
            (gone, CommandStatus.WAITING_USER_ACTION),
            (back_soon, CommandStatus.RUNNING),
        )
    }

    assert reap_stale_commands() == 1

    lost = Command.objects.get(id=commands["gone"].id)
    assert lost.status == CommandStatus.FAILED
    assert "disconnected" in lost.error
    assert (
        Command.objects.get(id=commands["back-soon"].id).status == CommandStatus.RUNNING
    )


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_revoked_agent_still_fails_its_turns_at_once() -> None:
    agent, token, command = await _agent_with_command()
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=[str(command.id)])
    await Agent.objects.filter(id=agent.id).aupdate(
        status=AgentStatus.DISABLED, development_token_hash=""
    )
    await communicator.disconnect()

    command = await _status_after(command, CommandStatus.FAILED)
    assert command.status == CommandStatus.FAILED


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_a_turn_the_server_ended_is_cancelled_on_the_agent() -> None:
    agent, token, command = await _agent_with_command(CommandStatus.FAILED)
    unknown = str(uuid4())
    communicator = await _connect(token)
    await _hello(communicator, agent, resuming=[str(command.id), unknown])

    cancelled = set()
    for _ in range(2):
        message = await communicator.receive_json_from()
        assert message["type"] == "command.cancel"
        cancelled.add(message["payload"]["command_id"])
    assert cancelled == {str(command.id), unknown}
    await communicator.disconnect()


@pytest.mark.django_db
def test_cancelling_while_the_agent_is_away_ends_the_turn_at_once() -> None:
    from django.contrib.auth import get_user_model
    from rest_framework.test import APIClient

    user = get_user_model().objects.create_user(username="away", password="pw-away-1")
    agent = Agent.objects.create(
        name="away", owner=user, disconnected_at=timezone.now()
    )
    command = Command.objects.create(
        agent=agent,
        requested_by=user,
        provider="claude_code_local",
        action="claude_code_local.message.send",
        payload={"text": "hi"},
        status=CommandStatus.RUNNING,
        started_at=timezone.now(),
        timeout_seconds=3600,
    )
    client = APIClient()
    client.force_authenticate(user=user)

    response = client.post(f"/api/v1/commands/{command.id}/cancel/", {}, format="json")

    assert response.status_code == 200
    command.refresh_from_db()
    assert command.status == CommandStatus.CANCELLED
