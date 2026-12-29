import type { DualModelProofreadingSession } from "../proofreading/proofreading";
import type { App, TFile } from "obsidian";
import { extractTranscriptText } from "../analysis/analysis-output";
import { evidenceSha256 as sha256 } from "../evidence/evidence-hash";
import { PROOFREADING_READING_START, PROOFREADING_READING_END } from "../proofreading/proofreading-document";
import {
	formatGoogleTranscribeQualityWarnings,
	sanitizeGoogleTranscribeQualitySummary,
	type TranscriptionResult
} from "../providers/transcription-provider";
import { getManagedBlock, TRANSCRIPT_MANAGED_START, TRANSCRIPT_MANAGED_END } from "./transcript-content";
import { readTranscriptFields, type SourceAudioMetadata } from "./transcript-source-metadata";

export function belongsTo(content: string, source: SourceAudioMetadata): boolean {
	const fields = readTranscriptFields(content);
	return fields?.source_audio_path === source.path && Number(fields.source_audio_size) === source.size &&
		Number(fields.source_audio_mtime) === source.mtime;
}

export function managedText(content: string): string | undefined {
	const range = getManagedBlock(content);
	return range ? content.slice(range.startIndex, range.endIndex).replace(/\r\n/g, "\n") : undefined;
}

export function hasUnfinishedStatus(content: string): boolean {
	const fields = readTranscriptFields(content);
	if (/^---\r?\n/.test(content) && !fields) return true;
	// Legacy manuscripts predate status. A known incomplete state or embedded partial is never formal.
	return (fields?.status !== undefined && fields.status !== "done") ||
		content.includes("%% echo-notes-checkpoint:start");
}

