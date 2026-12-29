import type { DiagnosticSession } from "../diagnostics/diagnostic-types";
import type { GettingStartedStatus } from "../getting-started/getting-started-state";
import { GOOGLE_TRANSCRIBE_DISPLAY_NAME, GOOGLE_TRANSCRIBE_PROVIDER_ID, isGoogleTranscribeModelId } from "../providers/gemini-model-catalog";
import {
	formatGoogleTranscribeQualityWarnings,
	inferLegacyGoogleQualitySummaryFromText,
	sanitizeGoogleTranscribeQualitySummary,
	type GoogleTranscribeFailureKind,
	type GoogleTranscribeQualitySummary
} from "../providers/gemini-transcribe-errors";
import {
	formatGoogleTranscribeControlledErrorMessage,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	inferGoogleFailureKindFromCode,
	isControlledGoogleTranscribeErrorMessage,
	resolveGoogleSegmentRangeText,
	sanitizeGoogleTranscribeErrorDetails,
	type GoogleTranscribeErrorDetails,
	type TranscriptionErrorCode
} from "../providers/transcription-provider";
import type { CopyLanguage } from "../settings/settings";
import type { EchoNotesTask, EchoNotesTaskKind, EchoNotesTaskStatus, TranscriptBacklinkSummary } from "./task-center-store";

export type TaskCenterSection = "guide" | "tasks";

export interface TaskFailureGuidance {
	causedBy: string;
	nextStep: string;
}

export interface GoogleTaskQualityGuidance {
	title: string;
	summary: string;
	nextStep: string;
	technicalDetails: string;
}

export interface TaskGuidanceOptions {
	task?: EchoNotesTask;
	boundDiagnosticSession?: DiagnosticSession;
	copyLanguage?: CopyLanguage;
}

export interface TaskCenterFilters {
	status: EchoNotesTaskStatus | "all";
	kind: EchoNotesTaskKind | "all";
	query: string;
}

export function filterTaskCenterTasks(
	tasks: readonly EchoNotesTask[],
	filters: TaskCenterFilters
): EchoNotesTask[] {
	const query = filters.query.trim().toLocaleLowerCase();
	return tasks.filter((task) => {
		if (filters.status !== "all" && task.status !== filters.status) {
			return false;
		}
		if (filters.kind !== "all" && task.kind !== filters.kind) {
			return false;
		}
		if (!query) {
			return true;
		}
		return [task.title, task.stage, task.sourcePath, task.targetPath, task.outputPath, task.error]
			.filter((value): value is string => Boolean(value))
			.some((value) => value.toLocaleLowerCase().includes(query));
	});
}

/**
 * Resolve structured failure details for a Google task with strict session attribution:
 * 1) Use persisted `task.googleFailure` if its bound session ID (when set) matches `task.diagnosticSessionId`.
 * 2) For legacy 0.6.4 failed tasks without `googleFailure`, ONLY attribute HTTP status (e.g. 503) when
 *    a uniquely bound `DiagnosticSession` with `session.id === task.diagnosticSessionId` carries that
 *    structured event. Never infer or guess HTTP 503 from unrelated sessions or historical logs.
 */
export function resolveGoogleTaskFailureDetails(
	task: EchoNotesTask | undefined,
	boundDiagnosticSession?: DiagnosticSession
): GoogleTranscribeErrorDetails | undefined {
	if (!task || task.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return undefined;
	}

	const persisted = sanitizeGoogleTranscribeErrorDetails(task.googleFailure);
	if (persisted) {
		if (persisted.diagnosticSessionId && persisted.diagnosticSessionId !== task.diagnosticSessionId) {
			return undefined;
		}
		if (
			persisted.failureKind === "invalid_response" &&
			persisted.httpStatus === undefined &&
			boundDiagnosticSession
		) {
			const verifiedHttpStatus = resolveVerifiedLegacyInvalidResponseHttpStatus(
				task,
				persisted,
				boundDiagnosticSession
			);
			if (verifiedHttpStatus !== undefined) {
				return {
					...persisted,
					httpStatus: verifiedHttpStatus
				};
			}
		}
		return persisted;
	}

	if (
		!task.diagnosticSessionId ||
		!boundDiagnosticSession ||
		boundDiagnosticSession.id !== task.diagnosticSessionId ||
		boundDiagnosticSession.kind !== "transcription" ||
		boundDiagnosticSession.status !== "failed"
	) {
		return undefined;
	}

	let httpStatus: number | undefined;
	let errorCode: TranscriptionErrorCode | undefined;
	let explicitFailureKind: string | undefined;
	let finishReason: unknown;
	let blockReason: unknown;
	let candidateCount: unknown;
	let model = task.model && isGoogleTranscribeModelId(task.model) ? task.model : undefined;
	let audioDurationSeconds = task.totalSeconds;
	let segmentIndex = task.currentSegment;
	let totalSegments = task.totalSegments;
	let segmentStartSeconds: number | undefined;
	let segmentEndSeconds: number | undefined;
	let resumedSegments = 0;
	let completedInSession = 0;
	let verifiedGoogleSession = false;

	for (const event of boundDiagnosticSession.events) {
		const data = event.data;
		if (event.name === "segment-completed") {
			completedInSession += event.count ?? 1;
		}
		if (!data) {
			continue;
		}
		if (event.name === "transcription-configuration" || event.name === "google-transcribe-configuration") {
			if (typeof data.provider === "string") {
				if (data.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
					return undefined;
				}
				verifiedGoogleSession = true;
			} else if (event.name === "google-transcribe-configuration") {
				verifiedGoogleSession = true;
			}
			if (typeof data.model === "string" && isGoogleTranscribeModelId(data.model)) {
				model = data.model;
			}
			if (typeof data.durationSeconds === "number" && Number.isFinite(data.durationSeconds) && data.durationSeconds > 0) {
				audioDurationSeconds = data.durationSeconds;
			}
			if (typeof data.resumedSegments === "number" && Number.isInteger(data.resumedSegments) && data.resumedSegments >= 0) {
				resumedSegments = Math.max(resumedSegments, data.resumedSegments);
			}
		} else if (event.name === "google-transcribe-segment-started") {
			verifiedGoogleSession = true;
			if (typeof data.segmentIndex === "number" && Number.isInteger(data.segmentIndex) && data.segmentIndex > 0) {
				segmentIndex = data.segmentIndex;
			}
			if (typeof data.totalSegments === "number" && Number.isInteger(data.totalSegments) && data.totalSegments > 0) {
				totalSegments = data.totalSegments;
			}
			if (typeof data.startSeconds === "number" && Number.isFinite(data.startSeconds) && data.startSeconds >= 0) {
				segmentStartSeconds = data.startSeconds;
			}
			if (typeof data.endSeconds === "number" && Number.isFinite(data.endSeconds) && data.endSeconds >= 0) {
				segmentEndSeconds = data.endSeconds;
			}
		} else if (event.name === "google-transcribe-request-failed") {
			verifiedGoogleSession = true;
			// Always use the latest terminal failure event rather than keeping a stale earlier status.
			httpStatus =
				typeof data.httpStatus === "number" && Number.isInteger(data.httpStatus) && data.httpStatus >= 100 && data.httpStatus <= 599
					? data.httpStatus
					: undefined;
			errorCode = typeof data.code === "string" ? (data.code as TranscriptionErrorCode) : undefined;
			explicitFailureKind = typeof data.failureKind === "string" ? data.failureKind : undefined;
			finishReason = data.finishReason;
			blockReason = data.blockReason;
			candidateCount = data.candidateCount;
		} else if (event.name === "google-transcribe-request-finished") {
			verifiedGoogleSession = true;
			if (typeof data.status === "number" && Number.isInteger(data.status) && (data.status < 200 || data.status >= 300)) {
				httpStatus = data.status;
			}
		}
	}

	if (!verifiedGoogleSession || (httpStatus === undefined && !errorCode)) {
		return undefined;
	}

	const completedSegments = resumedSegments + completedInSession;

	const inferredKind = inferGoogleFailureKindFromCode(errorCode ?? "api_error", httpStatus);
	const candidateDetails = {
		failureKind: explicitFailureKind ?? inferredKind,
		httpStatus,
		model,
		finishReason,
		blockReason,
		candidateCount,
		audioDurationSeconds,
		segmentDurationSeconds:
			segmentStartSeconds !== undefined && segmentEndSeconds !== undefined && segmentEndSeconds > segmentStartSeconds
				? segmentEndSeconds - segmentStartSeconds
				: undefined,
		segmentStartSeconds,
		segmentEndSeconds,
		segmentIndex,
		totalSegments,
		completedSegments,
		retryAttempts: 0,
		maxRetryAttempts: GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
		retryConsentGranted: false,
		legacyNoRetryOption: true,
		diagnosticSessionId: boundDiagnosticSession.id
	};
	return sanitizeGoogleTranscribeErrorDetails(candidateDetails)
		?? sanitizeGoogleTranscribeErrorDetails({ ...candidateDetails, failureKind: inferredKind });
}

