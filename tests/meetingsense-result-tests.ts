import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMeetingSenseResult } from "../src/providers/meetingsense-result";
import { TranscriptionError, type TranscriptionResult } from "../src/providers/transcription-provider";
import { TRANSCRIPT_MANAGED_END } from "../src/transcript/transcript-content";
import { renderTranscriptTemplate } from "../src/transcript/transcript-template";
import { formalBody, qualityWarnings, sealGeneratedBlock, validateResult } from "../src/transcript/transcript-validation";
import { parseFormalTranscript } from "../src/evidence/formal-transcript";
import { TFile } from "./fixtures/transcript-obsidian";

function render(result: TranscriptionResult, copyLanguage: "zh" | "en" = "zh"): string {
	return renderTranscriptTemplate({
		app: { fileManager: { generateMarkdownLink: (file: TFile) => "[[" + file.path + "]]" } } as never,
		audioFile: new TFile("meeting.m4a") as never, transcriptPath: "meeting.transcript.md",
		result, copyLanguage, speakerLabelStyle: "speaker"
	});
}

const first = { id: 0, start: 0, end: 2, speaker: "S01", text: "周五能定吗？" };
const second = { id: 1, start: 1.5, end: 1.8, speaker: "S02", text: "不。" };
const body = "[00:00:00] 发言人 1　周五能定吗？\n[00:00:01] 发言人 2　不。";

test("MeetingSense retains the pilot's overlapping 0 s turns, punctuation and one copy of the speech", async () => {
	const result = parseMeetingSenseResult({
		model: "sensevoice-meeting", text: body, segments: [first, second], speaker_count: 2,
		speaker_detection: "automatic", duration: 2, extra: "never save this"
	}, 2);
	assert.equal(result.provider, "meetingsense");
	assert.equal(result.model, "sensevoice-meeting");
	assert.equal(result.segments, undefined);
	assert.equal(result.raw, undefined);
	assert.deepEqual(result.utterances, [
		{ startSeconds: 0, endSeconds: 2, speakerId: "S01", text: first.text },
		{ startSeconds: 1.5, endSeconds: 1.8, speakerId: "S02", text: second.text }
	]);
	const manuscript = await sealGeneratedBlock(render(result), validateResult(result, 2));
	assert.deepEqual(qualityWarnings(manuscript), []);
	assert.match(manuscript, /provider: "meetingsense"/);
	assert.doesNotMatch(manuscript, /发言人 1|never save this|echo-notes-checkpoint/);
	assert.equal(formalBody(manuscript).split(first.text).length, 2);
	assert.equal(formalBody(manuscript).split(second.text).length, 2);
	assert.deepEqual(parseFormalTranscript(manuscript).paragraphs.map(p => p.speaker), [
		"说话人 1（00:00-00:02）", "说话人 2（00:01.5-00:01.8）"
	]);
});

test("MeetingSense preserves subsecond boundaries even across adjacent seconds, minutes and hours", () => {
	const result = parseMeetingSenseResult({ segments: [
		{ ...first, end: 1.5 },
		{ ...second, start: 1.401, end: 60.5 },
		{ ...first, start: 3599.975, end: 3601 }
	] });
	const manuscript = render(result);
	assert.deepEqual(parseFormalTranscript(manuscript).paragraphs.map(p => p.speaker), [
		"说话人 1（00:00-00:01.5）", "说话人 2（00:01.401-01:00.5）", "说话人 1（59:59.975-01:00:01）"
	]);
	assert.match(render(result, "en"), /Speaker 1 \(00:00-00:01\.5\)/);
});

