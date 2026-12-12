"""The only process importing MLX runs offline, behind the shared exclusive lock."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import time

MODEL = "OpenMOSS-Team/MOSS-Transcribe-Diarize"
REVISION = "10304d926740cf5a5cee05a268086e3265197910"
MANIFEST_SHA = "41c7fc08e54c1797fcfef039a21b200e2c997549b7c2ee29e9621d73d1a95db7"
MODEL_ROOT = Path.home() / ".local/share/echo-notes-local-asr/test-install/moss-mlx"
WEIGHTS = MODEL_ROOT / "MOSS-Transcribe-Diarize-MLX"
LOCK = Path.home() / ".local/share/echo-notes/mlx-inference.lock"
MAX_SECONDS = 1800
SR = 16000


def verify():
    manifest = (MODEL_ROOT / "runtime-manifest.json").read_bytes()
    if hashlib.sha256(manifest).hexdigest() != MANIFEST_SHA:
        raise ValueError("模型清单校验失败")
    data = json.loads(manifest)
    expected = {item["name"] for item in data["files"]}
    if (data["id"] != MODEL or data["revision"] != REVISION or WEIGHTS.is_symlink()
            or {p.name for p in WEIGHTS.iterdir()} != expected):
        raise ValueError("模型修订不匹配")
    for item in data["files"]:
        path = WEIGHTS / item["name"]
        if path.is_symlink() or not path.is_file() or path.stat().st_size != item["bytes"]:
            raise ValueError("模型文件不完整")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != item["sha256"]:
                raise ValueError("模型文件校验失败")


class InferenceError(Exception):
    """Only the fixed error code crosses the child boundary."""


def generate(model, pcm):
    from mlx_audio.stt.models.moss_transcribe_diarize.moss_transcribe_diarize import TRANSCRIPT_SEGMENT_RE
    budget = max(2048, min(20000, int(len(pcm) / SR * 12) + 512))
    result = model.generate(pcm, temperature=0.0, max_tokens=budget, prefill_step_size=512)
    if result.generation_tokens >= budget:
        raise InferenceError("truncated")
    if (not result.segments or len(TRANSCRIPT_SEGMENT_RE.findall(result.text)) != len(result.segments)
            or TRANSCRIPT_SEGMENT_RE.sub("", result.text).strip()):
        raise InferenceError("incomplete")
    return result.segments


def serve():
    os.umask(0o077)
    os.environ.update(HF_HOME=str(Path.cwd() / "offline"), HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                      HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1", TOKENIZERS_PARALLELISM="false")
    with LOCK.open("rb") as lock, contextlib.redirect_stdout(sys.stderr):
        output = sys.__stdout__
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('{"error":"busy"}', file=output, flush=True)
            return
        verify()
        import mlx.core as mx
        import numpy as np
        from mlx_audio.stt.utils import load_model
        mx.set_cache_limit(256 * 1024**2)
        mx.set_memory_limit(7 * 1024**3)
        model = load_model(WEIGHTS, strict=True)
        print('{"loaded":true}', file=output, flush=True)
        for line in sys.stdin:
            job, start, end = json.loads(line)
            if not re.fullmatch(r"[a-f0-9]{32}", job) or not 0 <= start < end <= start + MAX_SECONDS * SR:
                raise ValueError("window")
            pcm = np.memmap(Path("jobs") / job / "decoded.f32le", mode="r",
                            dtype="<f4", offset=start * 4, shape=(end-start,))
            try:
                result = {"segments": generate(model, np.array(pcm)), "peak": mx.get_peak_memory()}
            except InferenceError as exc:
                result = {"error": str(exc)}
            except Exception:
                result = {"error": "inference"}
            finally:
                del pcm
                mx.clear_cache()
            print(json.dumps(result, allow_nan=False), file=output, flush=True)
            del result


class ResidentWorker:
    def __init__(self, root):
        self.root, self.child, self.loads, self.peak = root, None, 0, 0

    def close(self):
        child, self.child = self.child, None
        if not child:
            return
        with contextlib.suppress(OSError):
            child.stdin.close()
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        child.stdout.close()

    def _receive(self, check_cancel, timeout):
        until = time.monotonic() + timeout
        with selectors.DefaultSelector() as selector:
            selector.register(self.child.stdout, selectors.EVENT_READ)
            line = bytearray()
            while time.monotonic() < until:
                check_cancel()
                if selector.select(0.5):
                    data = os.read(self.child.stdout.fileno(), 65536)
                    if not data or len(line) > 8 * 1024**2:
                        raise InferenceError("worker")
                    line.extend(data)
                    if line.endswith(b"\n"):
                        obj = json.loads(line)
                        if "error" in obj:
                            raise InferenceError(obj["error"])
                        return obj
        raise InferenceError("timeout")

    def __call__(self, job, start, end, check_cancel):
        try:
            if self.child is None:
                self.child = subprocess.Popen(
                    ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)",
                     sys.executable, "-I", "-B", str(Path(__file__).resolve())],
                    cwd=self.root, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    env={"PATH": "/usr/bin:/bin:/opt/homebrew/bin", "HOME": str(Path.home()), "TMPDIR": str(self.root)})
                if self._receive(check_cancel, 120).get("loaded") is not True:
                    raise InferenceError("worker")
                self.loads += 1
            self.child.stdin.write((json.dumps([job, start, end]) + "\n").encode())
            self.child.stdin.flush()
            data = self._receive(check_cancel, 3600)
            self.peak = max(self.peak, data["peak"])
            return data["segments"]
        except InferenceError as exc:
            if str(exc) not in ("truncated", "incomplete"):
                self.close()
            raise
        except Exception:
            self.close()
            raise


if __name__ == "__main__":
    serve()
