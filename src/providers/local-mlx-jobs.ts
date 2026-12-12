import { normalizeLocalEnhancement, parseLocalEnhancementCapability, requireLocalEnhancementCapability, type LocalAsrEnhancement, type LocalEnhancementCapability } from "./local-asr-enhancement";
import type { TFile } from "obsidian";
import type { OfflineTranscriptionProviderId, TranscriptionConfig } from "../settings/settings";
import { MOSS_MODEL, parseLocalMlxResult } from "./local-mlx-result";
import { readMpegDuration } from "../audio/bounded-duration";
import { readLocalAudioDuration } from "./local-audio-duration";
import { getAudioMimeType } from "../audio/audio-detector";
import { captureLocalSource, verifyLocalSource, type LocalDesktopFiles } from "../network/local-desktop-files";
import { LOCAL_UPLOAD_CHUNK_BYTES, parseLoopbackUrl, type LocalLoopbackHttp, type LocalLoopbackResponse } from "../network/local-http";
import {
	TranscriptionError, createHttpTranscriptionError, type LocalTaskControlResult,
	type LocalTranscriptionPhase, type LocalTranscriptionTaskResume, type TranscriptionProgress, type TranscriptionUtterance
} from "./transcription-provider";

export type { LocalDesktopFiles, LocalVaultFileHandle } from "../network/local-desktop-files";
export { createDesktopFiles } from "../network/local-desktop-files";
export type { LocalLoopbackHttp, LocalLoopbackResponse } from "../network/local-http";
export type LocalMlxCheckpoint = LocalTranscriptionTaskResume;

const PREFIX = "/v1/local-asr";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_DURATION_SECONDS = 8 * 3600;
const STATES = new Set(["uploading", "queued", "running", "canceling", "succeeded", "failed", "canceled", "pausing", "paused", "interrupted"]);

export interface LocalAsrCapabilities {
	instanceId: string;
	version: string;
	maxFileBytes: number;
	maxDurationSeconds: number;
	chunkBytes: number;
	enhancement?: LocalEnhancementCapability;
	requestLookup?: boolean;
	recoveryId?: string;
	maxWindowSeconds?: number;
	autoSegment?: boolean;
	canPause?: boolean;
	speakerLimit?: number;
}

export function isEligibleLocalMlxEndpoint(baseUrl: string): boolean {
	try {
		if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):1808[013]\/v1\/*$/i.test(baseUrl)) return false;
		const parsed = parseLoopbackUrl(baseUrl);
		return parsed.protocol === "http:" && ["18080", "18081", "18083"].includes(parsed.port)
			&& parsed.pathname.replace(/\/+$/, "") === "/v1";
	} catch { return false; }
}

export function normalizeLoopbackOrigin(baseUrl: string): string {
	const parsed = parseLoopbackUrl(baseUrl);
	if (parsed.hostname === "localhost") parsed.hostname = "127.0.0.1";
	return parsed.origin;
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(response: LocalLoopbackResponse, context: string): Record<string, unknown> {
	if (response.status >= 300 && response.status < 400) {
		throw new TranscriptionError("api_error", `${context}：服务返回重定向（HTTP ${response.status}），已拒绝跟随。`, undefined, response.status);
	}
	if (response.status === 404 || response.status === 410) {
		throw new TranscriptionError("local_task_expired", "本地任务已过期或服务已重启；请重新上传音频。", undefined, response.status);
	}
	if (response.status < 200 || response.status >= 300) {
		throw createHttpTranscriptionError(context, response.status, response.bodyText);
	}
	let value: unknown;
	try { value = JSON.parse(response.bodyText); } catch { /* handled below */ }
	if (!object(value)) throw new TranscriptionError("invalid_response", `${context}：响应不是 JSON 对象。`);
	return value;
}

