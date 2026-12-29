import { isInsecureRemoteBaseUrl } from "../security/upload-preview";
import { OPENAI_OFFICIAL_BASE_URL, getOpenAIOfficialModelOption, isOpenAIOfficialBaseUrl } from "./openai-model-catalog";
import {
	AGENTPLAN_ANALYSIS_BASE_URL,
	AGENTPLAN_ANALYSIS_MODELS,
	ANALYSIS_PROVIDER_LABELS,
	OPENCODE_GO_ANALYSIS_BASE_URL,
	getOpenCodeGoAnalysisModelOption,
	isAnalysisProviderId,
	isOpenCodeGoAnalysisBaseUrl,
	type EchoNotesSettings
} from "../settings/settings";

export type AnalysisDiagnosticSeverity = "error" | "warning" | "info";

export interface AnalysisDiagnosticItem {
	severity: AnalysisDiagnosticSeverity;
	title: string;
	detail: string;
}

export interface AnalysisDiagnosticResult {
	providerLabel: string;
	canAttemptAnalysis: boolean;
	items: AnalysisDiagnosticItem[];
}

export function diagnoseAnalysisProviderSettings(
	settings: Pick<EchoNotesSettings, "analysisProvider" | "analysisBaseUrl" | "analysisModel">,
	apiKey: string,
	estimatedCharacters?: number
): AnalysisDiagnosticResult {
	const providerId = isAnalysisProviderId(settings.analysisProvider) ? settings.analysisProvider : "custom-openai-compatible";
	const items: AnalysisDiagnosticItem[] = [];
	const baseUrl = settings.analysisBaseUrl.trim();
	const model = settings.analysisModel.trim();

	if (!apiKey.trim()) {
		items.push({ severity: "error", title: "分析 API Key 缺失", detail: "请先配置当前分析服务商的 API Key。" });
	}
	if (!baseUrl) {
		items.push({ severity: "error", title: "分析 Base URL 缺失", detail: "请填写分析服务商的基础地址。" });
	} else if (!isValidHttpUrl(baseUrl)) {
		items.push({ severity: "error", title: "分析 Base URL 格式无效", detail: "地址必须以 http:// 或 https:// 开头。" });
	} else if (/example\.(com|org|net)/i.test(baseUrl)) {
		items.push({ severity: "error", title: "分析 Base URL 仍是示例地址", detail: "请替换为真实分析服务商地址。" });
	} else if (isInsecureRemoteBaseUrl(baseUrl)) {
		items.push({ severity: "error", title: "分析地址使用未加密 HTTP", detail: "远程分析地址必须使用 HTTPS；localhost 和局域网地址请确认后再使用。" });
	}
	if (!model) {
		items.push({ severity: "error", title: "分析模型缺失", detail: "请填写分析模型名称。" });
	}
	if (providerId === "volcengine-agentplan") {
		if (baseUrl && normalizeBaseUrl(baseUrl) !== AGENTPLAN_ANALYSIS_BASE_URL) {
			items.push({
				severity: "error",
				title: "AgentPlan 分析地址不正确",
				detail: `必须使用套餐专属地址 ${AGENTPLAN_ANALYSIS_BASE_URL}；普通方舟地址不会抵扣 AgentPlan 套餐额度。`
			});
		}
		const selectedModel = AGENTPLAN_ANALYSIS_MODELS.find((option) => option.id === model);
		if (model && !selectedModel) {
			items.push({
				severity: "warning",
				title: "模型不在当前 AgentPlan 清单中",
				detail: "该模型可能是后续新增型号，也可能无法使用；请以 AgentPlan 套餐页面的最新文本模型清单为准。"
			});
		}
		if (selectedModel?.preview) {
			items.push({
				severity: "warning",
				title: "当前模型属于尝鲜体验版",
				detail: "官方提示高峰期可能出现访问拥堵或限流；纪要分析失败时可切换豆包 Seed 系列模型。"
			});
		}
		if (selectedModel?.minimumPlan === "Medium") {
			items.push({
				severity: "warning",
				title: "当前模型需要 Medium 及以上套餐",
				detail: "Kimi K3 不包含在 AgentPlan Small 套餐中，请确认当前套餐档位。"
			});
		}
		items.push({
			severity: "info",
			title: "AgentPlan 专属凭证",
			detail: "分析必须使用 AgentPlan 专属 API Key；实时转写与分析密钥在 Echo Notes 中按用途隔离保存。"
		});
	}
	if (providerId === "opencode-go") {
		if (baseUrl && !isOpenCodeGoAnalysisBaseUrl(baseUrl)) {
			items.push({
				severity: "error",
				title: "OpenCode Go 分析地址不正确",
				detail: `必须使用官方基础地址 ${OPENCODE_GO_ANALYSIS_BASE_URL}；模型会自动路由到对应接口。`
			});
		}
		const selectedModel = model ? getOpenCodeGoAnalysisModelOption(model) : undefined;
		if (model && !selectedModel) {
			items.push({
				severity: "error",
				title: "模型不在当前 OpenCode Go 清单中",
				detail: "当前已保存的模型已下线或不在支持清单中，请前往设置页分析模型下拉框重新选择有效模型；重新选择前无法发起分析。"
			});
		}
		if (selectedModel?.requiresGlobalRegion) {
			items.push({
				severity: "info",
				title: "OpenCode Go 工作区区域提示",
				detail: "该模型可能需要 OpenCode Console 工作区启用 Global 区域；如遇 403 拒绝访问，请检查工作区区域设置，插件不会自动切换模型。"
			});
		}
		if (selectedModel?.limitedRegions) {
			items.push({
				severity: "info",
				title: "OpenCode Go 地区限制提示",
				detail: "官方目录标注该模型存在地区限制，实际可用性取决于当前 OpenCode 账号、工作区与服务端策略。"
			});
		}
		if (selectedModel?.hasPeakMultiplier) {
			items.push({
				severity: "info",
				title: "OpenCode Go 峰时倍率提示",
				detail: "官方目录标注该模型在工作日部分 UTC 时段存在 2 倍峰时计费倍率，具体用量以 OpenCode Console 为准。"
			});
		}
		if (selectedModel?.zdr === false) {
			items.push({
				severity: "info",
				title: "OpenCode Go 留存策略提示",
				detail: "不同模型遵循各自的数据留存规则（该模型在官方目录中未标注零数据留存 ZDR），敏感内容请确认留存要求并开启分析前脱敏。"
			});
		}
		items.push({
			severity: "info",
			title: "OpenCode Go 订阅凭证",
			detail: "请先订阅 OpenCode Go 并使用对应 API Key（按服务商与用途隔离保存）。OpenCode Go 主要面向编程智能体，实际可用性以当前工作区与账号资格为准；若在控制台开启 Use balance，套餐用尽后可能产生额外余额消费，插件不会自动切换模型或按量接口。"
		});
	}
	if (providerId === "openai-official") {
		if (baseUrl && !isOpenAIOfficialBaseUrl(baseUrl)) {
			items.push({
				severity: "error",
				title: "OpenAI 官方分析地址不正确",
				detail: `请使用固定官方基础地址 ${OPENAI_OFFICIAL_BASE_URL}。`
			});
		}
		if (model && !getOpenAIOfficialModelOption(model)) {
			items.push({
				severity: "error",
				title: "OpenAI 官方分析模型不在支持清单中",
				detail: "请从分析模型下拉框选择支持的 OpenAI 官方模型。"
			});
		}
		items.push({
			severity: "info",
			title: "OpenAI 官方分析配置",
			detail: "使用 OpenAI 开放平台 API Key 与 Responses 标准计费接口，密钥按分析用途和服务商隔离保存。模型权限以当前 OpenAI 项目为准。"
		});
	}
	if (estimatedCharacters !== undefined && estimatedCharacters > 120000) {
		items.push({ severity: "warning", title: "转写稿可能过长", detail: `当前约 ${estimatedCharacters} 个字符，单次分析可能超出服务商上下文限制，建议启用分块分析。` });
	}
	if (estimatedCharacters !== undefined && estimatedCharacters > 0) {
		items.push({
			severity: "info",
			title: "分析规模估算",
			detail: `当前约 ${estimatedCharacters} 个字符；实际调用次数取决于长文本分块设置。`
		});
	}
	if (items.length === 0) {
		items.push({ severity: "info", title: "分析配置未发现阻塞问题", detail: "这是本地检查，不会调用服务商。" });
	}

	return {
		providerLabel: ANALYSIS_PROVIDER_LABELS[providerId] ?? settings.analysisProvider,
		canAttemptAnalysis: !items.some((item) => item.severity === "error"),
		items
	};
}

function isValidHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function normalizeBaseUrl(value: string): string {
	return value.trim().replace(/\/+$/, "");
}
