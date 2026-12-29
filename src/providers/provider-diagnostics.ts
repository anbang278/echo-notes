import { isInsecureRemoteBaseUrl } from "../security/upload-preview";
import { getMeetingSenseBaseUrl, isMeetingSenseKey, MEETINGSENSE_MODEL, normalizeMeetingSenseBaseUrl } from "../security/meetingsense-endpoint";
import type { CopyLanguage, TranscriptionConfig } from "../settings/settings";
import {
	AGENTPLAN_ASYNC_BASE_URL,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_LANGUAGES,
	GOOGLE_TRANSCRIBE_MODELS,
	MOSI_PLAIN_TRANSCRIPTION_MODEL,
	MOSI_TRANSCRIPTION_BASE_URL,
	MOSI_TRANSCRIPTION_MODEL,
	PROVIDER_LABELS,
	isGoogleTranscribeModelId,
	isMosiSpeakerDiarizationModel,
	isProviderId,
	validateLocalOpenAIBaseUrl
} from "../settings/settings";
import { getTranscriptionProviderCapability } from "./provider-capabilities";
import { getGoogleTranscribeModelPolicy } from "./gemini-model-catalog";

export type ProviderDiagnosticSeverity = "error" | "warning" | "info";

export interface ProviderDiagnosticItem {
	severity: ProviderDiagnosticSeverity;
	title: string;
	detail: string;
}

export interface ProviderDiagnosticResult {
	providerLabel: string;
	canAttemptTranscription: boolean;
	items: ProviderDiagnosticItem[];
}

export interface ProviderDiagnosticOptions {
	isMobile?: boolean;
	isFileSystemVault?: boolean;
	usage?: "offline" | "realtime";
	copyLanguage?: CopyLanguage;
}

export function validateMeetingSenseAddress(value: string, language: CopyLanguage = "zh"): string | undefined {
	if (!normalizeMeetingSenseBaseUrl(value)) {
		return language === "en"
			? "Enter the company HTTPS address with no credentials, query, fragment or extra path."
			: "请填写公司提供的 HTTPS 地址，仅允许 /v1 路径，不能包含账号、密码、查询参数或片段。";
	}
	if (!getMeetingSenseBaseUrl(value)) {
		return language === "en"
			? "This address is not approved on this device. Ask IT to check the allowed origins."
			: "此设备尚未获准使用该地址。请联系管理员核对内网服务清单。";
	}
}

export function validateMeetingSenseKey(value: string, language: CopyLanguage = "zh"): string | undefined {
	if (value.trim() && !isMeetingSenseKey(value)) {
		return language === "en" ? "Check your personal key." : "请检查个人密钥的格式。";
	}
}

function diagnoseMeetingSense(
	settings: TranscriptionConfig, apiKey: string, options: ProviderDiagnosticOptions
): ProviderDiagnosticResult {
	const en = options.copyLanguage === "en";
	const items: ProviderDiagnosticItem[] = [];
	if (options.isMobile || options.isFileSystemVault === false || options.usage === "realtime") {
		items.push({
			severity: "error",
			title: en ? "Desktop offline transcription only" : "仅支持桌面离线转写",
			detail: en ? "Select an existing recording in a local desktop Vault." : "请在桌面端的本地文件系统库中选择已有录音。"
		});
	}
	const addressError = validateMeetingSenseAddress(settings.baseUrl, options.copyLanguage);
	if (addressError) items.push({ severity: "error", title: en ? "Check Base URL" : "请检查 Base URL", detail: addressError });
	const keyError = validateMeetingSenseKey(apiKey, options.copyLanguage);
	if (keyError || !apiKey.trim()) {
		items.push({
			severity: "error",
			title: en ? "Check your personal API Key" : "请检查个人 API Key",
			detail: keyError ?? (en ? "Save the approved address, then enter your personal key for it." : "保存获准的内网地址后，填写管理员为你分配的个人密钥。")
		});
	}
	if (settings.model !== MEETINGSENSE_MODEL || !["zh", "auto"].includes(settings.language)) {
		items.push({
			severity: "error",
			title: en ? "Check model and language" : "请检查模型和语言",
			detail: en ? `Use ${MEETINGSENSE_MODEL} with Chinese or automatic detection.` : `请使用 ${MEETINGSENSE_MODEL}，选择中文或自动识别。`
		});
	}
	items.push({
		severity: "info",
		title: en ? "Local check only" : "仅检查本地配置",
		detail: en
			? "This check makes no requests. After confirmation, Echo Notes checks the model and sends the recording to the company service for automatic speaker separation."
			: "自检不联网。确认上传后才会检查模型，并将整场录音发给公司内网服务，自动区分发言人。"
	});
	return {
		providerLabel: en ? "MeetingSense (company intranet)" : PROVIDER_LABELS.meetingsense,
		canAttemptTranscription: !items.some(item => item.severity === "error"),
		items
	};
}

