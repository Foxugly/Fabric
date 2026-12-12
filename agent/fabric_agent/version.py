"""The version the agent reports in `agent.hello`.

The agent runs from an editable install of the Fabric checkout, so the package
version (`pyproject.toml`) rarely moves while the code does. The checkout's
commit is appended as a PEP 440 local version, `<version>+g<12 hex>`: Fabric
stores it as the agent's version and Fleet compares it with the repository's
`main` to tell an outdated agent from a current one.

Computed once per process: it describes the code that was loaded at start-up,
not a `git pull` made since (which needs a restart to take effect anyway).
"""

from __future__ import annotations

import functools
import re
import shutil
import subprocess
from importlib import metadata
from pathlib import Path

DISTRIBUTION = "fabric-agent"
#: Short enough to keep the stored version readable, long enough to be unique.
SHORT_SHA = 12
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_REPO_ROOT = Path(__file__).resolve().parents[2]
_GIT_TIMEOUT_SECONDS = 5


def package_version() -> str:
    try:
        return metadata.version(DISTRIBUTION)
    except metadata.PackageNotFoundError:
        return "0+unknown"


def checkout_commit(root: Path | None = None) -> str | None:
    """HEAD of the checkout the agent runs from; None when it cannot be read."""
    git = shutil.which("git")
    if git is None:
        return None
    try:
        proc = subprocess.run(
            [git, "-C", str(root or _REPO_ROOT), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=_GIT_TIMEOUT_SECONDS,
            check=False,
            # The agent runs under pythonw.exe: without this flag, git.exe would
            # flash a console window at every start-up. 0 outside Windows.
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    sha = proc.stdout.strip()
    if proc.returncode != 0 or not _SHA_RE.match(sha):
        return None
    return sha


@functools.cache
def agent_version() -> str:
    version = package_version()
    commit = checkout_commit()
    return f"{version}+g{commit[:SHORT_SHA]}" if commit else version
