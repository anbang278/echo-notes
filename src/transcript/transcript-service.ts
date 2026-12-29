import { App, TFile, TFolder } from "obsidian";
import { isMeetingSenseTranscript } from "../privacy/meetingsense";
import type {
	StreamingTranscriptionState,
	TranscriptionResult,
	TranscriptionSegment
} from "../providers/transcription-provider";
import type { AnalysisTemplateConfig, EchoNotesSettings } from "../settings/settings";
import { FileService, getParentPath } from "../obsidian/file-service";
import { renderFailedTranscriptTemplate, renderProgressTranscriptTemplate, renderTranscriptTemplate } from "./transcript-template";
import { getLegacyCustomFolderTranscriptPathForAudioPath, getTranscriptPathForAudioPath } from "./transcript-path";
import {
	createSourceAudioMetadata,
	isReusableTranscriptForAudio,
	readTranscriptFields,
	type SourceAudioMetadata
} from "./transcript-source-metadata";
import {
	mergeManagedTranscriptDocument, TRANSCRIPT_MANAGED_END, TRANSCRIPT_MANAGED_START,
	TRANSCRIPT_TECHNICAL_START, TRANSCRIPT_TECHNICAL_END
} from "./transcript-content";
import {
	extractProofreadingReadingText, parseProofreadingDocument, renderProofreadingBlocks,
	replaceProofreadingBlocks, type ProofreadingDocument
} from "../proofreading/proofreading-document";
import type { DualModelProofreadingSession } from "../proofreading/proofreading";
import { ProofreadingSessionStore } from "../proofreading/proofreading-session-store";
import {
	createTranscriptionCheckpoint,
	parseTranscriptionCheckpoint,
	readResumableTranscriptionSegments,
	renderTranscriptionCheckpoint,
	type TranscriptionCheckpointIdentity
} from "./transcript-checkpoint";
import { TRANSCRIPT_ANALYSIS_START, TRANSCRIPT_ANALYSIS_END } from "../analysis/analysis-output";
import { evidenceSha256 as sha256 } from "../evidence/evidence-hash";
import { getAnalysisState, type AnalysisState } from "./analysis-freshness";
import { TranscriptJournal, atTranscriptPath, type TranscriptEntry } from "./transcript-journal";
import {
	belongsTo, canReplaceGeneratedBlock, formalBody, hasPendingEdits, managedText, qualityWarnings,
	sealGeneratedBlock, validateResult
} from "./transcript-validation";

export interface TranscriptVersion {
	id: string;
	kind: "history" | "candidate";
	createdAt: number;
	model: string;
	content: string;
	restorable: boolean;
	localRequestId?: string;
}

export interface TranscriptInspection {
	file: TFile | null;
	status: "done" | "missing" | "pending" | "failed" | "conflict";
	history: TranscriptVersion[];
	analyses: Record<string,AnalysisState>;
	warnings: string[];
	hasCheckpoint: boolean;
	intranet?: boolean;
	model?: string;
}

interface Attempt {
	source: SourceAudioMetadata;
	path: string;
	file: TFile | null;
	baseline: string;
	signal?: AbortSignal;
	realtime: boolean;
	closed: boolean;
	assertActive?: () => void;
	assertBeforeCommit?: () => Promise<void>;
	durationSeconds?: number;
}

const CONFLICT = "原稿有人工修改、版本变动或归属不明，已保留原稿和新稿。请在历史版本中对照。";

export class TranscriptService {
	private readonly fileService: FileService;
	private readonly proofreadingSessions: ProofreadingSessionStore;
	private readonly journal: TranscriptJournal;
	private readonly attempts = new WeakMap<TFile,Attempt>();

	constructor(private readonly app: App, private readonly settings: EchoNotesSettings) {
		this.fileService = new FileService(app);
		this.proofreadingSessions = new ProofreadingSessionStore(app, "echo-notes");
		this.journal = new TranscriptJournal(app);
	}

	getTranscriptPath(audioFile: TFile): string {
		return getTranscriptPathForAudioPath(audioFile.path, this.settings);
	}

