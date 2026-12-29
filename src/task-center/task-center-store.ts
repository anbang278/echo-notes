export type EchoNotesTaskKind = "transcription" | "analysis" | "memory";
import { parseLocalTask } from "../providers/local-task-lifecycle";
import {
	sanitizeGoogleTranscribeQualitySummary,
	type GoogleTranscribeQualitySummary
} from "../providers/gemini-transcribe-errors";
import {
	sanitizeGoogleTranscribeErrorDetails,
	type GoogleTranscribeErrorDetails,
	type LocalTranscriptionTaskResume,
	type RemoteTranscriptionTaskResume
} from "../providers/transcription-provider";

export type EchoNotesTaskStatus = "running" | "paused" | "cancelled" | "success" | "failed" | "skipped";

export type EchoNotesTaskRecovery =
	| {
		kind: "transcription";
		audioPath: string;
		sourcePath?: string;
		audioLinkPath?: string;
	}
	| {
		kind: "analysis";
		transcriptPath: string;
		templateId: string;
	}
	| {
		kind: "memory-extraction";
		transcriptPath: string;
		analysisTemplateIds?: string[];
	}
	| {
		kind: "memory-rebuild";
	};

export interface EchoNotesTaskRetry {
	label: string;
	run: () => Promise<void> | void;
	allowWhileRunning?: boolean;
	/** Runtime only. A decision on a different historical version must not discard a pending local save. */
	meetingSenseCandidateId?: string;
}

export interface TranscriptBacklinkSummary {
	status: "inserted" | "already-present" | "skipped" | "failed";
	sourcePath: string;
	reason?: string;
}

export interface LocalQueueEntry {
	fingerprint: string;
	size: number;
	mtime: number;
	force: boolean;
	missingOnly?: boolean;
}

export interface EchoNotesTask {
	id: string;
	kind: EchoNotesTaskKind;
	title: string;
	status: EchoNotesTaskStatus;
	stage: string;
	provider?: string;
	model?: string;
	targetPath: string;
	sourcePath?: string;
	outputPath?: string;
	bytes?: number;
	queuedLocal?: LocalQueueEntry;
	resultUnknown?: boolean;
	/** Only the upload boundary is durable. A save closure never survives a reload. */
	meetingSensePhase?: "checking" | "submitting" | "saving";
	auxiliaryPending?: string;
	templateIds?: string[];
	processedSeconds?: number;
	totalSeconds?: number;
	currentSegment?: number;
	completedSegments?: number;
	totalSegments?: number;
	error?: string;
	/** Strictly sanitized structured Google failure metadata bound to this task's session. */
	googleFailure?: GoogleTranscribeErrorDetails;
	/** Strictly sanitized controlled quality warning summary for Google transcription tasks. */
	googleQuality?: GoogleTranscribeQualitySummary;
	traceId?: string;
	diagnosticSessionId?: string;
	diagnosticChainId?: string;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	recovery?: EchoNotesTaskRecovery;
	remoteTask?: RemoteTranscriptionTaskResume;
	localTask?: LocalTranscriptionTaskResume;
	backlink?: TranscriptBacklinkSummary;
	retry?: EchoNotesTaskRetry;
}

export type PersistedEchoNotesTask = Omit<EchoNotesTask, "retry">;

export interface TaskCenterState {
	schemaVersion: 2;
	tasks: PersistedEchoNotesTask[];
}

export const EMPTY_TASK_CENTER_STATE: TaskCenterState = {
	schemaVersion: 2,
	tasks: []
};

const MAX_PERSISTED_TASKS = 100;
const MAX_PERSISTED_ERROR_LENGTH = 4000;

export interface EchoNotesTaskCounts {
	running: number;
	paused: number;
	cancelled: number;
	success: number;
	failed: number;
	skipped: number;
	total: number;
}

type EchoNotesTaskInput = Omit<EchoNotesTask, "createdAt" | "updatedAt"> & Partial<Pick<EchoNotesTask, "createdAt" | "updatedAt">>;
type EchoNotesTaskPatch = Partial<Omit<EchoNotesTask, "id" | "kind" | "targetPath" | "createdAt">>;
type TaskCenterListener = () => void;

