"""Isolated file, restart and alignment contracts. No speech model or credentials required."""
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from jobs import MeetingStore, run
from job_store import JobError, MAX_FILE_BYTES
from inference import MODEL, SR, InferenceError
import timeline


def sample(silent=False):
    target = io.BytesIO()
    with wave.open(target, "wb") as writer:
        writer.setparams((1, 2, SR, 0, "NONE", ""))
        writer.writeframes((b"\0\0" if silent else b"\x00\x0a") * SR * 6)
    return target.getvalue()


def row(start=2.2, end=2.9, speaker="S0", text="meeting"):
    return dict(start=start, end=end, speaker_id=speaker, text=text)


class MeetingTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.store = MeetingStore(Path(root.name), "first")
        self.audio = sample()
        self.job = self.store.create("request-1", MODEL, "auto", len(self.audio), "audio/wav")
        self.calls = []
        self.plan = [[0, 2*SR], [2*SR, 4*SR], [4*SR, 6*SR]]
        self.planner = patch.object(timeline, "windows", return_value=self.plan)
        self.planner.start()
        self.addCleanup(self.planner.stop)

    def upload(self, data=None):
        data = data or self.audio
        self.store.append_chunk(self.job, 0, data, hashlib.sha256(data).hexdigest())
        self.store.commit(self.job)

    def infer(self, job, start, end, check_cancel):
        self.calls.append((start, end))
        return [row(0.1, 0.6, text="one"), row(2.1, 2.8, text="two")]

    def execute(self, infer=None):
        self.upload()
        run(self.store, self.job, infer or self.infer)

    def restart(self):
        self.store = MeetingStore(self.store.root, "next")
        self.job = self.store.get_by_request("request-1")

    def pause_once(self):
        def pause(*args):
            self.store.pause(self.job)
            return self.infer(*args)
        self.execute(pause)
        self.assertEqual(self.job.state, "paused")
        self.assertEqual(self.job.segment_index, 1)
        self.assertEqual(self.job.processed_seconds, 2)
        self.assertFalse((self.store.directory(self.job) / "audio.bin").exists())

    def test_retired_handle_is_not_a_capability_after_restart(self):
        previous = self.store.handle(self.job)
        self.restart()
        with self.assertRaises(JobError):
            self.store.by_handle(previous)
        self.assertIs(self.store.by_handle(self.store.handle(self.job)), self.job)

    def test_pause_restart_resume_prefix_save_ack(self):
        self.pause_once()
        self.restart()
        self.store.resume(self.job)
        self.execute()
        self.assertEqual(self.job.state, "succeeded")
        self.assertEqual(len(self.calls), 3)
        self.restart()
        result = self.store.load_result(self.job)
        self.assertEqual(result["coverage"], self.plan)
        self.assertTrue(result["complete"])
        self.assertEqual(result["instance_id"], "next")
        self.assertTrue(self.store.remove(self.job))
        with self.assertRaises(JobError):
            self.store.get(self.job.id)

    def test_failure_after_prefix_does_not_block_other_meeting(self):
        def fail(*args):
            if len(self.calls) == 1:
                raise InferenceError("incomplete")
            return self.infer(*args)
        self.execute(fail)
        self.assertEqual(self.job.state, "failed")
        self.assertEqual(self.job.segment_index, 1)
        other = self.store.create("request-2", MODEL, "auto", 12, "audio/wav")
        self.store.remove(other)
        self.restart()
        self.store.resume(self.job)
        self.execute()
        self.assertEqual(self.job.state, "succeeded")
        self.assertEqual(len(self.calls), 3)

    def test_no_late_success_after_cancel(self):
        def cancel(*args):
            self.store.remove(self.job)
            return self.infer(*args)
        self.execute(cancel)
        self.assertEqual(self.job.state, "canceled")
        with self.assertRaises(JobError):
            self.store.load_result(self.job)
        self.restart()
        with self.assertRaises(JobError):
            self.store.resume(self.job)

    def test_corrupt_checkpoint_stops(self):
        self.pause_once()
        path = self.store.directory(self.job) / "0.json"
        path.write_text(path.read_text().replace("one", "corrupt"))
        self.store.resume(self.job)
        self.execute()
        self.assertEqual(self.job.state, "failed")
        self.assertEqual(len(self.calls), 1)

    def test_same_size_different_audio_stops(self):
        self.pause_once()
        self.store.resume(self.job)
        self.audio = sample(True)
        self.execute()
        self.assertEqual(self.job.state, "failed")
        self.assertEqual(len(self.calls), 1)

    def test_crash_upload_offset_then_interrupted(self):
        data = self.audio[:100]
        self.store.append_chunk(self.job, 0, data, hashlib.sha256(data).hexdigest())
        self.restart()
        self.assertEqual(self.job.received_bytes, 100)
        data = self.audio[100:]
        self.store.append_chunk(self.job, 100, data, hashlib.sha256(data).hexdigest())
        self.store.commit(self.job)
        self.restart()
        self.assertEqual(self.job.state, "interrupted")
        self.store.resume(self.job)
        self.execute()
        self.assertEqual(self.job.state, "succeeded")

    def test_empty_and_oversized(self):
        self.audio = sample(True)
        self.execute()
        self.assertEqual(self.job.state, "failed")
        self.assertFalse(self.calls)
        with self.assertRaises(JobError) as error:
            self.store.create("request-3", MODEL, "auto", MAX_FILE_BYTES+1, "audio/wav")
        self.assertEqual(error.exception.status, 413)


