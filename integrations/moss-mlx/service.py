"""Authenticated MOSS jobs endpoint. No public listener, external HTTP or cloud fallback."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys

from fastapi import FastAPI, Request
from starlette.responses import JSONResponse, Response

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from jobs import MeetingStore, InferenceError, JobError, MAX_DURATION_SECONDS, run
from job_store import CHUNK_BYTES, MAX_FILE_BYTES
from inference import MODEL, REVISION, MAX_SECONDS, ResidentWorker, verify

VERSION = "1.0.0"
PORT = 18083
PREFIX = "/v1/local-asr"
RUNTIME = ROOT / ".runtime"


def private_key(root):
    if root.is_symlink():
        raise ValueError("Invalid runtime path")
    root.mkdir(mode=0o700, exist_ok=True)
    info = root.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Unsafe runtime directory")
    path = root / "access"
    if not path.exists():
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
            out.write(secrets.token_hex(32).encode())
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Unsafe access file")
    value = path.read_bytes()
    if not re.fullmatch(rb"[0-9a-f]{64}", value):
        raise ValueError("Invalid key")
    return value


def error(status, message):
    return JSONResponse({"error": {"message": message}}, status_code=status)


async def bounded_body(req, limit):
    sizes = req.headers.getlist("content-length")
    if len(sizes) != 1 or not re.fullmatch("[0-9]{1,10}", sizes[0]) or "transfer-encoding" in req.headers:
        raise JobError(411, "length", "需要明确的请求长度。")
    length = int(sizes[0])
    if not 0 < length <= limit:
        raise JobError(413, "length", "请求超过允许范围。")
    data = bytearray()
    async with asyncio.timeout(60):
        async for block in req.stream():
            if len(data) + len(block) > length:
                raise JobError(413, "length", "请求大小不匹配。")
            data.extend(block)
    if len(data) != length:
        raise JobError(400, "length", "请求不完整。")
    return data


def make_app(root, instance, infer):
    key = b"Bearer " + private_key(root)
    store = MeetingStore(root, instance)
    pool = ThreadPoolExecutor(max_workers=1)

    async def prune():
        while True:
            await asyncio.sleep(60)
            await asyncio.to_thread(store.prune_expired)

    @asynccontextmanager
    async def lifespan(app):
        cleanup = asyncio.create_task(prune())
        try:
            yield
        finally:
            cleanup.cancel()
            await asyncio.gather(cleanup, return_exceptions=True)
            current = store.active_job()
            if current and current.state in {"queued", "running"}:
                store.pause(current)
            pool.shutdown(wait=True)
            infer.close()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False, lifespan=lifespan)

    @app.middleware("http")
    async def protect(req: Request, call_next):
        if req.headers.getlist("host") != [f"127.0.0.1:{PORT}"] or "origin" in req.headers:
            return error(403, "仅接受本机客户端。")
        if req.method == "GET" and req.url.path == "/health":
            return JSONResponse({"status": "busy" if store.active_job() else "ready",
                                 "instance_id": instance, "service": "echonotes-moss-asr"})
        auth = req.headers.getlist("authorization")
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), key):
            return error(401, "请检查配套服务的独立密钥。")
        if req.url.path.startswith(PREFIX) and req.url.path != PREFIX + "/capabilities":
            if req.headers.getlist("x-instance-id") != [instance]:
                return error(409, "服务已重启，请先核实原作业。")
        response = await call_next(req)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(JobError)
    async def job_error(req, exc):
        return error(exc.status, exc.message)

    @app.exception_handler(InferenceError)
    async def integrity_error(req, exc):
        return error(409, "检查点校验失败，已停止读取。")

    @app.get("/v1/models")
    async def models():
        return {"object": "list", "data": [{"id": MODEL, "object": "model", "owned_by": "OpenMOSS-Team"}]}

    @app.get(PREFIX + "/metrics")
    async def metrics():
        return {"model_loads": infer.loads, "mlx_peak_bytes": infer.peak}

    @app.get(PREFIX + "/capabilities")
    async def capabilities():
        return dict(service="echonotes-moss-asr", protocol=1, version=VERSION,
                    instance_id=instance, recovery_id=store.recovery_id, request_lookup=True,
                    max_file_bytes=MAX_FILE_BYTES, max_duration_seconds=MAX_DURATION_SECONDS,
                    chunk_bytes=CHUNK_BYTES, models=[MODEL], model_capabilities={
                        MODEL: dict(revision=REVISION, auto_segment=True, max_window_seconds=MAX_SECONDS,
                                    can_pause=True, diarization=True, retention_days=7)
                    })

    @app.post(PREFIX + "/jobs", status_code=201)
    async def create(req: Request):
        try:
            data = json.loads(await bounded_body(req, 4096))
        except (ValueError, RecursionError):
            return error(400, "作业参数格式无效。")
        if not isinstance(data, dict) or data.get("recovery_id") != store.recovery_id or "enhancement" in data:
            return error(409, "本地模型、能力或安装目录已变化。")
        job = store.create(data.get("client_request_id"), data.get("model"), data.get("language"),
                           data.get("total_bytes"), data.get("media_type"))
        return store.public(job)

    @app.get(PREFIX + "/requests/{request_id}")
    async def lookup(request_id: str):
        return store.public(store.get_by_request(request_id))

    @app.get(PREFIX + "/jobs/{job_id}")
    async def status(job_id: str):
        return store.public(store.by_handle(job_id))

    @app.put(PREFIX + "/jobs/{job_id}/audio")
    async def upload(job_id: str, req: Request):
        job = store.by_handle(job_id)
        data = await bounded_body(req, CHUNK_BYTES)
        offset = req.headers.get("x-offset", "")
        if not re.fullmatch(r"\d{1,10}", offset):
            return error(400, "上传偏移无效。")
        start = int(offset)
        if req.headers.get("content-range") != f"bytes {start}-{start+len(data)-1}/{job.total_bytes}":
            return error(400, "上传区间不匹配。")
        through = store.append_chunk(job, start, data, req.headers.get("x-chunk-sha256"))
        return {**store.public(job), "next_offset": through}

    @app.post(PREFIX + "/jobs/{job_id}/commit", status_code=202)
    async def commit(job_id: str):
        job = store.commit(store.by_handle(job_id))
        if store.claim_schedule(job):
            pool.submit(run, store, job, infer)
        return store.public(job)

    @app.post(PREFIX + "/jobs/{job_id}/pause")
    async def pause(job_id: str):
        job = store.by_handle(job_id)
        store.pause(job)
        return store.public(job)

    @app.post(PREFIX + "/jobs/{job_id}/resume")
    async def resume(job_id: str):
        job = store.by_handle(job_id)
        store.resume(job)
        return store.public(job)

    @app.get(PREFIX + "/jobs/{job_id}/result")
    async def result(job_id: str):
        return store.load_result(store.by_handle(job_id))

    @app.delete(PREFIX + "/jobs/{job_id}")
    async def delete(job_id: str):
        job = store.by_handle(job_id)
        return Response(status_code=204 if store.remove(job) else 202)

    return app


if __name__ == "__main__":
    import uvicorn
    os.umask(0o077)
    if not re.fullmatch("[0-9a-f]{32}", sys.argv[1]):
        sys.exit(2)
    verify()
    uvicorn.run(make_app(RUNTIME, sys.argv[1], ResidentWorker(RUNTIME)), host="127.0.0.1", port=PORT,
                access_log=False, proxy_headers=False, server_header=False, ws="none",
                log_level="error", limit_concurrency=8)
