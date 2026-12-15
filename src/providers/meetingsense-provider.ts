import type { App } from "obsidian";
import { getAudioMimeType, isSupportedAudioFile } from "../audio/audio-detector";
import { readMpegDuration } from "../audio/bounded-duration";
import {
	captureLocalSource, createDesktopFiles, verifyLocalSource, type LocalDesktopFiles, type LocalVaultFileHandle
} from "../network/local-desktop-files";
import { requestMeetingSense } from "../network/meetingsense-https";
import { createStreamingMultipart } from "../network/streaming-multipart";
import {
	getMeetingSenseBaseUrl, isMeetingSenseKey, MEETINGSENSE_MAX_BODY_BYTES, MEETINGSENSE_MAX_SECONDS, MEETINGSENSE_MODEL
} from "../security/meetingsense-endpoint";
import type { OfflineTranscriptionProviderId, TranscriptionConfig } from "../settings/settings";
import { readLocalAudioDuration } from "./local-audio-duration";
import { parseMeetingSenseResult } from "./meetingsense-result";
import {
	TranscriptionError, type TranscriptionInput, type TranscriptionProvider, type TranscriptionResult
} from "./transcription-provider";

function hasMeetingModel(payload: unknown): boolean {
	return !!payload && typeof payload === "object" && !("error" in payload) && "data" in payload && Array.isArray(payload.data)
		&& payload.data.some((model: unknown) => model && typeof model === "object" && "id" in model && model.id === MEETINGSENSE_MODEL);
}

/** One authorized, synchronous inference per whole recording. No job recovery or retry protocol. */
export class MeetingSenseProvider implements TranscriptionProvider {
	readonly id = "meetingsense";
	readonly name = "MeetingSense（公司内网）";
	private readonly settings: TranscriptionConfig<OfflineTranscriptionProviderId>;

	constructor(
		private readonly app: App,
		settings: TranscriptionConfig<OfflineTranscriptionProviderId>,
		private readonly apiKey: string,
		private readonly deps: { files?: LocalDesktopFiles } = {}
	) {
		// Never pair the old credential with a different endpoint after a settings mutation.
		this.settings = { ...settings };
	}

	async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
		const { audioFile, signal, assertMeetingSenseCurrent } = input;
		const baseUrl = getMeetingSenseBaseUrl(this.settings.baseUrl);
		if (!baseUrl || this.settings.provider !== this.id) {
			throw new TranscriptionError("api_error", "请检查管理员批准的 MeetingSense 服务地址和本机访问策略。");
		}
		const assertCurrent = () => {
			if (signal?.aborted) throw new TranscriptionError("cancelled", "已停止本次 MeetingSense 请求。");
			if (getMeetingSenseBaseUrl(baseUrl) !== baseUrl) {
				throw new TranscriptionError("api_error", "MeetingSense 访问策略已变化，请联系管理员。");
			}
			assertMeetingSenseCurrent?.();
		};
		assertCurrent();
		const apiKey = this.apiKey.trim();
		if (!isMeetingSenseKey(apiKey)) {
			throw new TranscriptionError("missing_api_key", "请为当前 MeetingSense 地址配置有效的个人密钥。");
		}
		const language = input.language ?? this.settings.language;
		if (this.settings.model !== MEETINGSENSE_MODEL || (language !== "zh" && language !== "auto")) {
			throw new TranscriptionError("invalid_model", "请使用 SenseVoice 会议模型，语言选择中文或自动。");
		}
		if (input.resumeLocalTask || input.resumeRemoteTask || input.resumeSegments?.length) {
			throw new TranscriptionError("api_error", "MeetingSense 不支持恢复其他任务，请核对来源后重新发起转写。");
		}
		if (!isSupportedAudioFile(audioFile)) throw new TranscriptionError("unsupported_format", "请选择受支持的录音格式。");

