"""The site runs as its own Unix user (OPERATIONS.md §3.31), checked on the files."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEFTOVERS = (
    "/var/www/django_websites",
    "sudo -u django",
    "User=django\n",
    "django:www-data",
)


def test_nothing_runs_as_django() -> None:
    for path in [*(ROOT / "deploy").rglob("*"), ROOT / ".github/workflows/deploy.yml"]:
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            for left in LEFTOVERS:
                assert left not in text, (path.name, left)


def test_units_run_as_fabric() -> None:
    for unit in ("fabric-asgi", "fabric-purge"):
        text = (ROOT / f"deploy/systemd/{unit}.service").read_text(encoding="utf-8")
        assert "User=fabric\nGroup=fabric\n" in text, unit
