import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { RequestUrlResponse } from "obsidian";
import {
	AGENTPLAN_ANALYSIS_MODELS,
	ANALYSIS_PROVIDER_DEFAULTS,
	ANALYSIS_PROVIDER_LABELS,
	DEFAULT_ANALYSIS_TEMPLATES,
	DEFAULT_SETTINGS,
	MEMORY_PROVIDER_LABELS,
	OPENCODE_GO_ANALYSIS_BASE_URL,
	OPENCODE_GO_ANALYSIS_MODELS,
	OPENCODE_GO_DEFAULT_ANALYSIS_MODEL,
	OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
	getOpenCodeGoAnalysisModelOption,
	getOpenCodeGoModelSelectionState,
	isAnalysisProviderId,
	isLegacyOpenCodeGoAnalysisBaseUrl,
	isMemoryProviderId,
	isOpenCodeGoAnalysisBaseUrl,
	isOpenCodeGoAnalysisModelId,
	normalizeEchoNotesSettings,
	requiresOpenCodeGoModelReselection,
	type EchoNotesSettings,
	type OpenCodeGoAnalysisProtocol
} from "../src/settings/settings";
import { AnalysisError, type AnalysisInput, type ChunkedAnalysisProvider } from "../src/analysis/analysis-provider";
import { createAnalysisProvider } from "../src/analysis/analysis-provider-registry";
import { OpenCodeGoAnalysisProvider } from "../src/analysis/opencode-go-analysis-provider";
import {
	OPENCODE_GO_ANTHROPIC_VERSION,
	OPENCODE_GO_MESSAGES_MAX_TOKENS,
	OPENCODE_GO_PROTOCOL_PATHS,
	OPENCODE_GO_SESSION_HEADER,
	OPENCODE_GO_USER_AGENT,
	buildOpenCodeGoAnalysisRequest,
	createOpenCodeGoSessionId,
	getOpenCodeGoEndpointPath,
	getOpenCodeGoEndpointUrl,
	parseOpenCodeGoAnalysisResponse
} from "../src/analysis/opencode-go-protocol";
import { diagnoseAnalysisProviderSettings } from "../src/analysis/analysis-diagnostics";
import { ANALYSIS_TASK_TIMEOUT_MS } from "../src/analysis/analysis-timeout";
import { RECORDING_SUMMARY_END, RECORDING_SUMMARY_START } from "../src/analysis/recording-summary";
import { recoverRecordingSummary } from "../src/analysis/recording-summary-recovery";
import { insertOrReplaceTranscriptAnalysis, renderTranscriptAnalysisWithTechnicalInfo } from "../src/analysis/analysis-output";
import { readTranscriptRecordingSummary } from "../src/analysis/analysis-technical";
import {
	createAnalysisCheckpoint,
	createAnalysisCheckpointIdentity,
	renderAnalysisCheckpoint
} from "../src/analysis/analysis-checkpoint";
import { splitAnalysisText } from "../src/analysis/analysis-chunking";
import {
	getAnalysisApiKeySecretId,
	getMemoryApiKeySecretId,
	getTranscriptionApiKeySecretId
} from "../src/security/provider-secrets";
import { queueResponse, requests, resetRequests } from "./fixtures/openai-official-obsidian";

interface GoCatalogModelSnapshot {
	id: string;
	name: string;
	type: string;
	recommended_api: string;
	modalities?: {
		input?: string[];
		output?: string[];
	};
	go?: {
		monthly_usage?: { go?: number } | null;
		training?: boolean;
		zdr?: boolean;
		limited_regions?: boolean;
	};
	has_peak_multipliers?: boolean;
}

interface GoCatalogSnapshot {
	source: string;
	fetchedAt: string;
	models: GoCatalogModelSnapshot[];
	oldIds: string[];
	retained: string[];
	added: string[];
	removed: string[];
	contributor: string[];
	chatWithAudio: string[];
}

const CATALOG_PATH = path.resolve(
	process.cwd(),
	"tests/fixtures/opencode-go-catalog-snapshot.json"
);
const CATALOG: GoCatalogSnapshot = JSON.parse(readFileSync(CATALOG_PATH, "utf8")) as GoCatalogSnapshot;

const API_KEY = "oc_sk_synthetic_opencode_go_test_key_0123456789";
const PRIVATE_TEXT = "合成保密转写正文_仅用于本地单测_918273";
const PRIVATE_PATH = "/Users/synthetic-user/private-vault/board-meeting.md";
const INVALID_SENTINEL_MODEL = "removed-secret-model-sentinel-8842";
const INVALID_SENTINEL_URL = "https://attacker.invalid/secret-path?token=leaked_sentinel_991";

const BASE_INPUT: AnalysisInput = {
	template: DEFAULT_ANALYSIS_TEMPLATES["work-minutes"],
	transcriptTitle: "Synthetic meeting.transcript",
	transcriptText: PRIVATE_TEXT,
	copyLanguage: "zh",
	includeRecordingSummary: true
};

function createGoSettings(overrides: Partial<EchoNotesSettings> = {}): EchoNotesSettings {
	return {
		...DEFAULT_SETTINGS,
		analysisProvider: "opencode-go",
		analysisBaseUrl: OPENCODE_GO_ANALYSIS_BASE_URL,
		analysisModel: OPENCODE_GO_DEFAULT_ANALYSIS_MODEL,
		...overrides
	};
}

function createResponse(json: unknown, status = 200, headers?: Record<string, string>): RequestUrlResponse {
	return {
		status,
		headers: headers ?? { "X-Request-Id": "req-go-synthetic" },
		json,
		text: typeof json === "string" ? json : JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0)
	};
}

function createProtocolSuccessPayload(protocol: OpenCodeGoAnalysisProtocol, text = "## 会议纪要\n\n整理合成会议结论。"): unknown {
	switch (protocol) {
		case "chat-completions":
			return {
				object: "chat.completion",
				choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }]
			};
		case "responses":
			return {
				status: "completed",
				error: null,
				output: [
					{ type: "reasoning", summary: [{ type: "summary_text", text: "不应输出的推理摘要" }] },
					{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }
				]
			};
		case "messages":
			return {
				type: "message",
				role: "assistant",
				stop_reason: "end_turn",
				content: [
					{ type: "thinking", thinking: "不应输出的思考过程" },
					{ type: "text", text }
				]
			};
	}
}

