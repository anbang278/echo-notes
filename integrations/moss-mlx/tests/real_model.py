"""Optional smoke test. Run with the repository's external macOS resource guard."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
from jobs import MeetingStore, run
from inference import MODEL, ResidentWorker


def evaluate(directory):
    worker = ResidentWorker(directory)
    store = MeetingStore(directory, "synthetic")
    durations = []
    try:
        for i in range(5):
            voice = directory / "voice.aiff"
            subprocess.run(["/usr/bin/say", "-v", "Tingting", "-o", str(voice),
                            f"第{i+1}次会议今天下午三点开始，请大家准时参加。"], check=True)
            data = subprocess.check_output(["/opt/homebrew/bin/ffmpeg", "-v", "error", "-i", str(voice),
                                            "-ar", "16000", "-ac", "1", "-f", "wav", "pipe:1"])
            job = store.create(f"synthetic-{i}", MODEL, "auto", len(data), "audio/wav")
            store.append_chunk(job, 0, data, hashlib.sha256(data).hexdigest())
            store.commit(job)
            started = time.monotonic()
            run(store, job, worker)
            assert job.state == "succeeded", job.error
            assert store.load_result(job)["text"].strip()
            durations.append(round(time.monotonic() - started, 3))
            store.remove(job)
        assert worker.loads == 1
        print(json.dumps({"loads": worker.loads, "seconds": durations, "peak": worker.peak}))
    finally:
        worker.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=Path(sys.argv[1]).resolve().parent) as temp:
        evaluate(Path(temp))