export class TaskCenterStore {
	private tasks = new Map<string, EchoNotesTask>();
	private listeners = new Set<TaskCenterListener>();
	private retryingTasks = new Set<string>();

	upsertTask(input: EchoNotesTaskInput): EchoNotesTask {
		const now = Date.now();
		const existing = this.tasks.get(input.id);
		const task: EchoNotesTask = {
			...existing,
			...input,
			createdAt: existing?.createdAt ?? input.createdAt ?? now,
			updatedAt: input.updatedAt ?? now
		};
		this.tasks.set(task.id, task);
		this.notify();
		return task;
	}

	restartTask(input: EchoNotesTaskInput): EchoNotesTask {
		const now = Date.now();
		const task: EchoNotesTask = {
			...input,
			createdAt: input.createdAt ?? now,
			updatedAt: input.updatedAt ?? now
		};
		this.tasks.set(task.id, task);
		this.notify();
		return task;
	}

	updateTask(id: string, patch: EchoNotesTaskPatch): EchoNotesTask | null {
		const existing = this.tasks.get(id);
		if (!existing) {
			return null;
		}

		const task: EchoNotesTask = {
			...existing,
			...patch,
			updatedAt: Date.now()
		};
		this.tasks.set(id, task);
		this.notify();
		return task;
	}

	getTasks(): EchoNotesTask[] {
		return Array.from(this.tasks.values()).sort((left, right) => right.updatedAt - left.updatedAt);
	}

	getTask(id: string): EchoNotesTask | undefined {
		return this.tasks.get(id);
	}

	restoreTasks(tasks: readonly EchoNotesTask[]): void {
		this.tasks = new Map(tasks.map((task) => [task.id, task]));
		this.notify();
	}

	subscribe(listener: TaskCenterListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	async retryTask(id: string): Promise<boolean> {
		const task = this.tasks.get(id);
		if (
			!task?.retry ||
			(task.status === "running" && !task.retry.allowWhileRunning) ||
			this.retryingTasks.has(id)
		) {
			return false;
		}

		this.retryingTasks.add(id);
		try {
			await task.retry.run();
			return true;
		} finally {
			this.retryingTasks.delete(id);
		}
	}

	clearFinishedTasks(): void {
		for (const [id, task] of this.tasks) {
			if (!task.resultUnknown && task.status !== "running" && task.status !== "paused" && (!task.localTask || task.localTask.phase === "canceled")) {
				this.tasks.delete(id);
			}
		}
		this.notify();
	}

	private notify(): void {
		for (const listener of this.listeners) {
			listener();
		}
	}
}

export function createTaskCenterState(tasks: readonly EchoNotesTask[]): TaskCenterState {
	return {
		schemaVersion: 2,
		tasks: [...tasks]
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.filter((task, index) => index < MAX_PERSISTED_TASKS || task.resultUnknown || task.status === "running" || task.status === "paused" || Boolean(task.localTask && task.localTask.phase !== "canceled"))
			.map(({ retry: _retry, ...task }) => {
				const persisted: PersistedEchoNotesTask = { ...task };
				if (task.error) {
					persisted.error = task.error.slice(0, MAX_PERSISTED_ERROR_LENGTH);
				} else {
					delete persisted.error;
				}
				const safeGoogleFailure = task.provider === "google-transcribe"
					? sanitizeGoogleTranscribeErrorDetails(task.googleFailure)
					: undefined;
				if (safeGoogleFailure) {
					persisted.googleFailure = safeGoogleFailure;
				} else {
					delete persisted.googleFailure;
				}
				const safeGoogleQuality = task.provider === "google-transcribe"
					? sanitizeGoogleTranscribeQualitySummary(task.googleQuality)
					: undefined;
				if (safeGoogleQuality) {
					persisted.googleQuality = safeGoogleQuality;
				} else {
					delete persisted.googleQuality;
				}
				const recovery = cloneRecovery(task.recovery);
				if (recovery) {
					persisted.recovery = recovery;
				} else {
					delete persisted.recovery;
				}
				persisted.localTask = parseLocalTask(task.localTask);
				return persisted;
			})
	};
}

export function normalizeTaskCenterState(value: unknown): TaskCenterState {
	if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2) || !Array.isArray(value.tasks)) {
		return { schemaVersion: 2, tasks: [] };
	}

	const tasks = value.tasks
		.map(parsePersistedTask)
		.filter((task): task is PersistedEchoNotesTask => Boolean(task))
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.filter((task, index) => index < MAX_PERSISTED_TASKS || task.resultUnknown || task.status === "running" || task.status === "paused" || Boolean(task.localTask && task.localTask.phase !== "canceled"));
	return { schemaVersion: 2, tasks };
}