beforeEach(() => {
	resetRequests();
	Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
});

afterEach(() => {
	mock.restoreAll();
	resetRequests();
	Reflect.deleteProperty(globalThis, "window");
});

// T1: 独立读取已提交的公开目录快照 tests/fixtures/opencode-go-catalog-snapshot.json 校验 32 款有效文本模型，绝不用生产常量反推预期
test("T1: independent filter against committed public catalog snapshot matches exact 32 eligible text models and exclusions", () => {
	assert.equal(CATALOG.source, "https://opencode.ai/inference/go/v1/models");
	assert.equal(CATALOG.fetchedAt, "2026-12-29T09:20:29+08:00");
	const eligible = CATALOG.models.filter((item) =>
		item.type === "chat" &&
		Boolean(item.modalities?.input?.includes("text")) &&
		Boolean(item.modalities?.output?.includes("text")) &&
		typeof item.go?.monthly_usage?.go === "number" &&
		item.go.monthly_usage.go > 0 &&
		item.go.training === false
	);
	assert.equal(eligible.length, 32);

	const expectedIds = eligible.map((item) => item.id);
	const expectedLabels = eligible.map((item) => item.name);
	const expectedProtocols = eligible.map((item): OpenCodeGoAnalysisProtocol => {
		if (item.recommended_api === "chat-completions" || item.recommended_api === "responses" || item.recommended_api === "messages") {
			return item.recommended_api;
		}
		assert.equal(item.id, "gemini-4-argon");
		assert.equal(item.recommended_api, "interactions");
		return "chat-completions";
	});

	assert.equal(OPENCODE_GO_ANALYSIS_MODELS.length, 32);
	assert.equal(new Set(OPENCODE_GO_ANALYSIS_MODELS.map((option) => option.id)).size, 32);
	assert.deepEqual(OPENCODE_GO_ANALYSIS_MODELS.map((option) => option.id), expectedIds);
	assert.deepEqual(OPENCODE_GO_ANALYSIS_MODELS.map((option) => option.label), expectedLabels);
	assert.deepEqual(OPENCODE_GO_ANALYSIS_MODELS.map((option) => option.protocol), expectedProtocols);

	// 验证 Fast 与普通版本名称及 ID 均可明确区分
	assert.notEqual(
		getOpenCodeGoAnalysisModelOption("deepseek-v4.1-flash")?.label,
		getOpenCodeGoAnalysisModelOption("deepseek-v4.1-flash-fast")?.label
	);
	assert.notEqual(
		getOpenCodeGoAnalysisModelOption("glm-5.3")?.label,
		getOpenCodeGoAnalysisModelOption("glm-5.3-fast")?.label
	);
	assert.notEqual(
		getOpenCodeGoAnalysisModelOption("kimi-k3.1-pro")?.label,
		getOpenCodeGoAnalysisModelOption("kimi-k3.1-pro-fast")?.label
	);

	// 验证 6 保留、26 新增、12 移出
	const oldIdSet = new Set(CATALOG.oldIds);
	const eligibleSet = new Set(expectedIds);
	const retained = expectedIds.filter((id) => oldIdSet.has(id));
	const added = expectedIds.filter((id) => !oldIdSet.has(id));
	const removed = CATALOG.oldIds.filter((id) => !eligibleSet.has(id));
	assert.equal(retained.length, 6);
	assert.equal(added.length, 26);
	assert.equal(removed.length, 12);
	assert.deepEqual(retained, CATALOG.retained);
	assert.deepEqual(added, CATALOG.added);
	assert.deepEqual(removed, CATALOG.removed);
	for (const id of retained) {
		assert.equal(isOpenCodeGoAnalysisModelId(id), true);
	}
	for (const id of removed) {
		assert.equal(isOpenCodeGoAnalysisModelId(id), false);
	}

	// 验证 2 款训练型 Contributor、5 款 decision、3 款 embedding 均被排除
	const excludedTraining = CATALOG.models.filter((item) => item.go?.training === true).map((item) => item.id);
	const excludedDecision = CATALOG.models.filter((item) => item.type === "decision").map((item) => item.id);
	const excludedEmbedding = CATALOG.models.filter((item) => item.type === "embedding").map((item) => item.id);
	assert.deepEqual(excludedTraining, ["iceman-contributor-free", "beam-contributor"]);
	assert.equal(excludedDecision.length, 5);
	assert.equal(excludedEmbedding.length, 3);
	for (const excludedId of [...excludedTraining, ...excludedDecision, ...excludedEmbedding]) {
		assert.equal(isOpenCodeGoAnalysisModelId(excludedId), false, `${excludedId} 不得进入 Go 常规分析目录`);
		assert.equal(getOpenCodeGoAnalysisModelOption(excludedId), undefined);
	}

	// 验证协议计数与元数据（limitedRegions / hasPeakMultiplier / zdr）一致
	const protocolCounts = new Map<OpenCodeGoAnalysisProtocol, number>();
	for (const option of OPENCODE_GO_ANALYSIS_MODELS) {
		protocolCounts.set(option.protocol, (protocolCounts.get(option.protocol) ?? 0) + 1);
	}
	assert.equal(protocolCounts.get("chat-completions"), 20);
	assert.equal(protocolCounts.get("responses"), 6);
	assert.equal(protocolCounts.get("messages"), 6);

	for (const item of eligible) {
		const option = getOpenCodeGoAnalysisModelOption(item.id);
		assert.ok(option);
		assert.equal(Boolean(option.limitedRegions), item.go?.limited_regions === true, item.id);
		assert.equal(Boolean(option.hasPeakMultiplier), item.has_peak_multipliers === true, item.id);
		assert.equal(option.zdr, item.go?.zdr, item.id);
	}
});