export function resolveGoogleTaskQualitySummary(
	task: EchoNotesTask | undefined
): GoogleTranscribeQualitySummary | undefined {
	if (!task || task.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return undefined;
	}
	const persisted = sanitizeGoogleTranscribeQualitySummary(task.googleQuality);
	if (persisted) {
		return persisted;
	}
	if (task.status === "success" && task.error) {
		return inferLegacyGoogleQualitySummaryFromText(task.error);
	}
	return undefined;
}

export function formatGoogleTaskQualityGuidance(
	task: EchoNotesTask,
	copyLanguage: CopyLanguage = "zh"
): GoogleTaskQualityGuidance | undefined {
	const quality = resolveGoogleTaskQualitySummary(task);
	if (!quality) {
		return undefined;
	}
	const english = copyLanguage === "en";
	const warningLines = formatGoogleTranscribeQualityWarnings(quality, copyLanguage);
	const totalSeg = quality.totalSegments ?? task.totalSegments;
	const safeModel = task.model && isGoogleTranscribeModelId(task.model) ? task.model : undefined;
	const detailLines: string[] = [
		english
			? `Service: ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} (${GOOGLE_TRANSCRIBE_PROVIDER_ID})`
			: `服务商：${GOOGLE_TRANSCRIBE_DISPLAY_NAME}（${GOOGLE_TRANSCRIBE_PROVIDER_ID}）`,
		english
			? `Model: ${safeModel ?? "unknown"}`
			: `模型：${safeModel ?? "未记录"}`,
		english
			? `Quality warnings: ${quality.warnings.join(", ")}`
			: `质量提醒枚举：${quality.warnings.join(", ")}`
	];
	if (quality.affectedSegments !== undefined) {
		detailLines.push(
			english
				? `Affected segments: ${quality.affectedSegments}${totalSeg !== undefined ? `/${totalSeg}` : ""}`
				: `受影响分段：${quality.affectedSegments}${totalSeg !== undefined ? `/${totalSeg}` : ""}`
		);
	} else if (totalSeg !== undefined) {
		detailLines.push(english ? `Segments: ${totalSeg}` : `总分段：${totalSeg}`);
	}
	if (quality.degradedTimestampCount !== undefined) {
		detailLines.push(
			english
				? `Ignored unreliable timestamps: ${quality.degradedTimestampCount}`
				: `已忽略不可靠时间戳：${quality.degradedTimestampCount}`
		);
	}
	if (quality.missingTimestampParts !== undefined) {
		detailLines.push(
			english
				? `Parts without timestamps: ${quality.missingTimestampParts}`
				: `缺少时间戳片段：${quality.missingTimestampParts}`
		);
	}
	if (quality.unidentifiedSpeakerParts !== undefined) {
		detailLines.push(
			english
				? `Parts without valid speaker label: ${quality.unidentifiedSpeakerParts}`
				: `未识别发言人片段：${quality.unidentifiedSpeakerParts}`
		);
	}
	if (task.traceId) {
		detailLines.push(`Trace ID: ${task.traceId}`);
	}
	detailLines.push(
		english
			? `Controlled notice: ${warningLines.join(" ")}`
			: `受控说明：${warningLines.join(" ")}`
	);

	return {
		title: english
			? "Quality notice: Full transcript text preserved"
			: "质量提醒：已完整保留转写正文",
		summary: warningLines.join(" "),
		nextStep: english
			? "Open the output file to review the transcript and verify local timing or speaker labels against the recording."
			: "打开输出文件查看正文，并对照录音核对局部时间或发言人标记。",
		technicalDetails: detailLines.join("\n")
	};
}

export function getTaskNextStep(task: EchoNotesTask, options?: Pick<TaskGuidanceOptions, "boundDiagnosticSession" | "copyLanguage">): string {
	const copyLanguage: CopyLanguage = options?.copyLanguage === "en" ? "en" : "zh";
	if (task.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && task.status === "failed") {
		const details = resolveGoogleTaskFailureDetails(task, options?.boundDiagnosticSession);
		const hasRetryAction = Boolean(task.retry);
		if (details?.failureKind === "http_503") {
			return formatGoogle503TopNextStep(details, copyLanguage, hasRetryAction);
		}
		if (details && isGoogleResponseFailureKind(details.failureKind)) {
			return formatGoogleResponseFailureTopNextStep(details, copyLanguage, hasRetryAction);
		}
		const guidance = getTaskFailureGuidance(task.kind, task.error ?? "", {
			task,
			boundDiagnosticSession: options?.boundDiagnosticSession,
			copyLanguage
		});
		return guidance.nextStep;
	}
	if (task.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && task.status === "success") {
		const quality = resolveGoogleTaskQualitySummary(task);
		if (quality) {
			return copyLanguage === "en"
				? "Open the output file to review the transcript and verify local timing or speaker labels"
				: "打开输出文件查看正文，并对照录音核对局部时间或发言人标记";
		}
		return copyLanguage === "en"
			? "Open the output file to review the transcript"
			: "打开输出文件查看结果";
	}
	if (task.status === "running") {
		return task.totalSegments ? `等待完成（${task.currentSegment ?? 0}/${task.totalSegments}）` : "等待完成，可在这里查看实时进度";
	}
	if (task.status === "paused") {
		return "点击“继续跟踪”恢复原百炼任务；云端可能仍在执行并计费";
	}
	if (task.status === "cancelled") {
		if (task.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && copyLanguage === "en") {
			return "Google transcription cancelled locally; sent requests cannot be guaranteed cancelled.";
		}
		return task.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
			? "已停止本地等待并取消任务；已发出的请求不保证可撤销"
			: "云端任务已取消，无需继续处理";
	}
	if (task.status === "failed") {
		return task.retry ? "按“重试”重新执行；仍失败时展开技术详情" : "检查输入和设置，再回到命令重试";
	}
	if (task.status === "skipped") {
		return "确认跳过原因，需要时打开目标文件继续处理";
	}
	return task.kind === "memory" ? "点击“立即审核”确认候选记忆" : "打开输出文件查看结果";
}

export function getDefaultTaskCenterSection(status: GettingStartedStatus): TaskCenterSection {
	return status === "not-started" || status === "in-progress" ? "guide" : "tasks";
}

export function getTaskPathDisplayName(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	return normalized.split("/").filter(Boolean).at(-1) ?? path;
}