export function markInterruptedTasks(
	tasks: readonly PersistedEchoNotesTask[],
	now = Date.now()
): PersistedEchoNotesTask[] {
	return tasks.map((task) => {
		if (task.provider === "meetingsense" && (task.status === "running" || task.meetingSensePhase === "saving")) {
			const checking = task.meetingSensePhase === "checking";
			const saving = task.meetingSensePhase === "saving";
			return {
				...task, status: "failed", updatedAt: now, completedAt: now,
				resultUnknown: !checking && !saving || undefined, meetingSensePhase: undefined,
				stage: checking ? "检查中断，未上传音频" : saving ? "保存中断，请核对转写稿和历史版本" : "连接已中断，服务端结果未知",
				error: checking ? "请核实内网配置后手动重试。" : saving
					? "本次保存已中断，内存中的结果已释放。请先检查历史版本中的新稿，确认缺失后再重新上传。"
					: "同步接口无法确认服务端是否仍在处理。请先核对，再决定是否手动重新上传。"
			};
		}
		if (task.provider === "google-transcribe" && task.status === "running") {
			return {
				...task,
				status: "failed",
				updatedAt: now,
				completedAt: now,
				stage: "插件重启前任务已中断，未自动续传",
				error: "Google 转写任务在插件停用或重启时中断；已发出的分段不保证可撤销。请核对进度后手动重试并重新确认上传。"
			};
		}
		if (task.status === "running" && task.auxiliaryPending) return { ...task, status: "paused", stage: "主稿已保存，等待继续辅助稿" };
		if (task.status === "running" && task.localTask && ["failed", "paused", "canceled"].includes(task.localTask.phase)) {
			return { ...task, status: task.localTask.phase === "failed" ? "failed" : task.localTask.phase === "paused" ? "paused" : "cancelled",
				stage: task.localTask.phase === "failed" ? "转写失败，可重试" : task.localTask.phase === "paused" ? "已暂停" : "已取消" };
		}
		if (task.status !== "running" || task.remoteTask || task.localTask || task.queuedLocal) {
			return task;
		}
		return {
			...task,
			status: "failed",
			resultUnknown: task.provider === "local-openai-compatible" || undefined,
			stage: task.provider === "local-openai-compatible" ? "连接已中断，服务端结果未知" : "插件重启前任务已中断",
			error: task.provider === "local-openai-compatible" ? "标准接口无法恢复或确认服务端是否继续执行；请先核对服务端，再手动重新上传。" : "任务在 Echo Notes 插件停止或 Obsidian 重启时仍未完成，请确认已有输出后重试。",
			updatedAt: now,
			completedAt: now
		};
	});
}

export function createTaskId(kind: EchoNotesTaskKind, targetPath: string, qualifier?: string): string {
	return [kind, normalizeTaskIdPart(targetPath), qualifier ? normalizeTaskIdPart(qualifier) : ""].join(":");
}

export function summarizeTaskCounts(tasks: EchoNotesTask[]): EchoNotesTaskCounts {
	return tasks.reduce(
		(counts, task) => {
			counts[task.status] += 1;
			counts.total += 1;
			return counts;
		},
		{ running: 0, paused: 0, cancelled: 0, success: 0, failed: 0, skipped: 0, total: 0 }
	);
}

