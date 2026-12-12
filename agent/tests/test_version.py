"""The version the agent reports in `agent.hello` (shown by Fleet, via Fabric).

The package version alone never moves (the agent runs from an editable install
of the Fabric checkout), so the checkout's commit is what tells an outdated
agent from a current one: `<version>+g<12 hex>`, a PEP 440 local version.
"""

from __future__ import annotations

import json
import subprocess
from importlib import metadata
from pathlib import Path
from typing import Any, cast

import pytest
from websockets.asyncio.client import ClientConnection

from fabric_agent import version as version_module
from fabric_agent.application.config import AgentConfig
from fabric_agent.application.dispatcher import CommandDispatcher
from fabric_agent.application.registry import ProviderRegistry
from fabric_agent.transport.client import AgentWebSocketClient
from fabric_agent.version import agent_version, checkout_commit, package_version

SHA = "0123456789abcdef0123456789abcdef01234567"
WHICH = "fabric_agent.version.shutil.which"
RUN = "fabric_agent.version.subprocess.run"
METADATA_VERSION = "fabric_agent.version.metadata.version"


@pytest.fixture(autouse=True)
def _no_cache() -> Any:
    agent_version.cache_clear()
    yield
    agent_version.cache_clear()


def _fake_run(stdout: str, returncode: int = 0) -> Any:
    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert cmd[1] == "-C" and cmd[3:] == ["rev-parse", "HEAD"]
        assert kwargs["timeout"] <= 10
        assert kwargs["check"] is False
        assert kwargs["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0)
        return subprocess.CompletedProcess(cmd, returncode, stdout=stdout, stderr="")

    return run


def test_package_version_comes_from_the_installed_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(METADATA_VERSION, lambda name: "1.2.3")
    assert package_version() == "1.2.3"


def test_package_version_when_not_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    def missing(name: str) -> str:
        raise metadata.PackageNotFoundError(name)

    monkeypatch.setattr(METADATA_VERSION, missing)
    assert package_version() == "0+unknown"


def test_checkout_commit_reads_head(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(WHICH, lambda name: "/usr/bin/git")
    monkeypatch.setattr(RUN, _fake_run(SHA + "\n"))
    assert checkout_commit(Path("/repo")) == SHA


@pytest.mark.parametrize(
    ("stdout", "returncode"),
    [
        ("", 128),  # not a git checkout
        ("HEAD\n", 0),  # unborn branch
        ("0123; rm -rf /\n", 0),  # anything but 40 hex
        (SHA.upper(), 0),
    ],
)
def test_checkout_commit_rejects_anything_but_a_sha(
    monkeypatch: pytest.MonkeyPatch, stdout: str, returncode: int
) -> None:
    monkeypatch.setattr(WHICH, lambda name: "/usr/bin/git")
    monkeypatch.setattr(RUN, _fake_run(stdout, returncode))
    assert checkout_commit(Path("/repo")) is None


def test_checkout_commit_without_git(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(WHICH, lambda name: None)
    assert checkout_commit(Path("/repo")) is None


def test_checkout_commit_survives_a_failing_git(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def boom(cmd: list[str], **kwargs: Any) -> Any:
        raise subprocess.TimeoutExpired(cmd, 5)

    monkeypatch.setattr(WHICH, lambda name: "/usr/bin/git")
    monkeypatch.setattr(RUN, boom)
    assert checkout_commit(Path("/repo")) is None


def test_agent_version_appends_the_short_commit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(version_module, "package_version", lambda: "0.1.0")
    monkeypatch.setattr(version_module, "checkout_commit", lambda root=None: SHA)
    assert agent_version() == "0.1.0+g0123456789ab"
    # Fabric stores at most 64 characters.
    assert len(agent_version()) <= 64


def test_agent_version_without_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(version_module, "package_version", lambda: "0.1.0")
    monkeypatch.setattr(version_module, "checkout_commit", lambda root=None: None)
    assert agent_version() == "0.1.0"


async def test_hello_reports_the_agent_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(version_module, "package_version", lambda: "0.1.0")
    monkeypatch.setattr(version_module, "checkout_commit", lambda root=None: SHA)
    sent: list[str] = []

    class Socket:
        async def send(self, raw: str) -> None:
            sent.append(raw)

    client = AgentWebSocketClient(
        AgentConfig(
            server_ws_url="ws://example.invalid/ws/v1/agent/",
            agent_id="00000000-0000-4000-8000-000000000001",
            agent_token="token-1",
        ),
        cast(ProviderRegistry, object()),
        cast(CommandDispatcher, object()),
    )
    await client._send_hello(cast(ClientConnection, Socket()))
    hello = json.loads(sent[0])
    assert hello["type"] == "agent.hello"
    assert hello["payload"]["version"] == "0.1.0+g0123456789ab"
