from __future__ import annotations

import asyncio
from typing import Any, cast

import pytest
from asgiref.sync import sync_to_async
from channels.testing.websocket import WebsocketCommunicator
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from shared.protocol import build_message
from ws_helpers import agent_headers, events_path

from apps.agents.models import Agent
from apps.commands.models import Command, CommandStatus
from apps.conversations.models import MessageRole, MessageStatus
from config.asgi import application


async def _receive_event_type(
    communicator: WebsocketCommunicator,
    expected_type: str,
) -> dict[str, Any]:
    for _ in range(8):
        event = cast(dict[str, Any], await communicator.receive_json_from())
        if event["type"] == expected_type:
            return event
    raise AssertionError(f"Did not receive event type {expected_type}")


@pytest.mark.django_db
def test_conversation_create_and_list(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)

    response = authenticated_api_client.post(
        "/api/v1/conversations/",
        {
            "agent_id": str(agent.id),
            "provider": "echo",
            "title": "Echo chat",
        },
        format="json",
    )

    assert response.status_code == 201
    payload = response.json()
    assert payload["provider"] == "echo"
    assert payload["title"] == "Echo chat"

    listing = authenticated_api_client.get("/api/v1/conversations/")
    assert listing.status_code == 200
    assert len(listing.json()) == 1


@pytest.mark.asyncio
@pytest.mark.django_db(transaction=True)
async def test_message_create_dispatches_command_and_updates_assistant_message() -> (
    None
):
    agent = await Agent.objects.acreate(name="agent")
    agent_token = await sync_to_async(agent.issue_development_token)()
    user_model = get_user_model()
    user = await user_model.objects.acreate_user(
        username="conversation-user",
        password="conversation-password",
    )
    await Agent.objects.filter(id=agent.id).aupdate(owner=user)

    agent_communicator = WebsocketCommunicator(
        application,
        "/ws/v1/agent/",
        headers=agent_headers(agent_token),
    )
    connected, _ = await agent_communicator.connect()
    assert connected is True
    await agent_communicator.receive_json_from()
    await agent_communicator.send_json_to(
        build_message(
            message_type="agent.hello",
            correlation_id=str(agent.id),
            payload={"version": "0.1.0", "operating_system": "Windows"},
        )
    )

    event_communicator = WebsocketCommunicator(
        application,
        await events_path(user),
        # The browser event socket is origin-checked (config/routing.py).
        headers=[(b"origin", b"http://127.0.0.1:4200")],
    )
    event_connected, _ = await event_communicator.connect()
    assert event_connected is True

    client = APIClient()
    client.force_authenticate(user=user)
    conversation_response = await sync_to_async(client.post)(
        "/api/v1/conversations/",
        {
            "agent_id": str(agent.id),
            "provider": "echo",
            "title": "Echo flow",
        },
        format="json",
    )
    assert conversation_response.status_code == 201
    conversation_id = conversation_response.json()["id"]

    message_response = await sync_to_async(client.post)(
        f"/api/v1/conversations/{conversation_id}/messages/",
        {"content": "Bonjour Fabric"},
        format="json",
    )
    assert message_response.status_code == 201
    assistant_message_id = message_response.json()["message"]["id"]
    command_id = message_response.json()["command_id"]

    outbound = await agent_communicator.receive_json_from()
    assert outbound["type"] == "command.request"
    assert outbound["payload"]["action"] == "echo.message.send"

    correlation_id = outbound["correlation_id"]
    await agent_communicator.send_json_to(
        build_message(
            message_type="command.started",
            correlation_id=correlation_id,
            payload={"command_id": command_id},
        )
    )
    await agent_communicator.send_json_to(
        build_message(
            message_type="command.progress",
            correlation_id=correlation_id,
            payload={
                "command_id": command_id,
                "event": "message.delta",
                "sequence": 1,
                "delta": "Bonjour ",
            },
        )
    )
    await agent_communicator.send_json_to(
        build_message(
            message_type="command.completed",
            correlation_id=correlation_id,
            payload={
                "command_id": command_id,
                "result": {"text": "Bonjour Fabric"},
            },
        )
    )

    messages_payload: list[dict[str, object]] = []
    for _ in range(10):
        listing = await sync_to_async(client.get)(
            f"/api/v1/conversations/{conversation_id}/messages/"
        )
        assert listing.status_code == 200
        messages_payload = listing.json()
        if len(messages_payload) == 2 and messages_payload[-1]["status"] == "succeeded":
            break
        await asyncio.sleep(0.05)

    assert len(messages_payload) == 2
    assert messages_payload[0]["role"] == MessageRole.USER
    assert messages_payload[0]["content"] == "Bonjour Fabric"
    assert messages_payload[1]["id"] == assistant_message_id
    assert messages_payload[1]["status"] == MessageStatus.SUCCEEDED
    assert messages_payload[1]["content"] == "Bonjour Fabric"

    # Agent presence and command updates share the per-user event group, so the
    # interleaving is not deterministic: select by type rather than by position.
    command_event = await _receive_event_type(event_communicator, "command.updated")
    assert command_event["type"] == "command.updated"
    assert command_event["payload"]["command"]["status"] in {
        CommandStatus.DISPATCHED,
        CommandStatus.RUNNING,
        CommandStatus.SUCCEEDED,
    }

    await agent_communicator.disconnect()
    await event_communicator.disconnect()


