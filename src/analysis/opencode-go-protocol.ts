import { AnalysisError } from "./analysis-provider";
import {
	OPENCODE_GO_ANALYSIS_BASE_URL,
	getOpenCodeGoAnalysisModelOption,
	isOpenCodeGoAnalysisBaseUrl,
	type OpenCodeGoAnalysisModelOption,
	type OpenCodeGoAnalysisProtocol
} from "../settings/settings";

export { getOpenCodeGoAnalysisModelOption, isOpenCodeGoAnalysisBaseUrl };
export type { OpenCodeGoAnalysisModelOption, OpenCodeGoAnalysisProtocol };

export type OpenCodeGoEndpointPath =
	| "/openai/v1/chat/completions"
	| "/openai/v1/responses"
	| "/anthropic/v1/messages";

export const OPENCODE_GO_PROTOCOL_PATHS: Readonly<Record<OpenCodeGoAnalysisProtocol, OpenCodeGoEndpointPath>> = {
	"chat-completions": "/openai/v1/chat/completions",
	responses: "/openai/v1/responses",
	messages: "/anthropic/v1/messages"
};

export const OPENCODE_GO_SESSION_HEADER = "x-opencode-session";
export const OPENCODE_GO_USER_AGENT = "echo-notes";
export const OPENCODE_GO_ANTHROPIC_VERSION = "2023-06-01";
export const OPENCODE_GO_MESSAGES_MAX_TOKENS = 8192;

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export interface OpenCodeGoRequest {
	protocol: OpenCodeGoAnalysisProtocol;
	path: OpenCodeGoEndpointPath;
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

export function getOpenCodeGoEndpointPath(protocol: OpenCodeGoAnalysisProtocol): OpenCodeGoEndpointPath {
	return OPENCODE_GO_PROTOCOL_PATHS[protocol];
}

export function getOpenCodeGoEndpointUrl(protocol: OpenCodeGoAnalysisProtocol): string {
	return `${OPENCODE_GO_ANALYSIS_BASE_URL}${getOpenCodeGoEndpointPath(protocol)}`;
}

export function createOpenCodeGoSessionId(): string {
	if (typeof crypto !== "undefined") {
		if (typeof crypto.randomUUID === "function") {
			return `ses_${crypto.randomUUID().replace(/-/g, "")}`;
		}
		if (typeof crypto.getRandomValues === "function") {
			const bytes = new Uint8Array(16);
			crypto.getRandomValues(bytes);
			return `ses_${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
		}
	}
	const fallback = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
	return `ses_${fallback}`;
}

export function buildOpenCodeGoAnalysisRequest(
	model: string,
	apiKey: string,
	messages: { system: string; user: string },
	sessionId?: string
): OpenCodeGoRequest {
	const option = getOpenCodeGoAnalysisModelOption(model);
	if (!option) {
		throw new AnalysisError(
			"api_error",
			"OpenCode Go 当前已选模型不在支持清单中，请前往设置页重新选择有效模型。"
		);
	}

	const key = apiKey.trim();
	if (!key) {
		throw new AnalysisError("missing_api_key", "请先在 Echo Notes 设置中配置 OpenCode Go 分析 API Key。");
	}

	const resolvedSessionId = resolveSessionId(sessionId);
	const path = getOpenCodeGoEndpointPath(option.protocol);
	const url = getOpenCodeGoEndpointUrl(option.protocol);
	const headers = createOpenCodeGoHeaders(key, resolvedSessionId);

	switch (option.protocol) {
		case "chat-completions":
			return {
				protocol: option.protocol,
				path,
				url,
				headers,
				body: {
					model: option.id,
					stream: false,
					messages: [
						{ role: "system", content: messages.system },
						{ role: "user", content: messages.user }
					]
				}
			};
		case "responses":
			return {
				protocol: option.protocol,
				path,
				url,
				headers,
				body: {
					model: option.id,
					stream: false,
					instructions: messages.system,
					input: messages.user
				}
			};
		case "messages":
			return {
				protocol: option.protocol,
				path,
				url,
				headers: {
					...headers,
					"anthropic-version": OPENCODE_GO_ANTHROPIC_VERSION
				},
				body: {
					model: option.id,
					max_tokens: OPENCODE_GO_MESSAGES_MAX_TOKENS,
					stream: false,
					system: messages.system,
					messages: [{ role: "user", content: messages.user }]
				}
			};
	}
}

export function parseOpenCodeGoAnalysisResponse(model: string, data: unknown): string | undefined {
	const option = getOpenCodeGoAnalysisModelOption(model);
	if (!option || !isRecord(data)) {
		return undefined;
	}
	if (data.error !== undefined && data.error !== null) {
		return undefined;
	}
	if (data.incomplete_details !== undefined && data.incomplete_details !== null) {
		return undefined;
	}
	if (data.status !== undefined && data.status !== "completed") {
		return undefined;
	}
	if (data.delta !== undefined) {
		return undefined;
	}

	switch (option.protocol) {
		case "chat-completions":
			return getChatCompletionText(data);
		case "responses":
			return getResponsesText(data);
		case "messages":
			return getMessagesText(data);
	}
}

export function createOpenCodeGoHttpError(status: number, _data: unknown, traceId?: string): AnalysisError {
	let detail = "请稍后重试，并检查 OpenCode Go 服务状态与配置；插件不会自动切换模型或按量接口。";
	if (status === 400) {
		detail = "请求参数或当前模型不被该接口接受，请检查所选 OpenCode Go 模型与输入文本后重试；插件不会自动切换模型。";
	} else if (status === 401) {
		detail = "OpenCode Go 分析 API Key 无效、已过期或未授权，请检查设置中的 OpenCode Go 分析 API Key。";
	} else if (status === 402) {
		detail = "OpenCode Go 订阅不可用、套餐额度已耗尽或余额不足，请检查 OpenCode Console 订阅与余额设置；插件不会自动切换到按量接口。";
	} else if (status === 403) {
		detail = "当前工作区、账户区域或服务端策略拒绝访问所选 OpenCode Go 模型，请检查工作区区域（如 Global 设置）与模型地区限制；插件不会自动切换模型。";
	} else if (status === 404) {
		detail = "所选 OpenCode Go 模型或接口当前不可用，请检查配置或在设置页重新选择有效模型；插件不会自动切换模型。";
	} else if (status === 410) {
		detail = "所选 OpenCode Go 模型或接口已下线，请前往设置页重新选择当前支持的 OpenCode Go 模型。";
	} else if (status === 429) {
		detail = "OpenCode Go 请求触发频率限制或套餐额度上限（含峰时倍率），请稍后重试或在 OpenCode Console 查看用量；开启 Use balance 时超额可能产生余额扣费。";
	} else if (status >= 500 && status <= 599) {
		detail = "OpenCode Go 服务暂时不可用，请稍后重试，并可使用请求 Trace ID 排查服务状态。";
	}
	return new AnalysisError("api_error", `OpenCode Go 分析请求失败，HTTP ${status}。${detail}`, traceId);
}

function resolveSessionId(sessionId?: string): string {
	if (sessionId === undefined) {
		return createOpenCodeGoSessionId();
	}
	const trimmed = sessionId.trim();
	if (!SESSION_ID_PATTERN.test(trimmed)) {
		throw new AnalysisError("api_error", "OpenCode Go 会话标识无效，请重新发起分析。");
	}
	return trimmed;
}

function createOpenCodeGoHeaders(apiKey: string, sessionId: string): Record<string, string> {
	return {
		"Content-Type": "application/json",
		Authorization: `Bearer ${apiKey}`,
		"User-Agent": OPENCODE_GO_USER_AGENT,
		[OPENCODE_GO_SESSION_HEADER]: sessionId
	};
}

function getChatCompletionText(data: Record<string, unknown>): string | undefined {
	if (data.object !== undefined && data.object !== "chat.completion") {
		return undefined;
	}
	if (typeof data.type === "string" && (data.type === "error" || data.type.includes("delta") || data.type.includes("chunk"))) {
		return undefined;
	}
	if (!Array.isArray(data.choices) || data.choices.length === 0) {
		return undefined;
	}
	const choices: unknown[] = data.choices;
	const choice = choices[0];
	if (!isRecord(choice) || choice.delta !== undefined) {
		return undefined;
	}
	if (choice.finish_reason !== undefined && choice.finish_reason !== "stop") {
		return undefined;
	}
	if (!isRecord(choice.message)) {
		return undefined;
	}
	const message = choice.message;
	if (message.role !== undefined && message.role !== "assistant") {
		return undefined;
	}
	if (typeof message.refusal === "string" && message.refusal.trim()) {
		return undefined;
	}
	if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
		return undefined;
	}
	if (message.function_call !== undefined && message.function_call !== null) {
		return undefined;
	}
	return extractChatMessageContent(message.content);
}

function extractChatMessageContent(content: unknown): string | undefined {
	if (typeof content === "string") {
		return content.trim() ? content : undefined;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts: string[] = [];
	for (const part of content) {
		if (!isRecord(part) || typeof part.type !== "string") {
			return undefined;
		}
		if (part.type === "reasoning" || part.type === "thinking" || part.type === "redacted_thinking") {
			continue;
		}
		if (part.type === "text" || part.type === "output_text") {
			if (typeof part.text !== "string") {
				return undefined;
			}
			if (part.text.trim()) {
				parts.push(part.text);
			}
			continue;
		}
		return undefined;
	}
	return joinText(parts);
}

function getResponsesText(data: Record<string, unknown>): string | undefined {
	if (typeof data.type === "string" && (data.type.startsWith("response.") || data.type === "error")) {
		return undefined;
	}
	if (data.status !== "completed") {
		return undefined;
	}
	if (data.incomplete_details !== undefined && data.incomplete_details !== null) {
		return undefined;
	}
	if (!Array.isArray(data.output) || data.output.length === 0) {
		return undefined;
	}

	const parts: string[] = [];
	for (const item of data.output) {
		if (!isRecord(item) || typeof item.type !== "string") {
			return undefined;
		}
		if (item.type === "reasoning") {
			continue;
		}
		if (item.type !== "message") {
			return undefined;
		}
		if (item.role !== "assistant" || item.status !== "completed") {
			return undefined;
		}
		if (!Array.isArray(item.content)) {
			return undefined;
		}
		for (const part of item.content) {
			if (!isRecord(part) || typeof part.type !== "string") {
				return undefined;
			}
			if (part.type !== "output_text" || typeof part.text !== "string") {
				return undefined;
			}
			if (part.text.trim()) {
				parts.push(part.text);
			}
		}
	}
	return joinText(parts);
}

function getMessagesText(data: Record<string, unknown>): string | undefined {
	if (data.type !== undefined && data.type !== "message") {
		return undefined;
	}
	if (data.role !== undefined && data.role !== "assistant") {
		return undefined;
	}
	if (data.stop_reason !== undefined && data.stop_reason !== "end_turn" && data.stop_reason !== "stop_sequence") {
		return undefined;
	}
	if (!Array.isArray(data.content) || data.content.length === 0) {
		return undefined;
	}

	const parts: string[] = [];
	for (const part of data.content) {
		if (!isRecord(part) || typeof part.type !== "string") {
			return undefined;
		}
		if (part.type === "thinking" || part.type === "redacted_thinking") {
			continue;
		}
		if (part.type !== "text" || typeof part.text !== "string") {
			return undefined;
		}
		if (part.text.trim()) {
			parts.push(part.text);
		}
	}
	return joinText(parts);
}

function joinText(parts: readonly string[]): string | undefined {
	const text = parts.join("\n").trim();
	return text || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
