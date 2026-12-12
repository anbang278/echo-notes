"""Sample-accurate ownership, small shared context and conservative speaker joins."""
from __future__ import annotations

from collections import Counter, defaultdict
import math
import re
import numpy as np

from bounded_audio import plan_chunks
from inference import SR, MAX_SECONDS, InferenceError

ALGORITHM = "energy-1200s-context-2s-v1"
PAD = 2 * SR


def windows(audio):
    if len(audio) <= MAX_SECONDS * SR:
        return [[0, len(audio)]]
    spans = [list(pair) for pair in plan_chunks(audio, SR, chunk_seconds=1200)]
    if len(spans) > 1 and spans[-1][1] - spans[-1][0] < 60 * SR:
        spans[-2][1] = spans[-1][1]
        spans.pop()
    return spans


def validate_plan(spans, total):
    through = 0
    for a, b in spans:
        left, right = context(a, b, total)
        if (type(a) is not int or type(b) is not int or a != through or not a < b <= total
                or right - left > MAX_SECONDS * SR):
            raise InferenceError("coverage")
        through = b
    if through != total or not through:
        raise InferenceError("coverage")


def context(a, b, total):
    return max(0, a - PAD), min(total, b + PAD)


def activity(audio, a, b):
    # Bound temporary allocations regardless of meeting length. Energy is
    # only a warning heuristic; silence is skipped only when virtually zero.
    active = []
    audible = False
    for offset in range(a, b, 10 * SR):
        part = np.asarray(audio[offset:min(offset + 10 * SR, b)])
        if not np.isfinite(part).all():
            raise InferenceError("invalid_audio")
        audible |= bool(np.max(np.abs(part)) > 1 / 32768)
        for second in range(0, len(part), SR):
            frame = part[second:second + SR]
            if np.mean(frame * frame) > 0.000025:
                active.append((offset + second) / SR)
    return audible, active


def normalize(rows, left, right):
    if not rows:
        raise InferenceError("incomplete")
    normalized = []
    previous = 0
    duration = (right - left) / SR
    for row in rows:
        start, end = row.get("start"), row.get("end")
        speaker = row.get("speaker_id")
        if (not isinstance(speaker, str) or not re.fullmatch(r"S[0-9]{1,7}", speaker)
                or not isinstance(row.get("text"), str)
                or any(type(t) not in (int, float) or not math.isfinite(t) for t in (start, end))
                or not previous <= start < end or start >= duration or end > duration + 0.1):
            raise InferenceError("timeline")
        text = row["text"].removeprefix("[" + speaker + "]").strip()
        if not text:
            raise InferenceError("incomplete")
        previous = start
        normalized.append(dict(start=start + left / SR, end=min(end + left / SR, right / SR),
                               speaker_id=speaker, text=text))
    return normalized


def quality(rows, active, a, b):
    issues = []
    covered = set()
    for row in rows:
        covered.update(range(math.floor(row["start"]), math.ceil(row["end"])))
    missing = [t for t in active if math.floor(t) not in covered]
    if len(missing) >= 5:
        code = "tail" if missing[-1] + 2 >= b / SR else "gap"
        issues.append({"code": code, "at": missing[0]})
    for i, row in enumerate(rows):
        # Short ordinary acknowledgements and two similar statements are not errors.
        if (len(row["text"]) >= 8 and i >= 3 and all(s["text"] == row["text"] for s in rows[i-3:i])
                or re.search(r"(.{8,80})\1{3,}", row["text"][:8000])):
            issues.append({"code": "repeat", "at": row["start"]})
            break
    return issues


def matches(one, two):
    shared = min(one["end"], two["end"]) - max(one["start"], two["start"])
    union = max(one["end"], two["end"]) - min(one["start"], two["start"])
    return shared > 0 and shared >= 0.55 * union and one["text"] == two["text"]


def merge(parts, spans, total):
    validate_plan(spans, total)
    if len(parts) != len(spans):
        raise InferenceError("coverage")
    warnings, merged, previous = [], [], []
    next_id = 0
    for part, (a, b) in zip(parts, spans):
        rows = part["segments"]
        warnings.extend(part["warnings"])
        # Only compare the physical overlap. Similar words elsewhere are real evidence.
        near = [p for p in previous if p["end"] > (a - PAD) / SR]
        pairs = [(i, p) for i, row in enumerate(rows) if row["start"] < (a + PAD) / SR
                 for p in near if matches(p, row)]
        # Ambiguous simultaneous words cannot establish an identity or be deleted.
        hits = Counter(i for i, _ in pairs)
        used = Counter(id(p) for _, p in pairs)
        unique = {i: p for i, p in pairs if hits[i] == 1 and used[id(p)] == 1}
        forward, reverse = defaultdict(set), defaultdict(set)
        for i, p in unique.items():
            if len(rows[i]["text"]) >= 3 and rows[i]["end"] - rows[i]["start"] >= 0.35:
                forward[rows[i]["speaker_id"]].add(p["speaker_id"])
                reverse[p["speaker_id"]].add(rows[i]["speaker_id"])
        names, uncertain = {}, False
        for row in rows:
            speaker = row["speaker_id"]
            if speaker in names:
                continue
            targets = forward[speaker]
            if len(targets) == 1 and len(reverse[next(iter(targets))]) == 1:
                names[speaker] = next(iter(targets))
            else:
                uncertain = bool(a)
                names[speaker] = "S" + str(next_id)
                next_id += 1
        if uncertain:
            warnings.append({"code": "speaker", "at": a / SR})
        previous = []
        for i, row in enumerate(rows):
            item = {**row, "speaker_id": names[row["speaker_id"]]}
            previous.append(item)
            match = unique.get(i)
            if match and (match["speaker_id"] == item["speaker_id"] or (
                    abs(match["start"] - item["start"]) < 0.05 and abs(match["end"] - item["end"]) < 0.05)):
                continue
            merged.append(item)
    if not merged:
        raise InferenceError("empty")
    merged.sort(key=lambda row: row["start"])
    return dict(duration=total / SR, segments=merged, text="\n".join(r["text"] for r in merged),
                warnings=warnings, coverage=spans, complete=True,
                silent_windows=[i for i, part in enumerate(parts) if not part["segments"]])