export function formatGoogleTaskTechnicalDetails(
	task: EchoNotesTask,
	boundDiagnosticSession?: DiagnosticSession,
	copyLanguage: CopyLanguage = "zh"
): string {
	const english = copyLanguage === "en";
	const details = resolveGoogleTaskFailureDetails(task, boundDiagnosticSession);
	const safeTaskModel = task.model && isGoogleTranscribeModelId(task.model) ? task.model : undefined;
	if (!details) {
		const fallbackLines: string[] = [
			english
				? `Service: ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} (${GOOGLE_TRANSCRIBE_PROVIDER_ID})`
				: `服务商：${GOOGLE_TRANSCRIBE_DISPLAY_NAME}（${GOOGLE_TRANSCRIBE_PROVIDER_ID}）`,
			english
				? `Model: ${safeTaskModel ?? "unknown"}`
				: `模型：${safeTaskModel ?? "未记录"}`
		];
		if (task.totalSegments) {
			fallbackLines.push(
				english
					? `Segment: ${task.currentSegment ?? 0}/${task.totalSegments}`
					: `分段：${task.currentSegment ?? 0}/${task.totalSegments}`
			);
		}
		if (task.traceId) {
			fallbackLines.push(`Trace ID: ${task.traceId}`);
		}
		const safeError = task.error && isControlledGoogleTranscribeErrorMessage(task.error)
			? task.error
			: english
				? "Google transcription did not complete; no uniquely bound HTTP status record was found for this task."
				: "Google 转写未完成；未找到与本任务唯一绑定的 HTTP 状态记录，请核对后手动重试。";
		fallbackLines.push(english ? `Summary: ${safeError}` : `受控说明：${safeError}`);
		return fallbackLines.join("\n");
	}

	const categoryDisplay = details.failureKind === "invalid_response"
		? english
			? "invalid_response (legacy record; sub-reason not recorded)"
			: "invalid_response（历史记录，未记录具体子原因）"
		: details.failureKind;

	const lines: string[] = [
		english
			? `Service: ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} (${GOOGLE_TRANSCRIBE_PROVIDER_ID})`
			: `服务商：${GOOGLE_TRANSCRIBE_DISPLAY_NAME}（${GOOGLE_TRANSCRIBE_PROVIDER_ID}）`,
		english
			? `Model: ${details.model ?? safeTaskModel ?? "unknown"}`
			: `模型：${details.model ?? safeTaskModel ?? "未记录"}`,
		english
			? `Category: ${categoryDisplay}`
			: `错误分类：${categoryDisplay}`
	];

	if (details.httpStatus !== undefined) {
		lines.push(english ? `HTTP status: HTTP ${details.httpStatus}` : `HTTP 状态码：HTTP ${details.httpStatus}`);
	}
	if (details.finishReason) {
		lines.push(english ? `Finish reason: ${details.finishReason}` : `完成原因：${details.finishReason}`);
	}
	if (details.blockReason) {
		lines.push(english ? `Block reason: ${details.blockReason}` : `阻断原因：${details.blockReason}`);
	}
	if (details.candidateCount !== undefined) {
		lines.push(english ? `Candidate count: ${details.candidateCount}` : `候选数：${details.candidateCount}`);
	}
	if (details.audioDurationSeconds !== undefined) {
		lines.push(english ? `Audio duration: ${details.audioDurationSeconds}s` : `录音时长：${details.audioDurationSeconds}s`);
	}
	if (details.segmentIndex !== undefined && details.totalSegments !== undefined) {
		const range = resolveGoogleSegmentRangeText(details);
		lines.push(
			english
				? `Current segment: ${details.segmentIndex}/${details.totalSegments}${range ? ` (${range})` : ""}`
				: `当前分段：${details.segmentIndex}/${details.totalSegments}${range ? `（${range}）` : ""}`
		);
	} else if (details.totalSegments !== undefined) {
		lines.push(english ? `Segments: ${details.totalSegments}` : `总分段：${details.totalSegments}`);
	} else {
		lines.push(english ? "Current segment: 1/1 (single request)" : "当前分段：1/1（单次请求）");
	}

	const totalSeg = details.totalSegments ?? Math.max(1, details.completedSegments);
	lines.push(
		details.completedSegments > 0
			? english
				? `Completed segments: ${details.completedSegments}/${totalSeg} (preserved for resume)`
				: `已完成分段：${details.completedSegments}/${totalSeg}（已保留已完成分段）`
			: english
				? `Completed segments: 0/${totalSeg} (none completed)`
				: `已完成分段：0/${totalSeg}（无已完成分段）`
	);

	if (details.failureKind === "http_503" || details.retryAttempts > 0 || details.retryConsentGranted) {
		const retryStatusEn = details.retryConsentGranted
			? "enabled for this file"
			: details.legacyNoRetryOption
				? "not enabled"
				: "off";
		const retryStatusZh = details.retryConsentGranted
			? "仅本次已勾选"
			: details.legacyNoRetryOption
				? "本次未启用重试"
				: "本次未勾选";
		lines.push(
			english
				? `503 auto-retry: ${retryStatusEn} (extra attempts ${details.retryAttempts}/${details.maxRetryAttempts})`
				: `503 自动重试：${retryStatusZh}（已额外重试 ${details.retryAttempts}/${details.maxRetryAttempts} 次）`
		);
	}

	if (details.retryWaitExceeded && details.retryAfterSeconds !== undefined) {
		lines.push(
			english
				? `Wait advice: Retry-After ${details.retryAfterSeconds}s exceeds automatic wait limit; retry manually later`
				: `等待建议：Retry-After ${details.retryAfterSeconds} 秒超过自动等待上限，已停止自动重试，请等待后手动重试`
		);
	} else if (details.retryAfterSeconds !== undefined) {
		lines.push(
			english
				? `Wait advice: wait about ${details.retryAfterSeconds}s per Retry-After before retrying manually`
				: `等待建议：按 Retry-After 等待约 ${details.retryAfterSeconds} 秒后手动重试`
		);
	} else if (details.suggestedWaitSeconds !== undefined) {
		lines.push(
			english
				? `Wait advice: wait about ${details.suggestedWaitSeconds}s before retrying manually`
				: `等待建议：建议等待约 ${details.suggestedWaitSeconds} 秒后手动重试`
		);
	}

	if (details.failureKind === "http_503") {
		lines.push(
			english
				? "Diagnostic note: HTTP 503 only indicates temporary service unavailability; it cannot determine whether upstream load or gateway caused it, and does not imply payload size, region, quota, or API key issues."
				: "诊断说明：HTTP 503 仅表示服务暂不可用，无法仅据此判断是上游繁忙还是网关等具体原因，也无依据归因于音频体积、地区、额度或 API Key。"
		);
	} else if (details.failureKind === "invalid_response") {
		lines.push(
			english
				? "Diagnostic note: This legacy record only stored invalid_response without a sub-reason; it cannot determine whether the response was truncated, blocked, empty, structurally invalid, or malformed JSON."
				: "诊断说明：该任务来自历史记录，仅保存了 invalid_response，未记录具体子原因，无法据此判断属于截断、阻断、无正文、结构异常或 JSON 解码失败中的哪一种。"
		);
	}

	const quality = resolveGoogleTaskQualitySummary(task);
	if (quality) {
		lines.push(
			english
				? `Preserved segment quality warnings: ${quality.warnings.join(", ")}`
				: `已保留分段质量提醒：${quality.warnings.join(", ")}`
		);
	}

	if (task.traceId) {
		lines.push(`Trace ID: ${task.traceId}`);
	}
	const summaryCode: TranscriptionErrorCode = isGoogleResponseFailureKind(details.failureKind)
		? "invalid_response"
		: "api_error";
	lines.push(
		english
			? `Controlled summary: ${formatGoogleTranscribeControlledErrorMessage(summaryCode, details, "en")}`
			: `受控摘要：${formatGoogleTranscribeControlledErrorMessage(summaryCode, details, "zh")}`
	);
	return lines.join("\n");
}