export class LocalMlxCapabilityCache {
	/** Probe on every invocation: a cached instance ID cannot establish safe recovery. */
	async probe(http: LocalLoopbackHttp, origin: string, model: string, signal?: AbortSignal, apiKey = ""): Promise<LocalAsrCapabilities | null> {
		if (!isEligibleLocalMlxEndpoint(origin + "/v1")) return null;
		const moss = origin.endsWith(":18083");
		if (moss && model !== MOSS_MODEL) throw new TranscriptionError("invalid_model", "请使用配套的 MOSS 模型名称。");
		let response: LocalLoopbackResponse;
		try {
			response = await http.request(`${origin}${PREFIX}/capabilities`, {
				method: "GET", headers: authorization(apiKey), timeoutMs: 3000, signal
			});
		} catch { throwIfAborted(signal); return null; }
		if (response.status >= 300 && response.status < 400) parseJson(response, "能力探测");
		if (response.status === 401 || response.status === 403) throw new TranscriptionError("authentication_failed", "本地服务认证失败，请核对该服务的密钥和权限。", undefined, response.status);
		if (response.status !== 200) return null;
		let data: unknown;
		try { data = JSON.parse(response.bodyText); } catch { return null; }
		if (!object(data) || data.service !== (moss ? "echonotes-moss-asr" : "echonotes-mlx-asr") || data.protocol !== 1
			|| !validId(data.instance_id)
			|| !Array.isArray(data.models) || !data.models.every((m) => typeof m === "string") || !data.models.includes(model)
			|| typeof data.max_file_bytes !== "number" || !Number.isSafeInteger(data.max_file_bytes) || data.max_file_bytes <= 0
			|| typeof data.max_duration_seconds !== "number" || !Number.isInteger(data.max_duration_seconds) || data.max_duration_seconds <= 0
			|| typeof data.chunk_bytes !== "number" || !Number.isInteger(data.chunk_bytes) || data.chunk_bytes < 64 * 1024) return null;
		const modelCapabilities = object(data.model_capabilities) ? data.model_capabilities[model] : undefined;
		if (moss && (!object(modelCapabilities) || modelCapabilities.auto_segment !== true
			|| modelCapabilities.max_window_seconds !== 1800 || modelCapabilities.can_pause !== true
			|| data.request_lookup !== true || typeof data.recovery_id !== "string" || !/^[a-f0-9]{64}$/.test(data.recovery_id))) return null;
		const enhancement = parseLocalEnhancementCapability(object(modelCapabilities) ? modelCapabilities.enhancement : undefined);
		return {
			...(moss ? { recoveryId: String(data.recovery_id), autoSegment: true, maxWindowSeconds: 1800, canPause: true } : {}),
			...(enhancement ? { enhancement } : {}),
			...(data.request_lookup === true ? { requestLookup: true } : {}),
			instanceId: data.instance_id, version: typeof data.version === "string" ? data.version : "",
			maxFileBytes: Math.min(data.max_file_bytes, MAX_FILE_BYTES),
			maxDurationSeconds: Math.min(data.max_duration_seconds, MAX_DURATION_SECONDS),
			chunkBytes: Math.min(data.chunk_bytes, LOCAL_UPLOAD_CHUNK_BYTES)
		};
	}
}

function authorization(key: string): Record<string, string> {
	return key.trim() ? { Authorization: `Bearer ${key.trim()}` } : {};
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new TranscriptionError("cancelled", "客户端连接已中断，本地任务恢复信息已保留。");
}

const fallbackTimers = { setTimeout, clearTimeout };
const timers = typeof window === "undefined" ? fallbackTimers : window;

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	await new Promise<void>((resolve, reject) => {
		const abort = () => { timers.clearTimeout(timer); reject(new TranscriptionError("cancelled", "客户端连接已中断。")); };
		const timer = timers.setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
		signal?.addEventListener("abort", abort, { once: true });
	});
}

export async function localConfigurationFingerprint(model: string, language: string, origin: string, enhancement?: LocalAsrEnhancement): Promise<string> {
	const identity: unknown[] = ["local-openai-compatible", model, language, origin];
	if (enhancement) identity.push(enhancement);
	return sha256(new TextEncoder().encode(JSON.stringify(identity)));
}

async function sha256(bytes: Uint8Array): Promise<string> {
	return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice().buffer)))
		.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function jobUrl(task: LocalTranscriptionTaskResume): string {
	if (!isEligibleLocalMlxEndpoint(`${task.origin}/v1`) || !validId(task.jobId)) {
		throw new TranscriptionError("invalid_response", "本地任务恢复标识无效。");
	}
	return `${task.origin}${PREFIX}/jobs/${task.jobId}`;
}

interface JobStatus {
	state: string;
	stage: string;
	receivedBytes: number;
	processedSeconds?: number;
	totalSeconds?: number;
	error?: string;
	completedSegments?: number;
	totalSegments?: number;
}