export function validateGoogleTranscribeApiKey(value: string, language: CopyLanguage = "zh"): string | undefined {
	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}
	for (const char of trimmed) {
		const code = char.charCodeAt(0);
		if (code <= 32 || code === 127 || /\s/.test(char)) {
			return language === "en"
				? "API Key cannot contain whitespace, line breaks, or control characters."
				: "API Key 不能包含空白、换行或控制字符，请检查后重新粘贴。";
		}
	}
	return undefined;
}

function diagnoseGoogleTranscribe(
	settings: TranscriptionConfig,
	apiKey: string,
	options: ProviderDiagnosticOptions
): ProviderDiagnosticResult {
	const en = options.copyLanguage === "en";
	const items: ProviderDiagnosticItem[] = [];
	const trimmedApiKey = apiKey.trim();
	const trimmedBaseUrl = settings.baseUrl.trim();
	const rawModel = settings.model;
	const trimmedLanguage = settings.language.trim();
	const allowedModelsText = GOOGLE_TRANSCRIBE_MODELS.join(" / ");

	if (options.usage === "realtime") {
		items.push({
			severity: "error",
			title: en ? "Offline file transcription only" : "仅支持离线文件转写",
			detail: en
				? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} transcribes existing Vault audio files and is not used for real-time microphone sessions.`
				: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 仅用于转写 Vault 中已有的录音文件，不支持麦克风实时转写。`
		});
	}

	const keyFormatError = validateGoogleTranscribeApiKey(trimmedApiKey, options.copyLanguage);
	if (!trimmedApiKey) {
		items.push({
			severity: "error",
			title: en ? "API Key missing" : "API Key 缺失",
			detail: en
				? `Enter a dedicated ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} API Key. Keys are stored in Obsidian SecretStorage.`
				: `请先配置专属的 ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} API Key。密钥按服务商隔离保存在 Obsidian SecretStorage。`
		});
	} else if (keyFormatError) {
		items.push({
			severity: "error",
			title: en ? "Invalid API Key format" : "API Key 格式无效",
			detail: keyFormatError
		});
	}

	if (trimmedBaseUrl !== GOOGLE_TRANSCRIBE_BASE_URL) {
		items.push({
			severity: "error",
			title: en ? "Base URL mismatch" : "Google Base URL 不匹配",
			detail: en
				? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} is fixed to the official endpoint ${GOOGLE_TRANSCRIBE_BASE_URL}.`
				: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 固定使用官方地址 ${GOOGLE_TRANSCRIBE_BASE_URL}，不可修改。`
		});
	}

	if (!isGoogleTranscribeModelId(rawModel)) {
		items.push({
			severity: "error",
			title: en ? "Unsupported transcription model" : "Google 转写模型不在支持列表中",
			detail: en
				? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} only allows built-in file transcription models: ${allowedModelsText}.`
				: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 仅支持内置文件转写模型：${allowedModelsText}。`
		});
	}

	if (!(GOOGLE_TRANSCRIBE_LANGUAGES as readonly string[]).includes(trimmedLanguage)) {
		items.push({
			severity: "error",
			title: en ? "Unsupported language setting" : "语言配置不受支持",
			detail: en
				? "Choose Automatic (auto), Chinese (zh), or English (en)."
				: "仅支持自动识别（auto）、简体中文普通话（zh）或英语（en）。"
		});
	}

	const policy = getGoogleTranscribeModelPolicy(rawModel);

	items.push({
		severity: "info",
		title: en ? "Local check only (no network calls)" : "仅检查本地配置（不联网）",
		detail: en
			? "This check makes no Google API request and consumes no quota. Echo Notes cannot determine project tier, remaining quota, or billing from an API Key alone."
			: "自检不向 Google 发起网络请求，也不会消耗额度。本地无法仅凭 API Key 判断项目层级、剩余额度或实际账单。"
	});
	items.push({
		severity: "info",
		title: en ? "Availability, billing, and privacy" : "地区、计费与隐私提醒",
		detail: en
			? "Available in the US; not currently available in mainland China. Projects eligible for Google's Free Tier have a free quota; Paid Tier or billing-enabled projects may incur charges (using a dedicated Free Tier API Key is recommended). Manual uploads show a confirmation reminder by default; you can check \"I understand, don't remind me again\" in the dialog to skip reminders in this Vault on this device for the same model, key, and AI analysis target, and restore upload reminders anytime in settings (background automation stays off and HTTP 503 retries are never remembered). Under unpaid terms audio and outputs may be used to improve products and reviewed by humans—do not upload personal, sensitive, or confidential content."
			: "美国可用，中国大陆地区暂未开放。符合 Google Free Tier 条件的项目有免费额度，付费或已开通计费的项目可能产生费用（建议使用专用 Free Tier API Key）。手动上传默认先提醒确认，可在确认弹窗勾选“我已知晓，不再提醒”仅在本机当前 Vault 记住当前模型、密钥与 AI 分析目标的免提醒选择，并可随时在设置页恢复上传提醒（后台自动上传仍关闭，HTTP 503 重发绝不记住）。免费条款下提交音频和结果可能用于产品改进及人工审阅，请勿上传个人、敏感或机密内容。"
	});
	items.push({
		severity: "info",
		title: en ? "Segmentation and speaker limits" : "分段与发言人限制",
		detail: policy
			? en
				? `Always uses verbatim transcription, word timestamps, and anonymous diarization (up to ${policy.maxSpeakers} speakers per segment). For ${policy.modelId}, audio up to ${policy.directMaxDurationMinutes} minutes (${policy.directMaxDurationSeconds} s) and under 100 MB inline JSON (with no completed checkpoint) can be uploaded directly; longer, uncertain-duration, or resumed audio is split locally into sequential 16 kHz mono WAV segments targeting ~${policy.targetSegmentMinutes} minutes (max ${policy.maxSegmentMinutes} minutes, <${policy.maxLocalSegmentJsonMegabytes} MB JSON each), with speaker labels resetting per segment.`
				: `固定开启逐字转写、词级时间戳和匿名发言人分离（单段最多 ${policy.maxSpeakers} 位发言人）。当前模型 ${policy.modelId} 支持已知正时长且不超过 ${policy.directMaxDurationMinutes} 分钟（${policy.directMaxDurationSeconds} 秒）、单次内联 JSON 低于 100 MB 且无已完成断点时原格式直传；超限、时长不确定或续传时，本地切为约 ${policy.targetSegmentMinutes} 分钟目标、最长 ${policy.maxSegmentMinutes} 分钟（单段 JSON 低于 ${policy.maxLocalSegmentJsonMegabytes} MB）的 16 kHz 单声道 WAV 分段顺序上传，发言人编号仅在段内有效。`
			: en
				? "Always uses verbatim transcription, word timestamps, and anonymous diarization. Select a supported built-in model to apply its direct-upload and local segmentation limits."
				: "固定开启逐字转写、词级时间戳和匿名发言人分离。请先选择受支持的内置模型后再应用对应的直传与本地分段上限。"
	});

	return {
		providerLabel: GOOGLE_TRANSCRIBE_DISPLAY_NAME,
		canAttemptTranscription: !items.some((item) => item.severity === "error"),
		items
	};
}