export function formatTaskDetailsForClipboard(
	task: EchoNotesTask,
	options?: Pick<TaskGuidanceOptions, "boundDiagnosticSession" | "copyLanguage">
): string {
	const lines = [
		`任务：${task.title}`,
		`类型：${getKindLabel(task.kind)}`,
		`状态：${getTaskStatusLabel(task.status)}`,
		`阶段：${task.stage}`,
		`服务商：${task.provider ?? "未记录"}`,
		`模型：${task.model ?? "未记录"}`,
		`目标：${task.targetPath}`
	];
	if (task.sourcePath) {
		lines.push(`完整来源路径：${task.sourcePath}`);
	}
	if (task.outputPath) {
		lines.push(`完整输出路径：${task.outputPath}`);
	}
	if (task.backlink) {
		lines.push(`来源回链：${formatTranscriptBacklink(task.backlink)}`);
	}
	if (task.traceId) {
		lines.push(`Trace ID：${task.traceId}`);
	}
	if (task.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		const copyLanguage = options?.copyLanguage ?? "zh";
		const qualityGuidance = formatGoogleTaskQualityGuidance(task, copyLanguage);
		if (task.status === "success") {
			if (qualityGuidance) {
				lines.push(
					copyLanguage === "en"
						? `Quality notice:\n${qualityGuidance.technicalDetails}`
						: `质量提醒：\n${qualityGuidance.technicalDetails}`
				);
			}
		} else if (task.error || task.googleFailure) {
			lines.push(
				copyLanguage === "en"
					? `Technical details:\n${formatGoogleTaskTechnicalDetails(task, options?.boundDiagnosticSession, copyLanguage)}`
					: `技术详情：\n${formatGoogleTaskTechnicalDetails(task, options?.boundDiagnosticSession, copyLanguage)}`
			);
		}
	} else if (task.error) {
		lines.push(`错误：${task.error}`);
	}
	return lines.join("\n");
}

export function formatTranscriptBacklink(backlink: TranscriptBacklinkSummary): string {
	const status = {
		inserted: "已插入",
		"already-present": "已存在",
		skipped: "未回链",
		failed: "回链失败"
	}[backlink.status];
	return backlink.reason ? `${status}：${backlink.reason}` : status;
}

export function getTaskFailureGuidance(
	kind: EchoNotesTaskKind,
	error: string,
	options?: TaskGuidanceOptions
): TaskFailureGuidance {
	const copyLanguage: CopyLanguage = options?.copyLanguage === "en" ? "en" : "zh";
	if (options?.task?.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		const details = resolveGoogleTaskFailureDetails(options.task, options.boundDiagnosticSession);
		const hasRetryAction = Boolean(options.task.retry);
		if (details) {
			return buildGoogleStructuredFailureGuidance(details, copyLanguage, hasRetryAction);
		}
		return buildLegacyOrUnboundGoogleFailureGuidance(options.task, copyLanguage, hasRetryAction);
	}

	const normalized = error.toLocaleLowerCase();
	if (normalized.includes("api key") || normalized.includes("apikey") || error.includes("密钥") || error.includes("API Key")) {
		if (kind === "memory") {
			return {
				causedBy: "记忆提取阶段没有可用的独立 API Key，AI 分析的 API Key 不能复用。",
				nextStep: "打开 Echo Notes 设置的记忆提取配置，保存对应 API Key 后重试。"
			};
		}
		return {
			causedBy: "当前阶段没有可用的服务商密钥，或密钥未被 Obsidian SecretStorage 读取。",
			nextStep: `打开 Echo Notes 设置的${getKindLabel(kind)}配置，保存对应 API Key 后重试。`
		};
	}
	if (normalized.includes("timeout") || normalized.includes("timed out") || normalized.includes("network") || normalized.includes("fetch") || normalized.includes("http")) {
		return {
			causedBy: "服务商请求没有在限定时间内完成，可能是网络、地址或服务端暂时不可用。",
			nextStep: "检查网络和 Base URL，确认模型可用后稍等片刻再重试；原始错误可在技术详情中查看。"
		};
	}
	if (error.includes("格式不支持") || normalized.includes("unsupported") || error.includes("仅支持")) {
		return {
			causedBy: "当前文件或运行环境不满足该服务商的输入要求。",
			nextStep: "确认音频格式、Vault 类型和设备支持范围，必要时切换到兼容的离线服务商。"
		};
	}
	return {
		causedBy: `${getKindLabel(kind)}没有完成，插件已保留本次任务和原始错误。`,
		nextStep: "先查看下方下一步提示，完成配置或检查输入后重试；不确定时展开技术详情。"
	};
}

export function getTaskFailureNotice(
	kind: EchoNotesTaskKind,
	error: string,
	options?: TaskGuidanceOptions
): string {
	const guidance = getTaskFailureGuidance(kind, error, options);
	if (options?.task?.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && options.copyLanguage === "en") {
		return `Transcription incomplete: ${guidance.causedBy} Next step: ${guidance.nextStep}`;
	}
	return `${getKindLabel(kind)}未完成：${guidance.causedBy} 已在任务中心保留“${guidance.nextStep}”和技术详情。`;
}

