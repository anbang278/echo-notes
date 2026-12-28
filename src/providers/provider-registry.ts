import type { App } from "obsidian";
import {
	PROVIDER_LABELS,
	type OfflineTranscriptionProviderId,
	type TranscriptionConfig
} from "../settings/settings";
import { AliyunBailianQwenAsrProvider } from "./aliyun-bailian-provider";
import { GeminiTranscribeProvider } from "./gemini-transcribe-provider";
import { LocalOpenAICompatibleProvider } from "./local-openai-compatible-provider";
import { MeetingSenseProvider } from "./meetingsense-provider";
import { MosiTranscriptionProvider } from "./mosi-provider";
import { OpenAICompatibleAudioProvider } from "./openai-compatible-provider";
import { SiliconFlowTeleSpeechProvider } from "./siliconflow-provider";
import { TranscriptionError, type TranscriptionProvider } from "./transcription-provider";

export function createTranscriptionProvider(
	app: App,
	settings: TranscriptionConfig<OfflineTranscriptionProviderId>,
	apiKey: string
): TranscriptionProvider {
	switch (settings.provider) {
		case "meetingsense":
			return new MeetingSenseProvider(app, settings, apiKey);
		case "local-openai-compatible":
			return new LocalOpenAICompatibleProvider(app, settings, apiKey);
		case "aliyun-bailian":
			return new AliyunBailianQwenAsrProvider(app, settings, apiKey);
		case "siliconflow":
			return new SiliconFlowTeleSpeechProvider(app, settings, apiKey);
		case "mosi":
			return new MosiTranscriptionProvider(app, settings, apiKey);
		case "google-transcribe":
			return new GeminiTranscribeProvider(app, settings, apiKey);
		case "ollama":
		case "lm-studio":
			return new OpenAICompatibleAudioProvider(
				app,
				settings,
				apiKey,
				settings.provider,
				PROVIDER_LABELS[settings.provider]
			);
		default:
			throw new TranscriptionError("api_error", "无法识别转写服务商，请在设置中重新选择。");
	}
}
