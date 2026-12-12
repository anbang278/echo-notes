import { MarkdownView, TFile, type App } from "obsidian";
import { parseAudioLinks } from "../audio/audio-link-parser";
import { readAudioDurationSeconds } from "../audio/bounded-duration";
import { shouldSkipAutomationForPrivateNote } from "../privacy/note-privacy";
import { type SourceAudioAnchor, type TranscriptLinkService } from "../obsidian/transcript-link-service";
import type { TranscriptService } from "../transcript/transcript-service";
import type { AudioFileService } from "../audio/audio-file-service";
import type { AnalysisTemplateConfig, EchoNotesSettings } from "../settings/settings";
import { getAnalysisContextAroundAudioMatch, selectAnalysisTemplatesForSourceMarkdown } from "../analysis/analysis-templates";
import { type EchoNotesTask, createTaskId } from "./task-center-store";
import { localRecordingDate, type RecordingState } from "./recording-completion";

export interface ScanScope {
	kind: "note" | "folder" | "date" | "selected";
	start: string;
	end: string;
}

export interface RecordingRow extends RecordingState {
	file: TFile;
	label: string;
	date?: string;
	anchors: SourceAudioAnchor[];
	templates: AnalysisTemplateConfig[];
	seconds?: number;
	path: string;
	mtime: number;
	size: number;
}

export interface RecordingScan {
	rows: RecordingRow[];
	excluded: string[];
}

export async function currentMarkdown(app: App, file: TFile): Promise<string> {
	const texts = new Set<string>();
	for (const { view } of app.workspace.getLeavesOfType("markdown")) {
		if (view instanceof MarkdownView && view.file === file && view.getMode() === "source") texts.add(view.editor.getValue());
	}
	if (texts.size > 1) throw new Error("同一笔记有未同步的编辑，请保存后重试。");
	return [...texts][0] ?? app.vault.read(file);
}

interface ScanServices {
	app: App;
	settings: EchoNotesSettings;
	audio: AudioFileService;
	links: TranscriptLinkService;
	transcripts: TranscriptService;
	tasks: EchoNotesTask[];
}

export function requiredTemplates(settings: EchoNotesSettings, content: string, lineStart: number, lineEnd: number) {
	if (!settings.analysisEnabled) return [];
	return selectAnalysisTemplatesForSourceMarkdown(settings, content, getAnalysisContextAroundAudioMatch(content, { lineStart, lineEnd }));
}

function recordingLabel(content: string, index: number, fallback: string): string {
	const nearby = content.slice(0, index).split("\n").slice(-2).join(" ");
	return [...nearby.matchAll(/(?:^|\D)((?:[01]\d|2[0-3]):[0-5]\d)(?!\d)/g)].at(-1)?.[1] ??
		fallback.match(/(?:^|\D)((?:[01]\d|2[0-3]))[.时:-]([0-5]\d)(?:\D|$)/)?.slice(1).join(":") ?? fallback;
}

/** Only traverse the selected note or its immediate folder. Keep every anchor when deduplicating audio. */
export async function scanRecordings(services: ScanServices, note: TFile, scope: ScanScope): Promise<RecordingScan> {
	const { app, settings, links, audio, transcripts, tasks } = services;
	const excluded: string[] = [];
	const notes = scope.kind === "note" ? [note] : (note.parent?.children ?? [note]).filter((file): file is TFile =>
		file instanceof TFile && file.extension === "md" && !/\.transcript(?:\.backup-.*)?$/i.test(file.basename));
	const seen = new Map<string, Omit<RecordingRow, "inspection" | "task" | "busy" | "needsReview">>();
	const restricted = new Set<string>();
	const conflicted = new Set<string>();
	for (const source of notes) {
		if (app.vault.getAbstractFileByPath(source.path) !== source) throw new Error("笔记已移动，请重新选择。");
		const content = await currentMarkdown(app, source);
		const privateNote = shouldSkipAutomationForPrivateNote(content);
		const matches = parseAudioLinks(content);
		if (privateNote && matches.length) excluded.push("隐私设置已排除 " + matches.length + " 个引用");
		for (const match of matches) {
			const file = audio.resolveAudioFile(match.linkPath, source);
			if (privateNote) { if (file) restricted.add(file.path); continue; }
			if (!file) { excluded.push("无法解析 " + match.linkPath); continue; }
			const date = localRecordingDate(file.basename) ?? localRecordingDate(source.basename);
			const row: Omit<RecordingRow, "inspection" | "task" | "busy" | "needsReview"> = seen.get(file.path) ?? {
				file, path: file.path, size: file.stat.size, mtime: file.stat.mtime, date,
				label: recordingLabel(content, match.start, file.basename), anchors: [], templates: []
			};
			if (date && row.date && date !== row.date) conflicted.add(file.path);
			row.date ??= date;
			if (!row.anchors.some(anchor => anchor.sourceNote === source))
				row.anchors.push(links.captureAnchor(source, file, match.linkPath, content));
			for (const template of requiredTemplates(settings, content, match.lineStart, match.lineEnd)) {
				if (!row.templates.some(item => item.id === template.id)) row.templates.push(template);
			}
			seen.set(file.path, row);
		}
	}
	const rows: RecordingRow[] = [];
	const paths = new Map<string, string>();
	for (const row of seen.values()) {
		if (restricted.has(row.path)) continue;
		const output = transcripts.getTranscriptFile(row.file)?.path ?? transcripts.getTranscriptPath(row.file);
		const other = paths.get(output);
		if (other) { conflicted.add(row.path); conflicted.add(other); }
		paths.set(output, row.path);
	}
	for (const row of seen.values()) {
		if (restricted.has(row.path)) continue;
		if (scope.kind === "date") {
			if (!row.date) { excluded.push("日期待核对 " + row.file.name); continue; }
			if (row.date < scope.start || row.date > scope.end) continue;
		}
		const task = tasks.find(t => t.id === createTaskId("transcription", row.path));
		const inspection = await transcripts.inspect(row.file, row.templates);
		const busy = task?.status === "running" || tasks.some(t => t.targetPath === inspection.file?.path && t.status === "running");
		const seconds = task?.localTask?.totalSeconds ?? task?.totalSeconds ?? await readAudioDurationSeconds(app, row.file);
		const needsReview = conflicted.has(row.path) || !!task?.auxiliaryPending || !!task?.resultUnknown || !!task?.stage.includes("结果未知");
		rows.push({ ...row, task, inspection, seconds, busy, needsReview });
	}
	return { rows, excluded };
}

export async function verifyReferences(services: ScanServices, row: RecordingRow): Promise<boolean> {
	const { file, path, mtime, size } = row;
	if (file.path !== path || services.app.vault.getAbstractFileByPath(path) !== file ||
		file.stat.size !== size || file.stat.mtime !== mtime) return false;
	const ids = new Set<string>();
	for (const anchor of row.anchors) {
		const source = anchor.sourceNote;
		if (services.app.vault.getAbstractFileByPath(source.path) !== source) return false;
		const content = await currentMarkdown(services.app, source);
		if (shouldSkipAutomationForPrivateNote(content)) return false;
		const matches = parseAudioLinks(content).filter(match => services.audio.resolveAudioFile(match.linkPath, source) === file);
		if (!matches.length) return false;
		for (const match of matches) for (const template of requiredTemplates(services.settings, content, match.lineStart, match.lineEnd)) ids.add(template.id);
	}
	return ids.size === row.templates.length && row.templates.every(template => ids.has(template.id));
}