function buildGoogleStructuredFailureGuidance(
	details: GoogleTranscribeErrorDetails,
	copyLanguage: CopyLanguage,
	hasRetryAction: boolean
): TaskFailureGuidance {
	const english = copyLanguage === "en";
	const range = resolveGoogleSegmentRangeText(details);
	const segmentLabel =
		details.segmentIndex !== undefined && details.totalSegments !== undefined
			? english
				? `segment ${details.segmentIndex}/${details.totalSegments}${range ? ` (${range})` : ""}`
				: `分段 ${details.segmentIndex}/${details.totalSegments}${range ? `（${range}）` : ""}`
			: english
				? "single request (1/1)"
				: "单段请求（1/1）";

	const totalSeg = details.totalSegments ?? Math.max(1, details.completedSegments);
	const completionNote = details.completedSegments > 0
		? english
			? `Preserved completed segments (${details.completedSegments}/${totalSeg}).`
			: `已保留已完成分段（${details.completedSegments}/${totalSeg}）。`
		: english
			? `No completed segments yet (0/${totalSeg}).`
			: `无已完成分段（0/${totalSeg}）。`;

	const retryActionEn = hasRetryAction ? "retry manually" : "return to the source note to start transcription again";
	const retryActionZh = hasRetryAction ? "手动重试" : "回到原笔记重新发起转写";

	const waitHintEn = details.retryAfterSeconds !== undefined
		? `Wait about ${details.retryAfterSeconds}s per Retry-After, then ${retryActionEn}.`
		: details.suggestedWaitSeconds !== undefined
			? `Wait about ${details.suggestedWaitSeconds}s, then ${retryActionEn}.`
			: `Wait a moment, then ${retryActionEn}.`;
	const waitHintZh = details.retryAfterSeconds !== undefined
		? `建议按 Retry-After 等待约 ${details.retryAfterSeconds} 秒后${retryActionZh}。`
		: details.suggestedWaitSeconds !== undefined
			? `建议等待约 ${details.suggestedWaitSeconds} 秒后${retryActionZh}。`
			: `请稍等片刻后${retryActionZh}。`;

	switch (details.failureKind) {
		case "http_503": {
			const rangeText = resolveGoogleSegmentRangeText(details);
			const segPhraseZh =
				details.segmentIndex !== undefined && details.totalSegments !== undefined
					? `第 ${details.segmentIndex}/${details.totalSegments} 段${rangeText ? `（${rangeText}）` : ""}未完成`
					: "单段音频（1/1）未完成";
			const segPhraseEn =
				details.segmentIndex !== undefined && details.totalSegments !== undefined
					? `Segment ${details.segmentIndex}/${details.totalSegments}${rangeText ? ` (${rangeText})` : ""} did not finish`
					: "Single-request audio (1/1) did not finish";
			const retryPhraseZh = details.legacyNoRetryOption
				? "本次未启用重试"
				: details.retryConsentGranted
					? `已额外重试 ${details.retryAttempts}/${details.maxRetryAttempts} 次`
					: `本次未勾选 503 自动重试（已额外重试 0/${details.maxRetryAttempts} 次）`;
			const retryPhraseEn = details.legacyNoRetryOption
				? "retry was not enabled"
				: details.retryConsentGranted
					? `after ${details.retryAttempts}/${details.maxRetryAttempts} extra retries`
					: `503 auto-retry off, 0/${details.maxRetryAttempts} extra retries`;
			const progressPhraseZh = details.completedSegments > 0
				? `已保留已完成分段（${details.completedSegments}/${totalSeg}）`
				: `完成 0/${totalSeg} 段`;
			const progressPhraseEn = details.completedSegments > 0
				? `preserved completed segments (${details.completedSegments}/${totalSeg})`
				: `0/${totalSeg} segments completed`;

			const causedBy = english
				? details.retryConsentGranted
					? `Google transcription service temporarily unavailable (HTTP 503). ${segPhraseEn} ${retryPhraseEn}; ${progressPhraseEn}.`
					: `Google transcription service temporarily unavailable (HTTP 503). ${segPhraseEn} (${retryPhraseEn}); ${progressPhraseEn}.`
				: `Google 转写服务暂不可用（HTTP 503）。${segPhraseZh}，${retryPhraseZh}，${progressPhraseZh}。`;

			let nextStep: string;
			if (!hasRetryAction) {
				if (details.retryWaitExceeded && details.retryAfterSeconds !== undefined) {
					nextStep = english
						? "Server wait time exceeded the automatic retry limit, and this task has no in-card retry action. Return to the source note to start transcription again after waiting, or check Technical details."
						: "服务端要求等待时间超过自动上限，且本卡片缺少可恢复记录。请等待后回到原笔记重新发起转写，或展开技术详情核对。";
				} else if (details.legacyNoRetryOption) {
					nextStep = english
						? "Retry was not enabled for this attempt, and this task has no in-card retry action. Return to the source note to start transcription again; you may optionally enable per-file HTTP 503 retry next time."
						: "本次未启用重试，且本卡片缺少可恢复记录。请回到原笔记重新发起转写，下次确认上传时可按需开启“仅本次文件”HTTP 503 重试。";
				} else if (!details.retryConsentGranted) {
					nextStep = english
						? "Per-file 503 auto-retry was off, and this task has no in-card retry action. Return to the source note to start transcription again, and optionally enable per-file HTTP 503 retry next time."
						: "未开启本次自动重试，且本卡片缺少可恢复记录。请回到原笔记重新发起转写，下次确认上传时可按需勾选“仅本次文件”HTTP 503 重试。";
				} else {
					nextStep = english
						? "Stopped at the automatic retry limit to avoid extra quota use, and this task has no in-card retry action. Return to the source note to start transcription again later, or check Technical details."
						: "已达本次自动重试上限并停止重发，且本卡片缺少可恢复记录。请稍后回到原笔记重新发起转写，或展开技术详情核对。";
				}
			} else if (details.retryWaitExceeded && details.retryAfterSeconds !== undefined) {
				nextStep = english
					? "Server wait time exceeded the automatic retry limit, so automatic retries stopped. Retry manually after waiting or check Technical details."
					: "服务端要求等待时间超过自动上限，已停止自动重试。请等待足够时间后再手动重试，或展开技术详情核对。";
			} else if (details.legacyNoRetryOption) {
				nextStep = english
					? "Retry was not enabled for this attempt. Keep the original model selected when retrying; you may optionally enable per-file HTTP 503 retry in the confirmation dialog next time."
					: "本次未启用重试。确认当前仍为原模型后可点击重试，下次确认上传时可按需开启“仅本次文件”HTTP 503 重试。";
			} else if (!details.retryConsentGranted) {
				nextStep = english
					? "Per-file 503 auto-retry was off. You can enable it for a single file in the upload confirmation dialog next time, or expand Technical details if it keeps failing."
					: "未开启本次自动重试。下次确认上传时可按需勾选“仅本次文件”HTTP 503 重试，持续失败时可展开技术详情核对。";
			} else {
				nextStep = english
					? "Stopped at the automatic retry limit to avoid extra quota use. Retry manually later or check segment and wait details in Technical details."
					: "已达本次自动重试上限并停止重发，避免重复占用配额。可稍后重新发起手动重试，或展开技术详情核对分段与等待建议。";
			}
			return { causedBy, nextStep };
		}
		case "http_400":
			return {
				causedBy: english
					? `Google rejected the request parameters or audio payload (HTTP 400, ${segmentLabel}). ${completionNote}`
					: `Google 拒绝了请求参数或音频内容（HTTP 400，当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Convert the audio to standard WAV/MP3/M4A and verify language/model settings before retrying."
					: "请将音频转换为常见格式（WAV/MP3/M4A）并核对语言与模型设置后手动重试。"
			};
		case "http_401":
			return {
				causedBy: english
					? `Google authentication failed (HTTP 401, ${segmentLabel}). ${completionNote}`
					: `Google 身份认证失败（HTTP 401，当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Open Echo Notes settings, verify your Google AI Studio API key, and retry manually."
					: "打开 Echo Notes 设置核对 Google AI Studio API Key 后手动重试。"
			};
		case "http_403":
			return {
				causedBy: english
					? `Google permission check failed (HTTP 403, ${segmentLabel}). ${completionNote}`
					: `Google 权限校验失败（HTTP 403，当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Check your Google AI Studio API key and project permissions before retrying manually."
					: "请在 Google AI Studio 检查 API Key 与项目权限后手动重试。"
			};
		case "authentication_failed": {
			const tagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const tagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			return {
				causedBy: english
					? `Google authentication or permission check failed${tagEn} (${segmentLabel}). ${completionNote}`
					: `Google 认证或权限校验失败${tagZh}（当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Check your Google AI Studio API key and project permissions before retrying manually."
					: "请检查 Google AI Studio API Key 与项目权限后手动重试。"
			};
		}
		case "http_413":
			return {
				causedBy: english
					? `Segment audio request exceeded the payload size limit (HTTP 413, ${segmentLabel}). ${completionNote}`
					: `单段音频请求体积超限（HTTP 413，当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Compress or convert the audio to a smaller format before retrying."
					: "请压缩或转换音频格式后再手动重试。"
			};
		case "http_415":
			return {
				causedBy: english
					? `Google does not support this audio media type (HTTP 415, ${segmentLabel}). ${completionNote}`
					: `Google 不支持当前音频媒体类型（HTTP 415，当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Convert the recording to WAV, MP3, or M4A and retry manually."
					: "请先将录音转换为 WAV、MP3 或 M4A 格式后再手动重试。"
			};
		case "http_429":
			return {
				causedBy: english
					? `Google rate limit reached (HTTP 429, ${segmentLabel}); not retried automatically and subsequent batch uploads were stopped. ${completionNote}`
					: `已触发 Google 请求频率限制（HTTP 429，当前${segmentLabel}）；未自动重试且已停止后续批量上传。${completionNote}`,
				nextStep: english
					? `${waitHintEn} Check rate limits in Google AI Studio if this repeats.`
					: `${waitHintZh}如反复触发请前往 Google AI Studio 配额页核对频率限制。`
			};
		case "http_500":
		case "http_502":
		case "http_504": {
			const statusCode = details.httpStatus ?? (details.failureKind === "http_500" ? 500 : details.failureKind === "http_502" ? 502 : 504);
			const descZh = statusCode === 500 ? "服务端内部错误" : statusCode === 502 ? "网关错误" : "网关超时";
			const descEn = statusCode === 500 ? "internal server error" : statusCode === 502 ? "bad gateway error" : "gateway timeout";
			return {
				causedBy: english
					? `Google ${descEn} (HTTP ${statusCode}, ${segmentLabel}); not retried automatically. ${completionNote}`
					: `Google ${descZh}（HTTP ${statusCode}，当前${segmentLabel}），未自动重试。${completionNote}`,
				nextStep: english ? waitHintEn : waitHintZh
			};
		}
		case "free_tier_verification_required":
			return {
				causedBy: english
					? `This Google project requires Free Tier verification (FREE_TIER_VERIFICATION_REQUIRED, ${segmentLabel}); subsequent uploads stopped. ${completionNote}`
					: `当前 Google 项目需要完成免费层验证（FREE_TIER_VERIFICATION_REQUIRED，当前${segmentLabel}），已停止后续上传。${completionNote}`,
				nextStep: english
					? "Complete project verification in Google AI Studio Projects, then retry manually."
					: "请前往 Google AI Studio 项目页完成免费层验证后再手动重试。"
			};
		case "region_unavailable":
			return {
				causedBy: english
					? `Gemini Developer API is unavailable in the current region (available in the US; not available in mainland China; ${segmentLabel}); subsequent uploads stopped. ${completionNote}`
					: `当前区域暂不支持 Gemini Developer API（美国可用，中国大陆地区暂未开放；当前${segmentLabel}），已停止后续上传。${completionNote}`,
				nextStep: english
					? "Confirm regional availability or switch to another transcription service in settings."
					: "请确认所在地区支持范围，或在设置中切换至其他可用转写服务。"
			};
		case "quota_exceeded":
			return {
				causedBy: english
					? `Google project quota exceeded or billing risk detected (${segmentLabel}); subsequent uploads stopped. ${completionNote}`
					: `当前 Google 项目额度不足或存在计费风险（当前${segmentLabel}），已停止后续上传。${completionNote}`,
				nextStep: english
					? "Check your quota and billing tier in Google AI Studio before retrying manually."
					: "请前往 Google AI Studio 配额页核对额度与项目层级后再决定是否手动重试。"
			};
		case "invalid_model":
			return {
				causedBy: english
					? `Selected Google model${details.model ? ` (${details.model})` : ""} is unavailable or misconfigured (${segmentLabel}). ${completionNote}`
					: `当前选中的 Google 转写模型${details.model ? `（${details.model}）` : ""}不可用或配置异常（当前${segmentLabel}）。${completionNote}`,
				nextStep: english
					? "Check the selected model in Echo Notes settings and Google AI Studio service status."
					: "请在 Echo Notes 设置核对所选模型并确认 Google AI Studio 官方服务状态后重试。"
			};
		case "timeout":
			return {
				causedBy: english
					? `Google transcription request timed out (${segmentLabel}); not retried automatically and sent requests cannot be guaranteed cancelled. ${completionNote}`
					: `Google 转写请求超时（当前${segmentLabel}），未自动重试；已发出的请求不保证可撤销。${completionNote}`,
				nextStep: english
					? "Check your network connection and retry manually later."
					: "请检查网络连接后稍等片刻再手动重试。"
			};
		case "network":
			return {
				causedBy: english
					? `Network error contacting Google transcription service (${segmentLabel}); not retried automatically and sent requests cannot be guaranteed cancelled. ${completionNote}`
					: `无法连接 Google 转写服务（网络错误，当前${segmentLabel}），未自动重试；已发出的请求不保证可撤销。${completionNote}`,
				nextStep: english
					? "Check your network connection and retry manually."
					: "请检查网络连接后手动重试。"
			};
		case "cancelled":
			return {
				causedBy: english
					? `Google transcription was cancelled locally (${segmentLabel}); sent requests cannot be guaranteed cancelled. ${completionNote}`
					: `已停止本地等待并取消 Google 转写任务（当前${segmentLabel}）；已发出的请求不保证可撤销。${completionNote}`,
				nextStep: english
					? "Trigger transcription manually again if you still need this recording transcribed."
					: "如需继续，请核对后重新手动发起转写。"
			};
		case "audio_decode_error":
			return {
				causedBy: english
					? `Audio could not be safely decoded locally to 16kHz mono WAV. ${completionNote}`
					: `音频无法在本机安全解码为 16kHz 单声道 WAV。${completionNote}`,
				nextStep: english
					? "Convert the audio file to standard WAV/MP3/M4A first, then retry."
					: "请先将录音转换为常见音频格式（WAV/MP3/M4A）后再试。"
			};
		case "invalid_response": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const resumeHintZh = details.completedSegments > 0
				? "确认原模型后点击重试即可继续剩余分段；新版再次失败时会记录具体原因。"
				: "确认原模型后点击重试；新版再次失败时会记录具体原因。";
			const resumeHintEn = details.completedSegments > 0
				? "Keep the original model selected and click Retry to continue the remaining segments; future failures will record the specific reason."
				: "Keep the original model selected and click Retry; future failures will record the specific reason.";
			return {
				causedBy: english
					? `Google returned a response that could not be saved${statusTagEn} (specific reason was not recorded in this legacy entry; ${segmentLabel}); original note preserved. ${completionNote}`
					: `Google 返回了无法写入的响应${statusTagZh}（历史记录未保存具体原因，当前${segmentLabel}），已保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? resumeHintEn
						: resumeHintZh
					: english
						? "This task has no in-card retry action. Return to the source note to start transcription again."
						: "本卡片缺少可恢复记录，请回到原笔记重新发起转写。"
			};
		}
		case "response_truncated": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const reasonZh = details.finishReason ? `，完成原因 ${details.finishReason}` : "";
			const reasonEn = details.finishReason ? `; finishReason ${details.finishReason}` : "";
			return {
				causedBy: english
					? `Google returned a truncated transcript response${statusTagEn} (${segmentLabel}${reasonEn}); original note preserved. ${completionNote}`
					: `Google 返回的转写结果被截断${statusTagZh}（当前${segmentLabel}${reasonZh}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? details.completedSegments > 0
							? "Partial output was rejected to protect the note. Retry manually to resume from the remaining segments, or check the recording if truncation repeats."
							: "Partial output was rejected to protect the note. Retry manually, or check the recording if truncation repeats."
						: details.completedSegments > 0
							? "为保护原稿已拒绝写入截断结果。请核对后手动重试以从剩余分段续传；若反复截断请检查该段录音内容。"
							: "为保护原稿已拒绝写入截断结果。请核对后手动重试；若反复截断请检查录音内容或语速密度。"
					: english
						? "Partial output was rejected to protect the note. Return to the source note to start transcription again."
						: "为保护原稿已拒绝写入截断结果，且本卡片缺少可恢复记录。请回到原笔记重新发起转写。"
			};
		}
		case "response_blocked": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const reasonValue = details.blockReason ?? details.finishReason;
			const reasonZh = reasonValue ? `，原因 ${reasonValue}` : "";
			const reasonEn = reasonValue ? `; reason ${reasonValue}` : "";
			return {
				causedBy: english
					? `Google blocked the transcription response due to safety or policy restrictions${statusTagEn} (${segmentLabel}${reasonEn}); original note preserved. ${completionNote}`
					: `Google 响应被安全或内容策略阻断${statusTagZh}（当前${segmentLabel}${reasonZh}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? "Review whether the audio triggers platform policy restrictions before retrying manually, or switch to a local offline transcription service."
						: "请核对录音内容是否触发平台安全或内容策略，确认适合外发后再手动重试，或改用本地离线转写服务。"
					: english
						? "Review whether the audio triggers platform policy restrictions, then return to the source note or switch to a local offline transcription service."
						: "请核对录音内容是否触发平台安全或内容策略，随后回到原笔记重新发起或改用本地离线转写服务。"
			};
		}
		case "response_incomplete": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const reasonZh = details.finishReason ? `，完成原因 ${details.finishReason}` : "";
			const reasonEn = details.finishReason ? `; finishReason ${details.finishReason}` : "";
			return {
				causedBy: english
					? `Google transcription response did not finish normally (non-STOP status)${statusTagEn} (${segmentLabel}${reasonEn}); original note preserved. ${completionNote}`
					: `Google 响应未正常结束（非 STOP 完成状态）${statusTagZh}（当前${segmentLabel}${reasonZh}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? "The server did not return a normal STOP completion status. Retry manually later or expand Technical details if this repeats."
						: "服务端未返回正常完成状态（STOP）。请稍后手动重试；若持续失败请展开技术详情核对。"
					: english
						? "The server did not return a normal STOP completion status. Return to the source note to start transcription again."
						: "服务端未返回正常完成状态（STOP），且本卡片缺少可恢复记录。请回到原笔记重新发起转写。"
			};
		}
		case "response_empty": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			return {
				causedBy: english
					? `Google returned an empty transcript response (no reliable text)${statusTagEn} (${segmentLabel}); original note preserved. ${completionNote}`
					: `Google 返回了空转写结果（无可靠正文）${statusTagZh}（当前${segmentLabel}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? "Check whether this recording segment is silent, too quiet, or contains no speech, then retry manually if appropriate."
						: "请核对该段录音是否静音、音量过低或无人声，确认音频内容正常后再手动重试。"
					: english
						? "Check whether this recording segment is silent or contains no speech, then return to the source note to retry if appropriate."
						: "请核对该段录音是否静音或无人声，确认正常后回到原笔记重新发起转写。"
			};
		}
		case "response_structure_invalid": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			const candZh = details.candidateCount !== undefined ? `，候选数 ${details.candidateCount}` : "";
			const candEn = details.candidateCount !== undefined ? `; candidates ${details.candidateCount}` : "";
			return {
				causedBy: english
					? `Google returned a response with invalid structure or candidate data${statusTagEn} (${segmentLabel}${candEn}); original note preserved. ${completionNote}`
					: `Google 返回的响应结构或候选内容异常${statusTagZh}（当前${segmentLabel}${candZh}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? "The response payload did not match the expected single-candidate transcript structure. Retry manually later or inspect Technical details."
						: "服务端返回的数据结构或候选数量不符合单候选协议要求。请稍后手动重试，或展开技术详情核对。"
					: english
						? "The response payload did not match the expected single-candidate structure. Return to the source note to start transcription again."
						: "服务端返回的数据结构或候选数量不符合单候选协议要求，且本卡片缺少可恢复记录。请回到原笔记重新发起转写。"
			};
		}
		case "response_json_invalid": {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			return {
				causedBy: english
					? `Google returned a response that could not be decoded as valid JSON${statusTagEn} (${segmentLabel}); original note preserved. ${completionNote}`
					: `Google 返回的响应无法按 JSON 解码${statusTagZh}（当前${segmentLabel}），已拒绝写入并保留原稿。${completionNote}`,
				nextStep: hasRetryAction
					? english
						? "Check your network or proxy for interrupted/non-JSON responses, then retry manually."
						: "请检查网络或代理是否导致响应被截断或返回非 JSON 内容，确认后手动重试。"
					: english
						? "Check your network or proxy for interrupted/non-JSON responses, then return to the source note to start transcription again."
						: "请检查网络或代理是否返回了非 JSON 内容，确认后回到原笔记重新发起转写。"
			};
		}
		case "missing_api_key":
			return {
				causedBy: english
					? "Google AI Studio API key is not configured."
					: "未配置 Google AI Studio API Key。",
				nextStep: english
					? "Open Echo Notes settings, save your Google AI Studio API key, and retry."
					: "打开 Echo Notes 设置保存 Google AI Studio API Key 后重试。"
			};
		case "unsupported_format":
		case "unsupported_audio":
			return {
				causedBy: english
					? "Audio file could not be read or its format is unsupported."
					: "录音文件无法读取或音频格式不受支持。",
				nextStep: english
					? "Verify the file exists and convert to a supported format before retrying."
					: "请确认录音文件存在且为受支持的音频格式后重试。"
			};
		case "source_changed":
			return {
				causedBy: english
					? "Audio file or source note is private or changed; transcription aborted and original note preserved."
					: "录音文件或来源笔记为私密或已变化，已中止 Google 转写并保留原稿。",
				nextStep: english
					? "Verify the audio link and privacy settings on the source note before triggering manually."
					: "请核对来源笔记中的录音引用与隐私标记后重新手动发起。"
			};
		case "local_configuration_changed":
			return {
				causedBy: english
					? "Google transcription settings, model, language, confirmation, or API key changed during execution; previous request aborted."
					: "Google 转写配置、模型、语言、确认状态或 API Key 在执行期间发生变化，已中止旧请求。",
				nextStep: english
					? "Confirm your current settings and trigger transcription manually again."
					: "请确认当前设置后重新手动发起转写。"
			};
		default: {
			const statusTagEn = details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "";
			const statusTagZh = details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "";
			return {
				causedBy: english
					? `Google transcription service returned an error${statusTagEn} (${segmentLabel}). ${completionNote}`
					: `Google 转写服务返回异常${statusTagZh}（当前${segmentLabel}）。${completionNote}`,
				nextStep: english ? waitHintEn : waitHintZh
			};
		}
	}
}

