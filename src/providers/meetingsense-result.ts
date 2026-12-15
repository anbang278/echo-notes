import { MEETINGSENSE_MAX_SECONDS, MEETINGSENSE_MODEL } from "../security/meetingsense-endpoint";
import { TranscriptionError, type TranscriptionResult, type TranscriptionUtterance } from "./transcription-provider";

// Pilot: [hh:mm:ss] 发言人 <number> followed by an ideographic space and the spoken words.
const LINE_LABEL = /^(\[\d{2}:\d{2}:\d{2}\][ \t\u3000]+发言人[ \t]+)(\d+(?=[ \t\u3000]|$)|\S[^\r\n\u3000]{0,63}(?=\u3000))/gm;

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function durationTolerance(seconds: number): number {
	return Math.max(1, seconds * 0.001);
}

function hasSpeech(value: unknown): value is string {
	return typeof value === "string" && !value.includes("\0") && /[^\s\p{Cf}\p{Cc}]/u.test(value);
}

function invalidResult(): never {
	throw new TranscriptionError("invalid_response", "MeetingSense 未返回完整可用的转写稿，请核对模型和音频。");
}

// A shorter mirror may omit a one-word reply in the middle. Keep the full turns when
// every mirrored line occurs in order and no words would be lost.
function includesEveryLine(words: string, lines: string): boolean {
	let cursor = 0;
	for (const [line] of lines.matchAll(/[^\n]+/g)) {
		const start = words.indexOf(line, cursor);
		if (start < 0) return false;
		cursor = start + line.length;
	}
	return true;
}

// Segments are speaker turns, not independently retriable audio chunks. Keep all or fall back as a whole.
function readTurns(rows: unknown, duration: unknown, sourceDuration?: number): TranscriptionUtterance[] | undefined {
	if (!Array.isArray(rows) || !rows.length) return;
	if (duration !== undefined && (!validTime(duration) || duration === 0 || duration > MEETINGSENSE_MAX_SECONDS)) return;
	// The pilot rounds each boundary to milliseconds. Container and decoded durations can also differ slightly.
	const decodedEnd = (duration ?? MEETINGSENSE_MAX_SECONDS) + 0.001;
	const sourceEnd = validTime(sourceDuration) ? sourceDuration + durationTolerance(sourceDuration) : decodedEnd;
	const limit = Math.min(decodedEnd, sourceEnd);
	const turns: TranscriptionUtterance[] = [];
	let lastStart = 0;
	for (const row of rows) {
		if (!record(row) || !hasSpeech(row.text) ||
			!validTime(row.start) || !validTime(row.end) || row.start < lastStart ||
			row.end < row.start || row.end > limit) return;
		const speaker = typeof row.speaker === "string" ? row.speaker.trim() : "";
		turns.push({
			speakerId: /^S\d+$/.test(speaker) && /[1-9]/.test(speaker) ? speaker : "",
			text: row.text.trim(), startSeconds: row.start, endSeconds: row.end
		});
		lastStart = row.start;
	}
	return turns;
}

export function parseMeetingSenseResult(data: unknown, durationSeconds?: number): TranscriptionResult {
	if (!record(data) || data.error != null || data.complete === false || data.truncated === true ||
		(data.model !== undefined && data.model !== MEETINGSENSE_MODEL)) {
		invalidResult();
	}
	const provider = "meetingsense";
	const model = MEETINGSENSE_MODEL;
	const rawText = hasSpeech(data.text) ? data.text.trim() : "";
	// An unverified name in a label is not an identity. Preserve names in the speech itself.
	const text = rawText.replace(LINE_LABEL, (header, prefix: string, label: string) =>
		/^[1-9]\d*$/.test(label) ? header : prefix + "未识别");
	const turns = readTurns(data.segments, data.duration, durationSeconds);
	// Compare speech only, so an omitted last row cannot silently drop a decision.
	const lines = rawText.replace(LINE_LABEL, "").replace(/[^\S\n]+/g, "");
	const speech = lines.replaceAll("\n", "");
	const joined = turns?.map(turn => turn.text).join("\n") ?? "";
	const words = joined.replace(/\s+/g, "");
	const warnings: string[] = [];
	// Compare the two measured durations only. The last speech may be followed by silence.
	if (validTime(durationSeconds) && validTime(data.duration) &&
		Math.abs(durationSeconds - data.duration) > durationTolerance(durationSeconds)) {
		warnings.push("服务解码时长与录音时长不符，请核对片尾是否完整。");
	}
	if (!turns || (speech !== words && !includesEveryLine(words, lines))) {
		if (!hasSpeech(speech)) invalidResult();
		warnings.push("发言分段缺失或不完整，已保留服务返回的全文，请核对时间和发言人。");
		return { provider, model, text, qualityWarnings: warnings };
	}
	if (speech && speech !== words) warnings.push("服务返回的全文较短，已保留完整发言段，请核对录音。");
	const unknownSpeaker = turns.some(turn => !turn.speakerId);
	if (unknownSpeaker) warnings.push("部分发言人未识别，请对照录音核对。");
	return {
		provider, model, text: speech === words && !unknownSpeaker ? text : joined, utterances: turns,
		...(warnings.length ? { qualityWarnings: warnings } : {})
	};
}