// T2: 首次默认、旧 URL 归一化、6 保留、12 失效/未知/排除不静默回退、重载保态、跨服务商隔离
test("T2: settings normalization keeps valid models, preserves invalid models for reselection, and isolates other providers", () => {
	assert.equal(OPENCODE_GO_ANALYSIS_BASE_URL, "https://opencode.ai/inference/go");
	assert.equal(OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL, "https://opencode.ai/zen/go/v1");
	assert.equal(OPENCODE_GO_DEFAULT_ANALYSIS_MODEL, "deepseek-v4.1-flash");
	assert.equal(ANALYSIS_PROVIDER_DEFAULTS["opencode-go"].analysisBaseUrl, OPENCODE_GO_ANALYSIS_BASE_URL);
	assert.equal(ANALYSIS_PROVIDER_DEFAULTS["opencode-go"].analysisModel, "deepseek-v4.1-flash");
	assert.equal(ANALYSIS_PROVIDER_LABELS["opencode-go"], "【推荐】OpenCode Go");
	assert.equal(isAnalysisProviderId("opencode-go"), true);
	assert.equal(isMemoryProviderId("opencode-go"), false);
	assert.equal(Object.hasOwn(MEMORY_PROVIDER_LABELS, "opencode-go"), false);
	assert.equal(isLegacyOpenCodeGoAnalysisBaseUrl("https://opencode.ai/zen/go/v1/"), true);
	assert.equal(isLegacyOpenCodeGoAnalysisBaseUrl(OPENCODE_GO_ANALYSIS_BASE_URL), false);

	// 首次选 Go 或未设置/空模型 -> 默认 deepseek-v4.1-flash + 官方新 URL
	for (const emptyModel of [undefined, "", "   "]) {
		const normalized = normalizeEchoNotesSettings({
			analysisProvider: "opencode-go",
			analysisBaseUrl: OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
			analysisModel: emptyModel
		});
		assert.equal(normalized.analysisBaseUrl, OPENCODE_GO_ANALYSIS_BASE_URL);
		assert.equal(normalized.analysisModel, "deepseek-v4.1-flash");
		assert.equal(getOpenCodeGoModelSelectionState(normalized.analysisModel), "valid");
		assert.equal(requiresOpenCodeGoModelReselection(normalized), false);
	}

	// 6 个保留有效旧 ID 原样保留，且旧 URL 归一为新官方根地址
	for (const retainedId of CATALOG.retained) {
		const normalized = normalizeEchoNotesSettings({
			analysisProvider: "opencode-go",
			analysisBaseUrl: OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
			analysisModel: retainedId
		});
		assert.equal(normalized.analysisBaseUrl, OPENCODE_GO_ANALYSIS_BASE_URL);
		assert.equal(normalized.analysisModel, retainedId);
		assert.equal(requiresOpenCodeGoModelReselection(normalized), false);
		const reloaded = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(normalized)));
		assert.equal(reloaded.analysisModel, retainedId);
	}

	// 12 个已移出旧 ID、2 款 Contributor、decision/embedding 与未知非空 ID 绝不静默回退，二次重载仍保留并本地阻断
	const invalidModels = [
		...CATALOG.removed,
		...CATALOG.contributor,
		"jev-1.14",
		"text-embedding-3-small",
		"minimax-m2.5",
		INVALID_SENTINEL_MODEL
	];
	for (const invalidId of invalidModels) {
		const normalized = normalizeEchoNotesSettings({
			analysisProvider: "opencode-go",
			analysisBaseUrl: OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
			analysisModel: `  ${invalidId}  `
		});
		assert.equal(normalized.analysisBaseUrl, OPENCODE_GO_ANALYSIS_BASE_URL);
		assert.equal(normalized.analysisModel, invalidId, `${invalidId} 不得静默回退到默认模型`);
		assert.equal(getOpenCodeGoModelSelectionState(normalized.analysisModel), "invalid");
		assert.equal(requiresOpenCodeGoModelReselection(normalized), true);

		const reloaded = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(normalized)));
		assert.equal(reloaded.analysisModel, invalidId, "重新加载后不得冲掉重新选择状态");
		assert.equal(requiresOpenCodeGoModelReselection(reloaded), true);

		const diag = diagnoseAnalysisProviderSettings(reloaded, API_KEY);
		assert.equal(diag.canAttemptAnalysis, false);
		assert.ok(diag.items.some((item) => item.severity === "error" && item.title === "模型不在当前 OpenCode Go 清单中"));
		assert.equal(JSON.stringify(diag).includes(INVALID_SENTINEL_MODEL), false, "自检结果不得回显原始失效模型字符串");
	}
	assert.equal(requests.length, 0, "归一化与自检零外发请求");

	// AgentPlan 同名 deepseek-v4-flash、全局默认、其他服务商、Memory 与 SecretStorage 槽位不受影响
	assert.ok(AGENTPLAN_ANALYSIS_MODELS.some((option) => option.id === "deepseek-v4-flash"));
	assert.equal(DEFAULT_SETTINGS.analysisModel, "deepseek-v4-pro");
	const agentPlanNormalized = normalizeEchoNotesSettings({
		analysisProvider: "volcengine-agentplan",
		analysisModel: "deepseek-v4-flash"
	});
	assert.equal(agentPlanNormalized.analysisModel, "deepseek-v4-flash");
	assert.equal(normalizeEchoNotesSettings({ memoryProvider: "opencode-go" }).memoryProvider, DEFAULT_SETTINGS.memoryProvider);
	const goSecretId = getAnalysisApiKeySecretId("opencode-go");
	assert.equal(goSecretId, "echo-notes-analysis-api-key-opencode-go");
	assert.equal(
		new Set([
			goSecretId,
			getAnalysisApiKeySecretId("openai-official"),
			getMemoryApiKeySecretId("deepseek"),
			getTranscriptionApiKeySecretId("google-transcribe")
		]).size,
		4
	);
	assert.equal(JSON.stringify(normalizeEchoNotesSettings(createGoSettings())).includes(API_KEY), false);
});

