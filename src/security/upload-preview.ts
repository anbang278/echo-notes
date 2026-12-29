import { getMeetingSenseBaseUrl } from "./meetingsense-endpoint";
import { describeSiliconFlowCost } from "../providers/siliconflow-pricing";
import {
	formatGoogleTranscribeModelDisplayLabel,
	getGoogleTranscribeModelOption,
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	isGoogleTranscribeModelId
} from "../providers/gemini-model-catalog";
import {
	OPENCODE_GO_ANALYSIS_BASE_URL,
	getOpenCodeGoAnalysisModelOption,
	isOpenCodeGoAnalysisBaseUrl,
	type CopyLanguage
} from "../settings/settings";

export interface UploadPreviewSettings {
	provider: string;
	baseUrl: string;
	model: string;
	language?: string;
	auxiliaryModel?: string;
	durationSeconds?: number;
	copyLanguage?: CopyLanguage;
	analysisEnabled: boolean;
	analysisProvider: string;
	analysisBaseUrl: string;
	analysisModel: string;
}

export interface UploadPreviewAudioFile {
	name: string;
	path: string;
	stat: {
		size: number;
	};
}

export interface UploadPreviewRow {
	label: string;
	value: string;
}

export interface UploadPreview {
	rows: UploadPreviewRow[];
	warnings: string[];
}

export interface UploadConfirmRetryOptionCopy {
	label: string;
	description: string;
}

export interface UploadConfirmDialogCopy {
	title: string;
	lead: string;
	warningsTitle: string;
	retryOn503Option?: UploadConfirmRetryOptionCopy;
	rememberChoiceOption?: UploadConfirmRetryOptionCopy;
	cancelLabel: string;
	confirmLabel: string;
}

/** Keep existing dialog copy untouched for all non-Google providers; localize and surface key risks first for Google. */
export function getTranscriptionUploadConfirmCopy(
	provider: string,
	copyLanguage: CopyLanguage = "zh"
): UploadConfirmDialogCopy {
	if (provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return {
			title: "确认上传音频",
			lead: "Echo Notes 将把以下音频发送给你配置的转写服务商。确认后才会开始上传。",
			warningsTitle: "风险提示",
			cancelLabel: "取消",
			confirmLabel: "确认上传"
		};
	}

	if (copyLanguage === "en") {
		return {
			title: "Confirm audio upload to Google",
			lead: "Audio will be sent to Google AI Studio. Paid projects may incur charges, and free/unpaid submissions may be used for product improvement and human review—do not upload personal, sensitive, or confidential info. Upload starts only after confirmation.",
			warningsTitle: "Risk and limit details",
			retryOn503Option: {
				label: "This file only: retry failed segments on HTTP 503 (up to 2 extra attempts)",
				description: "Off by default; never saved to settings or applied to later files. Applies only to explicit HTTP 503 (service unavailable), resending the failed segment sequentially up to 2 extra times; each retry uses quota and may incur charges on paid projects."
			},
			rememberChoiceOption: {
				label: "I understand, don't remind me again",
				description: "Applies only to manual uploads in this Vault with the same model, key, and analysis target. Never enables auto-upload or retries. Restore reminders in Transcription service."
			},
			cancelLabel: "Cancel",
			confirmLabel: "Confirm upload"
		};
	}

	return {
		title: "确认上传音频至 Google",
		lead: "即将把录音发送给 Google AI Studio：付费项目可能产生费用，免费服务提交内容可能用于产品改进和人工审阅，请勿上传个人、敏感或机密信息。确认后才会开始上传。",
		warningsTitle: "完整风险与限制",
		retryOn503Option: {
			label: "仅本次文件：遇 HTTP 503 时自动重发失败分段（最多额外 2 次）",
			description: "默认关闭，不保存到设置，也不会影响后续文件。勾选后仅对明确 HTTP 503（服务暂不可用）按段顺序重发最多 2 次；每次重发都会再次占用配额，付费项目下可能产生费用。"
		},
		rememberChoiceOption: {
			label: "我已知晓，不再提醒",
			description: "仅对本机此库、相同模型、密钥和分析目标的手动转写生效。不会自动上传或重发。可在「转写服务」恢复提醒。"
		},
		cancelLabel: "取消",
		confirmLabel: "确认上传"
	};
}

