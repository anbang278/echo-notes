import { LOCAL_OPENAI_MOSS_MODEL } from "../settings/settings";
import type { LocalTranscriptionPhase, LocalTranscriptionTaskResume, TranscriptionProgress } from "./transcription-provider";

export const LOCAL_TRANSCRIPT_SAVE_STAGE = "保存转写稿";

const PHASE_LABELS: Record<LocalTranscriptionPhase, string> = {
	creating: "创建本地任务", uploading: "上传音频", waiting: "等待服务返回", decoding: "解码音频",
	diarizing: "分离说话人", transcribing: "转写音频", aligning: "对齐时间轴", saving: LOCAL_TRANSCRIPT_SAVE_STAGE,
	paused: "已暂停", pausing: "完成当前分段后暂停", failed: "本地转写失败",
	canceling: "正在取消，等待服务确认", canceled: "本地任务已取消", "cleanup-pending": "转写稿已保存，服务端清理待重试"
};

/** Whitelist persistent metadata, including when loaded from an older plugin. */
export function parseLocalTask(value: unknown): LocalTranscriptionTaskResume | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const v = value as Record<string, unknown>;
	if (v.protocol !== 1 || typeof v.origin !== "string" || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):1808[013]$/.test(v.origin)) return undefined;
	const text = (key: string): string | undefined => typeof v[key] === "string" && v[key].length > 0 && v[key].length <= 2000 ? v[key] : undefined;
	const clientRequestId = text("clientRequestId"), instanceId = text("instanceId"), sourcePath = text("sourcePath");
	const sourceIdentity = text("sourceIdentity"), model = text("model"), language = text("language"), configurationFingerprint = text("configurationFingerprint");
	const phase = text("phase") as LocalTranscriptionPhase | undefined;
	if (!clientRequestId || !instanceId || !sourcePath || !sourceIdentity || !model || !language || !configurationFingerprint || !phase || !Object.hasOwn(PHASE_LABELS, phase)) return undefined;
	if (![clientRequestId, instanceId].every(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))
		|| (v.jobId !== undefined && (typeof v.jobId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(v.jobId)))) return undefined;
	if (["sourceSize", "sourceMtimeMs", "confirmedOffset"].some(k => typeof v[k] !== "number" || !Number.isFinite(v[k]) || v[k] < 0)) return undefined;
	const moss = v.origin.endsWith(":18083");
	if (moss && (model !== LOCAL_OPENAI_MOSS_MODEL || typeof v.recoveryId !== "string" || !/^[a-f0-9]{64}$/.test(v.recoveryId))) return undefined;
	const sourceSize = v.sourceSize as number, confirmedOffset = v.confirmedOffset as number;
	if (!Number.isSafeInteger(sourceSize) || !Number.isSafeInteger(confirmedOffset) || confirmedOffset > sourceSize) return undefined;
	return {
		protocol: 1, origin: v.origin, clientRequestId, instanceId, sourcePath, sourceSize,
		sourceMtimeMs: v.sourceMtimeMs as number, sourceIdentity, model, language, configurationFingerprint,
		...(moss ? { recoveryId: text("recoveryId") } : {}),
		...(typeof v.completedSegments === "number" && typeof v.totalSegments === "number"
			&& Number.isSafeInteger(v.completedSegments) && Number.isSafeInteger(v.totalSegments)
			&& v.totalSegments > 0 && v.completedSegments >= 0 && v.completedSegments <= v.totalSegments
			? { completedSegments: v.completedSegments, totalSegments: v.totalSegments } : {}),
		...(typeof v.processedSeconds === "number" && typeof v.totalSeconds === "number"
			&& v.processedSeconds >= 0 && v.totalSeconds > 0 && v.totalSeconds <= 28800 && v.processedSeconds <= v.totalSeconds
			? { processedSeconds: v.processedSeconds, totalSeconds: v.totalSeconds } : {}),
		confirmedOffset, phase, ...(text("jobId") ? { jobId: text("jobId") } : {}), ...(v.cancelRequested === true ? { cancelRequested: true } : {})
	};
}

export function formatLocalProgress(progress: Extract<TranscriptionProgress, { type: "local-asr-progress" }>): string {
	const label = PHASE_LABELS[progress.phase];
	if (progress.phase === "uploading" && progress.totalBytes) {
		return `${label} ${Math.min(100, Math.floor((progress.uploadedBytes ?? 0) / progress.totalBytes * 100))}%`;
	}
	if (progress.totalSeconds && progress.processedSeconds !== undefined) {
		const parts = progress.totalSegments ? " · " + String(progress.completedSegments ?? 0) + "/" + String(progress.totalSegments) + " 段" : "";
		return `${label} ${Math.min(100, Math.round(progress.processedSeconds / progress.totalSeconds * 100))}%${parts}`;
	}
	return label;
}

/** Never let a late upload acknowledgement erase the durable cancel intent. */
export function mergeLocalCheckpoint(previous: LocalTranscriptionTaskResume | undefined, next: LocalTranscriptionTaskResume): LocalTranscriptionTaskResume {
	return previous?.cancelRequested && previous.clientRequestId === next.clientRequestId
		? { ...next, cancelRequested: true, phase: previous.phase === "canceled" ? "canceled" : "canceling" }
		: { ...next };
}
