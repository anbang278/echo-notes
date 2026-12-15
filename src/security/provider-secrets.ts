import type {
	AnalysisProviderId,
	MemoryProviderId,
	RemovedAnalysisProviderId,
	TranscriptionProviderId
} from "../settings/settings";

import { getMeetingSenseBaseUrl, isMeetingSenseKey, normalizeMeetingSenseBaseUrl } from "./meetingsense-endpoint";

const TRANSCRIPTION_SECRET_PREFIX = "echo-notes-transcription-api-key";
const ANALYSIS_SECRET_PREFIX = "echo-notes-analysis-api-key";
const MEMORY_SECRET_PREFIX = "echo-notes-memory-api-key";

export interface SecretStorageLike {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** Recovery only. No provider reads this slot for authentication, even after switching away and restarting. */
export function preserveUnboundTranscriptionKey(storage: SecretStorageLike, key: string): void {
	const slot = "echo-notes-unbound-transcription-history";
	const stored = storage.getSecret(slot);
	let history: string[] = [];
	if (stored) {
		try {
			const parsed: unknown = JSON.parse(stored);
			history = Array.isArray(parsed) && parsed.every(value => typeof value === "string") ? parsed : [stored];
		} catch { history = [stored]; }
	}
	if (!history.includes(key)) storage.setSecret(slot, JSON.stringify([...history, key]));
}

export function getTranscriptionApiKeySecretId(provider: TranscriptionProviderId): string {
	return `${TRANSCRIPTION_SECRET_PREFIX}-${provider}`;
}

interface MeetingSenseCredential {
	baseUrl: string;
	apiKey: string;
	revision: string;
}

function readBoundCredential(storage: SecretStorageLike): MeetingSenseCredential | undefined {
	const raw = storage.getSecret(getTranscriptionApiKeySecretId("meetingsense"));
	if (!raw) return;
	try {
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object") return;
		const { baseUrl, apiKey, revision } = value as Partial<MeetingSenseCredential>;
		if (typeof baseUrl === "string" && typeof apiKey === "string" && apiKey.trim()
			&& typeof revision === "string" && /^[a-f0-9-]{36}$/.test(revision)) return { baseUrl, apiKey, revision };
	} catch { /* Refuse unbound and malformed credentials. */ }
}

export function readMeetingSenseCredential(storage: SecretStorageLike, address: string): MeetingSenseCredential | undefined {
	const baseUrl = getMeetingSenseBaseUrl(address);
	if (!baseUrl) return;
	const credential = readBoundCredential(storage);
	return credential?.baseUrl === baseUrl ? credential : undefined;
}

/** A single atomic SecretStorage value keeps the key and origin inseparable across failed saves. */
export function writeMeetingSenseCredential(storage: SecretStorageLike, address: string, apiKey: string): void {
	const slot = getTranscriptionApiKeySecretId("meetingsense");
	if (!apiKey.trim()) {
		const previous = readBoundCredential(storage);
		if (previous && previous.baseUrl === normalizeMeetingSenseBaseUrl(address)) storage.setSecret(slot, "");
		return;
	}
	const baseUrl = getMeetingSenseBaseUrl(address);
	if (!baseUrl) throw new Error("请先设置公司批准的 MeetingSense 地址。");
	if (!isMeetingSenseKey(apiKey)) throw new Error("请检查个人密钥的格式。");
	storage.setSecret(slot, JSON.stringify({ baseUrl, apiKey: apiKey.trim(), revision: crypto.randomUUID() }));
}

export function getAnalysisApiKeySecretId(provider: AnalysisProviderId): string {
	return `${ANALYSIS_SECRET_PREFIX}-${provider}`;
}

export function getMemoryApiKeySecretId(provider: MemoryProviderId): string {
	return `${MEMORY_SECRET_PREFIX}-${provider}`;
}

export function getRemovedAnalysisApiKeySecretId(provider: RemovedAnalysisProviderId): string {
	return `${ANALYSIS_SECRET_PREFIX}-${provider}`;
}

export function migrateSecretIfTargetEmpty(
	secretStorage: SecretStorageLike,
	sourceSecretId: string,
	targetSecretId: string
): boolean {
	const sourceSecret = secretStorage.getSecret(sourceSecretId)?.trim() ?? "";
	const targetSecret = secretStorage.getSecret(targetSecretId)?.trim() ?? "";
	if (!sourceSecret || targetSecret) {
		return false;
	}

	secretStorage.setSecret(targetSecretId, sourceSecret);
	secretStorage.setSecret(sourceSecretId, "");
	return true;
}

export function migrateLegacySecret(
	secretStorage: SecretStorageLike,
	legacySecretId: string,
	targetSecretId: string,
	settingsLegacySecret?: string
): void {
	const storedLegacySecret = secretStorage.getSecret(legacySecretId)?.trim() ?? "";
	const legacySecret = settingsLegacySecret?.trim() || storedLegacySecret;

	if (legacySecret && !secretStorage.getSecret(targetSecretId)) {
		secretStorage.setSecret(targetSecretId, legacySecret);
	}
	if (storedLegacySecret) {
		secretStorage.setSecret(legacySecretId, "");
	}
}