export function formatTaskBytes(bytes: number | undefined): string {
	if (bytes === undefined) {
		return "未知大小";
	}

	if (bytes < 1024) {
		return `${bytes} B`;
	}

	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex += 1;
	}

	return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatTaskElapsedTime(task: EchoNotesTask, now = Date.now()): string {
	const endTime = task.completedAt ?? now;
	const elapsedMs = Math.max(0, endTime - task.createdAt);
	const elapsedSeconds = Math.round(elapsedMs / 1000);
	if (elapsedSeconds < 60) {
		return `${elapsedSeconds}s`;
	}

	const minutes = Math.floor(elapsedSeconds / 60);
	const seconds = elapsedSeconds % 60;
	return `${minutes}m ${seconds}s`;
}

function normalizeTaskIdPart(value: string): string {
	return value.trim().replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
}

function parsePersistedTask(value: unknown): PersistedEchoNotesTask | null {
	if (!isRecord(value)) {
		return null;
	}
	const kind = readEnum(value.kind, ["transcription", "analysis", "memory"] as const);
	const status = readEnum(value.status, ["running", "paused", "cancelled", "success", "failed", "skipped"] as const);
	const id = readRequiredString(value.id);
	const title = readRequiredString(value.title);
	const stage = readRequiredString(value.stage);
	const targetPath = readRequiredString(value.targetPath);
	const createdAt = readTimestamp(value.createdAt);
	const updatedAt = readTimestamp(value.updatedAt);
	if (!kind || !status || !id || !title || !stage || !targetPath || createdAt === null || updatedAt === null) {
		return null;
	}

	const task: PersistedEchoNotesTask = {
		id,
		kind,
		title,
		status,
		stage,
		targetPath,
		createdAt,
		updatedAt
	};
	assignOptionalString(task, "provider", value.provider);
	assignOptionalString(task, "model", value.model);
	assignOptionalString(task, "sourcePath", value.sourcePath);
	assignOptionalString(task, "outputPath", value.outputPath);
	assignOptionalString(task, "traceId", value.traceId);
	assignOptionalString(task, "diagnosticSessionId", value.diagnosticSessionId);
	assignOptionalString(task, "diagnosticChainId", value.diagnosticChainId);
	assignOptionalString(task, "error", value.error, MAX_PERSISTED_ERROR_LENGTH);
	assignOptionalNumber(task, "bytes", value.bytes);
	assignOptionalNumber(task, "currentSegment", value.currentSegment);
	assignOptionalNumber(task, "completedSegments", value.completedSegments);
	assignOptionalNumber(task, "processedSeconds", value.processedSeconds);
	assignOptionalNumber(task, "totalSeconds", value.totalSeconds);
	if (task.provider === "google-transcribe") {
		const googleFailure = sanitizeGoogleTranscribeErrorDetails(value.googleFailure);
		if (googleFailure) {
			task.googleFailure = googleFailure;
		}
		const googleQuality = sanitizeGoogleTranscribeQualitySummary(value.googleQuality);
		if (googleQuality) {
			task.googleQuality = googleQuality;
		}
	}
	if (value.resultUnknown === true) task.resultUnknown = true;
	if (task.provider === "meetingsense") {
		task.meetingSensePhase = readEnum(value.meetingSensePhase, ["checking", "submitting", "saving"] as const) ?? undefined;
	}
	if (typeof value.auxiliaryPending === "string") task.auxiliaryPending = value.auxiliaryPending.slice(0, 200);
	if (Array.isArray(value.templateIds)) task.templateIds = value.templateIds.filter((id): id is string => typeof id === "string");
	const entry = value.queuedLocal;
	if (task.provider === "local-openai-compatible" && isRecord(entry) && typeof entry.fingerprint === "string"
		&& typeof entry.size === "number" && Number.isSafeInteger(entry.size) && typeof entry.mtime === "number" && Number.isFinite(entry.mtime)) {
		task.queuedLocal = { fingerprint: entry.fingerprint, size: entry.size, mtime: entry.mtime, force: entry.force === true, missingOnly: entry.missingOnly === true };
	}
	assignOptionalNumber(task, "totalSegments", value.totalSegments);
	assignOptionalNumber(task, "completedAt", value.completedAt);
	const recovery = parseRecovery(value.recovery);
	if (recovery) {
		task.recovery = recovery;
	}
	const remoteTask = parseRemoteTask(value.remoteTask);
	if (task.provider !== "meetingsense" && task.provider !== "google-transcribe") {
		if (remoteTask) task.remoteTask = remoteTask;
		task.localTask = parseLocalTask(value.localTask);
	}
	const backlink = parseTranscriptBacklink(value.backlink);
	if (backlink) {
		task.backlink = backlink;
	}
	return task;
}