function statusFrom(data: Record<string, unknown>, task: LocalTranscriptionTaskResume): JobStatus {
	if (data.instance_id !== task.instanceId) throw new TranscriptionError(task.recoveryId ? "network_error" : "local_task_expired",
		task.recoveryId ? "本地服务已重启，请继续原任务以核验断点。" : "本地服务已重启，请重新上传音频。");
	if (data.job_id !== task.jobId || typeof data.state !== "string" || !STATES.has(data.state)) {
		throw new TranscriptionError("invalid_response", "本地服务返回了不匹配的任务状态。");
	}
	const offset = data.received_bytes ?? data.next_offset;
	if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > task.sourceSize
		|| (data.total_bytes !== undefined && data.total_bytes !== task.sourceSize)) {
		throw new TranscriptionError("invalid_response", "本地服务上传偏移或文件长度无效。");
	}
	const processedSeconds = typeof data.processed_seconds === "number" && Number.isFinite(data.processed_seconds) && data.processed_seconds >= 0 ? data.processed_seconds : undefined;
	const totalSeconds = typeof data.duration_seconds === "number" && Number.isFinite(data.duration_seconds) && data.duration_seconds >= 0 ? data.duration_seconds : undefined;
	if (task.recoveryId && (data.client_request_id !== task.clientRequestId || data.recovery_id !== task.recoveryId)) {
		throw new TranscriptionError("invalid_response", "本地服务的作业身份不匹配，已停止恢复。");
	}
	const segment = object(data.segment) ? data.segment : undefined;
	const counts = segment && typeof segment.completed === "number" && Number.isSafeInteger(segment.completed)
		&& typeof segment.total === "number" && Number.isSafeInteger(segment.total) && segment.total > 0
		&& segment.completed >= 0 && segment.completed <= segment.total
		? { completedSegments: segment.completed, totalSegments: segment.total } : {};
	if (task.recoveryId && ((data.segment !== undefined && !counts.totalSegments)
		|| totalSeconds !== undefined && (totalSeconds > MAX_DURATION_SECONDS || (processedSeconds ?? 0) > totalSeconds))) {
		throw new TranscriptionError("invalid_response", "本地分段进度超出录音范围。");
	}
	if (task.recoveryId && data.state === "succeeded" && (!counts.totalSegments || counts.completedSegments !== counts.totalSegments
		|| !totalSeconds || processedSeconds !== totalSeconds)) throw new TranscriptionError("invalid_response", "本地任务的分段尚未完整保存。");
	return {
		...counts,
		state: data.state, stage: typeof data.stage === "string" ? data.stage : data.state,
		receivedBytes: offset, processedSeconds, totalSeconds,
		error: object(data.error) && typeof data.error.message === "string" ? data.error.message : undefined
	};
}

function phaseFor(status: JobStatus): LocalTranscriptionPhase {
	if (status.state === "succeeded") return "saving";
	if (status.state === "pausing" || status.state === "paused" || status.state === "failed") return status.state;
	if (status.state === "interrupted") return "failed";
	if (status.state === "canceled") return "canceled";
	if (status.state === "canceling") return "canceling";
	if (status.state === "uploading") return "uploading";
	if (["decoding", "diarizing", "transcribing", "aligning"].includes(status.stage)) return status.stage as LocalTranscriptionPhase;
	return "waiting";
}

export interface LocalMlxTranscribeDeps {
	http: LocalLoopbackHttp;
	files: LocalDesktopFiles;
	capabilities: LocalAsrCapabilities;
	origin: string;
	apiKey: string;
	configurationFingerprint?: string;
	enhancement?: LocalAsrEnhancement;
	onProgress?: (event: TranscriptionProgress) => Promise<void> | void;
	onCheckpoint?: (task: LocalTranscriptionTaskResume) => Promise<void> | void;
	signal?: AbortSignal;
	checkpoint?: LocalTranscriptionTaskResume;
	/** Deterministic short waits for fault injection tests; production uses the defaults. */
	pollIntervalMs?: number;
	retryDelayMs?: number;
}

