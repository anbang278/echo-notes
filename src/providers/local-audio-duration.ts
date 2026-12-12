import type { LocalVaultFileHandle } from "../network/local-desktop-files";

/** Inspect container headers only. No Web Audio decode or head/tail concatenation. */
export async function readLocalAudioDuration(handle: LocalVaultFileHandle): Promise<number | undefined> {
	const size = await handle.size();
	const read = async (at: number, length: number) => {
		const data = await handle.readRange(at, Math.min(length, size - at));
		return new DataView(data.buffer, data.byteOffset, data.byteLength);
	};
	const tag = (data: DataView, at: number) => String.fromCharCode(...[0, 1, 2, 3].map((n) => data.getUint8(at + n)));
	const initial = await read(0, 12);
	if (initial.byteLength < 12) return;
	if (tag(initial, 0) === "RIFF" && tag(initial, 8) === "WAVE") {
		let rate = 0, frameSize = 0;
		for (let p = 12, count = 0; p + 8 <= size && count < 64; count++) {
			const chunk = await read(p, 24);
			const length = chunk.getUint32(4, true);
			if (length + p + 8 > size) return;
			if (tag(chunk, 0) === "fmt " && length >= 16 && [1, 3].includes(chunk.getUint16(8, true))) {
				rate = chunk.getUint32(12, true);
				frameSize = chunk.getUint16(20, true);
			}
			if (tag(chunk, 0) === "data" && rate && frameSize && length) return length / (rate * frameSize);
			p += 8 + length + (length % 2);
		}
	}
	if (tag(initial, 4) !== "ftyp") return;
	let end = size, inMovie = false;
	for (let p = 0, count = 0; p + 8 <= end && count < 64; count++) {
		const atom = await read(p, 48);
		const type = tag(atom, 4);
		const header = atom.getUint32(0) === 1 ? 16 : 8;
		if (atom.byteLength < header) return;
		const length = header === 16 ? Number(atom.getBigUint64(8)) : atom.getUint32(0);
		if (length < header || length > end - p) return;
		if (type === "moov" && !inMovie) {
			inMovie = true;
			end = p + length;
			p += header;
			continue;
		}
		if (type === "mvhd" && inMovie && length >= header + 20) {
			const version = atom.getUint8(header);
			if (version > 1 || (version === 1 && length < header + 32)) return;
			const timescale = atom.getUint32(header + (version ? 20 : 12));
			const duration = version ? Number(atom.getBigUint64(header + 24)) : atom.getUint32(header + 16);
			if (duration === 0xffffffff || !Number.isSafeInteger(duration)) return;
			return timescale && duration ? duration / timescale : undefined;
		}
		p += length;
	}
}
