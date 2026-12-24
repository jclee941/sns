import json
import os
import shutil
import subprocess
from pathlib import Path

RENDER_SCRIPT = Path(__file__).resolve().parent / "render_reciprocity.ts"

def resolve_bun():
    found = shutil.which("bun")
    if found:
        return found
    candidate = os.path.expanduser("~/.bun/bin/bun")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    raise FileNotFoundError("bun not found")

def render(context):
    payload = json.dumps(context.get("vars", {}), ensure_ascii=False)
    proc = subprocess.run(
        [resolve_bun(), "run", str(RENDER_SCRIPT)],
        input=payload,
        capture_output=True,
        text=True,
        check=True,
        timeout=20,
    )
    return proc.stdout