export function diagnoseTranscriptionProviderSettings(
	settings: TranscriptionConfig,
	apiKey: string,
	options: ProviderDiagnosticOptions = {}
): ProviderDiagnosticResult {
	if (settings.provider === "meetingsense") return diagnoseMeetingSense(settings, apiKey, options);
	if (settings.provider === "google-transcribe") return diagnoseGoogleTranscribe(settings, apiKey, options);
	const items: ProviderDiagnosticItem[] = [];
	const usage = options.usage ?? "offline";
	const providerId = isProviderId(settings.provider) ? settings.provider : "aliyun-bailian";
	const providerLabel = PROVIDER_LABELS[providerId] ?? settings.provider;
	const capability = getTranscriptionProviderCapability(providerId, usage, settings.model);
	const trimmedApiKey = apiKey.trim();
	const trimmedBaseUrl = settings.baseUrl.trim();
	const trimmedModel = settings.model.trim();
	const localUrlError = providerId === "local-openai-compatible" ? validateLocalOpenAIBaseUrl(trimmedBaseUrl) : undefined;

	if (!trimmedApiKey && providerId !== "local-openai-compatible") {
		items.push({
			severity: "error",
			title: "API Key 缺失",
			detail: "请先配置当前转写服务商的 API Key。API Key 会保存到 Obsidian SecretStorage。"
		});
	}

	if (
		providerId === "volcengine-agentplan" &&
		usage === "realtime" &&
		options.isMobile
	) {
		items.push({
			severity: "error",
			title: "AgentPlan 仅支持桌面端",
			detail: "Obsidian 移动端无法在 WebSocket 握手阶段写入 AgentPlan 鉴权请求头，请在桌面端使用该服务商。"
		});
	}
	if (
		providerId === "volcengine-agentplan" &&
		options.usage === "realtime" &&
		options.isFileSystemVault === false
	) {
		items.push({
			severity: "error",
			title: "实时录音需要本地文件系统 Vault",
			detail: "实时录音会按顺序追加 WebM 分片；当前 Vault 不是 FileSystemAdapter，无法保证录音附件可恢复。"
		});
	}

	if (providerId === "local-openai-compatible") {
		if (options.isMobile) {
			items.push({
				severity: "error", title: "本地模型仅支持桌面端",
				detail: "请在 Obsidian 桌面端使用本机模型转写已有音频。"
			});
		}
		if (options.isFileSystemVault === false) {
			items.push({
				severity: "error", title: "本地模型需要本地文件系统 Vault",
				detail: "当前 Vault 不是 FileSystemAdapter，无法安全地按块读取长音频。"
			});
		}
		if (usage === "realtime") {
			items.push({
				severity: "error", title: "本地模型用于已有录音转写",
				detail: "请使用离线转写入口；流式上传不等于麦克风实时识别。"
			});
		}
	}

	if (!trimmedBaseUrl) {
		items.push({
			severity: "error",
			title: "Base URL 缺失",
			detail: "请填写当前转写服务商的 Base URL。"
		});
	} else if (localUrlError) {
		items.push({
			severity: "error",
			title: "本地服务地址无效",
			detail: localUrlError
		});
	} else if (!isValidProviderUrl(trimmedBaseUrl, capability.endpointShape)) {
		items.push({
			severity: "error",
			title: "Base URL 格式无效",
			detail:
				capability.endpointShape === "agentplan-asr-websocket"
					? "AgentPlan ASR 地址必须是 wss:// 开头的有效 WebSocket 地址。"
					: "Base URL 必须是 http:// 或 https:// 开头的有效地址。"
		});
	} else {
		if (/example\.com/i.test(trimmedBaseUrl)) {
			items.push({
				severity: "error",
				title: "Base URL 仍是示例地址",
				detail: "请把示例地址替换成真实服务商地址，否则无法完成转写。"
			});
		}

		if (providerId !== "local-openai-compatible" && isInsecureRemoteBaseUrl(trimmedBaseUrl)) {
			items.push({
				severity: "error",
				title: "Base URL 使用未加密 HTTP",
				detail: "该地址不是本地地址，禁止通过未加密连接发送音频。请改用 HTTPS。"
			});
		}

		if (
			providerId === "volcengine-agentplan" &&
			trimmedBaseUrl !== AGENTPLAN_ASYNC_BASE_URL
		) {
			items.push({
				severity: "error",
				title: "AgentPlan Base URL 不匹配",
				detail: `AgentPlan 实时转写固定使用 ${AGENTPLAN_ASYNC_BASE_URL}。`
			});
		}
		if (providerId === "mosi" && trimmedBaseUrl !== MOSI_TRANSCRIPTION_BASE_URL) {
			items.push({
				severity: "error",
				title: "MOSI Base URL 不匹配",
				detail: `MOSI 转写固定使用官方地址 ${MOSI_TRANSCRIPTION_BASE_URL}。`
			});
		}
	}

	if (!trimmedModel) {
		items.push({
			severity: "error",
			title: "模型缺失",
			detail: "请填写用于音频转写的模型名称。"
		});
	} else if (providerId === "volcengine-agentplan" && trimmedModel !== "doubao-seed-asr-2.0") {
		items.push({
			severity: "error",
			title: "AgentPlan 模型不匹配",
			detail: "当前接入固定使用 doubao-seed-asr-2.0。"
		});
	} else if (
		providerId === "mosi" &&
		trimmedModel !== MOSI_TRANSCRIPTION_MODEL &&
		trimmedModel !== MOSI_PLAIN_TRANSCRIPTION_MODEL
	) {
		items.push({
			severity: "error",
			title: "MOSI 模型不匹配",
			detail: `MOSI 仅使用官方普通转写模型 ${MOSI_PLAIN_TRANSCRIPTION_MODEL} 或多说话人模型 ${MOSI_TRANSCRIPTION_MODEL}。`
		});
	} else if (capability.recommendedModels.length > 0 && !capability.recommendedModels.includes(trimmedModel)) {
		items.push({
			severity: "info",
			title: "模型不在推荐列表中",
			detail: `当前模型为 ${trimmedModel}；该服务商推荐模型：${capability.recommendedModels.join("、")}。如果你确认服务商支持当前模型，可以忽略此提示。`
		});
	}

	if (settings.language && settings.language !== "auto" && !capability.supportsLanguage) {
		items.push({
			severity: "warning",
			title: "当前服务商不支持语言参数",
			detail: "默认转写语言不会传给当前服务商，实际仍由模型自动识别。建议保持 auto，或切换到支持语言参数的服务商。"
		});
	}

	if (capability.endpointShape === "openai-audio") {
		items.push({
			severity: "info",
			title: "OpenAI-compatible 音频端点",
			detail: "插件会调用 {Base URL}/audio/transcriptions。并非所有 OpenAI-compatible 服务商都实现了音频转写接口。"
		});
	}
	if (capability.endpointShape === "agentplan-asr-websocket") {
		items.push({
			severity: "info",
			title: "AgentPlan 麦克风实时转写",
			detail: "Echo Notes 会把麦克风音频连续降混并重采样为 16 kHz mono PCM16，以 200 ms 分包直接发送；确定分句会持续写入转写稿。"
		});
		items.push({
			severity: "info",
			title: "AgentPlan 说话人分离始终开启",
			detail: "插件会输出说话人编号和 utterance 时间范围，不识别真实姓名；单人录音也会显示说话人 1。非中文语言会自动按 auto 调用。"
		});
	}
	if (providerId === "siliconflow") {
		items.push({
			severity: "info",
			title: "硅基流动长音频自动恢复",
			detail:
				"单次音频必须同时不超过 50 MB 和 1 小时；超过任一限制会按约 10 分钟切分。HTTP 500/502/503/504 重试后仍失败或收到 413 时，只会继续缩小失败段。"
		});
	}
	if (providerId === "mosi") {
		const speakerDiarizationEnabled =
			isMosiSpeakerDiarizationModel(trimmedModel);
		items.push({
			severity: "info",
			title: "MOSI 长音频渐进转写",
			detail:
				`3 分钟以内使用单次同步请求；超过 3 分钟会在本地按约 3 分钟切成 WAV 分段，每完成一段立即回写。${
					speakerDiarizationEnabled
						? "当前开启说话人分离，分段内编号独立且时间保持原音频绝对时间。"
						: "当前使用普通转写模式，只输出正文，不请求或渲染说话人编号。"
				} 两种模式都不发送 language、stream 或 async 参数。`
		});
	}

	if (providerId === "local-openai-compatible") {
		items.push({
			severity: "info", title: "本地长音频流式上传",
			detail: "不设置固定 25 MiB 客户端上限。当前 MLX 服务通过能力核验后支持分块上传、任务恢复和最多 1 GiB / 8 小时录音；其他本机服务的容量与取消能力由服务决定。此自检不连接服务。"
		});
		if (!trimmedApiKey) {
			items.push({
				severity: "info", title: "本地 API Key 可留空",
				detail: "空值不会发送 Authorization，也不会读取其他服务商的密钥；若本机服务启用了认证，请填写其 API Key。"
			});
		}
	}

	if (!capability.supportsChunking && !capability.supportsStreamingUpload) {
		items.push({
			severity: "info",
			title:
				providerId === "volcengine-agentplan"
					? "单连接实时会话"
					: "长音频分段暂不支持",
			detail:
				providerId === "volcengine-agentplan"
					? "AgentPlan 使用单条优化双流 WebSocket 持续发送麦克风 PCM；停止录音后等待最终二遍识别结果。"
					: "该服务商当前不会自动分段。超过能力表限制的大文件会在上传前被阻止。"
		});
	}

	if (items.length === 0) {
		items.push({
			severity: "info",
			title: "基础配置未发现明显问题",
			detail: "这是本地配置自检，不会上传音频，也不会真实调用服务商。"
		});
	}

	return {
		providerLabel,
		canAttemptTranscription: !items.some((item) => item.severity === "error"),
		items
	};
}

function isValidProviderUrl(value: string, endpointShape: string): boolean {
	try {
		const url = new URL(value);
		if (endpointShape === "agentplan-asr-websocket") {
			return url.protocol === "wss:";
		}
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}