// T3: 真实工厂路由全部 32 款模型 + 闭集路径 + 诚实 User-Agent + Bearer + session + Gemini 跨协议 + 绕过 UI 阻断
test("T3: factory routes all 32 models through closed-set Go endpoints and blocks bypassed invalid configs", async () => {
	assert.deepEqual(OPENCODE_GO_PROTOCOL_PATHS, {
		"chat-completions": "/openai/v1/chat/completions",
		responses: "/openai/v1/responses",
		messages: "/anthropic/v1/messages"
	});
	assert.equal(getOpenCodeGoEndpointPath("chat-completions"), "/openai/v1/chat/completions");
	assert.equal(getOpenCodeGoEndpointUrl("chat-completions"), "https://opencode.ai/inference/go/openai/v1/chat/completions");
	assert.equal(getOpenCodeGoEndpointUrl("responses"), "https://opencode.ai/inference/go/openai/v1/responses");
	assert.equal(getOpenCodeGoEndpointUrl("messages"), "https://opencode.ai/inference/go/anthropic/v1/messages");

	const seenSessions = new Set<string>();
	for (const option of OPENCODE_GO_ANALYSIS_MODELS) {
		queueResponse(createResponse(createProtocolSuccessPayload(option.protocol)));
		const provider = createAnalysisProvider(createGoSettings({ analysisModel: option.id }), `  ${API_KEY}  `);
		assert.ok(provider instanceof OpenCodeGoAnalysisProvider);

		const result = await provider.analyze(BASE_INPUT);
		const req = requests.at(-1)!;
		assert.equal(req.method, "POST");
		assert.equal(req.throw, false);
		assert.equal(req.url, getOpenCodeGoEndpointUrl(option.protocol), option.id);
		assert.equal(req.headers?.Authorization, `Bearer ${API_KEY}`, option.id);
		assert.equal(req.headers?.["Content-Type"], "application/json", option.id);
		assert.equal(req.headers?.["User-Agent"], OPENCODE_GO_USER_AGENT, option.id);

		const sessionHeader = req.headers?.[OPENCODE_GO_SESSION_HEADER];
		assert.ok(sessionHeader && /^ses_[0-9a-f]{32}$/.test(sessionHeader), `session header format invalid for ${option.id}`);
		assert.equal(sessionHeader.includes(option.id), false);
		assert.equal(sessionHeader.includes(PRIVATE_TEXT), false);
		assert.equal(seenSessions.has(sessionHeader), false, "每次新分析应生成唯一会话 ID");
		seenSessions.add(sessionHeader);

		const body = JSON.parse(String(req.body)) as Record<string, unknown>;
		assert.equal(body.model, option.id);
		assert.equal(body.stream, false);
		assert.equal("audio" in body, false);
		assert.equal("contents" in body, false);
		assert.equal("generationConfig" in body, false);
		assert.equal("systemInstruction" in body, false);

		if (option.protocol === "chat-completions") {
			assert.equal("x-api-key" in (req.headers ?? {}), false);
			assert.equal("anthropic-version" in (req.headers ?? {}), false);
			assert.equal("temperature" in body, false);
			assert.ok(Array.isArray(body.messages));
			assert.equal(JSON.stringify(body.messages).includes(PRIVATE_TEXT), true);
		} else if (option.protocol === "responses") {
			assert.equal("x-api-key" in (req.headers ?? {}), false);
			assert.equal(typeof body.instructions, "string");
			assert.equal(typeof body.input, "string");
			assert.equal(String(body.input).includes(PRIVATE_TEXT), true);
		} else {
			assert.equal(req.headers?.["anthropic-version"], OPENCODE_GO_ANTHROPIC_VERSION);
			assert.equal("x-api-key" in (req.headers ?? {}), false);
			assert.equal(body.max_tokens, OPENCODE_GO_MESSAGES_MAX_TOKENS);
			assert.equal(typeof body.system, "string");
			assert.ok(Array.isArray(body.messages));
			assert.equal(JSON.stringify(body.messages).includes(PRIVATE_TEXT), true);
		}

		assert.equal(result.provider, "opencode-go");
		assert.equal(result.model, option.id);
		assert.equal(result.traceId, "req-go-synthetic");
		assert.equal(result.raw, undefined, "不得暴露 raw 响应给下游");
		assert.equal(result.text.includes("不应输出"), false);
	}
	assert.equal(requests.length, 32);

	// 专门核验 gemini-4-argon 跨协议走 Chat Completions 且不含 interactions 字段
	const geminiArgonReq = requests[OPENCODE_GO_ANALYSIS_MODELS.findIndex((m) => m.id === "gemini-4-argon")];
	assert.equal(geminiArgonReq.url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
	const geminiBody = JSON.parse(String(geminiArgonReq.body)) as Record<string, unknown>;
	assert.deepEqual(Object.keys(geminiBody).sort(), ["messages", "model", "stream"]);

	// 绕过 UI 直接传入非法 URL / 缺失或失效模型 / 缺 Key 必须在发送前阻断（零外发、零回显）
	resetRequests();
	const invalidUrls = [
		OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
		"http://opencode.ai/inference/go",
		"https://opencode.ai/inference",
		"https://opencode.ai/inference/openai/v1",
		"https://opencode.ai/inference/go/openai/v1/chat/completions",
		"https://opencode.ai.evil.invalid/inference/go",
		"https://opencode.ai:443/inference/go",
		"https://user:pass@opencode.ai/inference/go",
		"https://opencode.ai/inference/go?token=secret",
		"https://opencode.ai/inference/go#frag",
		INVALID_SENTINEL_URL,
		""
	];
	assert.equal(isOpenCodeGoAnalysisBaseUrl(` ${OPENCODE_GO_ANALYSIS_BASE_URL}/// `), true);
	for (const badUrl of invalidUrls) {
		assert.equal(isOpenCodeGoAnalysisBaseUrl(badUrl), false, badUrl);
		const config = createGoSettings({ analysisBaseUrl: badUrl });
		assert.equal(diagnoseAnalysisProviderSettings(config, API_KEY).canAttemptAnalysis, false);
		await assert.rejects(
			createAnalysisProvider(config, API_KEY).analyze(BASE_INPUT),
			(error: AnalysisError) => {
				assert.equal(error.code, "api_error");
				assert.equal(error.message.includes(INVALID_SENTINEL_URL), false);
				return true;
			}
		);
	}

	await assert.rejects(
		createAnalysisProvider(createGoSettings(), "   ").analyze(BASE_INPUT),
		{ code: "missing_api_key" }
	);

	for (const badModel of ["", "   ", ...CATALOG.removed, ...CATALOG.contributor, "jev-1.14", "text-embedding-3-small", INVALID_SENTINEL_MODEL]) {
		const events: unknown[] = [];
		const config = createGoSettings({ analysisModel: badModel });
		await assert.rejects(
			createAnalysisProvider(config, API_KEY).analyze({
				...BASE_INPUT,
				diagnostics: { event: (...event) => { events.push(event); } }
			}),
			(error: AnalysisError) => {
				assert.equal(error.code, "api_error");
				assert.equal(error.message.includes(INVALID_SENTINEL_MODEL), false);
				return true;
			}
		);
		assert.equal(events.length, 0, "预检失败前不得写入任何请求诊断事件");
		assert.throws(
			() => buildOpenCodeGoAnalysisRequest(badModel, API_KEY, { system: "s", user: "u" }),
			(error: AnalysisError) => {
				assert.equal(error.code, "api_error");
				assert.equal(error.message.includes(INVALID_SENTINEL_MODEL), false);
				return true;
			}
		);
	}
	assert.throws(
		() => buildOpenCodeGoAnalysisRequest("deepseek-v4.1-flash", API_KEY, { system: "s", user: "u" }, "bad\r\nheader: injected"),
		{ code: "api_error" }
	);
	assert.equal(requests.length, 0, "绕过 UI 的所有非法配置必须零网络外发");
});

// T4: 分块、汇总、补摘要、设置中途修改快照、同任务会话固定与跨任务唯一、15 分钟预算、迟到忽略、检查点指纹隔离
test("T4: chunking, synthesis, summary recovery, session stability, snapshots, timeout, and checkpoint fingerprints", async () => {
	const config = createGoSettings({ analysisModel: "minimax-m3" });
	const provider = createAnalysisProvider(config, API_KEY) as ChunkedAnalysisProvider;

	queueResponse(createResponse(createProtocolSuccessPayload("messages", "第一段核心要点"), 200, { "anthropic-request-id": "req-c1" }));
	queueResponse(createResponse(createProtocolSuccessPayload("messages", "第二段核心要点"), 200, { "anthropic-request-id": "req-c2" }));
	queueResponse(createResponse(createProtocolSuccessPayload("messages", "## 汇总纪要\n\n整合两段合成要点。"), 200, { "anthropic-request-id": "req-syn" }));
	const recoveredSummaryText = "团队对齐季度里程碑与上线排查方案";
	queueResponse(createResponse(createProtocolSuccessPayload("messages", recoveredSummaryText), 200, { "anthropic-request-id": "req-sum" }));

	const first = await provider.analyzeChunk(BASE_INPUT, 1, 2);
	// 中途修改外部 settings 对象：已创建 Provider 必须坚持构造期快照
	config.analysisModel = "grok-4.7";
	config.analysisBaseUrl = "https://attacker.invalid/go";

	const second = await provider.analyzeChunk(BASE_INPUT, 2, 2);
	const synthesized = await provider.synthesizeChunks(BASE_INPUT, [first, second]);
	assert.equal(synthesized.recordingSummaryIssue, "missing");
	const recovered = await recoverRecordingSummary(provider, BASE_INPUT, synthesized.text, 1000, () => true);

	assert.equal(first.recordingSummary, undefined);
	assert.equal(second.recordingSummary, undefined);
	assert.equal(synthesized.text, "## 汇总纪要\n\n整合两段合成要点。");
	assert.equal(synthesized.model, "minimax-m3");
	assert.equal(synthesized.traceId, "req-c1, req-c2, req-syn");
	assert.equal(recovered.summary, recoveredSummaryText);
	assert.equal(recovered.traceId, "req-sum");
	assert.equal(requests.length, 4);

	// 同一任务全部 4 次请求共享同一模型、同一端点与同一 x-opencode-session
	const taskSessions = requests.map((req) => req.headers?.[OPENCODE_GO_SESSION_HEADER]);
	assert.ok(taskSessions[0] && /^ses_[0-9a-f]{32}$/.test(taskSessions[0]));
	for (let i = 0; i < requests.length; i += 1) {
		assert.equal(requests[i].url, "https://opencode.ai/inference/go/anthropic/v1/messages");
		assert.equal(JSON.parse(String(requests[i].body)).model, "minimax-m3");
		assert.equal(taskSessions[i], taskSessions[0], "分块、汇总与补摘要必须复用同一任务会话");
	}
	assert.equal(JSON.stringify(JSON.parse(String(requests[3].body))).includes(PRIVATE_TEXT), false);

	// 托管写回保留人工正文且正确写入短总结
	const withSummary = { ...synthesized, recordingSummary: recovered.summary };
	const rendered = renderTranscriptAnalysisWithTechnicalInfo({
		templateId: "work-minutes",
		templateName: "会议纪要",
		result: withSummary,
		copyLanguage: "zh"
	});
	const written = insertOrReplaceTranscriptAnalysis(
		"人工笔记内容必须完整保留\n\n原始转写正文。\n",
		rendered.analysisBlock,
		"work-minutes",
		"AI 分析",
		undefined,
		rendered.technicalBlock,
		"zh"
	);
	assert.equal(written.includes("人工笔记内容必须完整保留"), true);
	assert.equal(readTranscriptRecordingSummary(written, "work-minutes"), recoveredSummaryText);
	assert.equal(written.includes(RECORDING_SUMMARY_START), false);
	assert.equal(written.includes(taskSessions[0]!), false, "会话 ID 不得写入托管文档");

	// 新建另一个 Provider（新分析任务）必须生成不同的会话 ID
	const nextProvider = createAnalysisProvider(createGoSettings({ analysisModel: "minimax-m3" }), API_KEY);
	queueResponse(createResponse(createProtocolSuccessPayload("messages", "新任务纪要")));
	await nextProvider.analyze(BASE_INPUT);
	const nextSession = requests.at(-1)!.headers?.[OPENCODE_GO_SESSION_HEADER];
	assert.ok(nextSession && nextSession !== taskSessions[0], "跨任务会话 ID 必须唯一");

	// 检查点指纹：模型或 URL 变化必然失配，且不包含随机会话 ID
	const goA = createGoSettings({ analysisModel: "deepseek-v4.1-flash" });
	const goB = createGoSettings({ analysisModel: "deepseek-v4.1-flash-fast" });
	const goLegacyUrl = createGoSettings({
		analysisBaseUrl: OPENCODE_GO_LEGACY_ANALYSIS_BASE_URL,
		analysisModel: "deepseek-v4.1-flash"
	});
	const makeIdentity = (settings: EchoNotesSettings) => createAnalysisCheckpointIdentity({
		transcriptPath: "synthetic.transcript.md",
		analysisText: PRIVATE_TEXT,
		template: BASE_INPUT.template,
		settings,
		overlapCharacters: 100
	});
	const idA1 = makeIdentity(goA);
	const idA2 = makeIdentity(goA);
	const idB = makeIdentity(goB);
	const idLegacy = makeIdentity(goLegacyUrl);
	assert.equal(idA1.configurationFingerprint, idA2.configurationFingerprint, "同配置指纹必须稳定（不含随机会话）");
	assert.notEqual(idA1.configurationFingerprint, idB.configurationFingerprint, "模型变化必须使指纹失配");
	assert.notEqual(idA1.configurationFingerprint, idLegacy.configurationFingerprint, "URL 变化必须使指纹失配");

	const chunks = splitAnalysisText(`${PRIVATE_TEXT}\n`.repeat(10), { maxCharacters: 120, overlapCharacters: 20 });
	const checkpoint = createAnalysisCheckpoint(idA1, chunks, [first]);
	const serializedCheckpoint = renderAnalysisCheckpoint(checkpoint);
	assert.equal(serializedCheckpoint.includes(taskSessions[0]!), false, "检查点不得包含会话 ID");
	assert.equal(serializedCheckpoint.includes(API_KEY), false, "检查点不得包含 API Key");

	// 15 分钟共享预算超时与迟到响应忽略
	const startedAt = 10_000;
	let now = startedAt;
	mock.method(Date, "now", () => now);
	const timedProvider = createAnalysisProvider(createGoSettings(), API_KEY) as ChunkedAnalysisProvider;
	queueResponse(createResponse(createProtocolSuccessPayload("chat-completions", "第一块")));
	await timedProvider.analyzeChunk(BASE_INPUT, 1, 2);
	now = startedAt + ANALYSIS_TASK_TIMEOUT_MS;
	const requestCountBeforeTimeout = requests.length;
	await assert.rejects(timedProvider.synthesizeChunks(BASE_INPUT, []), { code: "timeout" });
	assert.equal(requests.length, requestCountBeforeTimeout, "超过 15 分钟预算后不得继续发起请求");

	now = startedAt;
	const pendingProvider = createAnalysisProvider(createGoSettings(), API_KEY);
	now = startedAt + ANALYSIS_TASK_TIMEOUT_MS - 1;
	let finishLate: (value: RequestUrlResponse) => void = () => { throw new Error("Request did not start"); };
	queueResponse(() => new Promise((resolve) => { finishLate = resolve; }));
	const lateEvents: unknown[][] = [];
	await assert.rejects(
		pendingProvider.analyze({
			...BASE_INPUT,
			diagnostics: { event: (...event: unknown[]) => { lateEvents.push(event); } }
		}),
		{ code: "timeout" }
	);
	finishLate(createResponse(createProtocolSuccessPayload("chat-completions", "迟到结果不能生效")));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(lateEvents.some((event) => event[1] === "analysis-request-finished"), false);
});

// T5: 400/401/402/403/404/410/429/5xx、非 JSON、网络异常、严格三协议响应拒绝、无回退、全链路零泄露
test("T5: HTTP error categories, strict response rejection, diagnostics, no fallback, and zero leakage", async () => {
	const errorCases: Array<[number, RegExp]> = [
		[400, /模型|参数/],
		[401, /API Key/],
		[402, /订阅|额度|余额/],
		[403, /工作区|区域|Global/],
		[404, /不可用|重新选择/],
		[410, /下线|重新选择/],
		[429, /频率限制|额度上限|Use balance/],
		[500, /服务暂时不可用|Trace ID/],
		[502, /服务暂时不可用|Trace ID/],
		[503, /服务暂时不可用|Trace ID/]
	];

	for (const [status, pattern] of errorCases) {
		resetRequests();
		const events: unknown[] = [];
		const provider = createAnalysisProvider(createGoSettings({ analysisModel: "deepseek-v4.1-flash" }), API_KEY);
		const syntheticSessionPeek = createOpenCodeGoSessionId();
		const leakedBody = `${PRIVATE_TEXT} ${API_KEY} ${PRIVATE_PATH} ${syntheticSessionPeek} sk-leaked-secret-999`;
		queueResponse(createResponse({ error: { message: leakedBody } }, status, {
			"x-request-id": "req-err-1",
			[OPENCODE_GO_SESSION_HEADER]: syntheticSessionPeek
		}));

		await assert.rejects(
			provider.analyze({
				...BASE_INPUT,
				diagnostics: { event: (...event) => { events.push(event); } }
			}),
			(error: AnalysisError) => {
				assert.equal(error.code, "api_error");
				assert.equal(error.traceId, "req-err-1");
				assert.match(error.message, pattern);
				assert.equal(error.message.includes(PRIVATE_TEXT), false);
				assert.equal(error.message.includes(API_KEY), false);
				assert.equal(error.message.includes(PRIVATE_PATH), false);
				assert.equal(error.message.includes("sk-leaked"), false);
				assert.equal(error.message.includes(syntheticSessionPeek), false);
				return true;
			}
		);

		assert.equal(requests.length, 1, `HTTP ${status} 不得自动重试换模型或切按量接口`);
		const actualSession = requests[0].headers?.[OPENCODE_GO_SESSION_HEADER];
		assert.ok(actualSession, "请求必须携带 x-opencode-session");
		const serializedEvents = JSON.stringify(events);
		assert.equal(serializedEvents.includes(PRIVATE_TEXT), false);
		assert.equal(serializedEvents.includes(API_KEY), false);
		assert.equal(serializedEvents.includes(PRIVATE_PATH), false);
		assert.equal(serializedEvents.includes(actualSession), false, "诊断不得泄露 x-opencode-session");
	}

	// 成功与失败响应中的不可信 trace 头（转写文本、本地路径、非 sk- 凭据、原始 key、session、openai-processing-ms）全部丢弃零泄露，同时保留正常安全 trace ID
	resetRequests();
	const plainSecretKey = "plain_non_sk_credential_token_987654321";
	const traceGuardProvider = createAnalysisProvider(createGoSettings(), plainSecretKey);

	// 正常合成/标准 trace ID 必须保留
	for (const validTrace of [
		"req_01JXYZ987654",
		"trace-9f8e7d6c",
		"550e8400-e29b-41d4-a716-446655440000",
		"8a9b1c2d3e4f5678-SJC"
	]) {
		queueResponse(createResponse(
			createProtocolSuccessPayload("chat-completions", "正常纪要内容"),
			200,
			{ "x-request-id": validTrace }
		));
		const okResult = await traceGuardProvider.analyze(BASE_INPUT);
		assert.equal(okResult.traceId, validTrace, `应保留合法 traceId: ${validTrace}`);
	}

	const capturedSession = requests[0].headers?.[OPENCODE_GO_SESSION_HEADER];
	assert.ok(capturedSession);

	const untrustedHeaderSets: Array<{ label: string; headers: Record<string, string>; forbidden: string }> = [
		{ label: "echoed transcript", headers: { "x-request-id": PRIVATE_TEXT }, forbidden: PRIVATE_TEXT },
		{ label: "local file path", headers: { "x-request-id": PRIVATE_PATH }, forbidden: PRIVATE_PATH },
		{ label: "plain non-sk secret", headers: { "x-request-id": "my-plain-secret-password-7788" }, forbidden: "my-plain-secret-password-7788" },
		{ label: "raw apiKey", headers: { "x-request-id": plainSecretKey }, forbidden: plainSecretKey },
		{ label: "key matching trace prefix", headers: { "x-request-id": "req_key_collision_test" }, forbidden: "req_key_collision_test" },
		{ label: "echoed sessionId", headers: { [OPENCODE_GO_SESSION_HEADER]: capturedSession, "x-request-id": capturedSession }, forbidden: capturedSession },
		{ label: "ses_ prefixed session", headers: { "x-request-id": "ses_abcdef0123456789abcdef0123456789" }, forbidden: "ses_abcdef" },
		{ label: "whitespace & sk secret", headers: { "x-request-id": "req-ok sk-leaked-secret-888" }, forbidden: "sk-leaked-secret-888" },
		{ label: "openai-processing-ms latency", headers: { "openai-processing-ms": "245" }, forbidden: "245" }
	];

	for (const { label, headers, forbidden } of untrustedHeaderSets) {
		const providerForCase = label === "key matching trace prefix"
			? createAnalysisProvider(createGoSettings(), "req_key_collision_test")
			: traceGuardProvider;
		const okEvents: unknown[] = [];
		queueResponse(createResponse(createProtocolSuccessPayload("chat-completions", "正常纪要内容"), 200, headers));
		const okRes = await providerForCase.analyze({
			...BASE_INPUT,
			diagnostics: { event: (...event) => { okEvents.push(event); } }
		});
		assert.equal(okRes.traceId, undefined, `成功响应应丢弃不可信 trace 头 (${label})`);
		assert.equal(JSON.stringify(okRes).includes(forbidden), false, `AnalysisResult 不得泄露 (${label})`);
		assert.equal(JSON.stringify(okEvents).includes(forbidden), false, `成功诊断不得泄露 (${label})`);

		const errEvents: unknown[] = [];
		queueResponse(createResponse({ error: { message: PRIVATE_TEXT } }, 500, headers));
		await assert.rejects(
			providerForCase.analyze({
				...BASE_INPUT,
				diagnostics: { event: (...event) => { errEvents.push(event); } }
			}),
			(error: AnalysisError) => {
				assert.equal(error.code, "api_error");
				assert.equal(error.traceId, undefined, `错误响应应丢弃不可信 trace 头 (${label})`);
				assert.equal(error.message.includes(forbidden), false, `错误消息不得泄露 (${label})`);
				return true;
			}
		);
		assert.equal(JSON.stringify(errEvents).includes(forbidden), false, `错误诊断不得泄露 (${label})`);
	}

	// 非 JSON 200 与 502 响应 + 传输层含敏感信息的网络错误
	resetRequests();
	for (const status of [200, 502]) {
		const malformed = createResponse(undefined, status);
		Object.defineProperty(malformed, "json", {
			get: () => {
				throw new Error(`${PRIVATE_TEXT} ${API_KEY} ${PRIVATE_PATH}`);
			}
		});
		queueResponse(malformed);
		await assert.rejects(
			createAnalysisProvider(createGoSettings(), API_KEY).analyze(BASE_INPUT),
			(error: AnalysisError) => {
				assert.equal(error.code, status === 200 ? "invalid_response" : "api_error");
				assert.equal(error.message.includes(PRIVATE_TEXT), false);
				assert.equal(error.message.includes(API_KEY), false);
				assert.equal(error.message.includes(PRIVATE_PATH), false);
				return true;
			}
		);
	}

	const networkEvents: unknown[] = [];
	const netProvider = createAnalysisProvider(createGoSettings(), API_KEY);
	queueResponse(new Error(`ECONNRESET ${PRIVATE_TEXT} ${API_KEY} ${PRIVATE_PATH} x-opencode-session=ses_leaked`));
	await assert.rejects(
		netProvider.analyze({
			...BASE_INPUT,
			diagnostics: { event: (...event) => { networkEvents.push(event); } }
		}),
		(error: AnalysisError) => {
			assert.equal(error.code, "network_error");
			assert.equal(error.message.includes(PRIVATE_TEXT), false);
			assert.equal(error.message.includes(API_KEY), false);
			assert.equal(error.message.includes(PRIVATE_PATH), false);
			assert.equal(error.message.includes("ses_leaked"), false);
			return true;
		}
	);
	const serializedNetEvents = JSON.stringify(networkEvents);
	assert.equal(serializedNetEvents.includes(PRIVATE_TEXT), false);
	assert.equal(serializedNetEvents.includes(API_KEY), false);
	assert.equal(serializedNetEvents.includes(PRIVATE_PATH), false);
	assert.equal(serializedNetEvents.includes("ses_leaked"), false);

	// 三协议严格响应解析：拒绝流式、空正文、被截断、拒绝、工具调用、未明确支持块、错误对象
	const chatBadPayloads: unknown[] = [
		null,
		"plain string",
		[],
		{},
		{ error: { message: PRIVATE_TEXT }, choices: [{ message: { content: "不应通过" } }] },
		{ status: "failed", object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "看似正常的正文" } }] },
		{ status: "incomplete", object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "看似正常的正文" } }] },
		{ status: "cancelled", object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "看似正常的正文" } }] },
		{ status: "in_progress", object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "看似正常的正文" } }] },
		{ incomplete_details: { reason: "max_tokens" }, object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "看似正常的正文" } }] },
		{ object: "chat.completion.chunk", choices: [{ delta: { content: "流式块" } }] },
		{ object: "chat.completion", choices: [{ delta: { content: "流式 delta" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "length", message: { content: "截断正文" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "content_filter", message: { content: "审查截断" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "tool_calls", message: { content: "工具调用" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: null, message: { content: "未结束" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", refusal: PRIVATE_TEXT, content: "正文" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", tool_calls: [{ id: "1" }], content: "正文" } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "   " } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: [{ type: "refusal", text: PRIVATE_TEXT }] } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: [{ type: "audio", data: "..." }] } }] },
		{ object: "chat.completion", choices: [{ finish_reason: "stop", message: { role: "assistant", content: [{ type: "reasoning", text: "只有推理" }] } }] }
	];
	for (const payload of chatBadPayloads) {
		assert.equal(parseOpenCodeGoAnalysisResponse("deepseek-v4.1-flash", payload), undefined);
		assert.equal(parseOpenCodeGoAnalysisResponse("gemini-4-argon", payload), undefined);
	}

	const responsesBadPayloads: unknown[] = [
		null,
		{},
		{ output_text: "仅 SDK 辅助字段无 output" },
		{ output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "缺少顶层 completed 状态" }] }] },
		{ status: "completed", output: [{ content: [{ type: "output_text", text: "缺少消息类型与完成状态" }] }] },
		{ type: "response.output_text.delta", delta: "流式增量" },
		{ status: "incomplete", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "截断" }] }] },
		{ status: "failed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "失败" }] }] },
		{ status: "cancelled", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "取消" }] }] },
		{ status: "in_progress", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "进行中" }] }] },
		{ status: "completed", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "截断" }] }] },
		{ status: "completed", error: { message: PRIVATE_TEXT }, output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "含错" }] }] },
		{ status: "completed", output: [{ type: "reasoning", content: [{ type: "output_text", text: "仅推理" }] }] },
		{ status: "completed", output: [{ type: "function_call", name: "noop" }] },
		{ status: "completed", output: [{ type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "消息未完成" }] }] },
		{ status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: PRIVATE_TEXT }] }] },
		{ status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "   " }] }] }
	];
	for (const payload of responsesBadPayloads) {
		assert.equal(parseOpenCodeGoAnalysisResponse("gpt-6-luna", payload), undefined);
	}

	const messagesBadPayloads: unknown[] = [
		null,
		{},
		{ type: "error", error: { message: PRIVATE_TEXT } },
		{ status: "failed", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ status: "incomplete", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ status: "cancelled", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ status: "in_progress", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ incomplete_details: { reason: "max_tokens" }, type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ error: { message: PRIVATE_TEXT }, type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "看似正常的正文" }] },
		{ type: "content_block_delta", delta: { type: "text_delta", text: "流式块" } },
		{ type: "message", role: "assistant", stop_reason: "max_tokens", content: [{ type: "text", text: "截断正文" }] },
		{ type: "message", role: "assistant", stop_reason: "refusal", content: [{ type: "text", text: "拒绝" }] },
		{ type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "工具调用" }] },
		{ type: "message", role: "assistant", stop_reason: null, content: [{ type: "text", text: "流式未结束" }] },
		{ type: "message", role: "assistant", stop_reason: "end_turn", content: [] },
		{ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "仅思考" }] },
		{ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "tool_use", id: "t1", name: "x" }] },
		{ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "   " }] }
	];
	for (const payload of messagesBadPayloads) {
		assert.equal(parseOpenCodeGoAnalysisResponse("minimax-m3", payload), undefined);
	}

	// 仅包含短总结标记而缺少分析正文 -> 拒绝
	resetRequests();
	queueResponse(createResponse(createProtocolSuccessPayload(
		"chat-completions",
		`${RECORDING_SUMMARY_START}\n仅有一行短总结没有分析正文\n${RECORDING_SUMMARY_END}`
	)));
	await assert.rejects(
		createAnalysisProvider(createGoSettings(), API_KEY).analyze(BASE_INPUT),
		{ code: "invalid_response" }
	);

	// 诊断自检：核对 Global 区域、地区限制、峰时倍率、留存差异与 Use balance 披露，零外发
	resetRequests();
	const deepseekDiag = diagnoseAnalysisProviderSettings(createGoSettings({ analysisModel: "deepseek-v4.1-flash" }), API_KEY);
	assert.equal(deepseekDiag.canAttemptAnalysis, true);
	assert.ok(deepseekDiag.items.some((item) => item.title === "OpenCode Go 工作区区域提示"));
	assert.ok(deepseekDiag.items.some((item) => item.title === "OpenCode Go 峰时倍率提示"));
	assert.ok(deepseekDiag.items.some((item) => item.title === "OpenCode Go 订阅凭证" && item.detail.includes("Use balance")));

	const grokDiag = diagnoseAnalysisProviderSettings(createGoSettings({ analysisModel: "grok-4.7" }), API_KEY);
	assert.equal(grokDiag.canAttemptAnalysis, true);
	assert.ok(grokDiag.items.some((item) => item.title === "OpenCode Go 地区限制提示"));
	assert.ok(grokDiag.items.some((item) => item.title === "OpenCode Go 留存策略提示"));
	assert.equal(requests.length, 0);
});