function resolveVerifiedLegacyInvalidResponseHttpStatus(
	task: EchoNotesTask,
	persisted: GoogleTranscribeErrorDetails,
	session: DiagnosticSession
): number | undefined {
	if (
		!task.diagnosticSessionId ||
		session.id !== task.diagnosticSessionId ||
		session.kind !== "transcription" ||
		session.status !== "failed"
	) {
		return undefined;
	}

	const taskTraceId = typeof task.traceId === "string" ? task.traceId.trim() : "";
	if (!taskTraceId) {
		return undefined;
	}

	const expectedModel =
		persisted.model ??
		(task.model && isGoogleTranscribeModelId(task.model) ? task.model : undefined);
	if (!expectedModel) {
		return undefined;
	}

	let verifiedGoogleSession = false;
	const sessionModels = new Set<string>();
	let lastFinishedIndex = -1;
	let lastFinishedEvent: DiagnosticSession["events"][number] | undefined;
	let matchingTraceCount = 0;

	for (let index = 0; index < session.events.length; index += 1) {
		const event = session.events[index];
		const data = event.data;
		if (!data) {
			continue;
		}
		if (event.name === "transcription-configuration" || event.name === "google-transcribe-configuration") {
			if (typeof data.provider === "string") {
				if (data.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
					return undefined;
				}
				verifiedGoogleSession = true;
			} else if (event.name === "google-transcribe-configuration") {
				verifiedGoogleSession = true;
			}
			if (typeof data.model === "string" && data.model.trim()) {
				sessionModels.add(data.model.trim());
			}
		} else if (event.name === "google-transcribe-segment-started" || event.name === "google-transcribe-request-started") {
			verifiedGoogleSession = true;
			if (typeof data.model === "string" && data.model.trim()) {
				sessionModels.add(data.model.trim());
			}
		} else if (event.name === "google-transcribe-request-finished") {
			verifiedGoogleSession = true;
			if (typeof data.model === "string" && data.model.trim()) {
				sessionModels.add(data.model.trim());
			}
			lastFinishedIndex = index;
			lastFinishedEvent = event;
			const eventTraceId = typeof data.traceId === "string" ? data.traceId.trim() : "";
			if (eventTraceId === taskTraceId) {
				matchingTraceCount += event.count ?? 1;
			}
		} else if (event.name === "google-transcribe-request-failed") {
			verifiedGoogleSession = true;
			if (typeof data.model === "string" && data.model.trim()) {
				sessionModels.add(data.model.trim());
			}
		}
	}

	if (!verifiedGoogleSession || lastFinishedIndex < 0 || !lastFinishedEvent?.data) {
		return undefined;
	}

	// Model must be confirmed in session and strictly match without mismatch.
	if (sessionModels.size === 0 || !sessionModels.has(expectedModel) || sessionModels.size > 1) {
		return undefined;
	}

	// Last finished event must uniquely and exactly match task.traceId without duplicates or ambiguity.
	const lastFinishedTraceId =
		typeof lastFinishedEvent.data.traceId === "string" ? lastFinishedEvent.data.traceId.trim() : "";
	if (
		!lastFinishedTraceId ||
		lastFinishedTraceId !== taskTraceId ||
		matchingTraceCount !== 1 ||
		(lastFinishedEvent.count !== undefined && lastFinishedEvent.count !== 1)
	) {
		return undefined;
	}

	const status = lastFinishedEvent.data.status;
	if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
		return undefined;
	}

	// No newer request/segment may start after lastFinishedEvent, and no trailing failed event may carry a conflicting status.
	for (let index = lastFinishedIndex + 1; index < session.events.length; index += 1) {
		const trailing = session.events[index];
		if (
			trailing.name === "google-transcribe-request-started" ||
			trailing.name === "google-transcribe-segment-started"
		) {
			return undefined;
		}
		if (trailing.name === "google-transcribe-request-failed" && trailing.data) {
			const failedStatus = trailing.data.httpStatus;
			if (typeof failedStatus === "number" && Number.isInteger(failedStatus) && failedStatus !== status) {
				return undefined;
			}
		}
	}

	// Verify segment metadata does not conflict with persisted/task segment coordinates.
	let latestSegmentEventData: Record<string, unknown> | undefined;
	let latestRequestStartData: Record<string, unknown> | undefined;
	for (let index = 0; index < lastFinishedIndex; index += 1) {
		const event = session.events[index];
		if (event.name === "google-transcribe-segment-started" && event.data) {
			latestSegmentEventData = event.data;
		} else if (event.name === "google-transcribe-request-started" && event.data) {
			latestRequestStartData = event.data;
		}
	}

	const expectedSegIndex = persisted.segmentIndex ?? task.currentSegment;
	const expectedTotalSegs = persisted.totalSegments ?? task.totalSegments;
	const sessionSegIndex =
		typeof latestSegmentEventData?.segmentIndex === "number" && Number.isInteger(latestSegmentEventData.segmentIndex)
			? latestSegmentEventData.segmentIndex
			: typeof latestRequestStartData?.segmentIndex === "number" && Number.isInteger(latestRequestStartData.segmentIndex)
				? latestRequestStartData.segmentIndex
				: undefined;
	const sessionTotalSegs =
		typeof latestSegmentEventData?.totalSegments === "number" && Number.isInteger(latestSegmentEventData.totalSegments)
			? latestSegmentEventData.totalSegments
			: typeof latestRequestStartData?.totalSegments === "number" && Number.isInteger(latestRequestStartData.totalSegments)
				? latestRequestStartData.totalSegments
				: undefined;

	if (expectedSegIndex !== undefined && sessionSegIndex !== undefined && expectedSegIndex !== sessionSegIndex) {
		return undefined;
	}
	if (expectedTotalSegs !== undefined && sessionTotalSegs !== undefined && expectedTotalSegs !== sessionTotalSegs) {
		return undefined;
	}
	if (!latestSegmentEventData && sessionSegIndex === undefined && expectedTotalSegs !== undefined && expectedTotalSegs > 1) {
		return undefined;
	}

	if (latestSegmentEventData) {
		const sessStart =
			typeof latestSegmentEventData.startSeconds === "number" && Number.isFinite(latestSegmentEventData.startSeconds)
				? latestSegmentEventData.startSeconds
				: undefined;
		const sessEnd =
			typeof latestSegmentEventData.endSeconds === "number" && Number.isFinite(latestSegmentEventData.endSeconds)
				? latestSegmentEventData.endSeconds
				: undefined;
		if (
			persisted.segmentStartSeconds !== undefined &&
			sessStart !== undefined &&
			Math.abs(persisted.segmentStartSeconds - sessStart) > 0.01
		) {
			return undefined;
		}
		if (
			persisted.segmentEndSeconds !== undefined &&
			sessEnd !== undefined &&
			Math.abs(persisted.segmentEndSeconds - sessEnd) > 0.01
		) {
			return undefined;
		}
		if (
			persisted.segmentStartSeconds === undefined &&
			persisted.segmentEndSeconds === undefined &&
			persisted.segmentRangeText &&
			sessStart !== undefined &&
			sessEnd !== undefined &&
			sessEnd >= sessStart
		) {
			const derivedRange = resolveGoogleSegmentRangeText({
				...persisted,
				segmentStartSeconds: sessStart,
				segmentEndSeconds: sessEnd,
				segmentRangeText: undefined
			});
			if (derivedRange && derivedRange !== persisted.segmentRangeText) {
				return undefined;
			}
		}
	}

	return status;
}