/** Use only the readable managed body. Neither annotations nor checkpoints belong in the prompt. */
export function formalBody(content: string): string {
	if (hasUnfinishedStatus(content)) return "";
	const managed = managedText(content);
	if (!managed) {
		if (content.includes(TRANSCRIPT_MANAGED_START) || content.includes(TRANSCRIPT_MANAGED_END)) return "";
		// Keep older manually created manuscripts readable under their established heading.
		const normalized = content.replace(/\r\n/g,"\n")
			.replace(/<!-- echo-notes-transcript-technical:start -->[\s\S]*?<!-- echo-notes-transcript-technical:end -->/g,"");
		const heading = /^#{1,6}[ \t]+(?:转写稿|Transcribed manuscript|转写正文|完整转写|Transcript text)(?:[ \t].*)?$/mi.exec(normalized);
		if (!heading) return "";
		const body = normalized.slice(heading.index + heading[0].length).split(/^#{1,6}[ \t]+(?:人工补充|Notes|批注)(?:[ \t]|$)/mi)[0];
		return extractTranscriptText(body);
	}
	if (managed.includes("<!-- echo-notes-proofreading-") &&
		(managed.split(PROOFREADING_READING_START).length !== 2 ||
		managed.split(PROOFREADING_READING_END).length !== 2 ||
		managed.indexOf(PROOFREADING_READING_START) >= managed.indexOf(PROOFREADING_READING_END))) return "";
	if (managed.includes("%% echo-notes-checkpoint:start") || managed.includes("<!-- echo-notes-analysis:")) return "";
	return extractTranscriptText(managed).replace(/<!-- trace_id: .*? -->\n?/g,"").trim();
}

export async function canReplaceGeneratedBlock(content: string): Promise<boolean> {
	const fields = readTranscriptFields(content);
	const block = managedText(content);
	return Boolean(block && fields?.echo_notes_reviewed !== "true" &&
		fields?.echo_notes_generated_sha256 === await sha256(block));
}

export async function sealGeneratedBlock(content: string, warnings: readonly string[] = [], reviewed = false, session?: DualModelProofreadingSession): Promise<string> {
	const block = managedText(content);
	if (!block) throw new Error("正文标记不完整或重复，已停止写入。");
	const fields = ["echo_notes_generated_sha256: " + await sha256(block)];
	if (warnings.length) fields.push('echo_notes_quality: "' + encodeURIComponent(JSON.stringify(warnings)) + '"');
	if (reviewed) fields.push("echo_notes_reviewed: true");
	if (session) fields.push("echo_notes_proofreading_sha256: " + await sha256(JSON.stringify(session)));
	const eol = content.startsWith("---\r\n") ? "\r\n" : "\n";
	const end = content.indexOf(eol + "---", 3);
	if (end < 0) throw new Error("转写属性不完整，已停止写入。");
	return content.slice(0, end).replace(/\r?\necho_notes_(?:generated_sha256|quality|reviewed|proofreading_sha256):[^\r\n]*/g,"")
		+ eol + fields.join(eol) + content.slice(end);
}

export function qualityWarnings(content: string): string[] {
	const raw = readTranscriptFields(content)?.echo_notes_quality;
	if (!raw) return [];
	try {
		const entries: unknown = JSON.parse(decodeURIComponent(raw));
		if (Array.isArray(entries) && entries.every(item => typeof item === "string")) return entries;
	} catch { /* Show an explicit read issue instead of treating the absence of evidence as success. */ }
	return ["质量检查记录损坏，请核对正文。"];
}

/** Missing windows are fatal. A blank, possibly silent window or repeated speech is only advisory. */
export function validateResult(result: TranscriptionResult, durationSeconds?: number): string[] {
	const warnings = new Set(result.qualityWarnings ?? []);
	if (result.provider === "google-transcribe" && warnings.size === 0 && result.googleQuality) {
		const safeQuality = sanitizeGoogleTranscribeQualitySummary(result.googleQuality);
		if (safeQuality) {
			for (const warning of formatGoogleTranscribeQualityWarnings(safeQuality, "zh")) {
				warnings.add(warning);
			}
		}
	}
	const segments = result.segments ?? [];
	const utterances = result.utterances ?? [];
	if (!result.text.trim() && !utterances.some(turn => turn.text.trim()) && !segments.some(segment => segment.text.trim())) {
		throw new Error("转写结果为空，已保留原稿。");
	}
	const checkText = (text: string, label: string) => {
		if (/<!--\s*echo-notes-|%%\s*echo-notes-/i.test(text)) throw new Error("转写正文含有保留标记，已停止写入。");
		const sentences = text.split(/[。！？!?\n]+/).map(value => value.trim());
		if (sentences.some((sentence, i) => i >= 2 && sentence.length >= 12 &&
			sentence === sentences[i-1] && sentence === sentences[i-2])) {
			warnings.add(label + "有连续重复，请对照录音。");
		}
	};
	checkText(result.text,"正文");
	let end = 0;
	for (const [index,segment] of segments.entries()) {
		if (segment.index !== index + 1 || segment.total !== segments.length ||
			!Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds) ||
			Math.abs(segment.startSeconds - end) > 0.001 || segment.endSeconds <= segment.startSeconds) {
			throw new Error("分段不连续或不完整，已停止写入，请从已保存的分段继续。");
		}
		end = segment.endSeconds;
		const label = "第 " + segment.index + " 段（" + Math.floor(segment.startSeconds) + " 秒起）";
		checkText(segment.text,label);
		if (!segment.text.trim() && !segment.utterances?.length) warnings.add(label + "未识别出文字，请核对是否为静音。");
		let segmentStart = segment.startSeconds;
		const segmentTolerance = Math.max(1, (segment.endSeconds - segment.startSeconds) * 0.001);
		for (const turn of segment.utterances ?? []) {
			checkText(turn.text,label);
			if (
				(turn.startSeconds !== undefined && (!Number.isFinite(turn.startSeconds) || turn.startSeconds < 0)) ||
				(turn.endSeconds !== undefined && (!Number.isFinite(turn.endSeconds) || turn.endSeconds < (turn.startSeconds ?? 0)))
			) {
				throw new Error("时间戳顺序异常，已保留原稿。");
			}
			if (result.provider === "google-transcribe") {
				if ((turn.startSeconds === undefined) !== (turn.endSeconds === undefined)) {
					throw new Error("分段内时间戳越界或顺序异常，已保留原稿。");
				}
				if (
					(turn.startSeconds !== undefined &&
						(turn.startSeconds < segmentStart - 0.001 ||
							turn.startSeconds < segment.startSeconds - 0.001 ||
							turn.startSeconds > segment.endSeconds + segmentTolerance)) ||
					(turn.endSeconds !== undefined &&
						(turn.endSeconds < segment.startSeconds - 0.001 ||
							turn.endSeconds > segment.endSeconds + segmentTolerance))
				) {
					throw new Error("分段内时间戳越界或顺序异常，已保留原稿。");
				}
				if (turn.startSeconds !== undefined) {
					segmentStart = turn.startSeconds;
				}
			}
		}
	}
	// Container timestamps may differ slightly from decoded sample counts. Do not infer
	// a missing tail from the timestamp of the last speaker (it may simply be silence).
	if (segments.length && durationSeconds && Math.abs(end-durationSeconds) > Math.max(1,durationSeconds * 0.001)) {
		throw new Error("分段覆盖与录音时长不符，已停止替换，请核对最后一段。");
	}
	let start = 0;
	for (const turn of utterances) {
		checkText(turn.text,"第 " + Math.floor(turn.startSeconds ?? 0) + " 秒附近");
		if (
			result.provider === "google-transcribe" &&
			(turn.startSeconds === undefined) !== (turn.endSeconds === undefined)
		) {
			throw new Error("时间戳顺序异常，已保留原稿。");
		}
		if ((turn.startSeconds !== undefined && (!Number.isFinite(turn.startSeconds) || turn.startSeconds < start)) ||
			(turn.endSeconds !== undefined && (!Number.isFinite(turn.endSeconds) || turn.endSeconds < (turn.startSeconds ?? 0) ||
				(durationSeconds !== undefined && turn.endSeconds > durationSeconds + Math.max(1,durationSeconds * 0.001))))) {
			throw new Error("时间戳顺序异常，已保留原稿。");
		}
		start = turn.startSeconds ?? start;
	}
	return [...warnings];
}

export function hasPendingEdits(app: App, file: TFile, content: string): boolean {
	return app.workspace.getLeavesOfType("markdown").some(leaf => {
		const view = leaf.view as {file?: TFile; editor?: {getValue?: () => string}; getMode?: () => string};
		if (view.file !== file || !view.editor || (view.getMode && view.getMode() !== "source")) return false;
		const editor = view.editor;
		return Boolean(editor.getValue && editor.getValue().replace(/\r\n/g,"\n") !== content.replace(/\r\n/g,"\n"));
	});
}
