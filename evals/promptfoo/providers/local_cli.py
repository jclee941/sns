#!/usr/bin/env python3
import os
import shutil
import subprocess
import sys

def resolve_bin(name):
    found = shutil.which(name)
    if found:
        return found
    candidate = os.path.expanduser(f"~/.local/bin/{name}")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    raise FileNotFoundError(f"CLI not found: {name}")

def main():
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: local_cli.py <agy|claude|codex> <prompt>\n")
        return 2
    harness, prompt = sys.argv[1], sys.argv[2]
    binary = resolve_bin(harness)
    if harness == "agy":
        cmd = [binary, "--disable-slash-commands", "--print-timeout", "45s", "-p", prompt]
    elif harness == "claude":
        cmd = [binary, "-p", prompt, "--no-session-persistence", "--tools", ""]
    elif harness == "codex":
        cmd = [binary, "exec", "--skip-git-repo-check", "--sandbox", "read-only", prompt]
    else:
        sys.stderr.write(f"Unsupported harness: {harness}\n")
        return 2
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    out = proc.stdout.strip()
    if proc.returncode != 0 and not out:
        sys.stderr.write(proc.stderr.strip() or f"{harness} exited {proc.returncode}\n")
        return proc.returncode
    sys.stdout.write(out)
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
