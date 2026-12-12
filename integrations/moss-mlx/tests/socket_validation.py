"""Use a freshly extracted bundle with an injected scripted recognizer and ephemeral auth."""
import hashlib
import json
import os
from pathlib import Path
import resource
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import wave

import uvicorn

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
PACKAGE = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(PACKAGE))
from service import PORT, make_app, private_key
from inference import SR, InferenceError


def fixture(root):
    with wave.open(str(root / "long.wav"), "wb") as writer:
        writer.setparams((1, 2, SR, 0, "NONE", ""))
        second = (b"\x00\x12" * 2000 + b"\x00\x00" * 2000) * 4
        for _ in range(7200):
            writer.writeframesraw(second)
    subprocess.run(["/opt/homebrew/bin/ffmpeg", "-v", "error", "-i", str(root / "long.wav"),
                    "-t", "5", "-c:a", "aac", str(root / "small.m4a")], check=True)
    subprocess.run([str(REPO / "node_modules/.bin/esbuild"), str(HERE / "client.ts"), "--bundle", "--platform=node",
                    "--format=esm", "--outfile=" + str(root / "client.mjs")], cwd=REPO, check=True)


class ScriptedInference:
    loads = peak = 0

    def __init__(self):
        self.calls = []
        self.failed = False
        self.peak_disk_bytes = 0

    def __call__(self, job, left, right, cancel):
        self.peak_disk_bytes = max(self.peak_disk_bytes, sum(
            path.stat().st_size for path in root.joinpath("jobs").rglob("*") if path.is_file()))
        self.calls.append([left, right])
        assert right - left <= 1800 * SR
        if len(self.calls) == 4 and not self.failed:
            self.failed = True
            raise InferenceError("incomplete")
        index = len(self.calls) - int(self.failed)
        return [dict(start=a, end=a + 0.7, text=f"speech {index} test {a}", speaker_id="S0")
                for a in range(1, int((right-left)/SR)-1, 40)]

    def close(self):
        pass


def invoke(phase, infer):
    app = make_app(root, secrets.token_hex(16), infer)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=PORT,
                                          access_log=False, log_level="error", ws="none"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started:
            if not thread.is_alive() or time.monotonic() > deadline:
                raise RuntimeError("test port unavailable")
            time.sleep(0.05)
        subprocess.run(["node", str(root / "client.mjs"), str(root), phase], cwd=REPO,
                       input=private_key(root), timeout=300, check=True)
    finally:
        server.should_exit = True
        thread.join(timeout=30)
        assert not thread.is_alive()


if __name__ == "__main__":
    os.umask(0o077)
    started = time.monotonic()
    files = json.loads((PACKAGE / "bundle-manifest.json").read_text())["files"]
    for name, checksum in files.items():
        assert hashlib.sha256((PACKAGE / name).read_bytes()).hexdigest() == checksum
    with tempfile.TemporaryDirectory(dir=PACKAGE.parent) as tmp:
        root = Path(tmp)
        fixture(root)
        fake = ScriptedInference()
        invoke("first", fake)
        invoke("resume", fake)
        assert len(fake.calls) == 12
        assert fake.calls[3] == fake.calls[4]
        assert all(fake.calls.count(call) == 1 for call in fake.calls[:3])
        assert not list((root / "jobs").iterdir())
        report = dict(recognizer="scripted", real_audio_seconds=7200, real_asr=False,
                      bundle_manifest_sha256=hashlib.sha256((PACKAGE / "bundle-manifest.json").read_bytes()).hexdigest(),
                      protocol="HTTP, TypeScript LocalOpenAICompatibleProvider",
                      ms=round((time.monotonic()-started)*1000), python_rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                      peak_job_disk_bytes=fake.peak_disk_bytes, windows=fake.calls[:7], extra_m4a=5, replayed=0,
                      markdown_sha256=hashlib.sha256((root / "long.transcript.md").read_bytes()).hexdigest())
        print(json.dumps(report, indent=2))
        (PACKAGE.parent / "protocol-report.json").write_text(json.dumps(report, indent=2) + "\n")
