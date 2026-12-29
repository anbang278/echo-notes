import { evidenceSha256 } from "../evidence/evidence-hash";
import {
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	type GoogleTranscribeModelId
} from "../providers/gemini-model-catalog";
import type { CopyLanguage, EchoNotesSettings } from "../settings/settings";
import { isValidGoogleTranscribeConfig } from "./gemini-transcribe-guard";
import type { SecretStorageLike } from "./provider-secrets";

export const GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION = 1 as const;
export const GOOGLE_UPLOAD_REMINDER_STORAGE_KEY = "echo-notes-google-upload-reminder-v1";
/**
 * Non-sensitive random UUID stored in Obsidian SecretStorage alongside the Google API key.
 * Rotated whenever the Google API key changes via the plugin so any stale localStorage record
 * automatically fails to match across restarts even if localStorage clearing fails.
 * Never stores the API key or a hash of the API key.
 */
export const GOOGLE_TRANSCRIBE_KEY_REVISION_SECRET_ID = "echo-notes-google-transcribe-key-revision";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GoogleUploadReminderStatusReason =
	| "not-saved"
	| "remembered"
	| "scope-mismatch"
	| "invalid-config"
	| "corrupted"
	| "storage-unreadable"
	| "session-invalidated";

export interface GoogleUploadReminderStatus {
	readonly status: "remind" | "suppressed" | "storage_unreadable";
	readonly suppressed: boolean;
	readonly hasStoredPreference: boolean;
	readonly reason: GoogleUploadReminderStatusReason;
}

export interface GoogleUploadReminderSaveResult {
	readonly ok: boolean;
	readonly error?: string;
}

export interface GoogleUploadReminderResetResult {
	readonly ok: boolean;
	readonly persisted: boolean;
	readonly hadStoredPreference: boolean;
	readonly error?: string;
	readonly message: string;
}

export interface GoogleUploadReminderKeyInvalidationResult {
	readonly ok: boolean;
	readonly persisted: boolean;
	readonly hadStoredPreference: boolean;
}

export interface GoogleUploadReminderScopeInput {
	readonly offlineTranscription: Pick<
		EchoNotesSettings["offlineTranscription"],
		"provider" | "baseUrl" | "model" | "language"
	>;
	readonly analysisEnabled: boolean;
	readonly analysisProvider: string;
	readonly analysisBaseUrl: string;
	readonly analysisModel: string;
}

export interface VaultReminderStorageAppLike {
	loadLocalStorage?: (key: string) => unknown;
	saveLocalStorage?: (key: string, data: unknown) => void;
	secretStorage?: Partial<SecretStorageLike>;
}

interface StoredGoogleUploadReminderRecord {
	readonly version: typeof GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION;
	readonly scope: string;
}

interface SafeLoadResult {
	readonly readable: boolean;
	readonly value?: unknown;
}

/**
 * Compute a one-way, non-sensitive scope fingerprint using built-in Web Crypto (`evidenceSha256`),
 * binding the selected Google model, active AI analysis destination (enabled flag + provider +
 * normalized endpoint + model), and a random non-sensitive SecretStorage key revision token.
 * Never accepts or hashes API keys, file paths, note contents, or file identities.
 */
export async function computeGoogleUploadReminderScopeFingerprint(
	input: GoogleUploadReminderScopeInput,
	keyRevision: string
): Promise<string | null> {
	if (!isValidGoogleTranscribeConfig(input.offlineTranscription)) {
		return null;
	}
	if (!isValidRevisionId(keyRevision)) {
		return null;
	}
	const model: GoogleTranscribeModelId = input.offlineTranscription.model as GoogleTranscribeModelId;
	const canonicalPayload = JSON.stringify({
		version: GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION,
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model,
		analysis: input.analysisEnabled
			? {
				enabled: true,
				provider: input.analysisProvider.trim(),
				baseUrl: input.analysisBaseUrl.trim().replace(/\/+$/, ""),
				model: input.analysisModel.trim()
			}
			: { enabled: false },
		keyRevision: keyRevision.toLowerCase()
	});
	try {
		const digest = await evidenceSha256(canonicalPayload);
		return SHA256_HEX_PATTERN.test(digest) ? digest : null;
	} catch {
		return null;
	}
}

/**
 * Local-only, Vault-scoped privacy-safe storage for the Google upload confirmation reminder preference.
 * Uses Obsidian's Vault-scoped `app.loadLocalStorage` / `app.saveLocalStorage` exclusively for the
 * non-sensitive scope record and binds it to a random non-sensitive key revision in `app.secretStorage`.
 * Guards async Web Crypto operations with an invalidation epoch and fails closed (reminding) on any
 * missing, mismatched, corrupted, unreadable, unwritable, or racing state.
 */
export class GoogleUploadReminderStore {
	private sessionForceRemind = false;
	private invalidationEpoch = 0;

	constructor(private readonly app: VaultReminderStorageAppLike) {}

