"""Read-only agent presence for Fleet, the owner's fleet dashboard.

Fleet shows whether the agent on the owner's PC is online and running the
current code (`agent.hello` reports `<version>+g<commit>`). It authenticates
with one static bearer token, `FABRIC_FLEET_READ_TOKEN`, distinct from every
user and agent credential. Without that setting the endpoint does not exist
(404). It reads presence and version only: no id, owner, description, OS,
capability or token hash, and it can change nothing.
"""

from __future__ import annotations

import hmac
from typing import Any

from django.conf import settings
from django.http import Http404
from rest_framework import serializers, status
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import AnonRateThrottle
from rest_framework.views import APIView

from apps.agents.models import Agent, AgentStatus

ONLINE_STATUSES = {AgentStatus.ONLINE, AgentStatus.BUSY}


class FleetAgentSerializer(serializers.ModelSerializer[Agent]):
    online = serializers.SerializerMethodField()

    class Meta:
        model = Agent
        fields = [
            "name",
            "status",
            "online",
            "version",
            "last_connected_at",
            "last_activity_at",
        ]

    def get_online(self, agent: Agent) -> bool:
        return agent.status in ONLINE_STATUSES


def _bearer(request: Request) -> str:
    scheme, _, token = request.META.get("HTTP_AUTHORIZATION", "").partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


class FleetAgentsView(APIView):
    # Neither JWT nor session: only the Fleet token opens this view. Anonymous
    # throttling still applies, keyed on the client IP.
    authentication_classes: list[Any] = []
    permission_classes: list[Any] = []
    throttle_classes = [AnonRateThrottle]

    def get(self, request: Request) -> Response:
        expected = settings.FABRIC_FLEET_READ_TOKEN
        if not expected:
            raise Http404
        given = _bearer(request)
        if not given or not hmac.compare_digest(
            given.encode("utf-8"), expected.encode("utf-8")
        ):
            return Response(
                {"detail": "Authentication credentials were not provided."},
                status=status.HTTP_401_UNAUTHORIZED,
                headers={"WWW-Authenticate": "Bearer"},
            )
        agents = Agent.objects.order_by("name", "created_at")
        return Response(
            {"agents": FleetAgentSerializer(agents, many=True).data},
            headers={"Cache-Control": "no-store"},
        )
