"""`GET /api/v1/fleet/agents/`: the read-only view Fleet polls.

Fleet (the owner's fleet dashboard) shows whether the agent on the owner's PC is
online and up to date. It authenticates with one static bearer token, distinct
from every user and agent credential, and reads nothing but presence and version.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

from apps.agents.models import Agent, AgentStatus

URL = "/api/v1/fleet/agents/"
TOKEN = "f" * 43


@pytest.fixture
def fleet_token(settings: Any) -> str:
    settings.FABRIC_FLEET_READ_TOKEN = TOKEN
    return TOKEN


def _get(token: str | None = None, **extra: Any) -> Any:
    client = APIClient()
    if token is not None:
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client.get(URL, **extra)


@pytest.mark.django_db
def test_disabled_when_no_token_is_configured(settings: Any) -> None:
    settings.FABRIC_FLEET_READ_TOKEN = ""
    assert _get("").status_code == 404
    assert _get("anything").status_code == 404


@pytest.mark.django_db
@pytest.mark.parametrize("token", [None, "", "wrong", TOKEN + "x", TOKEN[:-1]])
def test_wrong_or_missing_token_is_refused(fleet_token: str, token: str | None) -> None:
    response = _get(token)
    assert response.status_code == 401
    assert "agents" not in response.json()


@pytest.mark.django_db
def test_other_schemes_are_refused(fleet_token: str) -> None:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Token {fleet_token}")
    assert client.get(URL).status_code == 401


@pytest.mark.django_db
def test_a_user_session_is_not_enough(
    fleet_token: str, authenticated_api_client: APIClient
) -> None:
    assert authenticated_api_client.get(URL).status_code == 401


@pytest.mark.django_db
def test_lists_presence_and_version_only(fleet_token: str, api_user: Any) -> None:
    seen = timezone.now() - timedelta(minutes=3)
    Agent.objects.create(
        owner=api_user,
        name="PC Renaud",
        description="secret description",
        status=AgentStatus.ONLINE,
        version="0.1.0+g0123456789ab",
        operating_system="Windows-11",
        last_connected_at=seen - timedelta(hours=1),
        last_activity_at=seen,
        capabilities=["claude.version"],
        development_token_hash="a" * 64,
    )
    Agent.objects.create(name="Never connected")

    response = _get(fleet_token)

    assert response.status_code == 200
    assert response["Cache-Control"] == "no-store"
    agents = response.json()["agents"]
    assert [a["name"] for a in agents] == ["Never connected", "PC Renaud"]
    pc = agents[1]
    assert set(pc) == {
        "name",
        "status",
        "online",
        "version",
        "last_connected_at",
        "last_activity_at",
    }
    assert pc["status"] == "online"
    assert pc["online"] is True
    assert pc["version"] == "0.1.0+g0123456789ab"
    assert pc["last_activity_at"] == seen.isoformat().replace("+00:00", "Z")
    never = agents[0]
    assert never["online"] is False
    assert never["version"] == ""
    assert never["last_connected_at"] is None


@pytest.mark.django_db
def test_busy_counts_as_online(fleet_token: str) -> None:
    Agent.objects.create(name="a", status=AgentStatus.BUSY)
    Agent.objects.create(name="b", status=AgentStatus.ERROR)
    online = {a["name"]: a["online"] for a in _get(fleet_token).json()["agents"]}
    assert online == {"a": True, "b": False}


@pytest.mark.django_db
def test_read_only(fleet_token: str) -> None:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {fleet_token}")
    assert client.post(URL, {}).status_code == 405
    assert client.delete(URL).status_code == 405