def _send_message(client: APIClient, agent: Agent, provider: str) -> Command:
    conversation = client.post(
        "/api/v1/conversations/",
        {"agent_id": str(agent.id), "provider": provider, "title": provider},
        format="json",
    )
    assert conversation.status_code == 201
    response = client.post(
        f"/api/v1/conversations/{conversation.json()['id']}/messages/",
        {"content": "Bonjour"},
        format="json",
    )
    assert response.status_code == 201
    return Command.objects.get(id=response.json()["command_id"])


@pytest.mark.django_db
def test_claude_turn_bypasses_permissions_with_a_20_minute_timeout(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)

    command = _send_message(authenticated_api_client, agent, "claude_code_local")

    assert command.timeout_seconds == 1200
    assert command.payload["permission_mode"] == "bypassPermissions"
    assert command.payload["text"] == "Bonjour"


@pytest.mark.django_db
def test_echo_turn_carries_no_permission_mode(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)

    command = _send_message(authenticated_api_client, agent, "echo")

    assert "permission_mode" not in command.payload
    assert command.timeout_seconds == 1200


def _conversation(client: APIClient, agent: Agent, **extra: Any) -> dict[str, Any]:
    response = client.post(
        "/api/v1/conversations/",
        {"agent_id": str(agent.id), "title": "Chat", **extra},
        format="json",
    )
    assert response.status_code == 201, response.content
    return cast(dict[str, Any], response.json())


@pytest.mark.django_db
def test_claude_turn_carries_the_chosen_mode_and_folder(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)
    conversation = _conversation(authenticated_api_client, agent)

    response = authenticated_api_client.post(
        f"/api/v1/conversations/{conversation['id']}/messages/",
        {
            "content": "Bonjour",
            "permission_mode": "default",
            "working_directory": "C:/Projects/demo",
        },
        format="json",
    )

    assert response.status_code == 201
    command = Command.objects.get(id=response.json()["command_id"])
    assert command.payload["permission_mode"] == "default"
    assert command.payload["working_directory"] == "C:/Projects/demo"
    listed = authenticated_api_client.get(
        f"/api/v1/conversations/{conversation['id']}/"
    )
    assert listed.json()["working_directory"] == "C:/Projects/demo"


@pytest.mark.django_db
def test_claude_turn_rejects_an_unknown_mode(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)
    conversation = _conversation(authenticated_api_client, agent)

    response = authenticated_api_client.post(
        f"/api/v1/conversations/{conversation['id']}/messages/",
        {"content": "Bonjour", "permission_mode": "yolo"},
        format="json",
    )

    assert response.status_code == 400
    assert not Command.objects.exists()


@pytest.mark.django_db
def test_message_to_someone_elses_conversation_is_not_found(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    other = get_user_model().objects.create_user(
        username="other", password="x-password-1"
    )
    agent = Agent.objects.create(name="agent", owner=other)
    client = APIClient()
    client.force_authenticate(other)
    conversation = _conversation(client, agent)

    response = authenticated_api_client.post(
        f"/api/v1/conversations/{conversation['id']}/messages/",
        {"content": "Bonjour"},
        format="json",
    )

    assert response.status_code == 404
    assert not Command.objects.exists()


@pytest.mark.django_db
def test_conversation_can_be_renamed_and_deleted_by_its_owner(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)
    conversation = _conversation(authenticated_api_client, agent)
    url = f"/api/v1/conversations/{conversation['id']}/"

    renamed = authenticated_api_client.patch(
        url, {"title": "Nouveau titre"}, format="json"
    )
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "Nouveau titre"

    assert authenticated_api_client.delete(url).status_code == 204
    assert authenticated_api_client.get(url).status_code == 404


@pytest.mark.django_db
def test_conversation_with_a_turn_in_flight_cannot_be_deleted(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)
    conversation = _conversation(authenticated_api_client, agent)
    authenticated_api_client.post(
        f"/api/v1/conversations/{conversation['id']}/messages/",
        {"content": "Bonjour"},
        format="json",
    )

    response = authenticated_api_client.delete(
        f"/api/v1/conversations/{conversation['id']}/"
    )

    assert response.status_code == 409


@pytest.mark.django_db
def test_someone_elses_conversation_cannot_be_deleted(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    other = get_user_model().objects.create_user(
        username="other", password="x-password-1"
    )
    agent = Agent.objects.create(name="agent", owner=other)
    client = APIClient()
    client.force_authenticate(other)
    conversation = _conversation(client, agent)

    response = authenticated_api_client.delete(
        f"/api/v1/conversations/{conversation['id']}/"
    )

    assert response.status_code == 404


@pytest.mark.django_db
def test_message_is_refused_once_the_agent_is_no_longer_yours(
    authenticated_api_client: APIClient, api_user: Any
) -> None:
    agent = Agent.objects.create(name="agent", owner=api_user)
    conversation = _conversation(authenticated_api_client, agent)
    other = get_user_model().objects.create_user(
        username="new-owner", password="x-password-1"
    )
    Agent.objects.filter(id=agent.id).update(owner=other)

    response = authenticated_api_client.post(
        f"/api/v1/conversations/{conversation['id']}/messages/",
        {"content": "Bonjour"},
        format="json",
    )

    assert response.status_code == 404
    assert not Command.objects.exists()