/** No DELETE on success, failure or abort. The caller owns durable save acknowledgement. */
export async function runLocalMlxJob(audioFile: TFile, config: TranscriptionConfig<OfflineTranscriptionProviderId>, deps: LocalMlxTranscribeDeps): Promise<{ text: string; utterances?: TranscriptionUtterance[]; qualityWarnings?: string[]; localTask: LocalTranscriptionTaskResume }> {
	const { http, files, capabilities, signal, origin } = deps;
	throwIfAborted(signal);
	if (!isEligibleLocalMlxEndpoint(`${origin}/v1`)) throw new TranscriptionError("unsupported_audio", "本机任务服务地址无效。");
	const enhancement = deps.enhancement ? normalizeLocalEnhancement(deps.enhancement) : undefined;
	if (enhancement) requireLocalEnhancementCapability(capabilities.enhancement, enhancement);
	const language = (config.language || "auto").toLowerCase();
	const fingerprint = deps.configurationFingerprint ?? await localConfigurationFingerprint(config.model, language, origin, enhancement);
	const handle = await files.openVaultFile(audioFile.path);
	try {
		const source = await captureLocalSource(handle);
		if (source.sourceSize > Math.min(capabilities.maxFileBytes, MAX_FILE_BYTES)) {
			throw new TranscriptionError("file_too_large", `音频超过本机服务上限（${Math.min(capabilities.maxFileBytes, MAX_FILE_BYTES)} 字节）。`);
		}
		const previous = deps.checkpoint;
		const legacyRetry = previous?.phase === "failed" && !previous.recoveryId;
		if (capabilities.recoveryId) {
			const duration = await readLocalAudioDuration(handle)
				?? (/^(mp3|mpeg|mpga)$/i.test(audioFile.extension) ? await readMpegDuration(handle) : undefined);
			if (duration && duration > capabilities.maxDurationSeconds) throw new TranscriptionError("file_too_large", "录音超过本地服务声明的整场时长上限，请缩短录音。");
		}
		if (previous && (previous.model !== config.model || previous.language !== language || previous.origin !== origin
			|| previous.configurationFingerprint !== fingerprint)) {
			throw new TranscriptionError("local_configuration_changed", "本地任务的转写配置已变化，请切回原配置继续，或取消旧任务后重新转写。");
		}
		if (previous && (previous.recoveryId !== capabilities.recoveryId || (!previous.recoveryId && !legacyRetry && previous.instanceId !== capabilities.instanceId))) {
			throw new TranscriptionError("local_task_expired", "本地服务已重启，请重新上传音频。");
		}
		if (previous && (previous.sourcePath !== audioFile.path || previous.sourceSize !== source.sourceSize
			|| previous.sourceMtimeMs !== source.sourceMtimeMs || previous.sourceIdentity !== source.sourceIdentity
			|| previous.protocol !== 1)) {
			throw new TranscriptionError("source_changed", "源音频已变化，不能续接旧任务；请取消旧任务后重新发起转写。");
		}
		if (previous?.cancelRequested) throw new TranscriptionError("cancelled", "本地任务正在取消，不能重新提交。");
		// A confirmed legacy failure has no server-side prefix. A manual retry needs a fresh key.
		let task: LocalTranscriptionTaskResume = previous && !legacyRetry ? { ...previous } : {
			protocol: 1, origin, ...(capabilities.recoveryId ? { recoveryId: capabilities.recoveryId } : {}), clientRequestId: crypto.randomUUID(), instanceId: capabilities.instanceId,
			sourcePath: audioFile.path, ...source, model: config.model, language,
			configurationFingerprint: fingerprint, confirmedOffset: 0, phase: "creating"
		};
		const persist = async (patch: Partial<LocalTranscriptionTaskResume> = {}) => {
			task = { ...task, ...patch }; await deps.onCheckpoint?.({ ...task }); throwIfAborted(signal);
		};
		const request = async (url: string, init: Parameters<LocalLoopbackHttp["request"]>[1]): Promise<LocalLoopbackResponse> => {
			for (let attempt = 0; ; attempt++) {
				throwIfAborted(signal);
				try {
					const response = await http.request(url, { ...init, headers: { ...controlHeaders(task, deps.apiKey), ...init.headers }, timeoutMs: REQUEST_TIMEOUT_MS, signal });
					if (response.status < 500 || response.status === 507 || attempt >= 2) return response;
				} catch (error) {
					throwIfAborted(signal);
					if (error instanceof TranscriptionError || attempt >= 2) throw error;
				}
				await delay(deps.retryDelayMs ?? 1000, signal);
			}
		};
		const readStatus = async () => statusFrom(parseJson(await request(jobUrl(task), { method: "GET" }), "查询本地任务"), task);
		let status: JobStatus;
		const reconnect = task.instanceId !== capabilities.instanceId;
		if (reconnect) {
			if (!task.recoveryId || !validId(task.clientRequestId)) throw new TranscriptionError("local_task_expired", "无法核实本地服务恢复信息。");
			// A restart invalidates old job handles. Resolve the original request first, never replay old cleanup.
			task = { ...task, instanceId: capabilities.instanceId };
			const lookup = await request(origin + PREFIX + "/requests/" + task.clientRequestId, { method: "GET" });
			if (task.jobId || lookup.status !== 404 && lookup.status !== 410) {
				const found = parseJson(lookup, "查回中断任务");
				if (!validId(found.job_id) || found.job_id === previous?.jobId) throw new TranscriptionError("invalid_response", "无法核实本地任务编号。");
				task = { ...task, jobId: found.job_id };
				statusFrom(found, task);
			}
			await persist();
		}
		if (!task.jobId) {
			// The idempotency key must be durable before the server can create any work.
			await persist();
			const created = parseJson(await request(`${origin}${PREFIX}/jobs`, {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ client_request_id: task.clientRequestId, model: config.model, language,
					...(capabilities.recoveryId ? { recovery_id: capabilities.recoveryId } : {}),
					total_bytes: source.sourceSize, media_type: getAudioMimeType(audioFile), ...(enhancement ? { enhancement } : {}) })
			}), "创建本地任务");
			if (!validId(created.job_id)) throw new TranscriptionError("invalid_response", "创建任务响应缺少合法 job_id。");
			task = { ...task, jobId: created.job_id };
			status = statusFrom(created, task);
		} else {
			status = await readStatus();
			if (task.recoveryId && (status.state === "interrupted" || (status.state === "paused" && previous?.phase === "paused")
				|| (status.state === "failed" && previous?.phase === "failed"))) {
				status = statusFrom(parseJson(await request(jobUrl(task) + "/resume", { method: "POST" }), "继续本地分段"), task);
			}
		}
		await persist({ confirmedOffset: status.receivedBytes, phase: phaseFor(status) });
		const publish = async () => {
			await deps.onProgress?.({ type: "local-asr-progress", phase: task.phase,
				uploadedBytes: task.confirmedOffset, totalBytes: source.sourceSize,
				completedSegments: status.completedSegments, totalSegments: status.totalSegments,
				processedSeconds: status.processedSeconds, totalSeconds: status.totalSeconds });
			throwIfAborted(signal);
		};
		await publish();
		if (status.state === "uploading") {
			while (task.confirmedOffset < source.sourceSize) {
				throwIfAborted(signal); await verifyLocalSource(handle, source);
				const offset = task.confirmedOffset;
				const length = Math.min(capabilities.chunkBytes, LOCAL_UPLOAD_CHUNK_BYTES, source.sourceSize - offset);
				const payload = await handle.readRange(offset, length);
				if (payload.byteLength !== length) throw new TranscriptionError("source_changed", "音频读取不完整。");
				const digest = await sha256(payload);
				const response = await request(`${jobUrl(task)}/audio`, {
					method: "PUT", headers: { "Content-Type": "application/octet-stream", "X-Offset": String(offset),
						"X-Total-Bytes": String(source.sourceSize), "Content-Range": `bytes ${offset}-${offset + length - 1}/${source.sourceSize}`, "X-Chunk-SHA256": digest }, body: payload
				});
				if (response.status === 409) {
					status = await readStatus();
					// Only this exact block may have been acknowledged while its response was lost.
					if (status.state !== "uploading" || status.receivedBytes !== offset + length) {
						throw new TranscriptionError("invalid_response", "服务端上传偏移冲突，请保留任务并重试。");
					}
				} else {
					const ack = parseJson(response, "上传音频块");
					if (ack.next_offset !== offset + length) throw new TranscriptionError("invalid_response", "上传确认偏移不匹配。");
					if (ack.job_id !== undefined && ack.job_id !== task.jobId) throw new TranscriptionError("invalid_response", "上传确认任务不匹配。");
					if (ack.instance_id !== undefined && ack.instance_id !== task.instanceId) throw new TranscriptionError("local_task_expired", "本地服务已重启。");
					status = { ...status, receivedBytes: offset + length };
				}
				await persist({ confirmedOffset: status.receivedBytes, phase: "uploading" }); await publish();
			}
			await verifyLocalSource(handle, source);
			parseJson(await request(`${jobUrl(task)}/commit`, { method: "POST" }), "提交本地任务");
			await persist({ phase: "waiting" });
			status = await readStatus();
		}
		const deadline = Date.now() + 12 * 3600 * 1000;
		while (true) {
			throwIfAborted(signal);
			await persist({ phase: phaseFor(status), confirmedOffset: status.receivedBytes,
				...(status.totalSeconds ? { processedSeconds: status.processedSeconds, totalSeconds: status.totalSeconds } : {}),
				...(status.totalSegments ? { completedSegments: status.completedSegments, totalSegments: status.totalSegments } : {}) });
			await publish();
			if (status.state === "paused") throw new TranscriptionError("local_paused", "已在分段边界暂停，可继续未完成的分段。");
			if (status.state === "failed" || status.state === "interrupted") throw new TranscriptionError("api_error",
				`本地转写失败：${status.error ?? "未完成的部分可手动重试。"}`);
			if (status.state === "canceled" || status.state === "canceling") throw new TranscriptionError("cancelled", "本地任务已取消或正在取消。");
			if (status.state === "succeeded") {
				await verifyLocalSource(handle, source);
				const result = parseJson(await request(`${jobUrl(task)}/result`, { method: "GET" }), "取回本地结果");
				throwIfAborted(signal); await verifyLocalSource(handle, source);
				if (task.recoveryId && (result.job_id !== task.jobId || result.instance_id !== task.instanceId
					|| !Array.isArray(result.coverage) || result.coverage.length !== task.totalSegments
					|| typeof result.duration !== "number" || Math.abs(result.duration - (task.totalSeconds ?? 0)) > 0.001)) {
					throw new TranscriptionError("invalid_response", "本次转写结果与作业或已保存区间不一致。");
				}
				return { ...parseLocalMlxResult(result, config.model), localTask: { ...task } };
			}
			if (Date.now() >= deadline) throw new TranscriptionError("network_error", "本地任务等待超过 12 小时，恢复信息已保留。");
			await delay(deps.pollIntervalMs ?? 1500, signal); status = await readStatus();
		}
	} finally { await handle.close(); }
}

