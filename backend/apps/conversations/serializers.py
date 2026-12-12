from __future__ import annotations

from typing import Any

from rest_framework import serializers

from apps.agents.models import Agent
from apps.commands.serializers import resolve_owned_agent
from apps.conversations.models import Conversation, Message


class ConversationSerializer(serializers.ModelSerializer[Conversation]):
    id = serializers.UUIDField(read_only=True)
    agent = serializers.UUIDField(source="agent_id", read_only=True)

    class Meta:
        model = Conversation
        fields = [
            "id",
            "provider",
            "external_id",
            "title",
            "url",
            "working_directory",
            "agent",
            "created_at",
            "updated_at",
            "last_accessed_at",
        ]
        read_only_fields = [
            "id",
            "provider",
            "external_id",
            "url",
            "working_directory",
            "agent",
            "created_at",
            "updated_at",
            "last_accessed_at",
        ]


class ConversationCreateSerializer(serializers.Serializer[dict[str, Any]]):
    agent_id = serializers.UUIDField()
    provider = serializers.CharField(max_length=64, default="claude_code_local")
    title = serializers.CharField(max_length=255, required=False, allow_blank=True)

    def validate_agent_id(self, value: str) -> Agent:
        return resolve_owned_agent(self.context, value)


class MessageSerializer(serializers.ModelSerializer[Message]):
    id = serializers.UUIDField(read_only=True)
    conversation = serializers.UUIDField(source="conversation_id", read_only=True)
    command_id = serializers.UUIDField(read_only=True)

    class Meta:
        model = Message
        fields = [
            "id",
            "conversation",
            "command_id",
            "role",
            "content",
            "status",
            "external_id",
            "metadata",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "conversation",
            "command_id",
            "role",
            "status",
            "external_id",
            "metadata",
            "created_at",
            "updated_at",
        ]


class ConversationUpdateSerializer(serializers.Serializer[dict[str, Any]]):
    title = serializers.CharField(max_length=255, allow_blank=False)


#: Same set as the frontend's `CLAUDE_PERMISSION_MODES`; the PC's policy.toml
#: still has the last word on which of them it accepts.
CLAUDE_PERMISSION_MODES = (
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "default",
    "manual",
    "plan",
)


class MessageCreateSerializer(serializers.Serializer[dict[str, Any]]):
    content = serializers.CharField(allow_blank=False)
    permission_mode = serializers.ChoiceField(
        choices=CLAUDE_PERMISSION_MODES, required=False
    )
    working_directory = serializers.CharField(
        max_length=1024, required=False, allow_blank=True, trim_whitespace=True
    )