	async getStatus(scopeInput: GoogleUploadReminderScopeInput): Promise<GoogleUploadReminderStatus> {
		const startEpoch = this.invalidationEpoch;
		const reminderLoad = this.safeLoadLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		const revisionLoad = this.safeReadSecretRevision();
		if (!reminderLoad.readable || !revisionLoad.readable) {
			return {
				status: "storage_unreadable",
				suppressed: false,
				hasStoredPreference: false,
				reason: "storage-unreadable"
			};
		}

		const hasStoredPreference = hasRawValue(reminderLoad.value);
		if (this.sessionForceRemind) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference,
				reason: "session-invalidated"
			};
		}

		if (!isValidGoogleTranscribeConfig(scopeInput.offlineTranscription)) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference,
				reason: "invalid-config"
			};
		}

		if (!hasStoredPreference) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference: false,
				reason: "not-saved"
			};
		}

		const parsedRecord = parseStoredRecord(reminderLoad.value);
		const currentRevision = parseRevisionId(revisionLoad.value);
		if (!parsedRecord || !currentRevision) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference: true,
				reason: "corrupted"
			};
		}

		const expectedScope = await computeGoogleUploadReminderScopeFingerprint(scopeInput, currentRevision);
		if (this.invalidationEpoch !== startEpoch || this.sessionForceRemind) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference: true,
				reason: "session-invalidated"
			};
		}
		if (!expectedScope) {
			return {
				status: "storage_unreadable",
				suppressed: false,
				hasStoredPreference: true,
				reason: "storage-unreadable"
			};
		}

		const latestReminder = this.safeLoadLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		const latestRevision = this.safeReadSecretRevision();
		if (!latestReminder.readable || !latestRevision.readable) {
			return {
				status: "storage_unreadable",
				suppressed: false,
				hasStoredPreference: false,
				reason: "storage-unreadable"
			};
		}
		const latestParsed = parseStoredRecord(latestReminder.value);
		const latestRevId = parseRevisionId(latestRevision.value);
		if (!latestParsed || latestRevId !== currentRevision || latestParsed.scope !== expectedScope) {
			return {
				status: "remind",
				suppressed: false,
				hasStoredPreference: hasRawValue(latestReminder.value),
				reason: latestParsed && latestRevId ? "scope-mismatch" : "corrupted"
			};
		}

		return {
			status: "suppressed",
			suppressed: true,
			hasStoredPreference: true,
			reason: "remembered"
		};
	}

	async remember(
		scopeInput: GoogleUploadReminderScopeInput,
		isStillValid?: () => boolean | Promise<boolean>
	): Promise<GoogleUploadReminderSaveResult> {
		const startEpoch = this.invalidationEpoch;
		if (!isValidGoogleTranscribeConfig(scopeInput.offlineTranscription)) {
			return { ok: false, error: "invalid-config" };
		}

		const revisionLoad = this.safeReadSecretRevision();
		if (!revisionLoad.readable) {
			return { ok: false, error: "storage-unreadable" };
		}

		let keyRevision = !this.sessionForceRemind
			? parseRevisionId(revisionLoad.value)
			: null;
		if (!keyRevision) {
			keyRevision = generateNonSensitiveRevisionId();
			if (!this.writeAndVerifySecretRevision(keyRevision)) {
				return { ok: false, error: "storage-write-failed" };
			}
		}

		const scope = await computeGoogleUploadReminderScopeFingerprint(scopeInput, keyRevision);
		if (!scope) {
			return { ok: false, error: "hash-unavailable" };
		}
		if (this.invalidationEpoch !== startEpoch) {
			return { ok: false, error: "invalidated-during-save" };
		}
		if (isStillValid) {
			let stillValid: boolean;
			try {
				stillValid = await isStillValid();
			} catch {
				stillValid = false;
			}
			if (!stillValid || this.invalidationEpoch !== startEpoch) {
				return { ok: false, error: "invalidated-during-save" };
			}
		}
		const currentRevCheck = this.safeReadSecretRevision();
		if (!currentRevCheck.readable || parseRevisionId(currentRevCheck.value) !== keyRevision) {
			return { ok: false, error: "invalidated-during-save" };
		}

		const serialized = JSON.stringify({
			version: GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION,
			scope
		} satisfies StoredGoogleUploadReminderRecord);

		if (!this.writeAndVerifyLocalString(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY, serialized)) {
			return { ok: false, error: "storage-write-failed" };
		}

		const readBack = this.safeLoadLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		const verified = readBack.readable ? parseStoredRecord(readBack.value) : null;
		if (!verified || verified.scope !== scope) {
			return { ok: false, error: "storage-write-failed" };
		}

		this.sessionForceRemind = false;
		return { ok: true };
	}

	reset(copyLanguage: CopyLanguage = "zh"): GoogleUploadReminderResetResult {
		this.invalidationEpoch += 1;
		const before = this.safeLoadLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		const hadStoredPreference = before.readable && hasRawValue(before.value);

		const cleared = this.clearAndVerifyLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		if (!cleared) {
			this.sessionForceRemind = true;
			return {
				ok: false,
				persisted: false,
				hadStoredPreference,
				error: "storage-write-failed",
				message: copyLanguage === "en"
					? "Could not clear the saved choice in local storage; this reset was not persisted (it may not survive a restart). Upload reminders are restored for this session—check local storage availability and try again."
					: "未能在本机存储中清除已记住的选择，本次恢复未持久化（重启后可能失效）。本次会话已恢复上传提醒，请检查本机存储状态后重试。"
			};
		}

		this.sessionForceRemind = false;
		return {
			ok: true,
			persisted: true,
			hadStoredPreference,
			message: copyLanguage === "en"
				? "Google AI Studio upload confirmation reminder restored. The confirmation dialog will appear again on your next manual transcription."
				: "已恢复 Google AI Studio 上传确认提醒。下次手动转写时将重新弹出确认窗口。"
		};
	}

	invalidateOnKeyChange(): GoogleUploadReminderKeyInvalidationResult {
		this.invalidationEpoch += 1;
		const before = this.safeLoadLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);
		const hadStoredPreference = before.readable && hasRawValue(before.value);

		// Rotate the random SecretStorage revision first: because saveApiKey just succeeded against
		// SecretStorage, rotating this revision guarantees cross-restart mismatch even if localStorage fails.
		const nextRevision = generateNonSensitiveRevisionId();
		const revisionRotated = this.writeAndVerifySecretRevision(nextRevision);
		const reminderCleared = this.clearAndVerifyLocal(GOOGLE_UPLOAD_REMINDER_STORAGE_KEY);

		if (!revisionRotated || !reminderCleared) {
			this.sessionForceRemind = true;
			return {
				ok: false,
				persisted: revisionRotated,
				hadStoredPreference
			};
		}

		this.sessionForceRemind = false;
		return {
			ok: true,
			persisted: true,
			hadStoredPreference
		};
	}

	private safeLoadLocal(key: string): SafeLoadResult {
		if (typeof this.app.loadLocalStorage !== "function") {
			return { readable: false };
		}
		try {
			return { readable: true, value: this.app.loadLocalStorage(key) };
		} catch {
			return { readable: false };
		}
	}

	private safeSaveLocal(key: string, data: string | null): boolean {
		if (typeof this.app.saveLocalStorage !== "function") {
			return false;
		}
		try {
			this.app.saveLocalStorage(key, data);
			return true;
		} catch {
			return false;
		}
	}

	private safeReadSecretRevision(): SafeLoadResult {
		const storage = this.app.secretStorage;
		if (!storage || typeof storage.getSecret !== "function") {
			return { readable: false };
		}
		try {
			return { readable: true, value: storage.getSecret(GOOGLE_TRANSCRIBE_KEY_REVISION_SECRET_ID) };
		} catch {
			return { readable: false };
		}
	}

	private writeAndVerifySecretRevision(revision: string): boolean {
		const storage = this.app.secretStorage;
		if (!storage || typeof storage.setSecret !== "function" || typeof storage.getSecret !== "function") {
			return false;
		}
		try {
			storage.setSecret(GOOGLE_TRANSCRIBE_KEY_REVISION_SECRET_ID, revision);
			return parseRevisionId(storage.getSecret(GOOGLE_TRANSCRIBE_KEY_REVISION_SECRET_ID)) === revision;
		} catch {
			return false;
		}
	}

	private writeAndVerifyLocalString(key: string, expected: string): boolean {
		if (!this.safeSaveLocal(key, expected)) {
			return false;
		}
		const after = this.safeLoadLocal(key);
		return after.readable && after.value === expected;
	}

	private clearAndVerifyLocal(key: string): boolean {
		if (!this.safeSaveLocal(key, null)) {
			return false;
		}
		const after = this.safeLoadLocal(key);
		return after.readable && !hasRawValue(after.value);
	}
}