test("MeetingSense keeps fifth and sixth speakers, long pauses and the last decision in one timeline", () => {
	const turns = Array.from({ length: 6 }, (_, i) => ({
		speaker: "S0" + (i + 1), start: i, end: i + 1, text: "确认 " + (i + 1)
	}));
	turns.push(
		{ speaker: "S06", start: 300, end: 302, text: "请先复核。" },
		{ speaker: "S01", start: 3598, end: 3600, text: "等一下。" },
		{ speaker: "S06", start: 3600, end: 3602, text: "最终没有批准。" }
	);
	const result = parseMeetingSenseResult({ segments: turns, duration: 3602 });
	assert.deepEqual(validateResult(result, 3602), []);
	assert.equal(result.utterances?.length, turns.length);
	assert.match(result.text, /最终没有批准。$/);
	const text = formalBody(render(result, "en"));
	assert.match(text, /Speaker 5 \(00:04-00:05\)/);
	assert.equal(text.match(/Speaker 6 /g)?.length, 3);
	assert.match(text, /Speaker 6 \(05:00-05:02\)/);
	assert.match(text, /Speaker 6 \(01:00:00-01:00:02\)\*\*\n\n最终没有批准。$/);
});

test("MeetingSense does not invent or merge speakers when an anonymous ID is missing or unsafe", () => {
	const rows = [undefined, "", null, 4, "S00", "someone's name", "S02\n**altered**"].map((speaker, index) =>
		({ speaker, start: index + 1, end: index + 2, text: "回复 " + index }));
	const result = parseMeetingSenseResult({ segments: [first, ...rows, { ...second, start: 9, end: 10 }] });
	const manuscript = render(result);
	assert.equal(manuscript.match(/说话人未识别/g)?.length, rows.length);
	assert.equal(render(result, "en").match(/Unidentified speaker/g)?.length, rows.length);
	assert.match(manuscript, /说话人 2（00:09-00:10）/);
	assert.doesNotMatch(manuscript, /说话人 3|someone|altered/);
	for (const row of rows) assert.ok(manuscript.includes(row.text));
	assert.equal(result.qualityWarnings?.length, 1);
	const named = parseMeetingSenseResult({
		text: "[00:00:00] 发言人 张总　周五能定吗？",
		segments: [{ ...first, speaker: "张总" }]
	});
	assert.doesNotMatch(JSON.stringify(named), /张总/);
	assert.match(render(named), /说话人未识别（00:00-00:02）\*\*\n\n周五能定吗？/);
	const fallback = parseMeetingSenseResult({ text: "[00:00:00] 发言人 张总　请张总核对。" });
	assert.equal(formalBody(render(fallback)), "[00:00:00] 发言人 未识别　请张总核对。");
});

test("Missing, invalid or incomplete speech spans fall back to the full text with a durable warning", async () => {
	for (const segments of [
		undefined, {}, [], [first, null], [first, { ...second, text: " " }], [first], [second, first],
		...[{ start: -1 }, { start: "1" }, { end: NaN }, { end: Infinity }, { end: 1.4 }, { end: 4 }]
			.map(change => [first, { ...second, ...change }])
	]) {
		const result = parseMeetingSenseResult({ text: body, segments, duration: 2 }, 2);
		assert.equal(result.text, body);
		assert.equal(result.utterances, undefined);
		const doc = await sealGeneratedBlock(render(result), validateResult(result, 2));
		assert.equal(formalBody(doc), body);
		assert.equal(qualityWarnings(doc).length, 1);
		assert.doesNotMatch(qualityWarnings(doc)[0], /周五|发言人 1/);
	}
});

test("MeetingSense checks local and server duration while allowing milliseconds of timestamp rounding", () => {
	assert.equal(parseMeetingSenseResult({ segments: [first], duration: 1.9996 }).utterances?.length, 1);
	const rounded = parseMeetingSenseResult({ segments: [{ ...first, start: 59.9, end: 60.01 }] });
	assert.match(render(rounded), /00:59\.9-01:00\.01/);
	const pastEnd = parseMeetingSenseResult({ text: first.text, segments: [{ ...first, end: 20 }], duration: 20 }, 3);
	assert.equal(pastEnd.utterances, undefined);
	assert.ok(pastEnd.qualityWarnings?.length);
	const trailingSilence = parseMeetingSenseResult({ segments: [first], duration: 30 }, 30);
	assert.deepEqual(validateResult(trailingSilence, 30), []);
	const earlyDecode = parseMeetingSenseResult({ segments: [first], duration: 30 }, 60);
	assert.match(validateResult(earlyDecode, 60).join(""), /时长/);
});

