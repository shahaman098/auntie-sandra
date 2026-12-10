#!/usr/bin/env python3
"""Collect the project key using the Mac's hidden-input dialog."""
import os
from pathlib import Path
import subprocess
import tempfile

os.umask(0o077)
folder = Path.home() / "Library/Application Support/Auntie Sandra"
folder.mkdir(parents=True, exist_ok=True)
dialog = '''set answer to display dialog "Enter the OpenAI API key for Auntie Sandra. It will be stored privately on this Mac for screen reactions and audio." with title "Auntie Sandra · OpenAI setup" default answer "" with hidden answer buttons {"Cancel", "Save key"} default button "Save key"
return text returned of answer'''
result = subprocess.run(["osascript", "-e", dialog], capture_output=True, text=True)
if result.returncode:
    raise SystemExit("Key entry cancelled or unavailable.")
key = result.stdout.strip()
if not key.startswith("sk-") or any(c.isspace() for c in key):
    raise SystemExit("The entry did not look like an OpenAI API key.")
with tempfile.NamedTemporaryFile(dir=folder, delete=False) as handle:
    handle.write(key.encode())
os.replace(handle.name, folder / "openai-key")
print("OpenAI key saved on this Mac.")
