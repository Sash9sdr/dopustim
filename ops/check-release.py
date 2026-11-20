"""Exercise the catalog and session endpoint on an isolated demo instance."""

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.error import URLError
from urllib.request import urlopen


root = Path(__file__).resolve().parents[1]
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
origin = f"http://127.0.0.1:{port}"

with TemporaryDirectory(prefix="dopustim-release-") as data:
    # Run the check without credentials for external services.
    env = {key: value for key, value in os.environ.items() if key != "POLZA_API_KEY"}
    args = [
        sys.executable, "-B", str(root / "app" / "start-site.py"),
        "--demo", "--port", str(port), "--data", data,
    ]
    with subprocess.Popen(args, cwd=root, env=env) as app:
        try:
            for _ in range(40):
                try:
                    with urlopen(origin + "/api/session", timeout=1) as response:
                        assert json.load(response) == {"email": None, "demo": True}
                    break
                except URLError:
                    if app.poll() is not None:
                        raise
                    time.sleep(0.15)
            else:
                raise RuntimeError("Application did not become ready")

            with urlopen(origin + "/", timeout=5) as response:
                page = response.read().decode("utf-8")
                assert "Советский Новый год" in page
                assert "Рождество в Хогвартсе" in page
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=5)