function hasRawValue(value: unknown): boolean {
	return value !== null && value !== undefined && value !== "";
}

function isValidRevisionId(value: string): boolean {
	return REVISION_UUID_PATTERN.test(value);
}

function parseRevisionId(value: unknown): string | null {
	if (typeof value !== "string" || !isValidRevisionId(value)) {
		return null;
	}
	return value.toLowerCase();
}

function parseStoredRecord(raw: unknown): StoredGoogleUploadReminderRecord | null {
	if (typeof raw !== "string") {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	const keys = Object.keys(parsed);
	if (keys.length !== 2) {
		return null;
	}
	const record = parsed as Partial<StoredGoogleUploadReminderRecord>;
	if (
		record.version !== GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION ||
		typeof record.scope !== "string" ||
		!SHA256_HEX_PATTERN.test(record.scope)
	) {
		return null;
	}
	return {
		version: GOOGLE_UPLOAD_REMINDER_SCHEMA_VERSION,
		scope: record.scope
	};
}

function generateNonSensitiveRevisionId(): string {
	const cryptoObj = typeof crypto !== "undefined" ? crypto : undefined;
	if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
		return cryptoObj.randomUUID().toLowerCase();
	}
	const bytes = new Uint8Array(16);
	if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
		cryptoObj.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i += 1) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