	getTranscriptFile(audioFile: TFile): TFile | null {
		const path = this.getTranscriptPath(audioFile);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) return file;
		const old = getLegacyCustomFolderTranscriptPathForAudioPath(audioFile.path,this.settings);
		if (!old || old === path || file) return null;
		const legacy = this.app.vault.getAbstractFileByPath(old);
		return legacy instanceof TFile ? legacy : null;
	}

	async getReusableTranscriptFile(
		audioFile: TFile, provider: string, model: string, configurationFingerprint?: string
	): Promise<TFile | null> {
		const file = this.getTranscriptFile(audioFile);
		if (!file) return null;
		const content = await this.app.vault.read(file);
		if (!formalBody(content) || hasPendingEdits(this.app,file,content)) return null;
		return isReusableTranscriptForAudio(content,{
			sourceAudio: createSourceAudioMetadata(audioFile), provider, model, configurationFingerprint
		}) ? file : null;
	}

	/** Read-only, including legacy locations. Never seed a catalog, migrate sessions or contact a provider. */
	async inspect(audioFile: TFile, templates: readonly AnalysisTemplateConfig[] = []): Promise<TranscriptInspection> {
		const file = this.getTranscriptFile(audioFile);
		const path = file?.path ?? this.getTranscriptPath(audioFile);
		const source = createSourceAudioMetadata(audioFile);
		const content = file ? await this.app.vault.read(file) : "";
		const fields = readTranscriptFields(content);
		const warnings = qualityWarnings(content);
		const belongs = belongsTo(content,source);
		const status = !file && !this.app.vault.getAbstractFileByPath(path) ? "missing" :
			!file || !belongs || !managedText(content) || hasPendingEdits(this.app,file,content) ? "conflict" :
			fields?.status === "done" && formalBody(content) ? "done" :
			fields?.status === "failed" ? "failed" :
			fields?.status === "pending" || fields?.status === "transcribing" ? "pending" : "conflict";
		const analyses: Record<string,AnalysisState> = Object.create(null) as Record<string,AnalysisState>;
		for (const template of templates) {
			analyses[template.id] = status === "done" ? await getAnalysisState(content,template) : "missing";
		}
		const { entries, damaged } = await this.journal.list(path,["history","candidate","draft"]);
		if (damaged) warnings.push("部分历史版本或断点校验失败，已跳过损坏记录。");
		const history: TranscriptVersion[] = [];
		let hasCheckpoint = false;
		for (const entry of entries) {
			if (entry.kind === "draft") {
				if (validCheckpoint(entry.content,source)) hasCheckpoint = true;
				continue;
			}
			if (entry.kind === "auxiliary" || !belongsTo(entry.content,source)) continue;
			if (entry.kind === "candidate" && managedText(entry.content) === managedText(content) &&
				(!entry.session || await this.sessionMatches(path,entry.session))) continue;
			const metadata = readTranscriptFields(entry.content);
			history.push({
				id:entry.id, kind:entry.kind, createdAt:entry.createdAt,
				model:metadata?.model ?? "", content:entry.content,
				...(entry.kind === "candidate" && entry.localRequestId ? { localRequestId: entry.localRequestId } : {}),
				restorable: isRestorable(entry.content) && (!file || (belongs && Boolean(managedText(content))))
			});
		}
		// Old unmarked migrations created sibling backups. Do not enumerate the Vault or infer identity by name.
		for (const backup of await this.legacyHistory(path,source)) history.push(backup);
		return { file, status, model: fields?.model, analyses, history, warnings,
			...(isMeetingSenseTranscript(content) ? { intranet: true } : {}),
			hasCheckpoint: hasCheckpoint || validCheckpoint(content,source) };
	}

	private async legacyHistory(path: string, source: SourceAudioMetadata): Promise<TranscriptVersion[]> {
		const parentPath = getParentPath(path);
		const parent = parentPath ? this.app.vault.getAbstractFileByPath(parentPath) : this.app.vault.getRoot?.();
		if (!(parent instanceof TFolder)) return [];
		const prefix = path.slice(0,-3) + ".backup-";
		const versions: TranscriptVersion[] = [];
		for (const child of parent.children) {
			if (!(child instanceof TFile) || !child.path.startsWith(prefix) ||
				!/^\d{8}-\d{6}(?:-\d+)?\.md$/.test(child.path.slice(prefix.length))) continue;
			const content = await this.app.vault.read(child);
			if (!belongsTo(content,source) || !isRestorable(content)) continue;
			versions.push({ id:"legacy-" + await sha256(content), kind:"history", createdAt:child.stat.mtime,
				model:readTranscriptFields(content)?.model ?? "", content, restorable:true });
		}
		return versions;
	}

	async beginAttempt(
		audioFile: TFile,
		signal?: AbortSignal,
		guards?: { assertActive?: () => void; assertBeforeCommit?: () => Promise<void> }
	): Promise<void> {
		const file = this.getTranscriptFile(audioFile);
		const path = file?.path ?? this.getTranscriptPath(audioFile);
		const attempt: Attempt = {
			file, path, source:createSourceAudioMetadata(audioFile), signal,
			realtime:false, closed:false, baseline:"",
			assertActive: guards?.assertActive,
			assertBeforeCommit: guards?.assertBeforeCommit
		};
		this.attempts.set(audioFile,attempt);
		attempt.baseline = file ? await this.app.vault.read(file) : "";
		this.assertCurrent(audioFile,attempt);
	}

	expectDuration(audioFile: TFile, durationSeconds: number | undefined): void {
		const attempt = this.attempts.get(audioFile);
		if (attempt && durationSeconds && durationSeconds > 0 && Number.isFinite(durationSeconds)) {
			attempt.durationSeconds = durationSeconds;
		}
	}

	endAttempt(audioFile: TFile, signal: AbortSignal): void {
		const attempt = this.attempts.get(audioFile);
		if (attempt?.signal === signal) {
			attempt.closed = true;
			attempt.baseline = "";
		}
	}

	private async attemptFor(audioFile: TFile): Promise<Attempt> {
		if (!this.attempts.has(audioFile)) await this.beginAttempt(audioFile);
		const attempt = this.attempts.get(audioFile);
		if (!attempt) throw new Error("转写任务已失效。");
		return attempt;
	}

	private assertCurrent(audio: TFile, attempt: Attempt): void {
		attempt.signal?.throwIfAborted();
		attempt.assertActive?.();
		if (this.attempts.get(audio) !== attempt || attempt.closed) throw new Error("转写任务已结束，本次结果未写入。");
		if (audio.path !== attempt.source.path || this.app.vault.getAbstractFileByPath(audio.path) !== audio ||
			(!attempt.realtime && (attempt.source.size !== audio.stat.size || attempt.source.mtime !== audio.stat.mtime))) {
			throw new Error("录音已更改，请重新检查录音。");
		}
	}

	async getResumableTranscriptionSegments(
		audioFile: TFile,
		identity: TranscriptionCheckpointIdentity,
		legacyConfigurationFingerprints?: readonly string[]
	): Promise<TranscriptionSegment[]> {
		const file = this.getTranscriptFile(audioFile);
		const path = file?.path ?? this.getTranscriptPath(audioFile);
		const drafts = (await this.journal.list(path, ["draft"])).entries;
		for (const draft of drafts) {
			const segments = readResumableTranscriptionSegments(draft.content, identity);
			if (segments.length) return segments;
		}
		const mainContent = file ? await this.app.vault.read(file) : null;
		if (mainContent !== null) {
			const segments = readResumableTranscriptionSegments(mainContent, identity);
			if (segments.length) return segments;
		}
		if (legacyConfigurationFingerprints && legacyConfigurationFingerprints.length > 0) {
			for (const draft of drafts) {
				const segments = readResumableTranscriptionSegments(draft.content, identity, legacyConfigurationFingerprints);
				if (segments.length) return segments;
			}
			if (mainContent !== null) {
				return readResumableTranscriptionSegments(mainContent, identity, legacyConfigurationFingerprints);
			}
		}
		return [];
	}

	async getAuxiliarySegments(audioFile: TFile, sessionId: string, identity: TranscriptionCheckpointIdentity): Promise<TranscriptionSegment[]> {
		const file = this.getTranscriptFile(audioFile);
		if (!file) return [];
		for (const draft of (await this.journal.list(file.path,["auxiliary"])).entries) {
			if (draft.sessionId !== sessionId) continue;
			const segments = readResumableTranscriptionSegments(draft.content,identity);
			if (segments.length) return segments;
		}
		return [];
	}

	async saveAuxiliaryCheckpoint(audioFile: TFile, sessionId: string, identity: TranscriptionCheckpointIdentity,
		segments: readonly TranscriptionSegment[]): Promise<void> {
		const file = this.getTranscriptFile(audioFile);
		if (!file || !segments.length) return;
		const checkpoint = renderTranscriptionCheckpoint(createTranscriptionCheckpoint(identity,segments));
		await atTranscriptPath(this.app,file.path,async () => {
			if ((await this.proofreadingSessions.load(file.path))?.sessionId !== sessionId) throw new Error("主稿版本已更改，辅助稿未写入。");
			await this.saveDraft(file.path,checkpoint,sessionId);
		});
	}

	private async saveDraft(path: string, content: string, sessionId?: string): Promise<void> {
		const kind = sessionId ? "auxiliary" : "draft";
		const prior = (await this.journal.list(path,[kind])).entries;
		const checkpoint = parseTranscriptionCheckpoint(content);
		const same = prior.filter(entry => entry.sessionId === sessionId &&
			parseTranscriptionCheckpoint(entry.content)?.configurationFingerprint === checkpoint?.configurationFingerprint);
		if (same[0]?.content === content) return;
		if (!checkpoint?.segments.length && same.some(entry => parseTranscriptionCheckpoint(entry.content)?.segments.length)) return;
		await this.journal.append(path,{kind,content,sessionId});
		for (const entry of same) await this.journal.discard(entry);
	}

	async writeTranscribingTranscript(
		audioFile: TFile, sourceNote: TFile | undefined, provider: string, model: string, segments: TranscriptionSegment[],
		streamingState?: StreamingTranscriptionState, checkpointIdentity?: TranscriptionCheckpointIdentity
	): Promise<TFile> {
		const attempt = await this.attemptFor(audioFile);
		if (streamingState?.realtime && !attempt.file) attempt.realtime = true;
		const progress = renderProgressTranscriptTemplate({
			app:this.app, audioFile, transcriptPath:attempt.path, sourceNote, provider, model, segments, streamingState,
			checkpoint:checkpointIdentity ? createTranscriptionCheckpoint(checkpointIdentity, segments) : undefined,
			speakerLabelStyle:this.settings.agentPlanSpeakerLabelStyle, copyLanguage:this.settings.copyLanguage
		});
		return this.saveProgress(audioFile,attempt,progress,false);
	}

	async writeFailedTranscript(
		audioFile: TFile, sourceNote: TFile | undefined, provider: string, model: string, error: string,
		traceId?: string, segments?: TranscriptionSegment[], streamingState?: StreamingTranscriptionState,
		checkpointIdentity?: TranscriptionCheckpointIdentity
	): Promise<TFile> {
		const attempt = await this.attemptFor(audioFile);
		const failed = renderFailedTranscriptTemplate({
			app:this.app, audioFile, transcriptPath:attempt.path, sourceNote, provider, model, error, traceId, segments, streamingState,
			checkpoint:checkpointIdentity ? createTranscriptionCheckpoint(checkpointIdentity, segments ?? []) : undefined,
			speakerLabelStyle:this.settings.agentPlanSpeakerLabelStyle, copyLanguage:this.settings.copyLanguage
		});
		return this.saveProgress(audioFile,attempt,failed,true);
	}

	private async saveProgress(audio: TFile, attempt: Attempt, content: string, failed: boolean): Promise<TFile> {
		const { path } = attempt;
		return atTranscriptPath(this.app,path,async () => {
			if (failed && attempt.closed && attempt.file) return attempt.file;
			this.assertCurrent(audio,attempt);
			if (!attempt.realtime) await this.saveDraft(path,content);
			// A previous success, unidentified manuscript or externally edited placeholder is never progress storage.
			const previous = readTranscriptFields(attempt.baseline);
			if (attempt.file && (!failed && !attempt.realtime || previous?.status === "done" ||
				!await canReplaceGeneratedBlock(attempt.baseline) ||
				!attempt.realtime && !belongsTo(attempt.baseline,attempt.source))) return attempt.file;
			let next = content;
			if (!failed && !attempt.realtime) {
				const start = content.indexOf(TRANSCRIPT_MANAGED_START);
				const prompt = this.settings.copyLanguage === "en" ? "No complete transcript yet. See Tasks for progress." :
					"尚未生成完整转写稿。请在任务中心查看进度。";
				next = content.slice(0,start).replace(/^status: transcribing$/m,"status: pending") +
					[TRANSCRIPT_MANAGED_START,"> " + prompt,TRANSCRIPT_MANAGED_END,""].join("\n");
			}
			next = await sealGeneratedBlock(next);
			if (attempt.file) {
				const merged = mergeManagedTranscriptDocument(attempt.baseline,next);
				if (!merged) return attempt.file;
				next = merged;
			}
			const file = await this.publish(audio,attempt,next);
			attempt.baseline = next;
			attempt.file = file;
			if (failed) attempt.closed = true;
			return file;
		});
	}

	async writeSuccessTranscript(audioFile: TFile, sourceNote: TFile | undefined, result: TranscriptionResult): Promise<TFile> {
		return this.finish(audioFile,sourceNote,result);
	}

	async writeDualModelProofreadingTranscript(audioFile: TFile, sourceNote: TFile | undefined,
		result: TranscriptionResult, session: DualModelProofreadingSession): Promise<TFile> {
		return this.finish(audioFile,sourceNote,result,session);
	}

	private async finish(audio: TFile, sourceNote: TFile | undefined, result: TranscriptionResult,
		session?: DualModelProofreadingSession): Promise<TFile> {
		const attempt = await this.attemptFor(audio);
		const sealed = await this.renderSuccess(audio,sourceNote,result,attempt,session);
		const localRequestId = result.localTask?.clientRequestId;
		return atTranscriptPath(this.app,attempt.path,() => this.commit(audio,attempt,sealed,session,{ localRequestId }));
	}

	/** Reuse the exact checked output and pre-upload baseline on a local save retry. No network callback is retained. */
	async prepareMeetingSenseSave(audio: TFile, sourceNote: TFile | undefined, result: TranscriptionResult,
		assertActive: () => void, onCandidate?: (id: string) => void): Promise<() => Promise<TFile>> {
		const attempt = await this.attemptFor(audio);
		this.assertCurrent(audio,attempt);
		const baseline = attempt.baseline;
		const sealed = await this.renderSuccess(audio,sourceNote,result,attempt);
		let prepared: TranscriptEntry | undefined;
		let saved = false;
		return () => atTranscriptPath(this.app,attempt.path,async () => {
			assertActive();
			if (saved || this.attempts.get(audio) !== attempt) throw new Error("转写任务已结束，请核对当前稿件。");
			attempt.assertActive = assertActive;
			attempt.baseline = baseline;
			attempt.closed = false;
			try {
				const file = await this.commit(audio,attempt,sealed,undefined,{
					prepared, onCandidate: candidate => { prepared = candidate; onCandidate?.(candidate.id); }
				});
				saved = true;
				return file;
			} finally {
				attempt.closed = true;
				attempt.baseline = "";
				attempt.assertActive = undefined;
			}
		});
	}

	private async renderSuccess(audio: TFile, sourceNote: TFile | undefined, result: TranscriptionResult,
		attempt: Attempt, session?: DualModelProofreadingSession): Promise<string> {
		const warnings = validateResult(result,attempt.durationSeconds);
		const content = renderTranscriptTemplate({
			app:this.app, audioFile:audio, transcriptPath:attempt.path, sourceNote, result,
			copyLanguage:this.settings.copyLanguage, speakerLabelStyle:this.settings.agentPlanSpeakerLabelStyle,
			proofreading: session ? renderProofreadingBlocks(session) : undefined
		});
		const sealed = await sealGeneratedBlock(content,warnings,false,session);
		if (!isRestorable(sealed)) throw new Error("转写正文为空或不完整，已保留原稿。");
		return sealed;
	}

	/** An explicit "keep current" archives the candidate instead of silently deleting it. */
	async keepCurrentVersion(audio: TFile, id: string): Promise<void> {
		const file = this.getTranscriptFile(audio);
		if (!file) throw new Error("当前转写稿不存在，请重新检查。");
		const path = file.path;
		await atTranscriptPath(this.app,path,async () => {
			const source = createSourceAudioMetadata(audio);
			const current = await this.app.vault.read(file);
			const candidate = (await this.journal.list(path,["candidate"])).entries.find(entry => entry.id === id);
			if (!candidate || !belongsTo(candidate.content,source) || !belongsTo(current,source) || !isRestorable(current) ||
				hasPendingEdits(this.app,file,current)) throw new Error("当前稿件或备选稿已变更，请重新核对。");
			await this.journal.append(path,{kind:"history",content:candidate.content,session:candidate.session});
			await this.journal.discard(candidate);
		});
	}

	async restoreVersion(audio: TFile, id: string): Promise<TFile> {
		const path = this.getTranscriptFile(audio)?.path ?? this.getTranscriptPath(audio);
		return atTranscriptPath(this.app,path,async () => {
			const file = this.getTranscriptFile(audio);
			const baseline = file ? await this.app.vault.read(file) : "";
			const source = createSourceAudioMetadata(audio);
			const previous = this.attempts.get(audio);
			if (previous && !previous.closed && previous.signal && !previous.signal.aborted) {
				throw new Error("请先等待转写结束或取消任务，再恢复历史版本。");
			}
			const entry = (await this.journal.list(path,["candidate","history"])).entries.find(item => item.id === id);
			const legacy = id.startsWith("legacy-") ? (await this.legacyHistory(path,source)).find(item => item.id === id) : undefined;
			const content = entry?.content ?? legacy?.content;
			if (!content || !belongsTo(content,source) || !isRestorable(content)) {
				throw new Error("历史版本不可用或录音已更改，已保留原稿。");
			}
			if (file && (!belongsTo(baseline,source) || !managedText(baseline))) {
				throw new Error("当前稿件归属不明或标记损坏，请先对照两份内容。");
			}
			const attempt: Attempt = { path, file, source, baseline, realtime:false, closed:false };
			this.attempts.set(audio,attempt);
			return this.commit(audio,attempt,content,entry?.session,{
				restoring:true, prepared:entry?.kind === "candidate" ? entry : undefined
			});
		});
	}

	private async commit(audio: TFile, attempt: Attempt, content: string,
		session: DualModelProofreadingSession | undefined,
		options: { restoring?: boolean; localRequestId?: string; prepared?: TranscriptEntry; onCandidate?: (entry: TranscriptEntry) => void }): Promise<TFile> {
		this.assertCurrent(audio,attempt);
		if (attempt.assertBeforeCommit) {
			await attempt.assertBeforeCommit();
			this.assertCurrent(audio,attempt);
		}
		const { restoring, localRequestId, prepared } = options;
		const { path,file,baseline } = attempt;
		const merged = file ? mergeManagedTranscriptDocument(baseline,content) : content;
		const target = restoring && merged ? restoreMissingAnalysis(merged,content) : merged;
		// Persist the verified output before touching the readable note, even when it must be compared by hand.
		// Repeated local save failures must retain the same request id and must not spawn more candidates.
		const candidate = prepared && !session ? prepared : await this.journal.append(path,{
			kind:"candidate", content, session, localRequestId:prepared?.localRequestId ?? localRequestId, baseHash:await sha256(baseline),
			targetHash:target ? await sha256(target) : undefined
		});
		options.onCandidate?.(candidate);
		try {
			if (!target || !isRestorable(target) ||
				(file && (!attempt.realtime && !belongsTo(baseline,attempt.source) ||
					!restoring && !await canReplaceGeneratedBlock(baseline)))) throw new Error(CONFLICT);
			if (file && (await this.app.vault.read(file) !== baseline || hasPendingEdits(this.app,file,baseline))) throw new Error(CONFLICT);
			if (file) await this.archive(path,baseline);
			const published = await this.publish(audio,attempt,target);
			if (session) await this.saveBoundSession(path,session);
			await this.journal.discard(candidate);
			if (prepared && prepared !== candidate) await this.journal.discard(prepared);
			await this.removeDrafts(path, "draft",attempt.source);
			return published;
		} finally {
			// Once a candidate exists, failure handling must never replace its baseline with a failure page.
			attempt.closed = true;
		}
	}

	private async publish(audio: TFile, attempt: Attempt, target: string): Promise<TFile> {
		const { path, file, baseline } = attempt;
		await this.fileService.ensureFolder(getParentPath(path));
		this.assertCurrent(audio,attempt);
		const assertFile = () => {
			if (this.app.vault.getAbstractFileByPath(path) !== file) throw new Error(CONFLICT);
		};
		assertFile();
		let saved: TFile;
		if (file) {
			await this.app.vault.process(file, current => {
				this.assertCurrent(audio,attempt);
				assertFile();
				if (current !== baseline || hasPendingEdits(this.app,file,current)) throw new Error(CONFLICT);
				return target;
			});
			saved = file;
		} else {
			saved = await this.app.vault.create(path,target);
		}
		if (this.app.vault.getAbstractFileByPath(path) !== saved || await this.app.vault.read(saved) !== target) {
			throw new Error("写入后内容未通过校验，请核对稿件及历史版本。");
		}
		return saved;
	}

	private async removeDrafts(path: string, kind:"draft"|"auxiliary", source?: SourceAudioMetadata, sessionId?: string): Promise<void> {
		try {
			for (const entry of (await this.journal.list(path,[kind])).entries) {
				if (entry.sessionId === sessionId && (!source || belongsTo(entry.content,source))) await this.journal.discard(entry);
			}
		} catch { /* The verified note is authoritative even if draft cleanup is interrupted. */ }
	}

	private async archive(path: string, content: string): Promise<void> {
		const reading = extractProofreadingReadingText(content);
		const session = reading === null ? undefined : await this.existingSession(path, content);
		if (reading !== null && !session) throw new Error("旧稿校对记录无法核验，已保留两稿，请先对照。");
		await this.journal.append(path,{kind:"history",content,session:session ?? undefined});
	}

	private async sessionMatches(path: string, expected: DualModelProofreadingSession): Promise<boolean> {
		const stored = await this.proofreadingSessions.load(path);
		return JSON.stringify(stored) === JSON.stringify(expected);
	}

	private async saveBoundSession(path: string, session: DualModelProofreadingSession): Promise<void> {
		await this.proofreadingSessions.save(path,session);
		if (!await this.sessionMatches(path,session)) throw new Error("校对会话保存不完整，请在历史版本中恢复。");
	}

	private async existingSession(path: string, content: string): Promise<DualModelProofreadingSession | null> {
		const stored = await this.proofreadingSessions.load(path);
		if (stored && content.replace(/\r\n/g,"\n").includes(renderProofreadingBlocks(stored).trimEnd())) {
			const binding = readTranscriptFields(content)?.echo_notes_proofreading_sha256;
			if (!binding || binding === await sha256(JSON.stringify(stored))) return stored;
		}
		// Crash after Markdown publication but before the proofreading index was updated.
		const hash = await sha256(content);
		const prepared = (await this.journal.list(path,["candidate"])).entries.find(entry =>
			entry.targetHash === hash && entry.session);
		return prepared?.session ?? parseProofreadingDocument(content)?.session ?? null;
	}

	async saveProofreadingSession(file: TFile, session: DualModelProofreadingSession): Promise<void> {
		const path = file.path;
		await atTranscriptPath(this.app,path,async () => {
			const baseline = await this.app.vault.read(file);
			const current = await this.existingSession(path,baseline);
			if (!current || current.sessionId !== session.sessionId || current.primary.text !== session.primary.text ||
				session.readingRevision < current.readingRevision || session.readingRevision > current.readingRevision + 1 ||
				current.status === "ready" && session.status === "partial" ||
				!session.readingText.trim() || hasPendingEdits(this.app,file,baseline)) throw new Error("主稿或校对会话已变化，已停止写入。");
			const managed = managedText(baseline);
			if (!managed || (!parseProofreadingDocument(baseline) && !managed.slice(0,-TRANSCRIPT_MANAGED_END.length)
				.trimEnd().endsWith(renderProofreadingBlocks(current).trimEnd()))) throw new Error("校对区内有修改，已停止写入。");
			const block = replaceProofreadingBlocks(baseline,session);
			if (!block) throw new Error("校对记录已损坏或被删除，已停止写入以保护人工内容。");
			const eol = baseline.startsWith("---\r\n") ? "\r\n" : "\n";
			const next = await sealGeneratedBlock(block.replace(/\r?\n/g,eol), qualityWarnings(baseline),
				session.readingRevision > 1 || session.events.length > 0, session);
			const candidate = await this.journal.append(path,{
				kind:"candidate",content:next,session,baseHash:await sha256(baseline),targetHash:await sha256(next)
			});
			await this.archive(path,baseline);
			await this.app.vault.process(file,content => {
				if (this.app.vault.getAbstractFileByPath(path) !== file || content !== baseline || hasPendingEdits(this.app,file,content)) {
					throw new Error(CONFLICT);
				}
				return next;
			});
			if (await this.app.vault.read(file) !== next) throw new Error("校对稿回读失败，请核对历史版本。");
			await this.saveBoundSession(path,session);
			await this.journal.discard(candidate);
			if (session.status === "ready") await this.removeDrafts(path,"auxiliary",undefined,session.sessionId);
		});
	}

	async getProofreadingDocument(file: TFile, content: string): Promise<ProofreadingDocument | null> {
		const readingText = extractProofreadingReadingText(content);
		if (readingText === null) return null;
		const session = await this.existingSession(file.path,content);
		return session ? {readingText,session:{...session,readingText}} : null;
	}
}