export function buildTranscriptionUploadPreview(
	settings: UploadPreviewSettings,
	audioFile: UploadPreviewAudioFile
): UploadPreview {
	if (settings.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return buildGoogleTranscribeUploadPreview(settings, audioFile);
	}
	if (settings.provider === "meetingsense") {
		return {
			rows: [
				{ label: "音频文件", value: audioFile.name },
				{ label: "文件大小", value: formatFileSize(audioFile.stat.size) },
				{ label: "转写服务商", value: "MeetingSense（公司内网 Windows 服务）" },
				{ label: "上传地址", value: getMeetingSenseBaseUrl(settings.baseUrl) ?? "未获准，无法上传" },
				{ label: "转写模型", value: settings.model },
				{ label: "语言", value: settings.language === "auto" ? "自动识别" : "中文" }
			],
			warnings: ["整场录音将离开本机，自动区分发言人。仅发送音频和转写参数，不发送文件路径、笔记或记忆。转写稿不会自动交给其他服务。"]
		};
	}
	const warnings: string[] = [];
	if (isInsecureRemoteBaseUrl(settings.baseUrl)) {
		warnings.push("当前转写 Base URL 使用 HTTP 且不是本地地址，音频可能通过未加密连接发送。");
	}
	if (settings.analysisEnabled && isInsecureRemoteBaseUrl(settings.analysisBaseUrl)) {
		warnings.push("当前 AI 分析 Base URL 使用 HTTP 且不是本地地址，转写文本可能通过未加密连接发送。");
	}

	const rows: UploadPreviewRow[] = [
		{ label: "音频文件", value: audioFile.name },
		{ label: "Vault 路径", value: audioFile.path },
		{ label: "文件大小", value: formatFileSize(audioFile.stat.size) },
		{ label: "转写服务商", value: settings.provider },
		{ label: "转写 Base URL", value: settings.baseUrl || "未配置" },
		{ label: "转写模型", value: settings.model || "未配置" }
	];

	if (settings.provider === "siliconflow") {
		rows.push({ label: "模型与计费", value: describeSiliconFlowCost(settings, settings.auxiliaryModel, settings.durationSeconds) });
	}

	if (settings.analysisEnabled) {
		const openCodeGoBlocked = isOpenCodeGoAnalysisBlocked(settings);
		rows.push(
			{ label: "AI 分析服务商", value: settings.analysisProvider },
			{ label: "AI 分析 Base URL", value: formatAnalysisBaseUrlForPreview(settings, false) },
			{ label: "AI 分析模型", value: formatAnalysisModelForPreview(settings, false) }
		);
		if (openCodeGoBlocked) {
			warnings.push(
				"已启用 AI 分析，但当前 OpenCode Go 模型或地址无效，本地预检将阻断分析；转写完成后不会自动发送转写文本，请在设置中重新选择有效模型后再分析。"
			);
		}
	}

	return {
		rows,
		warnings
	};
}

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}

	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	for (const unit of units) {
		if (value < 1024 || unit === units[units.length - 1]) {
			return `${formatDecimal(value)} ${unit}`;
		}
		value /= 1024;
	}

	return `${bytes} B`;
}

export function isInsecureRemoteBaseUrl(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl);
		if (url.protocol !== "http:" && url.protocol !== "ws:") {
			return false;
		}

		return !isLocalHost(url.hostname);
	} catch {
		return false;
	}
}

function isLocalHost(hostname: string): boolean {
	const normalized = hostname.toLowerCase();
	return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]" || normalized.endsWith(".local");
}