function controlHeaders(task: LocalTranscriptionTaskResume, key: string): Record<string, string> {
	return { ...authorization(key), ...(task.recoveryId ? { "X-Instance-Id": task.instanceId } : {}) };
}

export async function pauseLocalMlxTask(http: LocalLoopbackHttp, source: LocalTranscriptionTaskResume, apiKey = ""): Promise<LocalTaskControlResult> {
	if (!source.recoveryId || !source.jobId || source.cancelRequested) return { task: source, confirmed: false };
	const caps = await new LocalMlxCapabilityCache().probe(http, source.origin, source.model, undefined, apiKey);
	if (!caps?.canPause || caps.instanceId !== source.instanceId || caps.recoveryId !== source.recoveryId) return { task: source, confirmed: false };
	const result = await http.request(jobUrl(source) + "/pause", { method: "POST", headers: controlHeaders(source, apiKey), timeoutMs: REQUEST_TIMEOUT_MS });
	const status = statusFrom(parseJson(result, "请求暂停"), source);
	return { confirmed: status.state === "paused", task: { ...source, phase: phaseFor(status) } };
}

/** Rebind only via the stable request ID and a new, instance-specific handle. */
async function resolveControlTask(
	http: LocalLoopbackHttp, source: LocalTranscriptionTaskResume, apiKey: string
): Promise<{ task: LocalTranscriptionTaskResume; caps: LocalAsrCapabilities } | "expired" | "unavailable"> {
	const caps = await new LocalMlxCapabilityCache().probe(http, source.origin, source.model, undefined, apiKey);
	if (!caps || caps.recoveryId !== source.recoveryId) return "unavailable";
	if (caps.instanceId === source.instanceId) return { task: source, caps };
	if (!source.recoveryId) return "expired"; // Legacy jobs never survive a restart.
	if (!caps.requestLookup || !validId(source.clientRequestId)) return "unavailable";
	const task = { ...source, instanceId: caps.instanceId };
	const response = await http.request(source.origin + PREFIX + "/requests/" + source.clientRequestId, {
		method: "GET", headers: controlHeaders(task, apiKey), timeoutMs: REQUEST_TIMEOUT_MS
	});
	if (response.status === 404 || response.status === 410) return "expired";
	const data = parseJson(response, "核对本地作业");
	if (!validId(data.job_id) || data.job_id === source.jobId) return "unavailable";
	task.jobId = data.job_id;
	statusFrom(data, task);
	return { task, caps };
}