class TimelineTests(unittest.TestCase):
    def test_six_speakers_reordered_known_and_unknown(self):
        left = [row(i, i+0.5, f"S{i}", f"segment{i}") for i in range(6)]
        right = [row(5, 5.5, "S0", "segment5"), row(6, 6.5, "S1", "new"), row(7, 7.5, "S0", "again")]
        result = timeline.merge([dict(segments=left, warnings=[]), dict(segments=right, warnings=[])],
                                [[0, 6*SR], [6*SR, 9*SR]], 9*SR)
        self.assertEqual(len(result["segments"]), 8)
        self.assertEqual(result["segments"][-1]["speaker_id"], "S5")
        self.assertEqual(result["segments"][-2]["speaker_id"], "S6")
        self.assertEqual(result["warnings"][0]["code"], "speaker")

    def test_overlap_removes_only_same_time_duplicate(self):
        first = [row(5, 5.5, "S0", "嗯")]
        second = [row(5, 5.5, "S1", "嗯"), row(6.1, 6.4, "S1", "嗯")]
        result = timeline.merge([dict(segments=first, warnings=[]), dict(segments=second, warnings=[])],
                                [[0, 6*SR], [6*SR, 9*SR]], 9*SR)
        self.assertEqual(len(result["segments"]), 2)
        self.assertEqual(result["warnings"][0]["code"], "speaker")

    def test_quality_and_coverage(self):
        repeated = [row(i, i+.6, text="same sentence") for i in range(4)]
        self.assertFalse(timeline.quality(repeated[:2], [], 0, 20*SR))
        self.assertEqual([w["code"] for w in timeline.quality(repeated, list(range(20)), 0, 20*SR)], ["tail", "repeat"])
        with self.assertRaises(InferenceError):
            timeline.merge([], [[0, SR]], 2*SR)
        with self.assertRaises(InferenceError):
            timeline.normalize([row(1, 1.2), row(0.5, 1.4)], 0, 2*SR)
        with self.assertRaises(InferenceError):
            timeline.normalize([], 0, SR)

    def test_long_boundaries(self):
        class Audio:
            def __init__(self, n):
                self.n = n

            def __len__(self):
                return self.n

            def __getitem__(self, s):
                return np.ones(s.stop-s.start, "<f4")

        for n in (1799*SR, 1800*SR, 1800*SR+1, 2430*SR, 5400*SR, 7200*SR, 10800*SR):
            spans = timeline.windows(Audio(n))
            timeline.validate_plan(spans, n)
            self.assertEqual(len(spans) == 1, n <= 1800*SR)
            self.assertEqual(sum(b-a for a, b in spans), n)