function buildGoogleTranscribeUploadPreview(
	settings: UploadPreviewSettings,
	audioFile: UploadPreviewAudioFile
): UploadPreview {
	const copyLanguage: CopyLanguage = settings.copyLanguage === "en" ? "en" : "zh";
	const english = copyLanguage === "en";
	const baseUrlValid = settings.baseUrl === GOOGLE_TRANSCRIBE_BASE_URL;
	const modelValid = isGoogleTranscribeModelId(settings.model);
	const modelOption = modelValid ? getGoogleTranscribeModelOption(settings.model) : undefined;
	const policy = modelValid ? getGoogleTranscribeModelPolicy(settings.model) : undefined;
	const modelDisplayValue = modelOption
		? english
			? `${formatGoogleTranscribeModelDisplayLabel(modelOption, "en")} (${modelOption.id})`
			: `${formatGoogleTranscribeModelDisplayLabel(modelOption, "zh")}（${modelOption.id}）`
		: english
			? "Invalid model (upload blocked)"
			: "模型不匹配，拒绝上传";
	const languageLabel =
		settings.language === "zh"
			? english ? "Mandarin Chinese (zh)" : "中文（普通话）"
			: settings.language === "en"
				? english ? "English (en)" : "英语"
				: english ? "Auto detect" : "自动识别";

	const rows: UploadPreviewRow[] = english
		? [
			{ label: "Audio file", value: audioFile.name },
			{ label: "Vault path", value: audioFile.path },
			{ label: "File size", value: formatFileSize(audioFile.stat.size) },
			{ label: "Transcription service", value: GOOGLE_TRANSCRIBE_DISPLAY_NAME },
			{ label: "Destination", value: baseUrlValid ? GOOGLE_TRANSCRIBE_BASE_URL : "Invalid endpoint (upload blocked)" },
			{ label: "Model", value: modelDisplayValue },
			{ label: "Language", value: languageLabel },
			{ label: "Mode", value: "Verbatim · word timestamps · anonymous speaker diarization (up to 8 speakers per segment)" }
		]
		: [
			{ label: "音频文件", value: audioFile.name },
			{ label: "Vault 路径", value: audioFile.path },
			{ label: "文件大小", value: formatFileSize(audioFile.stat.size) },
			{ label: "转写服务商", value: GOOGLE_TRANSCRIBE_DISPLAY_NAME },
			{ label: "上传地址", value: baseUrlValid ? GOOGLE_TRANSCRIBE_BASE_URL : "地址不匹配，拒绝上传" },
			{ label: "转写模型", value: modelDisplayValue },
			{ label: "识别语言", value: languageLabel },
			{ label: "转写模式", value: "逐字原文 · 词级时间戳 · 匿名发言人分离（单段最多 8 位发言人）" }
		];

	const segmentationWarning = policy
		? english
			? `Only audio and language parameters are sent. For ${policy.modelId}, audio up to ${policy.directMaxDurationMinutes} min (under 100 MB inline JSON, with no completed checkpoint) can be uploaded directly; longer, unknown-duration, or resumed audio is split locally into ~${policy.targetSegmentMinutes} min segments (max ${policy.maxSegmentMinutes} min, <${policy.maxLocalSegmentJsonMegabytes} MB JSON each, up to ${policy.maxSpeakers} speakers; labels reset per segment).`
			: `仅发送音频与语言参数。当前模型 ${policy.modelId} 支持不超过 ${policy.directMaxDurationMinutes} 分钟（含 Base64 的单次 JSON 低于 100 MB 且无已完成断点）的原格式直传；超限、时长未知或续传时，按约 ${policy.targetSegmentMinutes} 分钟本地分段上传（每段最长 ${policy.maxSegmentMinutes} 分钟、单段 JSON 低于 ${policy.maxLocalSegmentJsonMegabytes} MB、最多 ${policy.maxSpeakers} 位发言人，编号仅在段内有效）。`
		: english
			? "Only audio and language parameters are sent when configuration is valid. The selected model is unsupported, so upload is blocked."
			: "仅在配置有效时发送音频与语言参数。当前模型不在支持列表中，本地预检将拒绝上传。";

	const warnings: string[] = english
		? [
			"Available in the US; not available in mainland China. Eligible projects may use Google Free Tier (a dedicated API key/project is recommended); paid or billing-enabled projects may incur charges, and billing cannot be inferred from the key alone.",
			"Under Google free/unpaid terms, submitted audio and outputs may be used to improve products and may be reviewed by human reviewers. Do not upload personal, sensitive, or confidential content.",
			segmentationWarning
		]
		: [
			"美国可用，中国大陆地区暂未开放。符合条件时可使用 Google Free Tier（建议使用专用 API Key 与独立项目）；付费或已绑定计费的项目可能产生费用，无法仅凭密钥判断账单。",
			"使用 Google 免费服务时，提交的音频和转写结果可能用于产品改进和人工审阅。请勿上传个人、敏感或机密信息。",
			segmentationWarning
		];

	if (settings.analysisEnabled) {
		const analysisBaseUrlDisplay = formatAnalysisBaseUrlForPreview(settings, english);
		const analysisModelDisplay = formatAnalysisModelForPreview(settings, english);
		const openCodeGoBlocked = isOpenCodeGoAnalysisBlocked(settings);
		if (english) {
			rows.push(
				{ label: "AI analysis service", value: settings.analysisProvider },
				{ label: "AI analysis Base URL", value: analysisBaseUrlDisplay },
				{ label: "AI analysis model", value: analysisModelDisplay }
			);
			warnings.push(
				openCodeGoBlocked
					? "AI analysis is enabled, but the current OpenCode Go model or endpoint is invalid and blocked locally; completed transcripts will not be sent automatically until you re-select a valid model in settings."
					: `AI analysis is enabled: after transcription completes, the transcript will be sent separately to "${settings.analysisProvider}" (${analysisModelDisplay}) under its own billing and terms. No other external services are added automatically.`
			);
		} else {
			rows.push(
				{ label: "AI 分析服务商", value: settings.analysisProvider },
				{ label: "AI 分析 Base URL", value: analysisBaseUrlDisplay },
				{ label: "AI 分析模型", value: analysisModelDisplay }
			);
			warnings.push(
				openCodeGoBlocked
					? "已启用 AI 分析，但当前 OpenCode Go 模型或地址无效，本地预检将阻断分析；转写完成后不会自动发送转写文本，请在设置中重新选择有效模型后再分析。"
					: `已启用既有 AI 分析：转写完成后将由另外的 AI 服务「${settings.analysisProvider}（${analysisModelDisplay}）」处理转写文本，相关费用与条款另计；不会新增其他自动外发。`
			);
		}
		if (!openCodeGoBlocked && isInsecureRemoteBaseUrl(settings.analysisBaseUrl)) {
			warnings.push(
				english
					? "The AI analysis Base URL uses plain HTTP on a non-local host; transcript text may be sent unencrypted."
					: "当前 AI 分析 Base URL 使用 HTTP 且不是本地地址，转写文本可能通过未加密连接发送。"
			);
		}
	} else {
		warnings.push(
			english
				? "AI analysis is disabled; completed transcripts will not be sent automatically to other services."
				: "当前未启用 AI 分析，转写完成后不会自动发送给其他服务。"
		);
	}

	return { rows, warnings };
}