function parseTranscriptBacklink(value: unknown): TranscriptBacklinkSummary | undefined {
	if (!isRecord(value)) return undefined;
	const status = readEnum(value.status, ["inserted", "already-present", "skipped", "failed"] as const);
	const sourcePath = readRequiredString(value.sourcePath);
	return status && sourcePath ? { status, sourcePath, reason: readOptionalString(value.reason, 200) } : undefined;
}

function parseRemoteTask(value: unknown): RemoteTranscriptionTaskResume | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const taskId = readRequiredString(value.taskId);
	const status = readEnum(value.status, ["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED", "UNKNOWN"] as const);
	const submittedAt = readTimestamp(value.submittedAt);
	const configurationFingerprint = readRequiredString(value.configurationFingerprint);
	const origin = readOptionalString(value.origin);
	const safeOrigin = origin && /^https?:\/\/[^/?#@]+$/.test(origin) ? origin : undefined;
	return taskId && status && submittedAt !== null && configurationFingerprint
		? { taskId, status, submittedAt, configurationFingerprint, ...(safeOrigin ? { origin: safeOrigin } : {}) }
		: undefined;
}

function parseRecovery(value: unknown): EchoNotesTaskRecovery | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	switch (value.kind) {
		case "transcription": {
			const audioPath = readRequiredString(value.audioPath);
			if (!audioPath) {
				return undefined;
			}
			return {
				kind: "transcription",
				audioPath,
				sourcePath: readOptionalString(value.sourcePath),
				audioLinkPath: readOptionalString(value.audioLinkPath)
			};
		}
		case "analysis": {
			const transcriptPath = readRequiredString(value.transcriptPath);
			const templateId = readRequiredString(value.templateId);
			return transcriptPath && templateId
				? { kind: "analysis", transcriptPath, templateId }
				: undefined;
		}
		case "memory-extraction": {
			const transcriptPath = readRequiredString(value.transcriptPath);
			if (!transcriptPath) {
				return undefined;
			}
			const analysisTemplateIds = Array.isArray(value.analysisTemplateIds)
				? value.analysisTemplateIds
					.map(readRequiredString)
					.filter((item): item is string => Boolean(item))
					.slice(0, 20)
				: undefined;
			return {
				kind: "memory-extraction",
				transcriptPath,
				analysisTemplateIds: analysisTemplateIds?.length ? analysisTemplateIds : undefined
			};
		}
		case "memory-rebuild":
			return { kind: "memory-rebuild" };
		default:
			return undefined;
	}
}

function cloneRecovery(recovery: EchoNotesTaskRecovery | undefined): EchoNotesTaskRecovery | undefined {
	if (!recovery) {
		return undefined;
	}
	return recovery.kind === "memory-extraction"
		? { ...recovery, analysisTemplateIds: recovery.analysisTemplateIds ? [...recovery.analysisTemplateIds] : undefined }
		: { ...recovery };
}

function assignOptionalString(
	task: PersistedEchoNotesTask,
	key: "provider" | "model" | "sourcePath" | "outputPath" | "traceId" | "diagnosticSessionId" | "diagnosticChainId" | "error",
	value: unknown,
	maxLength = 1000
): void {
	const parsed = readOptionalString(value, maxLength);
	if (parsed !== undefined) {
		task[key] = parsed;
	}
}

function assignOptionalNumber(
	task: PersistedEchoNotesTask,
	key: "bytes" | "currentSegment" | "completedSegments" | "totalSegments" | "completedAt" | "processedSeconds" | "totalSeconds",
	value: unknown
): void {
	const parsed = readTimestamp(value);
	if (parsed !== null) {
		task[key] = parsed;
	}
}

function readRequiredString(value: unknown): string | null {
	const parsed = readOptionalString(value);
	return parsed ?? null;
}

function readOptionalString(value: unknown, maxLength = 1000): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : undefined;
}

function readTimestamp(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
	return typeof value === "string" && allowed.includes(value as T) ? value as T : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
