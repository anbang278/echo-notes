import { requestUrl } from "obsidian";
import { buildAnalysisMessages } from "./analysis-templates";
import { parseRecordingSummaryResponse } from "./recording-summary";
import {
	AnalysisError,
	type AnalysisInput,
	type AnalysisResult,
	type ChunkedAnalysisProvider
} from "./analysis-provider";
import { createAnalysisDeadline, waitForAnalysisResponse } from "./analysis-timeout";
import { createChunkAnalysisInput, createSynthesisAnalysisInput } from "./analysis-stage-prompts";
import {
	ANALYSIS_PROVIDER_LABELS,
	OPENCODE_GO_ANALYSIS_BASE_URL,
	getOpenCodeGoAnalysisModelOption,
	isOpenCodeGoAnalysisBaseUrl,
	type EchoNotesSettings
} from "../settings/settings";
import {
	OPENCODE_GO_SESSION_HEADER,
	buildOpenCodeGoAnalysisRequest,
	createOpenCodeGoHttpError,
	createOpenCodeGoSessionId,
	parseOpenCodeGoAnalysisResponse
} from "./opencode-go-protocol";

export class OpenCodeGoAnalysisProvider implements ChunkedAnalysisProvider {
	readonly id = "opencode-go";
	readonly name = ANALYSIS_PROVIDER_LABELS["opencode-go"];

	private readonly model: string;
	private readonly baseUrl: string;
	private readonly apiKey: string;
	private readonly sessionId: string;
	private readonly deadlineAt: number;

	constructor(settings: EchoNotesSettings, apiKey: string) {
		this.model = settings.analysisModel.trim();
		this.baseUrl = settings.analysisBaseUrl.trim();
		this.apiKey = apiKey.trim();
		this.sessionId = createOpenCodeGoSessionId();
		this.deadlineAt = createAnalysisDeadline();
	}

	async analyze(input: AnalysisInput): Promise<AnalysisResult> {
		return this.requestAnalysis(input);
	}

	async analyzeChunk(input: AnalysisInput, chunkIndex: number, totalChunks: number): Promise<AnalysisResult> {
		return this.requestAnalysis(createChunkAnalysisInput(input, chunkIndex, totalChunks));
	}

	async synthesizeChunks(input: AnalysisInput, chunkResults: AnalysisResult[]): Promise<AnalysisResult> {
		const result = await this.requestAnalysis(createSynthesisAnalysisInput(input, chunkResults));
		return {
			...result,
			traceId: uniqueTraceIds([...chunkResults.map((chunk) => chunk.traceId), result.traceId])
		};
	}