function isOpenCodeGoAnalysisBlocked(
	settings: Pick<UploadPreviewSettings, "analysisProvider" | "analysisBaseUrl" | "analysisModel">
): boolean {
	if (settings.analysisProvider !== "opencode-go") {
		return false;
	}
	return !getOpenCodeGoAnalysisModelOption(settings.analysisModel) || !isOpenCodeGoAnalysisBaseUrl(settings.analysisBaseUrl);
}

function formatAnalysisBaseUrlForPreview(
	settings: Pick<UploadPreviewSettings, "analysisProvider" | "analysisBaseUrl">,
	english: boolean
): string {
	if (settings.analysisProvider === "opencode-go") {
		if (isOpenCodeGoAnalysisBaseUrl(settings.analysisBaseUrl)) {
			return OPENCODE_GO_ANALYSIS_BASE_URL;
		}
		return english ? "Invalid endpoint (official URL required)" : "地址无效（需使用官方固定地址）";
	}
	return settings.analysisBaseUrl || (english ? "Not configured" : "未配置");
}

function formatAnalysisModelForPreview(
	settings: Pick<UploadPreviewSettings, "analysisProvider" | "analysisModel">,
	english: boolean
): string {
	if (settings.analysisProvider === "opencode-go") {
		const validOption = getOpenCodeGoAnalysisModelOption(settings.analysisModel);
		if (validOption) {
			return validOption.id;
		}
		return english ? "Reselection required in settings" : "需在设置中重新选择";
	}
	return settings.analysisModel || (english ? "Not configured" : "未配置");
}

function formatDecimal(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
