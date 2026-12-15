export const MEETINGSENSE_MODEL = "sensevoice-meeting";
export const MEETINGSENSE_MAX_BODY_BYTES = 512 * 1024 * 1024;
export const MEETINGSENSE_MAX_SECONDS = 7200;

/** Use the same Bearer token syntax for local checks, SecretStorage and transport. */
export function isMeetingSenseKey(value: string): boolean {
	return /^[A-Za-z0-9._~+/-]+=*$/.test(value.trim());
}

// Validate the original spelling before URL can normalize a path, numeric host or escape.
function parseOrigin(input: string, allowVersion: boolean): string | undefined {
	const match = /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?(\/v1)?\/?$/i.exec(input.trim());
	if (!match || (match[3] && (!allowVersion || match[3] !== "/v1"))) return;
	const host = match[1].toLowerCase();
	if (host.length > 253 || host.split(".").some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return;
	if (host === "localhost" || host.endsWith(".localhost") || /^(?:127|0)\./.test(host)) return;
	try {
		const url = new URL(input.trim());
		if (url.hostname === host) return url.origin;
	} catch { /* Invalid port or host. */ }
}

/** For displaying/saving a syntactically valid address only. This alone never authorizes a request. */
export function normalizeMeetingSenseBaseUrl(value: string): string | undefined {
	const origin = parseOrigin(value, true);
	return origin ? origin + "/v1" : undefined;
}

/** IT provisions exact origins outside the synced Vault. An empty policy disables all network access. */
export function getMeetingSenseBaseUrl(value: string): string | undefined {
	const origin = parseOrigin(value, true);
	if (!origin || typeof window === "undefined") return;
	const runtime = window as unknown as { process?: { env?: Record<string, string | undefined> } };
	const configured = runtime.process?.env?.ECHO_NOTES_MEETINGSENSE_ORIGINS;
	if (!configured?.split(",").some(item => parseOrigin(item, false) === origin)) return;
	return origin + "/v1";
}
