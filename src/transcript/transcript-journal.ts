import type { App } from "obsidian";
import { evidenceSha256 as sha256 } from "../evidence/evidence-hash";
import type { DualModelProofreadingSession } from "../proofreading/proofreading";

type EntryKind = "history" | "candidate" | "draft" | "auxiliary";
interface Snapshot {
	kind: EntryKind;
	content: string;
	session?: DualModelProofreadingSession;
	sessionId?: string;
	/** Correlates a pending publication with just one local inference result. Never copied to history. */
	localRequestId?: string;
	baseHash?: string;
	targetHash?: string;
}
export interface TranscriptEntry extends Snapshot {
	id: string;
	createdAt: number;
	path: string;
	schema: 1;
}
const queues = new WeakMap<App, Map<string, Promise<void>>>();

/** Serialize all publications for one path, including concurrent recording/service instances. */
export async function atTranscriptPath<T>(app: App, path: string, operation: () => Promise<T>): Promise<T> {
	const writers = queues.get(app) ?? new Map<string,Promise<void>>();
	queues.set(app,writers);
	const work = (writers.get(path) ?? Promise.resolve()).then(operation);
	const settled = work.then(() => undefined, () => undefined);
	writers.set(path,settled);
	try { return await work; }
	finally { if (writers.get(path) === settled) writers.delete(path); }
}

/**
 * Immutable, self-indexing entries. Files are visible only after rename and verified again after
 * publication. A lost pointer or truncated write never destroys the previous known-good version.
 */
export class TranscriptJournal {
	constructor(private readonly app: App) {}

	private async directory(path: string): Promise<string> {
		return this.app.vault.configDir + "/plugins/echo-notes/transcript-versions/" + await sha256(path);
	}

	async append(path: string, snapshot: Snapshot): Promise<TranscriptEntry> {
		const adapter = this.app.vault.adapter;
		const directory = await this.directory(path);
		let folder = "";
		for (const segment of directory.split("/")) {
			folder = folder ? folder + "/" + segment : segment;
			if (await adapter.exists(folder)) continue;
			try { await adapter.mkdir(folder); }
			catch (error) { if (!await adapter.exists(folder)) throw error; }
		}
		const id = snapshot.kind + "-" + crypto.randomUUID();
		const entry: TranscriptEntry = { schema: 1, path, id, createdAt: Date.now(), ...snapshot };
		const body = JSON.stringify(entry);
		const encoded = JSON.stringify({ body, hash: await sha256(body) });
		const file = directory + "/" + id + ".json";
		const temp = file + ".tmp";
		try {
			await adapter.write(temp,encoded);
			if (await adapter.read(temp) !== encoded) throw new Error("快照写入不完整");
			await adapter.rename(temp,file);
			if (await adapter.read(file) !== encoded) throw new Error("快照回读失败");
		} catch (error) {
			try { if (await adapter.exists(temp)) await adapter.remove(temp); } catch { /* Ignore orphan temporary files. */ }
			throw new Error("本地版本保存或校验失败，已停止替换。请检查可用空间后重试保存。", { cause:error });
		}
		return entry;
	}

	async list(path: string, kinds: readonly EntryKind[]): Promise<{entries: TranscriptEntry[]; damaged: boolean}> {
		const adapter = this.app.vault.adapter;
		const directory = await this.directory(path);
		const entries: TranscriptEntry[] = [];
		if (!await adapter.exists(directory)) return { entries, damaged: false };
		let damaged = false;
		for (const file of (await adapter.list(directory)).files) {
			const id = file.slice(directory.length + 1, -5);
			if (file !== directory + "/" + id + ".json" || !/^(history|candidate|draft|auxiliary)-[a-f0-9-]{36}$/.test(id) ||
				!kinds.some(kind => id.startsWith(kind + "-"))) continue;
			try {
				const envelope = JSON.parse(await adapter.read(file)) as {body: string; hash: string};
				if (typeof envelope?.body !== "string" || await sha256(envelope.body) !== envelope.hash) throw new Error();
				const entry = JSON.parse(envelope.body) as TranscriptEntry;
				if (entry?.schema !== 1 || entry.path !== path || entry.id !== id || !kinds.includes(entry.kind) ||
					!id.startsWith(entry.kind + "-") || typeof entry.content !== "string" || !Number.isFinite(entry.createdAt)) throw new Error();
				if (entry.localRequestId !== undefined && (entry.kind !== "candidate" ||
					typeof entry.localRequestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.localRequestId))) throw new Error();
				entries.push(entry);
			} catch { damaged = true; }
		}
		return { entries: entries.sort((a,b) => b.createdAt - a.createdAt), damaged };
	}

	async discard(entry: TranscriptEntry): Promise<void> {
		if (entry.kind === "history") return;
		// Call only for entries from append/list, never concatenate a caller-supplied version id.
		const path = await this.directory(entry.path) + "/" + entry.id + ".json";
		try { await this.app.vault.adapter.remove(path); }
		catch { /* A completed publication remains valid if local cleanup is delayed. */ }
	}
}
