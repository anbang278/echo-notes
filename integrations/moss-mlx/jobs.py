"""MOSS extension of the protocol-1 upload store. Qwen restart policy is unchanged."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import time

HERE = Path(__file__).resolve().parent
# Source checkout and packaged service both use the same, versioned helpers.
if not (HERE / "job_store.py").exists():
    sys.path.insert(0, str(HERE.parent / "local-mlx-asr"))

from job_store import (Job, JobError, JobStore, JOB_ID_PATTERN, MAX_DURATION_SECONDS, UPLOAD_TTL_SECONDS,
                       atomic_write_json)
import bounded_audio
from inference import MODEL, REVISION, SR, InferenceError
import timeline

RETENTION = 7 * 86400
IDLE = {"failed", "paused", "interrupted", "canceled", "succeeded"}


def digest(value):
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def save(path, payload):
    atomic_write_json(path, dict(payload=payload, sha256=digest(payload)))
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read(path):
    if path.is_symlink():
        raise InferenceError("integrity")
    data = json.loads(path.read_text())
    if digest(data["payload"]) != data["sha256"]:
        raise InferenceError("integrity")
    return data["payload"]


class Paused(Exception):
    pass


class Canceled(Exception):
    pass


class MeetingStore(JobStore):
    def __init__(self, root, instance_id):
        super().__init__(root, instance_id, [MODEL])
        identity = root / "namespace.json"
        if not identity.exists():
            save(identity, secrets.token_hex(32))
        self.recovery_id = digest([read(identity), MODEL, REVISION, timeline.ALGORITHM])
        self.load_existing()

    def directory(self, job):
        return self.jobs_dir / job.id

    def _save(self, job):
        job.recovery_id = self.recovery_id
        save(self.directory(job) / "meta.json", job.to_meta())

    def handle(self, job):
        # Never reuse a control URL after restart, even for a retained job.
        return digest([self.instance_id, job.id])[:32]

    def by_handle(self, handle):
        with self.lock:
            self.prune_expired()
            for job in self.jobs.values():
                if self.handle(job) == handle:
                    return job
        raise JobError(410, "expired", "作业句柄已过期。")

    def public(self, job):
        with self.lock:
            data = job.public()
            data.update(job_id=self.handle(job), client_request_id=job.client_request_id, recovery_id=self.recovery_id)
            if job.segment_total:
                data["segment"] = {"completed": job.segment_index or 0, "total": job.segment_total}
            return data

    def load_existing(self):
        for path in self.jobs_dir.iterdir():
            if not JOB_ID_PATTERN.fullmatch(path.name) or path.is_symlink() or not path.is_dir():
                continue
            try:
                meta = read(path / "meta.json")
                if meta.get("recovery_id") != self.recovery_id or meta.get("id") != path.name:
                    continue
                job = Job.from_meta(meta, self.jobs_dir)
            except (KeyError, ValueError, TypeError, OSError, InferenceError):
                # Never resume an unverified checkpoint or silently erase the evidence.
                continue
            self.jobs[job.id] = job
            job.instance_id = self.instance_id
            if job.cancel_requested:
                self.transition(job, "canceled")
            elif job.state == "uploading":
                audio = path / "audio.bin"
                if job.received_bytes and (not audio.is_file() or audio.stat().st_size < job.received_bytes):
                    self.transition(job, "interrupted")
            elif job.state not in IDLE:
                self.transition(job, "paused" if job.state == "pausing" else "interrupted")
            if job.state in IDLE:
                self.cleanup_terminal(job)
            if job.state == "canceled":
                self.clear_segments(job)
            self._save(job)
        self.prune_expired()

    def prune_expired(self):
        with self.lock:
            for job in list(self.jobs.values()):
                now = time.time()
                if job.state == "uploading" and now > job.upload_deadline:
                    if (self.directory(job) / "plan.json").exists():
                        self.transition(job, "interrupted")
                        self.cleanup_terminal(job)
                    else:
                        self.discard(job.id)
                elif job.state in IDLE and now - job.updated_at > RETENTION:
                    self.discard(job.id)

    def active_job(self):
        with self.lock:
            return next((j for j in self.jobs.values() if j.state not in IDLE), None)

    def resume(self, job):
        with self.lock:
            if job.cancel_requested or job.state == "canceled":
                raise JobError(409, "canceled", "任务已经取消。")
            if job.state not in {"paused", "interrupted", "failed"}:
                return
            if self.active_job():
                raise JobError(429, "busy", "上一场录音尚在处理。")
            self.check_disk(job.total_bytes)
            self.cleanup_terminal(job)
            job.received_bytes = 0
            job.scheduled = job.committed = False
            job.error = job.finished_at = None
            job.upload_deadline = time.time() + UPLOAD_TTL_SECONDS
            self.transition(job, "uploading")

    def pause(self, job):
        with self.lock:
            if job.state in {"queued", "running"}:
                self.transition(job, "pausing")
            elif job.state not in {"paused", "pausing"}:
                raise JobError(409, "state", "仅在已提交的分段任务中支持暂停。")

    def clear_segments(self, job):
        for checkpoint in self.directory(job).glob("*.json"):
            if checkpoint.name != "meta.json":
                checkpoint.unlink(missing_ok=True)

    def remove(self, job):
        with self.lock:
            if job.state in IDLE:
                self.discard(job.id)
                return True
            return self.request_cancel(job) == "canceled"

    def load_result(self, job):
        if job.state != "succeeded":
            raise JobError(409, "not_ready", "结果尚未就绪。")
        result = read(self.directory(job) / "result.json")
        if result["job_id"] != job.id:
            raise InferenceError("integrity")
        return {**result, "instance_id": self.instance_id, "job_id": self.handle(job)}


MESSAGES = {
    "busy": "其他本地模型正在运行，请稍后继续。",
    "integrity": "检查点校验失败，已保留旧稿，请重新发起任务。",
    "empty": "未检测到讲话，请检查原音频。",
    "truncated": "生成已达到长度上限，未采用截断结果。",
    "coverage": "分段区间不完整，已阻止合并。",
    "timeline": "本段时间轴异常，未覆盖原稿。",
    "incomplete": "本段未识别到完整语音，请核对音频后继续。",
    "disk_quota": "本地可用空间不足，请释放空间后继续。",
    "duration_exceeded": "录音超过整场时长限制，未做截断。",
    "invalid_audio": "音频无法完整解码，请核对录音。",
    "timeout": "本段处理超时，请稍后继续。"
}


def run(store, job, infer):
    """Acknowledge only fsynced, contiguous spans. Retain the result until explicit DELETE."""
    folder = store.directory(job)
    source = folder / "audio.bin"

    def check_cancel():
        if job.cancel_requested:
            raise Canceled()

    def boundary():
        check_cancel()
        if job.state == "pausing":
            raise Paused()

    def progress(stage, **fields):
        with store.lock:
            boundary()
            store.update_progress(job, **fields)
            store.transition(job, "running", stage=stage)

    try:
        progress("decoding")
        with source.open("rb") as stream:
            audio_hash = hashlib.file_digest(stream, "sha256").hexdigest()
        decoded = bounded_audio.decode_to_disk(source, folder, max_duration_seconds=MAX_DURATION_SECONDS,
                                                cancel=check_cancel, strict_local=True)
        audio = bounded_audio.open_memmap(decoded.path, decoded.samples)
        total = len(audio)
        identity = digest([store.recovery_id, job.client_request_id, job.language, audio_hash, total])
        plan = folder / "plan.json"
        if plan.exists():
            old = read(plan)
            if old["identity"] != identity:
                raise InferenceError("integrity")
            spans = old["spans"]
        else:
            spans = timeline.windows(audio)
            save(plan, dict(identity=identity, spans=spans))
        timeline.validate_plan(spans, total)
        parts = []
        gap = False
        for i, span in enumerate(spans):
            part = folder / f"{i}.json"
            if not part.exists():
                gap = True
                continue
            saved = read(part)
            if gap or saved["identity"] != identity or saved["span"] != span or saved["index"] != i:
                raise InferenceError("integrity")
            parts.append(saved)
        if (job.segment_index or 0) > len(parts):
            raise InferenceError("integrity")
        progress("transcribing", duration_seconds=total / SR, segment_index=len(parts),
                 segment_total=len(spans), processed_seconds=spans[len(parts)-1][1] / SR if parts else 0)
        while len(parts) < len(spans):
            boundary()
            i = len(parts)
            a, b = spans[i]
            left, right = timeline.context(a, b, total)
            audible, active = timeline.activity(audio, a, b)
            rows = []
            if audible:
                try:
                    for attempt in range(2):
                        try:
                            raw = infer(job.id, left, right, check_cancel)
                            break
                        except InferenceError as exc:
                            if str(exc) not in {"worker", "timeout"} or attempt:
                                raise
                            boundary()
                    rows = timeline.normalize(raw, left, right)
                    if not any(row["start"] < b / SR and row["end"] > a / SR for row in rows):
                        raise InferenceError("incomplete")
                except InferenceError as exc:
                    if str(exc) != "truncated" or b - a < 120 * SR:
                        raise
                    # A confirmed token limit can only shrink the unfinished suffix.
                    middle = (a+b)//2
                    spans[i:i+1] = [[a, middle], [middle, b]]
                    timeline.validate_plan(spans, total)
                    save(plan, dict(identity=identity, spans=spans))
                    progress("transcribing", segment_total=len(spans))
                    continue
            check_cancel()
            saved = dict(identity=identity, span=spans[i], index=i, segments=rows,
                         warnings=timeline.quality(rows, active, a, b))
            save(folder / f"{i}.json", saved)
            parts.append(read(folder / f"{i}.json"))
            with store.lock:
                check_cancel()
                store.update_progress(job, segment_index=i+1, processed_seconds=b/SR)
                store._save(job)
        progress("aligning")
        result = timeline.merge(parts, spans, total)
        with store.lock:
            boundary()
            save(folder / "result.json", {**result, "model": MODEL, "job_id": job.id})
            store.cleanup_terminal(job)
            store.transition(job, "succeeded")
    except Exception as exc:
        with store.lock:
            store.cleanup_terminal(job)
            if isinstance(exc, Canceled) or job.cancel_requested:
                store.transition(job, "canceled")
                store.clear_segments(job)
            elif isinstance(exc, Paused):
                store.transition(job, "paused")
            else:
                code = (str(exc) if isinstance(exc, InferenceError) else exc.code
                        if isinstance(exc, bounded_audio.DecodeFailure) else "disk_quota"
                        if isinstance(exc, OSError) else "worker")
                store.transition(job, "failed", error={"code": code, "message": MESSAGES.get(
                    code, "分段未完成，检查本地模型与可用内存后继续。")})