function validCheckpoint(content: string, source: SourceAudioMetadata): boolean {
	const identity = parseTranscriptionCheckpoint(content);
	return Boolean(identity && identity.sourceAudio.path === source.path && identity.sourceAudio.size === source.size &&
		identity.sourceAudio.mtime === source.mtime && readResumableTranscriptionSegments(content,identity).length);
}

function isRestorable(content: string): boolean {
	return Boolean(readTranscriptFields(content)?.status === "done" && managedText(content) && formalBody(content));
}

/** Restore matching minutes from a historical success only if no current minutes would be replaced. */
function restoreMissingAnalysis(current: string, snapshot: string): string {
	if (current.includes(TRANSCRIPT_ANALYSIS_START) || current.includes(TRANSCRIPT_ANALYSIS_END) ||
		current.includes(TRANSCRIPT_TECHNICAL_START) || current.includes(TRANSCRIPT_TECHNICAL_END)) return current;
	const eol = current.startsWith("---\r\n") ? "\r\n" : "\n";
	const section = (start: string, end: string) => {
		const from = snapshot.indexOf(start);
		const to = snapshot.indexOf(end);
		return from >= 0 && to > from && snapshot.lastIndexOf(start) === from && snapshot.lastIndexOf(end) === to
			? snapshot.slice(from,to + end.length).replace(/\r?\n/g,eol) : "";
	};
	const minutes = section(TRANSCRIPT_ANALYSIS_START,TRANSCRIPT_ANALYSIS_END);
	if (!minutes) return current;
	const technical = section(TRANSCRIPT_TECHNICAL_START,TRANSCRIPT_TECHNICAL_END);
	return current.replace(TRANSCRIPT_MANAGED_START, () => minutes + eol + eol + TRANSCRIPT_MANAGED_START)
		.replace(TRANSCRIPT_MANAGED_END, () => TRANSCRIPT_MANAGED_END + (technical ? eol + eol + technical : ""));
}
