"""OpenCLI Browser Bridge connectivity helpers.

Only connectivity checks live here. All platform queries go through
`wangfengqi.providers`, which enforces the automation policy.
"""
from __future__ import annotations

import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTENSION_DIR = ROOT / "third_party" / "opencli-extension"


def _opencli_command(args: list[str]) -> list[str]:
    """Prefer node over the .cmd shim; the shim routes through cmd.exe."""
    entry = _node_entry()
    node = shutil.which("node")
    if entry is not None and node:
        return [node, str(entry), *args]
    found = shutil.which("opencli")
    if found:
        return [found, *args]
    found = shutil.which("opencli.cmd")
    if not found:
        return []
    return ["cmd.exe", "/c", found, *args]


def _node_entry() -> Path | None:
    import os

    appdata = os.environ.get("APPDATA")
    if not appdata:
        return None
    entry = (Path(appdata) / "npm" / "node_modules" / "@jackwener" / "opencli"
             / "dist" / "src" / "main.js")
    return entry if entry.exists() else None


def doctor_text() -> str:
    """Run `opencli doctor` and return its combined output as text."""
    import os
    import subprocess

    command = _opencli_command(["doctor"])
    if not command:
        return "未找到 opencli。请安装：npm install -g @jackwener/opencli"
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=40,
            check=False,
            shell=False,
            cwd=str(ROOT),
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
    except subprocess.TimeoutExpired:
        return "opencli doctor 超时。"
    return ((completed.stdout or "") + (completed.stderr or "")).strip()


def extension_connected(text: str | None = None) -> bool:
    output = text if text is not None else doctor_text()
    lowered = output.lower()
    if "extension: not connected" in lowered or "[missing] extension" in lowered:
        return False
    if "extension not connected" in lowered:
        return False
    return ("[OK] Extension" in output or "Extension: connected" in output
            or "extension: connected" in lowered)
