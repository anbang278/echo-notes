import { TranscriptionError } from "../providers/transcription-provider";
import { getMeetingSenseBaseUrl, MEETINGSENSE_MAX_BODY_BYTES } from "../security/meetingsense-endpoint";
import { LOCAL_UPLOAD_CHUNK_BYTES } from "./local-http";
import type { StreamingMultipart } from "./streaming-multipart";

interface MeetingSenseRequest {
	baseUrl: string;
	apiKey: string;
	signal?: AbortSignal;
	assertCurrent?: () => void;
	form?: StreamingMultipart;
	onUploadProgress?: (bytes: number) => void | Promise<void>;
}

interface MeetingSenseResponse {
	data: unknown;
	traceId?: string;
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const UNKNOWN_RESULT = "服务端转写结果未知。请先向管理员核实，避免重复上传。";

function statusError(status: number, submitted: boolean, traceId?: string): TranscriptionError {
	const error = (code: TranscriptionError["code"], message: string) =>
		new TranscriptionError(code, "MeetingSense HTTP " + status + "，" + message, traceId, status);
	if (status >= 300 && status < 400) return error("api_error", "已拒绝重定向，请核对公司服务地址。");
	switch (status) {
		case 400: return error("invalid_model", "请核对转写模型和语言。");
		case 401:
		case 403: return error("authentication_failed", "请核对个人密钥和办公网访问权限。");
		case 413: return error("file_too_large", "请求超过网关或服务上限，请向管理员确认录音大小和时长限制。");
		case 415: return error("unsupported_format", "请核对网关是否支持上传音频表单。");
		case 422: return error("audio_decode_error", "请检查录音时长、格式和可辨识语音。");
		case 429: return error("rate_limited", "转写服务繁忙，请稍后手动重试。");
	}
	if (submitted && (status >= 500 || status === 408 || status === 202)) return error("result_unknown", UNKNOWN_RESULT);
	return error("api_error", "请核对公司服务地址和服务状态。");
}

// No arbitrary paths, redirect handling or ambient cookies. The desktop transport is loaded
// lazily because requestUrl cannot stream the multipart body or stop an in-flight upload.
export async function requestMeetingSense(options: MeetingSenseRequest): Promise<MeetingSenseResponse> {
	const { baseUrl, apiKey, form, signal } = options;
	if (getMeetingSenseBaseUrl(baseUrl) !== baseUrl) {
		throw new TranscriptionError("api_error", "请使用管理员批准的 MeetingSense 地址。");
	}
	if (form && (!Number.isSafeInteger(form.contentLength) || form.contentLength <= 0 || form.contentLength > MEETINGSENSE_MAX_BODY_BYTES)) {
		throw new TranscriptionError("file_too_large", "MeetingSense 请求体大小超出限制。");
	}
	const runtime = window as unknown as { require?: (module: string) => unknown };
	let https: typeof import("https");
	try {
		https = runtime.require?.("https") as typeof import("https");
		if (!https?.request) throw new Error();
	} catch {
		throw new TranscriptionError("unsupported_audio", "MeetingSense 需要桌面版 Obsidian。");
	}

	const url = new URL(baseUrl);
	const headers: Record<string, string> = { Authorization: "Bearer " + apiKey };
	if (form) {
		headers["Content-Type"] = form.contentType;
		headers["Content-Length"] = String(form.contentLength);
	}
	options.assertCurrent?.();
	if (signal?.aborted) throw new TranscriptionError("cancelled", "已停止，未上传录音。");
	return new Promise((resolve, reject) => {
		let request: import("http").ClientRequest;
		try {
			request = https.request({
				hostname: url.hostname, port: url.port || undefined, agent: false, rejectUnauthorized: true,
				method: form ? "POST" : "GET", path: form ? "/v1/audio/transcriptions" : "/v1/models", headers
			});
		} catch {
			reject(new TranscriptionError("network_error", "无法创建 MeetingSense 连接，请检查地址和密钥。"));
			return;
		}
		let settled = false;
		let sent = 0;
		let timer: number | undefined;
		const interrupted = (reason: string) => sent > 0
			? new TranscriptionError("result_unknown", reason + UNKNOWN_RESULT)
			: new TranscriptionError("network_error", reason + "请检查办公网连接和公司服务地址。");
		const abort = () => fail(sent > 0 ? interrupted("已停止本地等待。") : new TranscriptionError("cancelled", "已停止，未上传录音。"));
		function cleanup() {
			settled = true;
			window.clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
		function fail(error: TranscriptionError) {
			if (settled) return;
			cleanup();
			request.destroy();
			reject(error);
		}
		function deadline(milliseconds: number, message: string) {
			window.clearTimeout(timer);
			timer = window.setTimeout(() => fail(interrupted(message)), milliseconds);
		}
		const upload = async () => {
			if (settled) return;
			options.assertCurrent?.();
			if (!form) {
				request.end();
				return;
			}
			deadline(60_000, "音频上传停滞。");
			for await (const chunk of form.body) {
				if (settled) return;
				options.assertCurrent?.();
				if (chunk.byteLength > LOCAL_UPLOAD_CHUNK_BYTES || sent + chunk.byteLength > form.contentLength) {
					throw new TranscriptionError("source_changed", "音频长度不一致，请重新检查录音。");
				}
				sent += chunk.byteLength;
				// Await the socket callback before reading the next chunk, even if write() returned true.
				await new Promise<void>((done, failed) => request.write(chunk, (error) => error ? failed(error) : done()));
				if (settled) return;
				if (sent < form.contentLength) {
					deadline(60_000, "音频上传停滞。");
					await options.onUploadProgress?.(sent);
					if (settled) return;
					options.assertCurrent?.();
				}
			}
			if (sent !== form.contentLength) throw new TranscriptionError("source_changed", "音频上传不完整，请重新检查录音。");
			request.end();
			await options.onUploadProgress?.(sent);
		};
		signal?.addEventListener("abort", abort, { once: true });
		deadline(10_000, "MeetingSense 连接超时。");
		request.once("socket", (socket) => {
			socket.once("secureConnect", () => {
				if (!("authorized" in socket) || socket.authorized !== true) {
					fail(new TranscriptionError("network_error", "MeetingSense 证书无效，请联系管理员。"));
					return;
				}
				void upload().catch((error: unknown) => {
					if (form && sent > form.headerBytes) fail(interrupted("录音读取、授权核验或上传中断。"));
					else fail(error instanceof TranscriptionError ? error : interrupted("录音读取或上传中断。"));
				});
			});
		});
		request.once("finish", () => {
			if (!settled) deadline(form ? 30 * 60_000 : 30_000, "等待 MeetingSense 响应超时。");
		});
		request.on("error", (error: Error & { code?: string }) => {
			if (!sent && /CERT|TLS|SSL|UNABLE_TO_VERIFY/.test(error.code ?? "")) {
				fail(new TranscriptionError("network_error", "MeetingSense 证书或安全连接无效，请联系管理员。"));
			} else fail(interrupted("MeetingSense 连接中断。"));
		});
		request.once("close", () => {
			if (!settled) fail(interrupted("MeetingSense 连接已关闭。"));
		});
		request.once("response", (response) => {
			response.on("error", () => fail(interrupted("MeetingSense 响应中断。")));
			response.on("aborted", () => fail(interrupted("MeetingSense 响应中断。")));
			if (settled) { response.destroy(); return; }
			const status = response.statusCode ?? 0;
			const id = response.headers["x-request-id"];
			const traceId = typeof id === "string" && id.toLowerCase() !== apiKey.toLowerCase()
				&& /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id) ? id : undefined;
			if (status !== 200) { fail(statusError(status, sent > 0, traceId)); return; }
			if (form && (sent !== form.contentLength || !request.writableFinished)) { fail(interrupted("服务在上传完成前返回了响应。")); return; }
			const invalid = () => fail(new TranscriptionError("invalid_response", "MeetingSense 响应无效或过大，请联系管理员检查服务。", traceId));
			if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) { invalid(); return; }
			const decoder = new TextDecoder("utf-8", { fatal: true });
			let bytes = 0;
			let body = "";
			response.on("data", (chunk: Uint8Array) => {
				if (settled) return;
				bytes += chunk.byteLength;
				if (bytes > MAX_RESPONSE_BYTES) { invalid(); return; }
				try { body += decoder.decode(chunk, { stream: true }); } catch { invalid(); }
			});
			response.on("end", () => {
				if (settled) return;
				try {
					const data: unknown = JSON.parse(body + decoder.decode());
					cleanup();
					resolve({ data, traceId });
				} catch { invalid(); }
			});
		});
	});
}