	private async requestAnalysis(input: AnalysisInput): Promise<AnalysisResult> {
		if (!this.apiKey) {
			throw new AnalysisError("missing_api_key", `请先在 Echo Notes 设置中配置 ${this.name} 分析 API Key。`);
		}
		if (!isOpenCodeGoAnalysisBaseUrl(this.baseUrl)) {
			throw new AnalysisError(
				"api_error",
				`OpenCode Go 分析必须使用官方基础地址 ${OPENCODE_GO_ANALYSIS_BASE_URL}，请检查设置后重试。`
			);
		}
		const option = getOpenCodeGoAnalysisModelOption(this.model);
		if (!option) {
			throw new AnalysisError(
				"api_error",
				"OpenCode Go 当前已选模型不在支持清单中，请前往设置页重新选择有效模型。"
			);
		}

		const request = buildOpenCodeGoAnalysisRequest(
			option.id,
			this.apiKey,
			buildAnalysisMessages(input),
			this.sessionId
		);

		try {
			const requestStartedAt = Date.now();
			input.diagnostics?.event("request", "analysis-request-started", {
				protocol: request.protocol,
				endpoint: request.url,
				provider: this.id,
				model: option.id,
				inputCharacters: input.transcriptText.length
			});
			const response = await waitForAnalysisResponse(
				() => requestUrl({
					url: request.url,
					method: "POST",
					throw: false,
					headers: request.headers,
					body: JSON.stringify(request.body)
				}),
				this.deadlineAt
			);

			const traceId = readTraceId(response.headers, this.sessionId, this.apiKey);
			input.diagnostics?.event("request", "analysis-request-finished", {
				status: response.status,
				traceId,
				durationMs: Date.now() - requestStartedAt
			});

			const succeeded = response.status >= 200 && response.status < 300;
			let data: unknown;
			try {
				data = response.json;
			} catch {
				if (succeeded) {
					throw new AnalysisError("invalid_response", "OpenCode Go 分析返回了无法解析的结果，请稍后重试。", traceId);
				}
			}
			if (!succeeded) {
				throw createOpenCodeGoHttpError(response.status, data, traceId);
			}

			const text = parseOpenCodeGoAnalysisResponse(option.id, data);
			if (!text) {
				throw new AnalysisError("invalid_response", "OpenCode Go 分析未返回完整有效的文本内容，请稍后重试。", traceId);
			}

			const parsed = parseRecordingSummaryResponse(text, input.includeRecordingSummary);
			if (!parsed.text.trim()) {
				throw new AnalysisError("invalid_response", "OpenCode Go 分析响应中缺少分析正文，请稍后重试。", traceId);
			}

			return {
				...parsed,
				provider: this.id,
				model: option.id,
				traceId
			};
		} catch (error) {
			// 底层传输错误可能包含请求头、会话标识、路径或正文，统一返回固定受控提示。
			const failure = error instanceof AnalysisError
				? error
				: new AnalysisError("network_error", "OpenCode Go 分析网络调用失败，请检查网络连接后重试。");
			input.diagnostics?.event("result", "analysis-request-failed", {
				error: failure.message,
				code: failure.code
			});
			throw failure;
		}
	}
}

function uniqueTraceIds(traceIds: Array<string | undefined>): string | undefined {
	const values = Array.from(new Set(traceIds.map((value) => value?.trim()).filter((value): value is string => Boolean(value))));
	return values.length > 0 ? values.join(", ") : undefined;
}

const SAFE_TRACE_HEADERS = [
	"x-request-id",
	"request-id",
	"x-opencode-request-id",
	"anthropic-request-id",
	"cf-ray",
	"x-ark-request-id",
	"x-tt-logid",
	"x-ds-trace-id"
] as const;

const SAFE_TRACE_ID_PATTERNS: readonly RegExp[] = [
	/^(?:req|request|trace|logid|msg|resp|chatcmpl|cmpl|call|id)[_-][A-Za-z0-9_-]{2,96}$/i,
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	/^[0-9a-f]{16}(?:-[A-Z]{3})?$/i,
	/^[0-9a-f]{16,64}$/i,
	/^[0-9]{10,32}$/
];

function readTraceId(
	headers: Record<string, string> | undefined,
	sessionId: string,
	apiKey: string
): string | undefined {
	if (!headers) {
		return undefined;
	}
	const entries = Object.entries(headers);
	for (const headerName of SAFE_TRACE_HEADERS) {
		const matched = entries.find(([key]) => {
			const lower = key.toLowerCase();
			return lower !== OPENCODE_GO_SESSION_HEADER && lower === headerName;
		});
		if (!matched) {
			continue;
		}
		const safeValue = parseSafeTraceId(matched[1], sessionId, apiKey);
		if (safeValue) {
			return safeValue;
		}
	}
	return undefined;
}

function parseSafeTraceId(raw: string | undefined, sessionId: string, apiKey: string): string | undefined {
	if (typeof raw !== "string") {
		return undefined;
	}
	const value = raw.trim();
	if (!value || value.length > 128) {
		return undefined;
	}
	if (/^ses_/i.test(value) || value === sessionId || (sessionId && value.includes(sessionId))) {
		return undefined;
	}
	if (apiKey && (value === apiKey || value.includes(apiKey) || (value.length >= 8 && apiKey.includes(value)))) {
		return undefined;
	}
	if (/^(?:sk-|oc_sk_|aiza)/i.test(value)) {
		return undefined;
	}
	return SAFE_TRACE_ID_PATTERNS.some((pattern) => pattern.test(value)) ? value : undefined;
}
