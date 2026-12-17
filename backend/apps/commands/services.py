from __future__ import annotations

import logging
from datetime import datetime, timedelta

from django.conf import settings
from django.utils import timezone

from apps.agents.events import publish_command_updated
from apps.agents.models import Agent
from apps.commands.models import (
    Command,
    CommandStatus,
    PermissionDecision,
    PermissionRequest,
)
from apps.commands.notifications import notify_agent_offline
from apps.conversations.services import sync_message_for_command_failed

LOGGER = logging.getLogger(__name__)

#: `waiting_user_action` is deliberately absent: a command blocked on a human
#: approval must not be killed by the clock. It ends when the operator answers,
#: cancels, or the agent disconnects.
ACTIVE_STATUSES = (
    CommandStatus.DISPATCHED,
    CommandStatus.RUNNING,
)


def reap_stale_commands(*, agent_id: str | None = None) -> int:
    """Time out commands whose agent stopped reporting.

    Fabric has no scheduler, so this runs opportunistically whenever commands
    are read. Without it a command whose agent was killed mid-turn stays
    `running` forever and the terminal stays locked on it.

    The deadline is per-command (`timeout_seconds` plus a grace period) and the
    set of active commands is tiny, so filtering in Python keeps this portable
    across SQLite and PostgreSQL.
    """
    grace = timedelta(seconds=settings.FABRIC_COMMAND_GRACE_SECONDS)
    now = timezone.now()

    active = Command.objects.filter(status__in=ACTIVE_STATUSES)
    if agent_id is not None:
        active = active.filter(agent_id=agent_id)

    reaped = _fail_commands_of_lost_agents(now, agent_id=agent_id)
    for command in list(active):
        started_at = command.started_at or command.created_at
        deadline = started_at + timedelta(seconds=command.timeout_seconds) + grace
        if now <= deadline:
            continue

        command.status = CommandStatus.TIMED_OUT
        command.error = (
            f"No response from the agent within {command.timeout_seconds}s "
            f"(+{settings.FABRIC_COMMAND_GRACE_SECONDS}s grace)"
        )
        command.finished_at = now
        command.save(update_fields=["status", "error", "finished_at", "updated_at"])
        sync_message_for_command_failed(command)
        publish_command_updated(command)
        reaped += 1

    if reaped:
        LOGGER.info("Timed out %s stale command(s)", reaped)
    return reaped


#: Every status a command can be in while its agent works on it.
IN_FLIGHT_STATUSES = (*ACTIVE_STATUSES, CommandStatus.WAITING_USER_ACTION)

DISCONNECTED_ERROR = "Agent disconnected before the command completed"


def fail_in_flight_commands(
    agent: Agent,
    *,
    keep: frozenset[str] = frozenset(),
    among: frozenset[str] | None = None,
) -> int:
    """Fail the agent's turns in flight, except those it says it still runs.

    Nothing will ever report on them again: they must not stay `running`.
    `among`, when given, limits this to those ids.
    """
    in_flight = [
        command
        for command in Command.objects.filter(
            agent=agent, status__in=IN_FLIGHT_STATUSES
        )
        if str(command.id) not in keep
        and (among is None or str(command.id) in among)
    ]
    for command in in_flight:
        command.status = CommandStatus.FAILED
        command.error = DISCONNECTED_ERROR
        command.finished_at = timezone.now()
        command.save(update_fields=["status", "error", "finished_at", "updated_at"])
        sync_message_for_command_failed(command)
        publish_command_updated(command)
    if in_flight:
        notify_agent_offline(agent, len(in_flight))
    return len(in_flight)


def resume_commands(agent: Agent, command_ids: frozenset[str]) -> None:
    """The agent is back and still runs these turns: let them carry on.

    An approval asked before the drop was answered by the agent itself (denied:
    nobody could reply while the socket was down). Its row expires and the turn
    is `running` again, or its completion would be refused from
    `waiting_user_action`.
    """
    waiting = Command.objects.filter(
        agent=agent,
        id__in=command_ids,
        status=CommandStatus.WAITING_USER_ACTION,
    )
    for command in waiting:
        PermissionRequest.objects.filter(
            command=command, decision=PermissionDecision.PENDING
        ).update(decision=PermissionDecision.EXPIRED, decided_at=timezone.now())
        command.status = CommandStatus.RUNNING
        command.save(update_fields=["status", "updated_at"])
        publish_command_updated(command)


def _fail_commands_of_lost_agents(now: datetime, *, agent_id: str | None) -> int:
    """Agents gone longer than the reconnect grace will not resume anything."""
    cutoff = now - timedelta(seconds=settings.FABRIC_AGENT_RECONNECT_GRACE_SECONDS)
    lost = Agent.objects.filter(disconnected_at__lt=cutoff, active_channel="")
    if agent_id is not None:
        lost = lost.filter(id=agent_id)
    return sum(fail_in_flight_commands(agent) for agent in lost)
