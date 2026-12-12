"""Build a deterministic, code-only bundle. Never package a runtime, cache, secret or model."""
import hashlib
import json
from pathlib import Path
import sys
import zipfile

HERE = Path(__file__).resolve().parent
COMMON = HERE.parent / "local-mlx-asr"
FILES = ["service.py", "jobs.py", "inference.py", "timeline.py", "control.py",
         "start.sh", "stop.sh", "status.sh", "copy-key.sh", "README.md"]
SHARED = ["job_store.py", "bounded_audio.py", "enhancement.py"]


def build(destination):
    data = {p.name: p.read_bytes() for p in [*(HERE / s for s in FILES), *(COMMON / s for s in SHARED)]}
    hashes = {name: hashlib.sha256(content).hexdigest() for name, content in data.items()}
    data["bundle-manifest.json"] = json.dumps({"version": "1.0.0", "files": hashes}, sort_keys=True, indent=2).encode()
    with zipfile.ZipFile(destination, "w") as out:
        for name, contents in sorted(data.items()):
            info = zipfile.ZipInfo(name)
            info.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
            out.writestr(info, contents, compress_type=zipfile.ZIP_DEFLATED)
    print(hashlib.sha256(destination.read_bytes()).hexdigest(), destination)


if __name__ == "__main__":
    build(Path(sys.argv[1]))