/** A 202 means cancellation requested, not confirmed. Call again to poll after reload. */
export async function cancelLocalMlxTask(http: LocalLoopbackHttp, source: LocalTranscriptionTaskResume, apiKey = ""): Promise<LocalTaskControlResult> {
	let task: LocalTranscriptionTaskResume = { ...source, cancelRequested: true, phase: "canceling" };
	try {
		const active = await resolveControlTask(http, task, apiKey);
		if (active === "unavailable") return { confirmed: false, task };
		if (active === "expired") return { confirmed: true, expired: true, task: { ...task, phase: "canceled" } };
		task = active.task;
		const capabilities = active.caps;
		const headers = controlHeaders(task, apiKey);
		if (!task.jobId) {
			// New services can recover identity without persisting or resending private prompts.
			let created: Record<string, unknown>;
			if (capabilities.requestLookup) {
				if (!validId(task.clientRequestId)) return { confirmed: false, task };
				const response = await http.request(`${task.origin}${PREFIX}/requests/${task.clientRequestId}`, { method: "GET", headers, timeoutMs: REQUEST_TIMEOUT_MS });
				if ([404, 410].includes(response.status)) return { confirmed: true, expired: true, task: { ...task, phase: "canceled" } };
				created = parseJson(response, "查回待取消任务");
			} else {
			// Recover an acknowledged-or-lost creation by its already persisted idempotency key.
				created = parseJson(await http.request(`${task.origin}${PREFIX}/jobs`, { method: "POST", timeoutMs: REQUEST_TIMEOUT_MS,
				headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ client_request_id: task.clientRequestId,
					model: task.model, language: task.language, total_bytes: task.sourceSize,
					media_type: getAudioMimeType({ extension: task.sourcePath.split(".").pop() ?? "" }) }) }), "恢复待取消任务");
			}
			if (!validId(created.job_id) || created.instance_id !== task.instanceId) return { confirmed: false, task };
			task = { ...task, jobId: created.job_id };
			if (task.recoveryId) statusFrom(created, task);
		}
		const response = await http.request(jobUrl(task), { method: "DELETE", headers, timeoutMs: REQUEST_TIMEOUT_MS });
		if ([204, 404, 410].includes(response.status)) return { confirmed: true, task: { ...task, phase: "canceled" } };
		if (response.status !== 202) return { confirmed: false, task };
		const status = statusFrom(parseJson(await http.request(jobUrl(task), { method: "GET", headers, timeoutMs: REQUEST_TIMEOUT_MS }), "确认取消"), task);
		return { confirmed: status.state === "canceled", task: { ...task, phase: status.state === "canceled" ? "canceled" : "canceling" } };
	} catch { return { confirmed: false, task }; }
}

