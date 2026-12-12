/** China online ASR only. Rates are integer millionths of CNY, never used for model IDs. */
export const SILICONFLOW_CN = "https://api.siliconflow.cn";
export const SILICONFLOW_PRICING_DATE = "2026-12-12";
export const SILICONFLOW_PAID_AT = Date.parse("2026-12-14T00:00:00+08:00");
// Only the date is published. Stop recommending from that day, don't claim observed downtime.
export const SILICONFLOW_GSR_REVIEW_AT = Date.parse("2026-12-25T00:00:00+08:00");
export const SILICONFLOW_PRICING_URL = "https://cloud.siliconflow.cn/me/models?types=speech";
export const SILICONFLOW_NOTICE_URL = "https://docs.siliconflow.cn/docs/release-notes/overview";

const RATES = new Map<string, "promotion" | "english" | "qwen" | "gsr" | "characters">([
	["XingChenAGI/XingChenASR-Diarize-V3.0", "promotion"],
	["XingChenAGI/XingChenASR-V3.2-Ultra", "promotion"],
	["XingChenAGI/XingChenASR-V3.2", "promotion"],
	["XingChenAGI/Xing-Audio4.0-ASR-Preview", "english"],
	["Qwen/Qwen3-ASR-1.7B", "qwen"],
	["XingChenAGI/XingChenGSR-V1.0", "gsr"],
	["FunAudioLLM/SenseVoiceSmall", "characters"]
]);

export const SILICONFLOW_PRICED_IDS = [...RATES.keys()];
export const UNKNOWN_ASR_PRICE = "当前模型或地址没有可核实的价格，请查看服务商计费说明。";

export interface SiliconFlowRate {
	label: string;
	detail: string;
	microCny: number;
	unit: "second" | "characters";
	requiresConfirmation: boolean;
	retirementReview: boolean;
}

export function isSiliconFlowChina(baseUrl: string): boolean {
	return /^https:\/\/api\.siliconflow\.cn(?::443)?\/*$/i.test(baseUrl.trim());
}

export function siliconFlowRate(model: string, baseUrl = SILICONFLOW_CN, now = Date.now()): SiliconFlowRate | undefined {
	const kind = isSiliconFlowChina(baseUrl) ? RATES.get(model) : undefined;
	if (!kind) return undefined;
	const requiresConfirmation = kind === "promotion" && now >= SILICONFLOW_PAID_AT;
	const retirementReview = kind === "gsr" && now >= SILICONFLOW_GSR_REVIEW_AT;
	const unit = kind === "characters" ? "characters" : "second";
	const microCny = requiresConfirmation || kind === "english" ? 168 : kind === "qwen" ? 220 : 0;
	const hourly = `¥${microCny * 3600 / 1e6}/小时`;
	const perSecond = `¥${(microCny / 1e6).toFixed(6)}/秒`;
	let label = hourly;
	let detail = `${perSecond}，约 ${hourly}。`;
	if (kind === "promotion") {
		if (requiresConfirmation) {
			detail = "2026 年 12 月 14 日起按录音时长计费。" + detail;
		} else {
			label = "限免 · 12/14 起 ¥0.6048/小时";
			detail = "当前限免，¥0/秒。北京时间 2026 年 12 月 14 日 00:00 起 ¥0.000168/秒，约 ¥0.6048/小时。";
		}
	} else if (kind === "english") {
		detail = "仅支持英文。" + detail;
	} else if (kind === "gsr") {
		label = retirementReview ? "已到计划下线日" : "¥0 · 12/25 计划下线";
		detail = retirementReview
			? "已到 2026 年 12 月 25 日计划下线日，请核对服务状态并更换模型。"
			: "当前 ¥0/秒。平台计划于 2026 年 12 月 25 日下线此模型，请提前更换。";
	} else if (kind === "characters") {
		label = "¥0/千字符";
		detail = "当前 ¥0/千字符（UTF-8），模型页标注输入 UTF-8 字节。";
	}
	return { label, detail, microCny, unit, requiresConfirmation, retirementReview };
}

export function siliconFlowPriceLabel(model: string, baseUrl = SILICONFLOW_CN, now = Date.now()): string {
	return `【${siliconFlowRate(model, baseUrl, now)?.label ?? "价格待核对"}】`;
}

export interface AsrPriceLine {
	role: "primary" | "auxiliary";
	model: string;
	seconds?: number;
}

export function quoteSiliconFlow(baseUrl: string, lines: AsrPriceLine[], now = Date.now()): { text: string; total?: number } {
	let sum = 0;
	let known = true;
	const rows = lines.map(({ role, model, seconds }) => {
		const rate = siliconFlowRate(model, baseUrl, now);
		const title = role === "primary" ? "主模型" : "辅助模型";
		const hasDuration = seconds !== undefined && Number.isFinite(seconds) && seconds > 0;
		const estimate = !rate || rate.retirementReview || (rate.microCny && !hasDuration)
			? undefined : Math.round(rate.microCny * (hasDuration ? seconds : 0));
		if (estimate === undefined) known = false;
		else sum += estimate;
		const amount = !rate || rate.retirementReview ? "" : estimate === undefined
			? "待转写时长未知，无法估算费用。"
			: rate.microCny ? `预计 ${Number((seconds! / 60).toFixed(2))} 分钟，约 ¥${estimate / 1e6}。` : "";
		return `${title} ${model} · ${rate?.detail ?? UNKNOWN_ASR_PRICE}${amount}`;
	});
	if (known && lines.length > 1) rows.push(`合计约 ¥${sum / 1e6}。`);
	rows.push("重叠分段和重试可能增加费用，AI 分析另计。实际费用以平台账单为准。");
	return { text: rows.join("\n"), total: known && lines.length > 0 ? sum / 1e6 : undefined };
}

export function describeSiliconFlowCost(config: { provider: string; baseUrl: string; model: string }, auxiliaryModel?: string, seconds?: number): string {
	if (config.provider !== "siliconflow") return "";
	const lines: AsrPriceLine[] = [{ role: "primary", model: config.model, seconds }];
	if (auxiliaryModel) lines.push({ role: "auxiliary", model: auxiliaryModel, seconds });
	return quoteSiliconFlow(config.baseUrl, lines).text;
}
