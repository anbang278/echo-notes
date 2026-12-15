import { getMeetingSenseBaseUrl } from "./meetingsense-endpoint";
import { describeSiliconFlowCost } from "../providers/siliconflow-pricing";

export interface UploadPreviewSettings {
	provider: string;
	baseUrl: string;
	model: string;
	language?: string;
	auxiliaryModel?: string;
	durationSeconds?: number;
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

export function buildTranscriptionUploadPreview(
	settings: UploadPreviewSettings,
	audioFile: UploadPreviewAudioFile
): UploadPreview {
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

function formatDecimal(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