function isGoogleResponseFailureKind(kind: GoogleTranscribeFailureKind): boolean {
	return (
		kind === "invalid_response" ||
		kind === "response_truncated" ||
		kind === "response_blocked" ||
		kind === "response_incomplete" ||
		kind === "response_empty" ||
		kind === "response_structure_invalid" ||
		kind === "response_json_invalid"
	);
}

function formatGoogleResponseFailureTopNextStep(
	details: GoogleTranscribeErrorDetails,
	copyLanguage: CopyLanguage,
	hasRetryAction: boolean
): string {
	const english = copyLanguage === "en";
	const totalSeg = details.totalSegments ?? Math.max(1, details.completedSegments);
	if (!hasRetryAction) {
		return english
			? "Review the cause below, then return to the source note to start transcription again"
			: "核对下方原因后回到原笔记重新发起转写";
	}
	if (details.completedSegments > 0) {
		return english
			? `${details.completedSegments}/${totalSeg} segments preserved; review details and click Retry to continue`
			: `已保留 ${details.completedSegments}/${totalSeg} 段，核对后点击重试继续剩余分段`;
	}
	return english
		? "Review the cause below, then click Retry manually"
		: "核对下方原因与录音后点击重试";
}

function formatGoogle503TopNextStep(
	details: GoogleTranscribeErrorDetails,
	copyLanguage: CopyLanguage,
	hasRetryAction: boolean
): string {
	const english = copyLanguage === "en";
	const waitSeconds = details.retryAfterSeconds ?? details.suggestedWaitSeconds;
	if (!hasRetryAction) {
		if (waitSeconds !== undefined && waitSeconds > 0) {
			return english
				? `Wait about ${waitSeconds}s, then re-run transcription from the source note`
				: `约 ${waitSeconds} 秒后回到原笔记重新发起转写`;
		}
		return english
			? "Return to the source note to start transcription again"
			: "回到原笔记重新发起转写";
	}
	if (details.retryWaitExceeded && waitSeconds !== undefined) {
		return english
			? `Wait about ${waitSeconds}s, then click Retry manually`
			: `等待约 ${waitSeconds} 秒后手动点击重试`;
	}
	if (waitSeconds !== undefined && waitSeconds > 0) {
		return english
			? `Click Retry in about ${waitSeconds}s`
			: `约 ${waitSeconds} 秒后点击重试`;
	}
	return english
		? "Wait a moment, then click Retry"
		: "稍等片刻后点击重试";
}

