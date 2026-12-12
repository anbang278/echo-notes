import type { App, TFile } from "obsidian";
import { createDesktopFiles, type LocalVaultFileHandle } from "../network/local-desktop-files";
import { readLocalAudioDuration } from "../providers/local-audio-duration";
import { getAudioMimeType } from "./audio-detector";
import { probeAudioDurationSeconds } from "./audio-duration";

/** Read the Xing/Info or VBRI frame count. Never infer VBR duration from the first frame bitrate. */
export async function readMpegDuration(handle: LocalVaultFileHandle): Promise<number | undefined> {
	const size = await handle.size();
	if (size < 64) return undefined;
	const head = await handle.readRange(0, 10);
	const tag = (data: Uint8Array, start: number, length: number) => String.fromCharCode(...data.subarray(start, start + length));
	let offset = 0;
	if (tag(head, 0, 3) === "ID3") {
		if (head.slice(6).some((byte) => byte > 127)) return undefined;
		offset = 10 + head.slice(6).reduce((n, byte) => n * 128 + byte, 0);
		if (head[3] === 4 && (head[5] & 16)) offset += 10;
	}
	if (size - offset < 64) return undefined;
	const data = await handle.readRange(offset, 64);
	const version = (data[1] >> 3) & 3;
	const frequency = [44100, 48000, 32000][(data[2] >> 2) & 3];
	if (data[0] !== 255 || (data[1] & 230) !== 226 || version === 1 || !frequency) return undefined;
	const mono = (data[3] >> 6) === 3;
	const side = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
	const at = 4 + side + ((data[1] & 1) ? 0 : 2);
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const frames = ["Info", "Xing"].includes(tag(data, at, 4)) && (view.getUint32(at + 4) & 1)
		? view.getUint32(at + 8) : tag(data, 36, 4) === "VBRI" ? view.getUint32(50) : 0;
	const sampleRate = frequency / (version === 3 ? 1 : version === 2 ? 2 : 4);
	return frames > 0 && frames * 4 <= size - offset ? frames * (version === 3 ? 1152 : 576) / sampleRate : undefined;
}

/** Local metadata only. The fallback is capped to avoid loading large recordings into a renderer. */
export async function readAudioDurationSeconds(app: App, file: TFile): Promise<number | undefined> {
	const size = file.stat.size;
	const mtime = file.stat.mtime;
	if (size <= 0 || !Number.isSafeInteger(size)) return undefined;
	try {
		const desktop = await createDesktopFiles(app);
		if (desktop) {
			const handle = await desktop.openVaultFile(file.path);
			try {
				if (size !== await handle.size()) return undefined;
				const duration = await readLocalAudioDuration(handle)
					?? (/^(mp3|mpeg|mpga)$/i.test(file.extension) ? await readMpegDuration(handle) : undefined);
				if (duration !== undefined && duration > 0 && Number.isFinite(duration)) return duration;
			} finally { await handle.close(); }
		}
		if (size > 4 * 1024 * 1024 || size !== file.stat.size || mtime !== file.stat.mtime) return undefined;
		const data = await app.vault.readBinary(file);
		return data.byteLength === size ? await probeAudioDurationSeconds(data, getAudioMimeType(file), 1500) : undefined;
	} catch {
		return undefined;
	}
}
