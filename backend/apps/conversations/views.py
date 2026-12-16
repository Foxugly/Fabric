from __future__ import annotations

from typing import Any
from uuid import UUID

from django.db import transaction
from django.http import Http404
from django.shortcuts import get_object_or_404
from rest_framework import response, serializers, status, viewsets

from apps.agents.services import dispatch_command
from apps.agents.views import visible_agents_for
from apps.commands.models import Command, CommandStatus
from apps.conversations.models import Conversation, Message
from apps.conversations.serializers import (
    ConversationCreateSerializer,
    ConversationSerializer,
    ConversationUpdateSerializer,
    MessageCreateSerializer,
    MessageSerializer,
)
from apps.conversations.services import create_message_pair_for_command

PROVIDER_ACTIONS: dict[str, str] = {
    "echo": "echo.message.send",
    "claude_code_local": "claude_code_local.message.send",
}
#: Caps a whole turn on the PC at 60 min, the agent's maximum. Silence is not
#: a reason to stop: a long tool call or long thinking streams nothing. The
#: agent is the authority (an up-to-date agent does not count the time spent
#: waiting for an approval); the reaper only catches an agent that went quiet
#: for good, `timeout_seconds` + grace after the start or the last approval.
CONVERSATION_TIMEOUT_SECONDS = 3600
#: Same default as the terminal. The PC's `policy.toml` has the last word: a
#: mode it does not list makes the turn fail with `policy_refused`.
CLAUDE_DEFAULT_PERMISSION_MODE = "bypassPermissions"
#: A conversation whose turn is still on the PC cannot be deleted: the agent's
#: answer would arrive for a command that no longer exists.
IN_FLIGHT_STATUSES = (
    CommandStatus.PENDING,
    CommandStatus.DISPATCHED,
    CommandStatus.RUNNING,
    CommandStatus.WAITING_USER_ACTION,
)


def _build_payload(
    conversation: Conversation,
    content: str,
    *,
    permission_mode: str | None = None,
    working_directory: str = "",
) -> dict[str, Any]:
    """Carry the provider session forward so a conversation is really one thread.

    `Conversation.external_id` holds the upstream session id (the Claude Code
    `session_id`). Without it every message would start a brand new session and
    the conversation would only look continuous in Fabric's own database.
    """
    payload: dict[str, Any] = {"text": content}
    if conversation.provider == "claude_code_local":
        payload["permission_mode"] = permission_mode or CLAUDE_DEFAULT_PERMISSION_MODE
        if working_directory:
            payload["working_directory"] = working_directory
    if conversation.external_id:
        payload["session_id"] = conversation.external_id
    return payload


class ConversationViewSet(viewsets.GenericViewSet[Conversation]):
    serializer_class = ConversationSerializer

    def get_queryset(self) -> Any:
        return Conversation.objects.filter(
            owner_id=self.request.user.id
        ).select_related("agent")

    def get_serializer_class(self) -> type[serializers.BaseSerializer[Any]]:
        if self.action == "create":
            return ConversationCreateSerializer
        return ConversationSerializer

    def list(self, request: Any) -> response.Response:
        serializer = ConversationSerializer(self.get_queryset(), many=True)
        return response.Response(serializer.data)

    def retrieve(self, request: Any, pk: str | None = None) -> response.Response:
        serializer = ConversationSerializer(self.get_object())
        return response.Response(serializer.data)

    def create(self, request: Any) -> response.Response:
        serializer = ConversationCreateSerializer(
            data=request.data,
            context=self.get_serializer_context(),
        )
        serializer.is_valid(raise_exception=True)
        agent = serializer.validated_data["agent_id"]
        conversation = Conversation.objects.create(
            owner=request.user,
            agent=agent,
            provider=serializer.validated_data["provider"],
            title=serializer.validated_data.get("title") or "New conversation",
        )
        output = ConversationSerializer(conversation)
        return response.Response(output.data, status=status.HTTP_201_CREATED)

    def partial_update(self, request: Any, pk: str | None = None) -> response.Response:
        conversation = self.get_object()
        serializer = ConversationUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        conversation.title = serializer.validated_data["title"]
        conversation.save(update_fields=["title", "updated_at"])
        return response.Response(ConversationSerializer(conversation).data)

    def destroy(self, request: Any, pk: str | None = None) -> response.Response:
        conversation = self.get_object()
        if conversation.commands.filter(status__in=IN_FLIGHT_STATUSES).exists():
            return response.Response(
                {"detail": "A turn is still running in this conversation."},
                status=status.HTTP_409_CONFLICT,
            )
        conversation.delete()
        return response.Response(status=status.HTTP_204_NO_CONTENT)


class MessageViewSet(viewsets.GenericViewSet[Message]):
    serializer_class = MessageSerializer

    def get_queryset(self) -> Any:
        conversation_id = self.kwargs["conversation_pk"]
        return Message.objects.filter(
            conversation__owner_id=self.request.user.id,
            conversation_id=conversation_id,
        ).select_related("conversation", "command")

    def list(
        self, request: Any, conversation_pk: UUID | None = None
    ) -> response.Response:
        serializer = MessageSerializer(self.get_queryset(), many=True)
        return response.Response(serializer.data)

    def create(
        self, request: Any, conversation_pk: UUID | None = None
    ) -> response.Response:
        serializer = MessageCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        if conversation_pk is None:
            raise serializers.ValidationError(
                {"conversation": "Conversation is required"}
            )
        conversation = get_object_or_404(
            Conversation, id=conversation_pk, owner_id=request.user.id
        )
        # The PC may have changed hands since the conversation began.
        if (
            not visible_agents_for(request.user)
            .filter(id=conversation.agent_id)
            .exists()
        ):
            raise Http404
        action = PROVIDER_ACTIONS.get(conversation.provider)
        if action is None:
            raise serializers.ValidationError(
                {"provider": f"Unsupported provider {conversation.provider}"}
            )

        working_directory = serializer.validated_data.get("working_directory", "")
        with transaction.atomic():
            command = Command.objects.create(
                requested_by=request.user,
                agent=conversation.agent,
                conversation=conversation,
                provider=conversation.provider,
                action=action,
                payload=_build_payload(
                    conversation,
                    serializer.validated_data["content"],
                    permission_mode=serializer.validated_data.get("permission_mode"),
                    working_directory=working_directory,
                ),
                timeout_seconds=CONVERSATION_TIMEOUT_SECONDS,
            )
            create_message_pair_for_command(
                conversation_id=str(conversation.id),
                user_content=serializer.validated_data["content"],
                command=command,
            )
            if conversation.working_directory != working_directory:
                conversation.working_directory = working_directory
                conversation.save(update_fields=["working_directory", "updated_at"])
        dispatch_command(command)
        output = MessageSerializer(command.assistant_message)
        return response.Response(
            {
                "message": output.data,
                "command_id": str(command.id),
                "status": command.status,
            },
            status=status.HTTP_201_CREATED,
        )