function buildLegacyOrUnboundGoogleFailureGuidance(
	task: EchoNotesTask,
	copyLanguage: CopyLanguage,
	hasRetryAction: boolean
): TaskFailureGuidance {
	const english = copyLanguage === "en";
	const segInfo = task.totalSegments
		? english
			? ` (segment ${task.currentSegment ?? 0}/${task.totalSegments})`
			: `（当前分段 ${task.currentSegment ?? 0}/${task.totalSegments}）`
		: "";
	const completedCount = task.completedSegments ?? 0;
	const completionNote = completedCount > 0 && task.totalSegments
		? english
			? ` Preserved completed segments (${completedCount}/${task.totalSegments}).`
			: ` 已保留已完成分段（${completedCount}/${task.totalSegments}）。`
		: "";

	return {
		causedBy: english
			? `Google transcription did not complete${segInfo}; no uniquely bound HTTP status record was found for this task.${completionNote}`
			: `Google 转写未能完成${segInfo}；未找到与本任务唯一绑定的具体 HTTP 状态记录，请勿凭历史日志猜测原因。${completionNote}`,
		nextStep: hasRetryAction
			? english
				? "Check your settings and click Retry manually; expand Technical details if it fails again."
				: "请确认设置与原模型匹配后点击重试手动发起；如仍失败请展开技术详情核对。"
			: english
				? "This task has no in-card retry action. Check your settings and return to the source note to start transcription again."
				: "本卡片缺少可恢复记录，请核对设置后回到原笔记重新发起转写。"
	};
}

function getKindLabel(kind: EchoNotesTaskKind): string {
	switch (kind) {
		case "transcription":
			return "转写";
		case "analysis":
			return "AI 分析";
		case "memory":
			return "记忆提取";
	}
}

function getTaskStatusLabel(status: EchoNotesTaskStatus): string {
	switch (status) {
		case "running":
			return "进行中";
		case "success":
			return "成功";
		case "failed":
			return "失败";
		case "skipped":
			return "已跳过";
		case "paused":
			return "已暂停跟踪";
		case "cancelled":
			return "已取消";
	}
}