/** Only call after durable transcript save. Failure cannot reverse an already saved result. */
export async function acknowledgeLocalMlxResult(http: LocalLoopbackHttp, source: LocalTranscriptionTaskResume, apiKey = ""): Promise<LocalTaskControlResult> {
	let task: LocalTranscriptionTaskResume = { ...source, phase: "cleanup-pending" };
	try {
		if (!task.jobId || task.cancelRequested) return { confirmed: false, task };
		const active = await resolveControlTask(http, task, apiKey);
		if (active === "unavailable") return { confirmed: false, task };
		if (active === "expired") return { confirmed: true, expired: true, task };
		task = active.task;
		const headers = controlHeaders(task, apiKey);
		const response = await http.request(jobUrl(task), { method: "GET", headers, timeoutMs: REQUEST_TIMEOUT_MS });
		if ([404, 410].includes(response.status)) return { confirmed: true, task };
		const status = statusFrom(parseJson(response, "确认已保存结果"), task);
		if (status.state !== "succeeded") return { confirmed: false, task };
		const removed = await http.request(jobUrl(task), { method: "DELETE", headers, timeoutMs: REQUEST_TIMEOUT_MS });
		return { confirmed: [204, 404, 410].includes(removed.status), task };
	} catch { return { confirmed: false, task }; }
}
