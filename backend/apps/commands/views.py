from __future__ import annotations

from typing import Any

from django.core.exceptions import ValidationError
from django.utils import timezone
from rest_framework import response, serializers, status, viewsets
from rest_framework.decorators import action

from apps.agents.events import publish_command_updated
from apps.agents.services import (
    dispatch_command,
    dispatch_command_cancel,
    dispatch_permission_decision,
)
from apps.commands.models import (
    Command,
    CommandStatus,
    PermissionDecision,
    PermissionRequest,
)
from apps.commands.serializers import (
    CommandCreateSerializer,
    CommandSerializer,
    PermissionDecisionSerializer,
    PermissionRequestSerializer,
)
from apps.commands.services import reap_stale_commands
from apps.conversations.services import sync_message_for_command_failed


class CommandViewSet(viewsets.GenericViewSet[Command]):
    queryset = Command.objects.select_related("agent", "conversation").prefetch_related(
        "events", "permission_requests"
    )

    def get_queryset(self) -> Any:
        # Opportunistic reaping: Fabric has no scheduler, and a stuck command
        # must not survive a page refresh.
        reap_stale_commands()
        return (
            super()
            .get_queryset()
            .filter(requested_by_id=self.request.user.id)
            .order_by("-created_at")
        )

    def get_serializer_class(self) -> type[serializers.BaseSerializer[Any]]:
        if self.action == "create":
            return CommandCreateSerializer
        return CommandSerializer

    def list(self, request: Any) -> response.Response:
        serializer = CommandSerializer(
            self.get_queryset(),
            many=True,
        )
        return response.Response(serializer.data)

    def retrieve(self, request: Any, pk: str | None = None) -> response.Response:
        serializer = CommandSerializer(self.get_object())
        return response.Response(serializer.data)

    def create(self, request: Any) -> response.Response:
        serializer = CommandCreateSerializer(
            data=request.data,
            context=self.get_serializer_context(),
        )
        serializer.is_valid(raise_exception=True)
        command = Command.objects.create(
            requested_by=request.user,
            agent=serializer.validated_data["agent"],
            conversation=serializer.validated_data.get("conversation"),
            provider=serializer.validated_data["provider"],
            action=serializer.validated_data["action"],
            payload=serializer.validated_data["payload"],
            timeout_seconds=serializer.validated_data["timeout_seconds"],
        )
        dispatch_command(command)
        output = CommandSerializer(command)
        return response.Response(output.data, status=status.HTTP_201_CREATED)

    @action(
        detail=True,
        methods=["post"],
        url_path="permissions/(?P<request_id>[^/.]+)",
    )
    def permissions(
        self,
        request: Any,
        pk: str | None = None,
        request_id: str | None = None,
    ) -> response.Response:
        """Answer a tool-approval question Claude Code is blocked on."""
        command = self.get_object()
        serializer = PermissionDecisionSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        try:
            permission_request = command.permission_requests.get(
                request_id=str(request_id)
            )
        except (PermissionRequest.DoesNotExist, ValidationError, ValueError):
            return response.Response(
                {"detail": "Unknown permission request."},
                status=status.HTTP_404_NOT_FOUND,
            )

        # Atomic decision (M2): the conditional UPDATE is the only gate. Of two
        # concurrent answers, exactly one flips the row out of `pending`; the
        # other gets 409 and relays nothing to the agent.
        allowed = serializer.validated_data["behavior"] == "allow"
        now = timezone.now()
        decided = PermissionRequest.objects.filter(
            pk=permission_request.pk, decision=PermissionDecision.PENDING
        ).update(
            decision=(
                PermissionDecision.ALLOWED if allowed else PermissionDecision.DENIED
            ),
            decision_message=serializer.validated_data["message"],
            decided_by=request.user,
            decided_at=now,
        )
        permission_request.refresh_from_db()
        if decided != 1:
            return response.Response(
                {"detail": f"Already {permission_request.decision}."},
                status=status.HTTP_409_CONFLICT,
            )

        dispatch_permission_decision(
            command,
            request_id=str(permission_request.request_id),
            allowed=allowed,
            message=permission_request.decision_message,
            fingerprint=permission_request.fingerprint,
        )

        # The agent drives the command back to `running` when the turn resumes;
        # reflecting it here keeps the UI from looking stuck in the meantime.
        # `started_at` restarts too: the operator's thinking time must not eat
        # into the command's own timeout budget. Conditional as well, so a
        # command that finished in the meantime is never resurrected.
        resumed = Command.objects.filter(
            pk=command.pk, status=CommandStatus.WAITING_USER_ACTION
        ).update(status=CommandStatus.RUNNING, started_at=now, updated_at=now)
        if resumed:
            command.refresh_from_db()
            publish_command_updated(command)

        return response.Response(PermissionRequestSerializer(permission_request).data)

    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request: Any, pk: str | None = None) -> response.Response:
        command = self.get_object()

        if command.status == CommandStatus.PENDING:
            command.status = CommandStatus.CANCELLED
            command.error = "Command cancelled"
            command.save(update_fields=["status", "error", "updated_at"])
            publish_command_updated(command)
            return response.Response(CommandSerializer(command).data)

        in_flight = command.status in {
            CommandStatus.DISPATCHED,
            CommandStatus.RUNNING,
            CommandStatus.WAITING_USER_ACTION,
        }
        if in_flight and not command.agent.active_channel:
            # The agent is away: a cancel sent now would be lost. End the turn
            # here; the agent's next hello gets it cancelled on the PC.
            command.status = CommandStatus.CANCELLED
            command.error = "Command cancelled"
            command.finished_at = timezone.now()
            command.save(update_fields=["status", "error", "finished_at", "updated_at"])
            sync_message_for_command_failed(command)
            publish_command_updated(command)
            return response.Response(CommandSerializer(command).data)

        if in_flight:
            dispatch_command_cancel(command)
            return response.Response(
                {"id": str(command.id), "status": command.status},
                status=status.HTTP_202_ACCEPTED,
            )

        return response.Response(
            {"detail": f"Command cannot be cancelled from status {command.status}."},
            status=status.HTTP_400_BAD_REQUEST,
        )
