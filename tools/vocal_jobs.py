"""Loopback-only bridge to the optional vocal worker."""
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from collections import OrderedDict
from pathlib import Path

MAX_UPLOAD = 100 * 1024 * 1024
ASSETS = {"vocals.wav", "instrumental.wav", "pitch.json"}


class VocalJobs:
    def __init__(self):
        self.cache = tempfile.TemporaryDirectory(prefix="songline-vocals-")
        self.lock = threading.Lock()
        self.results = OrderedDict()
        self.active = None

    def close(self):
        with self.lock:
            if self.active:
                self.stop()
            self.cache.cleanup()

    def stop(self):
        _, folder, process = self.active
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        shutil.rmtree(folder, ignore_errors=True)
        self.active = None

    def collect(self):
        if not self.active:
            return
        key, folder, process = self.active
        if process.poll() is None:
            return
        self.active = None
        if process.returncode:
            log = folder / "worker.log"
            with log.open("rb") as stream:
                stream.seek(max(0, log.stat().st_size - 4000))
                print(stream.read().decode(errors="replace"), file=sys.stderr)
        if process.returncode == 0 and all((folder / f).is_file() for f in ASSETS):
            self.results[key] = folder
            while len(self.results) > 3:
                _, old = self.results.popitem(last=False)
                shutil.rmtree(old)

    def start(self, handler, length, suffix):
        with self.lock:
            self.collect()
            if self.active:
                return handler.send_json({"error": "Another vocal extraction is running."}, 409)
            folder = Path(tempfile.mkdtemp(dir=self.cache.name))
            source = folder / ("source." + suffix)
            digest = hashlib.sha256()
            try:
                with source.open("wb") as target:
                    remaining = length
                    while remaining:
                        chunk = handler.rfile.read(min(remaining, 65536))
                        if not chunk:
                            raise ValueError("The upload ended early.")
                        remaining -= len(chunk)
                        digest.update(chunk)
                        target.write(chunk)
                key = digest.hexdigest() + "." + suffix
                if key in self.results:
                    self.results.move_to_end(key)
                    return handler.send_json({"id": key}, 202)
                # Retain only the latest failure message.
                for old in Path(self.cache.name).iterdir():
                    if old != folder and old not in self.results.values():
                        shutil.rmtree(old)
                with (folder / "worker.log").open("wb") as log:
                    process = subprocess.Popen(
                        [sys.executable, str(Path(__file__).with_name("vocal_worker.py")), str(source)],
                        stdout=log, stderr=subprocess.STDOUT,
                    )
                self.active = key, folder, process
                (folder / "job").write_text(key)
                return handler.send_json({"id": key}, 202)
            except (OSError, ValueError):
                return handler.send_json({"error": "Could not receive the file or start extraction."}, 400)
            finally:
                if not self.active or self.active[1] != folder:
                    shutil.rmtree(folder, ignore_errors=True)

    def route(self, handler, path):
        # A custom header blocks cross-origin form submissions. The serving
        # address is validated separately to exclude DNS-rebound hosts.
        if handler.headers.get("X-Songline") != "vocals" or handler.headers.get("Host") not in handler.vocal_hosts:
            return handler.send_json({"error": "Vocal extraction requires the local Songline server."}, 403)
        if path == "/api/vocal" and handler.command == "GET":
            return handler.send_json({"available": True})
        if path == "/api/vocal" and handler.command == "POST":
            suffix = handler.headers.get("X-Audio-Format")
            length = handler.headers.get("Content-Length", "")
            if suffix not in {"mp3", "wav"} or not re.fullmatch(r"[0-9]{1,9}", length):
                return handler.send_json({"error": "Upload an MP3 or WAV."}, 400)
            if not 0 < int(length) <= MAX_UPLOAD:
                return handler.send_json({"error": "Choose an audio file under 100 MB."}, 413)
            handler.connection.settimeout(30)
            return self.start(handler, int(length), suffix)
        match = re.fullmatch(r"/api/vocal/([a-f0-9]{64}\.(?:mp3|wav))(?:/([a-z.]+))?", path)
        if not match:
            return handler.send_json({"error": "Unknown vocal request."}, 404)
        key, asset = match.groups()
        with self.lock:
            self.collect()
            if handler.command == "DELETE" and not asset:
                if self.active and self.active[0] == key:
                    self.stop()
                return handler.send_json({"stage": "Cancelled"})
            if handler.command != "GET":
                return handler.send_json({"error": "Unknown vocal request."}, 405)
            if key in self.results:
                if not asset:
                    return handler.send_json({"ready": True})
                if asset in ASSETS:
                    stream = (self.results[key] / asset).open("rb")
                else:
                    return handler.send_json({"error": "Unknown vocal file."}, 404)
            elif self.active and self.active[0] == key and not asset:
                stage = self.active[1] / "stage"
                return handler.send_json({"stage": stage.read_text() if stage.exists() else "Starting extraction…"})
            else:
                for folder in Path(self.cache.name).iterdir():
                    job = folder / "job"
                    if job.exists() and job.read_text() == key:
                        error = folder / "error"
                        return handler.send_json({"error": error.read_text() if error.exists()
                                                  else "Extraction stopped unexpectedly. Check the server log."}, 422)
                return handler.send_json({"error": "Extraction expired or was cancelled."}, 404)
        with stream:
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json" if asset == "pitch.json" else "audio/wav")
            handler.send_header("Cache-Control", "no-store")
            handler.send_header("Content-Length", str(os.fstat(stream.fileno()).st_size))
            handler.end_headers()
            shutil.copyfileobj(stream, handler.wfile)
