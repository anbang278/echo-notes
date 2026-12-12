import {
	TranscriptionError, type LocalSpeakerAttribution, type LocalSpeakerNumber, type TranscriptionUtterance
} from "./transcription-provider";

import { LOCAL_OPENAI_DIARIZATION_MODEL, LOCAL_OPENAI_MOSS_MODEL } from "../settings/settings";
export const MOSS_MODEL = LOCAL_OPENAI_MOSS_MODEL;
const ROUNDING_TOLERANCE = 0.001;

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function invalid(): never {
	throw new TranscriptionError("invalid_response", "本地分离结果的说话人、时间轴或正文不完整；结果仍保留在服务端。");
}
function time(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function speaker(value: unknown): value is LocalSpeakerNumber {
	return value === 1 || value === 2 || value === 3 || value === 4;
}

/** Accept only the verified MLX diarization schema, never arbitrary raw provider objects. */
export function parseLocalMlxResult(payload: unknown, model: string): { text: string; utterances?: TranscriptionUtterance[]; qualityWarnings?: string[] } {
	if (!object(payload) || typeof payload.text !== "string") {
		throw new TranscriptionError("invalid_response", "本地服务结果缺少 text 字段。");
	}
	if (model === MOSS_MODEL) return parseMossResult(payload);
	if (model !== LOCAL_OPENAI_DIARIZATION_MODEL) return { text: payload.text };
	if (!Array.isArray(payload.segments) || typeof payload.transcript !== "string"
		|| !time(payload.duration) || payload.duration <= 0 || payload.duration > 8 * 3600
		|| typeof payload.speaker_count !== "number" || !Number.isInteger(payload.speaker_count)
		|| payload.speaker_count < 0 || payload.speaker_count > 4) invalid();
	const speakerCount = payload.speaker_count;
	let previousEnd = 0;
	const utterances: TranscriptionUtterance[] = [];
	for (const segment of payload.segments) {
		if (!object(segment) || typeof segment.text !== "string" || !segment.text.trim()
			|| !time(segment.start) || !time(segment.end) || segment.end < segment.start
			|| segment.end > payload.duration + ROUNDING_TOLERANCE || segment.start < previousEnd - ROUNDING_TOLERANCE
			|| !Array.isArray(segment.speakers) || !segment.speakers.every(speaker) || typeof segment.overlap !== "boolean") invalid();
		const speakers: LocalSpeakerNumber[] = segment.speakers;
		if (speakers.some((number, index) => number > speakerCount || (index > 0 && number <= speakers[index - 1]))) invalid();
		if (speakers.length === 1 ? segment.speaker !== `speaker_${speakers[0]}` || segment.overlap : segment.speaker !== null) invalid();
		if (speakers.length < 2 && segment.overlap) invalid();
		const kind: LocalSpeakerAttribution["kind"] = speakers.length === 0 ? "unassigned"
			: speakers.length === 1 ? "identified" : segment.overlap ? "overlap" : "boundary";
		utterances.push({
			speakerId: `local-mlx-${kind}-${speakers.join("-") || "unknown"}`,
			text: segment.text, startSeconds: segment.start, endSeconds: segment.end,
			localSpeaker: { kind, speakers: [...speakers] }
		});
		previousEnd = segment.end;
	}
	// The service inserts newlines between inference windows, not additional speech.
	const withoutLineBreaks = (text: string) => text.replace(/[\r\n]/g, "");
	if (withoutLineBreaks(utterances.map((u) => u.text).join("")) !== withoutLineBreaks(payload.transcript)) invalid();
	if (utterances.length === 0 && (payload.text !== "" || payload.transcript !== "")) invalid();
	if (utterances.length > 0 && !payload.text.trim()) invalid();
	return { text: payload.text, ...(utterances.length > 0 ? { utterances } : {}) };
}

/** MOSS has a separate anonymous-speaker schema. Never relax Sortformer's four-person contract. */
function parseMossResult(payload: Record<string, unknown>) {
	if (payload.model !== MOSS_MODEL || !time(payload.duration) || !payload.duration || payload.duration > 28800
		|| !Array.isArray(payload.segments) || !payload.segments.length || typeof payload.text !== "string"
		|| !Array.isArray(payload.coverage) || !payload.coverage.length || payload.complete !== true) invalid();
	let through = 0;
	for (const range of payload.coverage) {
		if (!Array.isArray(range) || range.length !== 2 || range[0] !== through || !Number.isSafeInteger(range[1]) || range[1] <= through) invalid();
		through = range[1] as number;
	}
	if (through !== Math.round(payload.duration * 16000)) invalid();
	const utterances: Array<TranscriptionUtterance & { startSeconds: number; endSeconds: number }> = [];
	const warnings = new Set<string>();
	let previousStart = 0;
	for (const segment of payload.segments) {
		if (!object(segment) || typeof segment.text !== "string" || !segment.text.trim()
			|| !time(segment.start) || !time(segment.end) || segment.start >= segment.end
			|| segment.end > payload.duration + ROUNDING_TOLERANCE || segment.start < previousStart
			|| typeof segment.speaker_id !== "string" || !/^S[0-9]{1,7}$/.test(segment.speaker_id)) invalid();
		utterances.push({ speakerId: segment.speaker_id, text: segment.text, startSeconds: segment.start, endSeconds: segment.end });
		previousStart = segment.start;
	}
	const silent = payload.silent_windows ?? [];
	const coverage = payload.coverage;
	if (!Array.isArray(silent) || !silent.every(i => Number.isInteger(i) && i >= 0 && i < coverage.length)) invalid();
	let cursor = 0;
	for (const [i, [start, end]] of coverage.entries()) {
		if (end - start > 1800 * 16000) invalid();
		while (cursor < utterances.length && utterances[cursor].endSeconds * 16000 <= start) cursor++;
		if (!silent.includes(i) && (!utterances[cursor] || utterances[cursor].startSeconds * 16000 >= end)) invalid();
	}
	if (utterances.map(u => u.text).join("\n") !== payload.text) invalid();
	const messages: Record<string, string> = { speaker: "跨段说话人需核对", repeat: "检测到异常重复", gap: "语音可能漏转", tail: "尾段可能漏转" };
	if (!Array.isArray(payload.warnings)) invalid();
	for (const issue of payload.warnings) {
		if (!object(issue) || typeof issue.code !== "string" || !Object.hasOwn(messages, issue.code)
			|| !time(issue.at) || issue.at > payload.duration) invalid();
		warnings.add(`${Math.floor(issue.at / 60)}:${String(Math.floor(issue.at % 60)).padStart(2, "0")} ${messages[issue.code]}`);
	}
	return { text: payload.text, utterances, ...(warnings.size ? { qualityWarnings: Array.from(warnings) } : {}) };
}