test("A synthetic two-hour, five-speaker bilingual transcript keeps every anchor and its tail", () => {
	const segments = Array.from({ length: 2400 }, (_, id) => ({
		id, start: id * 3, end: (id + 1) * 3, speaker: "S0" + (id % 5 + 1), text: "项目 " + id + " is not done."
	}));
	const text = segments.map(turn =>
		"[" + new Date(turn.start * 1000).toISOString().slice(11, 19) + "] 发言人 " + (turn.id % 5 + 1) + "　" + turn.text).join("\n");
	const result = parseMeetingSenseResult({ text, segments, duration: 7200 }, 7200);
	assert.deepEqual(validateResult(result, 7200), []);
	const manuscript = formalBody(render(result));
	assert.equal(manuscript.match(/\*\*说话人 /g)?.length, segments.length);
	assert.match(manuscript, /说话人 5（01:59:57-02:00:00）\*\*\n\n项目 2399 is not done\.$/);
});

test("A shortened plain-text mirror cannot discard a valid short answer or the final decision", () => {
	const last = { id: 2, start: 4, end: 5, speaker: "S01", text: "那就周一再议。" };
	for (const text of [first.text, body, first.text + "\n" + last.text]) {
		const result = parseMeetingSenseResult({ text, segments: [first, second, last] });
		assert.equal(result.utterances?.length, 3);
		assert.match(result.text, /不。\n那就周一再议。$/);
		assert.match(formalBody(render(result)), /不。[\s\S]*那就周一再议。$/);
		assert.ok(result.qualityWarnings?.length);
	}
});

test("Empty, corrupt and error envelopes cannot create a partial success or expose response details", () => {
	for (const payload of [
		null, undefined, true, [], "private", {}, { text: " \n" }, { text: 99, segments: [] },
		{ text: "\u200B" }, { text: "\0" }, { segments: [{ ...first, text: "\u200B" }] },
		{ complete: false, text: "private" }, { truncated: true, text: "private" },
		{ text: "[00:00:00] 发言人 1　" }, { segments: [first, { ...second, text: " " }] },
		{ model: "another-model", text: "private" }, { error: { message: "private" }, text: "private" }
	]) {
		assert.throws(() => parseMeetingSenseResult(payload), (error: unknown) =>
			error instanceof TranscriptionError && error.code === "invalid_response" && !error.message.includes("private"));
	}
});

test("Remote text cannot forge managed markers or load an image from another service", () => {
	const dangerous = "![image](https://example.invalid/pixel) <img src='https://example.invalid/pixel'>";
	for (const payload of [{ text: dangerous }, { segments: [{ ...first, text: dangerous }] }]) {
		const doc = render(parseMeetingSenseResult(payload));
		assert.doesNotMatch(doc, /!\[image\]|<img/);
		assert.ok(doc.includes("image"));
	}
	assert.throws(() => validateResult(parseMeetingSenseResult({ text: TRANSCRIPT_MANAGED_END })));
	const forged = parseMeetingSenseResult({ segments: [{ ...first, text: "**说话人 7**\n\n%%丢失%%" }] });
	const doc = render(forged);
	assert.doesNotMatch(doc, /%%/);
	assert.deepEqual(parseFormalTranscript(doc).paragraphs.map(p => p.speaker), ["说话人 1（00:00-00:02）","说话人 1（00:00-00:02）"]);
});

test("Other providers still honor speaker-only display and existing consecutive-turn merging", () => {
	const result = { provider: "other", model: "test", text: "a b", utterances: [
		{ speakerId: "S01", startSeconds: 0, endSeconds: 1, text: "a" },
		{ speakerId: "S01", startSeconds: 42, endSeconds: 43, text: "b" }
	] };
	assert.equal(formalBody(render(result)), "**说话人 1**\n\na b");
});