		let handle: LocalVaultFileHandle | undefined;
		try {
			const files = this.deps.files ?? await createDesktopFiles(this.app);
			if (!files) throw new TranscriptionError("unsupported_audio", "MeetingSense 需要桌面版 Obsidian 和本地文件系统 Vault。");
			handle = await files.openVaultFile(audioFile.path);
			const source = await captureLocalSource(handle);
			if (source.sourceSize !== audioFile.stat.size || Math.abs(source.sourceMtimeMs - audioFile.stat.mtime) > 1) {
				throw new TranscriptionError("source_changed", "录音信息已变化，请重新确认文件。");
			}
			const form = createStreamingMultipart(handle, source, {
				model: MEETINGSENSE_MODEL, language, sendAutomaticLanguage: true, responseFormat: "json",
				fileName: "audio." + audioFile.extension.toLowerCase(), mediaType: getAudioMimeType(audioFile), signal
			});
			if (form.contentLength > MEETINGSENSE_MAX_BODY_BYTES) {
				throw new TranscriptionError("file_too_large", "录音和上传表单合计超过 MeetingSense 的 512 MiB 上限，请联系管理员。");
			}
			const duration = await readLocalAudioDuration(handle)
				?? (/^(mp3|mpeg|mpga)$/i.test(audioFile.extension) ? await readMpegDuration(handle) : undefined);
			if (duration !== undefined && duration > MEETINGSENSE_MAX_SECONDS) {
				throw new TranscriptionError("file_too_large", "录音超过 MeetingSense 的两小时上限，请联系管理员。");
			}
			if (duration !== undefined && duration < 0.3) {
				throw new TranscriptionError("audio_decode_error", "录音不足 0.3 秒，请检查录音内容。");
			}
			const request = { baseUrl, apiKey, signal, assertCurrent };
			const checkStarted = performance.now();
			const models = await requestMeetingSense(request);
			assertCurrent();
			input.diagnostics?.event("request", "meetingsense-models-checked", {
				durationMs: Math.round(performance.now() - checkStarted), traceId: models.traceId
			});
			if (!hasMeetingModel(models.data)) {
				throw new TranscriptionError("invalid_model", "服务未提供 SenseVoice 会议模型，请核对地址和模型权限。", models.traceId);
			}

			await verifyLocalSource(handle, source);
			assertCurrent();
			await input.beforeMeetingSenseUpload?.();
			assertCurrent();
			const started = performance.now();
			let uploadedAt: number | undefined;
			const totalBytes = source.sourceSize;
			const response = await requestMeetingSense({
				...request, form,
				onUploadProgress: async (bytes) => {
					const uploadedBytes = Math.min(totalBytes, Math.max(0, bytes - form.headerBytes));
					const phase = bytes === form.contentLength ? "waiting" : "uploading";
					if (phase === "waiting") {
						uploadedAt = performance.now();
						input.diagnostics?.event("request", "meetingsense-upload-finished", { durationMs: Math.round(uploadedAt - started) });
					}
					await input.onProgress?.({ type: "local-asr-progress", phase, uploadedBytes, totalBytes });
				}
			});
			const receivedAt = performance.now();
			assertCurrent();
			await verifyLocalSource(handle, source);
			assertCurrent();
			const result = parseMeetingSenseResult(response.data, duration);
			// Windows reports decode + inference, not separate queue or model timings.
			const seconds = response.data && typeof response.data === "object" && "elapsed_seconds" in response.data
				? response.data.elapsed_seconds : undefined;
			const serviceElapsedMs = typeof seconds === "number" && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
			input.diagnostics?.event("request", "meetingsense-response-received", {
				durationMs: Math.round(receivedAt - started), traceId: response.traceId,
				...(uploadedAt !== undefined ? { responseWaitMs: Math.round(receivedAt - uploadedAt) } : {}),
				...(Number.isSafeInteger(serviceElapsedMs) ? { serviceElapsedMs } : {})
			});
			return { ...result, traceId: response.traceId, configurationFingerprint: input.configurationFingerprint };
		} catch (error) {
			if (error instanceof TranscriptionError) throw error;
			// Native filesystem errors may include absolute paths and personal filenames.
			throw new TranscriptionError("unsupported_audio", "无法读取或核验录音，请检查文件是否仍在本地及访问权限。");
		} finally {
			await handle?.close().catch(() => input.diagnostics?.event("lifecycle", "meetingsense-file-close-failed"));
		}
	}
}
