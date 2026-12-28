import { getMeetingSenseBaseUrl } from "./meetingsense-endpoint";
import { describeSiliconFlowCost } from "../providers/siliconflow-pricing";
import {
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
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

export interface UploadConfirmDialogCopy {
	title: string;
	lead: string;
	warningsTitle: string;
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
			lead: "Audio will be sent to Google. Paid projects may incur charges, and free/unpaid submissions may be used for product improvement and human review—do not upload personal, sensitive, or confidential info. Upload starts only after confirmation.",
			warningsTitle: "Risk and limit details",
			cancelLabel: "Cancel",
			confirmLabel: "Confirm upload"
		};
	}

	return {
		title: "确认上传音频至 Google",
		lead: "即将把录音发送给 Google：付费项目可能产生费用，免费服务提交内容可能用于产品改进和人工审阅，请勿上传个人、敏感或机密信息。确认后才会开始上传。",
		warningsTitle: "完整风险与限制",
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
		rows.push(
			{ label: "AI 分析服务商", value: settings.analysisProvider },
			{ label: "AI 分析 Base URL", value: settings.analysisBaseUrl || "未配置" },
			{ label: "AI 分析模型", value: settings.analysisModel || "未配置" }
		);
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
	const english = settings.copyLanguage === "en";
	const baseUrlValid = settings.baseUrl === GOOGLE_TRANSCRIBE_BASE_URL;
	const modelValid = settings.model === GOOGLE_TRANSCRIBE_MODEL;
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
			{ label: "Transcription service", value: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} (Google)` },
			{ label: "Destination", value: baseUrlValid ? GOOGLE_TRANSCRIBE_BASE_URL : "Invalid endpoint (upload blocked)" },
			{ label: "Model", value: modelValid ? GOOGLE_TRANSCRIBE_MODEL : "Invalid model (upload blocked)" },
			{ label: "Language", value: languageLabel },
			{ label: "Mode", value: "Verbatim · word timestamps · anonymous speaker diarization (max 15 min / 8 speakers per request)" }
		]
		: [
			{ label: "音频文件", value: audioFile.name },
			{ label: "Vault 路径", value: audioFile.path },
			{ label: "文件大小", value: formatFileSize(audioFile.stat.size) },
			{ label: "转写服务商", value: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME}（Google）` },
			{ label: "上传地址", value: baseUrlValid ? GOOGLE_TRANSCRIBE_BASE_URL : "地址不匹配，拒绝上传" },
			{ label: "转写模型", value: modelValid ? GOOGLE_TRANSCRIBE_MODEL : "模型不匹配，拒绝上传" },
			{ label: "识别语言", value: languageLabel },
			{ label: "转写模式", value: "逐字原文 · 词级时间戳 · 匿名发言人分离（单段最长 15 分钟、最多 8 位发言人）" }
		];

	const warnings: string[] = english
		? [
			"Available in the US; not available in mainland China. Eligible Google Free Tier usage is free (a dedicated API key/project is recommended); paid or billing-enabled projects may incur charges, and billing cannot be inferred from the key alone.",
			"Under Google free/unpaid terms, submitted audio and outputs may be used to improve products and may be reviewed by human reviewers. Do not upload personal, sensitive, or confidential content.",
			"Only audio and language parameters are sent. Audio longer than 15 minutes is split locally and uploaded sequentially (up to 8 speakers per segment; speaker labels reset per segment)."
		]
		: [
			"美国可用，中国大陆地区暂未开放。符合条件的 Google Free Tier 可免费使用（建议使用专用 API Key 与独立项目）；付费或已绑定计费的项目可能产生费用，无法仅凭密钥判断账单。",
			"使用 Google 免费服务时，提交的音频和转写结果可能用于产品改进和人工审阅。请勿上传个人、敏感或机密信息。",
			"仅发送音频与语言参数。超过 15 分钟的录音会在本地切段顺序上传，每段最多 8 位发言人且编号仅在单段内有效。"
		];

	if (settings.analysisEnabled) {
		if (english) {
			rows.push(
				{ label: "AI analysis service", value: settings.analysisProvider },
				{ label: "AI analysis Base URL", value: settings.analysisBaseUrl || "Not configured" },
				{ label: "AI analysis model", value: settings.analysisModel || "Not configured" }
			);
			warnings.push(
				`AI analysis is enabled: after transcription completes, the transcript will be sent separately to "${settings.analysisProvider}" (${settings.analysisModel || "not configured"}) under its own billing and terms. No other external services are added automatically.`
			);
		} else {
			rows.push(
				{ label: "AI 分析服务商", value: settings.analysisProvider },
				{ label: "AI 分析 Base URL", value: settings.analysisBaseUrl || "未配置" },
				{ label: "AI 分析模型", value: settings.analysisModel || "未配置" }
			);
			warnings.push(
				`已启用既有 AI 分析：转写完成后将由另外的 AI 服务「${settings.analysisProvider}（${settings.analysisModel || "未配置"}）」处理转写文本，相关费用与条款另计；不会新增其他自动外发。`
			);
		}
		if (isInsecureRemoteBaseUrl(settings.analysisBaseUrl)) {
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

function formatDecimal(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
