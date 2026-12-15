import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import type { RequestOptions as HttpsOptions } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { App, TFile } from "obsidian";
import { LOCAL_UPLOAD_CHUNK_BYTES } from "../src/network/local-http";
import type { LocalDesktopFiles } from "../src/network/local-desktop-files";
import { MeetingSenseProvider } from "../src/providers/meetingsense-provider";
import { createTranscriptionProvider } from "../src/providers/provider-registry";
import { TranscriptionError, type TranscriptionProgress } from "../src/providers/transcription-provider";
import { MEETINGSENSE_MAX_BODY_BYTES, MEETINGSENSE_MODEL } from "../src/security/meetingsense-endpoint";

const origin = "https://asr.company.test:9443";
const config = { provider: "meetingsense" as const, baseUrl: origin + "/v1", model: MEETINGSENSE_MODEL, language: "zh" };
const mockToken = crypto.randomUUID();
const traceId = crypto.randomUUID();
const audio = (size = 256, extension = "wav", mtime = 123) => ({
	name: "private-agenda." + extension, path: "private-agenda." + extension,
	extension, stat: { size, mtime, ctime: mtime }
}) as TFile;
const app = {} as App;
const requireForTest = createRequire(import.meta.url);
const models = JSON.stringify({ data: [{ id: MEETINGSENSE_MODEL }] });
const transcript = JSON.stringify({
	model: MEETINGSENSE_MODEL, speaker_detection: "automatic", speaker_count: 1,
	text: "[00:00:00] 发言人 1　完成", duration: 2,
	segments: [{ id: 0, start: 0, end: 1, speaker: "S01", text: "完成" }]
});

type RequestOptions = HttpsOptions & { headers: Record<string, string> };
type Scenario = {
	status?: number; body?: string; id?: string;
	failure?: "certificate" | "connect" | "upload" | "wait" | "disconnect" | "early" | "oversized";
};

/** Only the socket is synthetic. Use the production HTTPS adapter, stream and parser. */
class MockRequest extends EventEmitter {
	destroyed = false;
	writableFinished = false;
	bytes = 0;
	largestChunk = 0;
	prefix = "";
	suffix = "";
	constructor(readonly options: RequestOptions, readonly scenario: Scenario) {
		super();
		queueMicrotask(() => {
			const socket = Object.assign(new EventEmitter(), { authorized: scenario.failure !== "certificate" });
			this.emit("socket", socket);
			if (scenario.failure === "connect") return;
			if (!socket.authorized) {
				this.emit("error", Object.assign(new Error("untrusted secret-payload"), { code: "CERT_HAS_EXPIRED" }));
				return;
			}
			socket.emit("secureConnect");
		});
	}
	write(chunk: Uint8Array, done?: () => void) {
		if (!this.bytes) this.prefix = new TextDecoder().decode(chunk);
		this.largestChunk = Math.max(this.largestChunk, chunk.length);
		this.bytes += chunk.length;
		this.suffix = new TextDecoder().decode(chunk.subarray(-128));
		if (this.scenario.failure === "early") { this.respond(); return false; }
		if (this.scenario.failure === "upload" && this.bytes > this.prefix.length) return false;
		if (done) queueMicrotask(done);
		return true;
	}
	end(chunk?: Uint8Array) {
		if (chunk) this.write(chunk);
		this.writableFinished = true;
		this.emit("finish");
		queueMicrotask(() => {
			if (this.destroyed || this.scenario.failure === "wait") return;
			if (this.scenario.failure === "disconnect") this.emit("error", new Error("secret-payload"));
			else this.respond();
		});
	}
	respond() {
		const res = Object.assign(new EventEmitter(), {
			statusCode: this.scenario.status ?? 200,
			headers: { "x-request-id": this.scenario.id ?? traceId, location: "https://wrong.test" },
			resume() {}, destroy() {}
		});
		this.emit("response", res);
		const body = this.scenario.body ?? (this.options.method === "GET" ? models : transcript);
		res.emit("data", this.scenario.failure === "oversized" ? Buffer.alloc(16 * 1024 ** 2 + 1) : Buffer.from(body));
		res.emit("end");
	}
	destroy() { this.destroyed = true; this.emit("close"); return this; }
}

function installMock(get: Scenario = {}, post: Scenario = {}, route?: (options: RequestOptions) => Scenario) {
	const requests: MockRequest[] = [];
	Object.assign(globalThis, { window: {
		process: { env: { ECHO_NOTES_MEETINGSENSE_ORIGINS: origin } },
		require: (module: string) => module === "https" ? {
			request(options: RequestOptions) {
				const request = new MockRequest(options, route?.(options) ?? (options.method === "GET" ? get : post));
				requests.push(request);
				return request;
			}
		} : requireForTest(module),
		setTimeout: (callback: () => void, delay: number) => setTimeout(callback,
			["connect", "upload", "wait"].some((phase) => phase === get.failure || phase === post.failure) ? 25 : delay),
		clearTimeout
	} });
	return requests;
}

function synthetic(size = 256, header?: Uint8Array) {
	const state = { size, revision: 0, closed: false, readBytes: 0 };
	const files: LocalDesktopFiles = {
		vaultRoot: () => "/isolated",
		async openVaultFile() {
			return {
				path: "/isolated/private-agenda.wav", async size() { return state.size; },
				async mtimeMs() { return 123; }, async identity() { return String(state.revision); },
				async readRange(at, length) {
					state.readBytes += length;
					assert.ok(length <= LOCAL_UPLOAD_CHUNK_BYTES);
					const slice = new Uint8Array(length);
					if (header) slice.set(header.subarray(at, at + length));
					return slice;
				},
				async close() { state.closed = true; }
			};
		}
	};
	return { state, files };
}

function expected(code: string, pattern?: RegExp) {
	return (error: unknown) => {
		assert.ok(error instanceof TranscriptionError);
		assert.equal(error.code, code, error.message);
		assert.ok(!JSON.stringify([error.message, error.traceId]).includes(mockToken));
		assert.doesNotMatch(error.message, /private-agenda|secret-payload|asr\.company\.test/);
		if (pattern) assert.match(error.message, pattern);
		return true;
	};
}

test("the registry has a dedicated MeetingSense branch, never falls through to a cloud provider", () => {
	assert.ok(createTranscriptionProvider(app, config, mockToken) instanceof MeetingSenseProvider);
	assert.throws(() => createTranscriptionProvider(app, { ...config, provider: "unknown" as never }, mockToken));
});

test("T03: unsafe or unapproved URLs, invalid local settings, stale tasks and missing credentials do not connect", async () => {
	const requests = installMock();
	const { files } = synthetic();
	for (const baseUrl of ["http://asr.company.test:9443", "https://user:pass@asr.company.test:9443",
		"https://asr.company.test.evil:9443", "https://asr.company.test", origin + "/other", origin + "/v1?token=1", origin + "#other"]) {
		const provider = new MeetingSenseProvider(app, { ...config, baseUrl }, mockToken, { files });
		await assert.rejects(provider.transcribe({ audioFile: audio() }), expected("api_error"));
	}
	for (const key of ["", "  ", "invalid\r\nx-header: 1"]) {
		await assert.rejects(new MeetingSenseProvider(app, config, key, { files }).transcribe({ audioFile: audio() }), expected("missing_api_key"));
	}
	const provider = new MeetingSenseProvider(app, config, mockToken, { files });
	await assert.rejects(provider.transcribe({ audioFile: audio(), language: "unsupported" }), expected("invalid_model"));
	await assert.rejects(provider.transcribe({ audioFile: audio(256, "md") }), expected("unsupported_format"));
	await assert.rejects(provider.transcribe({ audioFile: audio(), resumeRemoteTask: {} as never }), expected("api_error"));
	await assert.rejects(provider.transcribe({ audioFile: audio(), resumeLocalTask: {} as never }), expected("api_error"));
	assert.equal(requests.length, 0);
});

test("T03/T05: failed TLS, redirects and missing model stop before audio transmission", async () => {
	for (const [state, code] of [
		[{ failure: "certificate" }, "network_error"], [{ status: 307 }, "api_error"],
		[{ body: '{"data":[{"id":"different"}]}' }, "invalid_model"], [{ body: "not json" }, "invalid_response"],
		[{ status: 403 }, "authentication_failed"], [{ status: 503 }, "api_error"]
	] as const) {
		const requests = installMock(state);
		const { files, state: file } = synthetic();
		const provider = new MeetingSenseProvider(app, config, mockToken, { files });
		await assert.rejects(provider.transcribe({ audioFile: audio() }), expected(code));
		assert.equal(requests.length, 1);
		assert.equal(requests[0].options.method, "GET");
		assert.equal(requests[0].options.rejectUnauthorized, true);
		assert.equal(requests[0].bytes, 0);
		assert.equal(file.closed, true);
	}
});

test("T05/T06: 26 MiB M4A and WAV use a single bounded upload with safe multipart fields", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "echo-ms-stream-"));
	const desktop = { vault: { adapter: { getBasePath: () => root, getFullPath: (p: string) => path.join(root, p) },
		readBinary() { throw new Error("unbounded read"); } } } as unknown as App;
	try {
		for (const [extension, language, mediaType] of [["m4a", "auto", "audio/mp4"], ["wav", "zh", "audio/wav"]]) {
			const requests = installMock();
			const size = 26 * 1024 * 1024 + 17;
			const file = path.join(root, audio(size, extension).name);
			const handle = await open(file, "w");
			try { await handle.truncate(size); } finally { await handle.close(); }
			const progress: TranscriptionProgress[] = [];
			const result = await createTranscriptionProvider(desktop, { ...config, language }, mockToken)
				.transcribe({ audioFile: audio(size, extension, (await stat(file)).mtimeMs),
					onProgress(p) { progress.push(p); }, configurationFingerprint: "synthetic" });
			assert.equal(result.provider, "meetingsense");
			assert.equal(result.traceId, traceId);
			assert.equal(result.configurationFingerprint, "synthetic");
			assert.equal(result.raw, undefined);
			assert.equal(result.utterances?.[0].speakerId, "S01");
			assert.deepEqual(requests.map((r) => [r.options.method, r.options.path]), [
				["GET", "/v1/models"], ["POST", "/v1/audio/transcriptions"]
			]);
			for (const { options } of requests) {
				assert.equal(options.hostname, "asr.company.test");
				assert.equal(Number(options.port), 9443);
				assert.equal(options.rejectUnauthorized, true);
				assert.equal(options.headers.Authorization, "Bearer " + mockToken);
			}
			const post = requests[1];
			const boundary = String(post.options.headers["Content-Type"]).split("boundary=")[1];
			assert.ok(boundary);
			assert.equal(post.bytes, Number(post.options.headers["Content-Length"]));
			assert.equal(post.bytes, Buffer.byteLength(post.prefix) + size + Buffer.byteLength(post.suffix));
			assert.equal(post.suffix, "\r\n--" + boundary + "--\r\n");
			assert.ok(post.largestChunk <= LOCAL_UPLOAD_CHUNK_BYTES);
			assert.ok(post.prefix.includes('name="model"\r\n\r\n' + MEETINGSENSE_MODEL + "\r\n"));
			assert.ok(post.prefix.includes('name="language"\r\n\r\n' + language + "\r\n"));
			assert.ok(post.prefix.includes('name="response_format"\r\n\r\njson\r\n'));
			assert.ok(post.prefix.includes('name="file"; filename="audio.' + extension + '"\r\nContent-Type: ' + mediaType + "\r\n"));
			assert.doesNotMatch(post.prefix, /private-agenda|speaker|context|hotword/);
			assert.ok(progress.some((p) => p.type === "local-asr-progress" && p.phase === "uploading" && p.uploadedBytes === size));
			const final = progress.at(-1);
			assert.ok(final?.type === "local-asr-progress" && final.phase === "waiting");
		}
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("T06: the byte ceiling counts the multipart envelope and known excessive duration never uploads", async () => {
	const probe = installMock();
	await new MeetingSenseProvider(app, config, mockToken, synthetic()).transcribe({ audioFile: audio() });
	const max = MEETINGSENSE_MAX_BODY_BYTES - (probe[1].bytes - 256);
	const exact = installMock({}, { failure: "certificate" });
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic(max))
		.transcribe({ audioFile: audio(max) }), expected("network_error"));
	assert.equal(exact.length, 2);
	assert.equal(Number(exact[1].options.headers["Content-Length"]), MEETINGSENSE_MAX_BODY_BYTES);
	assert.equal(exact[1].bytes, 0);
	const blocked = installMock();
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic(max + 1))
		.transcribe({ audioFile: audio(max + 1) }), expected("file_too_large"));
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt32LE(16000, 24);
	header.writeUInt16LE(2, 32);
	header.write("data", 36);
	const bytes = 7201 * 32000;
	header.writeUInt32LE(bytes, 40);
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic(bytes + 44, header))
		.transcribe({ audioFile: audio(bytes + 44) }), expected("file_too_large"));
	const shortBytes = 3200;
	header.writeUInt32LE(shortBytes, 40);
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic(shortBytes + 44, header))
		.transcribe({ audioFile: audio(shortBytes + 44) }), expected("audio_decode_error"));
	assert.equal(blocked.length, 0);
	const onLimit = installMock({}, { failure: "certificate" });
	const twoHours = 7200 * 32000;
	header.writeUInt32LE(twoHours, 40);
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic(twoHours + 44, header))
		.transcribe({ audioFile: audio(twoHours + 44) }), expected("network_error"));
	assert.equal(onLimit.length, 2);
});

test("T09: bounded responses and classified errors use no server body, sensitive IDs, fallback or replay", async () => {
	for (const [status, code] of [[400, "invalid_model"], [401, "authentication_failed"], [403, "authentication_failed"],
		[413, "file_too_large"], [415, "unsupported_format"], [422, "audio_decode_error"], [429, "rate_limited"], [307, "api_error"], [500, "result_unknown"]] as const) {
		const requests = installMock({}, { status, body: "secret-payload", id: mockToken });
		const provider = new MeetingSenseProvider(app, config, mockToken, synthetic());
		await assert.rejects(provider.transcribe({ audioFile: audio() }), expected(code));
		assert.equal(requests.length, 2);
	}
	for (const post of [{ failure: "oversized" }, { body: "secret-payload" }, { body: "{}" }] as const) {
		const requests = installMock({}, post);
		const provider = new MeetingSenseProvider(app, config, mockToken, synthetic());
		await assert.rejects(provider.transcribe({ audioFile: audio() }), expected("invalid_response"));
		assert.equal(requests.length, 2);
	}
});

test("T10: a source mutation during streaming or a stale preflight never returns a transcript", async () => {
	const { state, files } = synthetic(LOCAL_UPLOAD_CHUNK_BYTES + 20);
	const requests = installMock();
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, { files }).transcribe({
		audioFile: audio(state.size),
		onProgress(progress) {
			if (progress.type === "local-asr-progress" && progress.uploadedBytes) state.revision++;
		}
	}), expected("result_unknown", /录音.*未知/));
	assert.equal(requests.length, 2);
	assert.ok(requests[1].bytes < Number(requests[1].options.headers["Content-Length"]));
	assert.ok(state.closed);
	const beforePost = installMock();
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, synthetic()).transcribe({
		audioFile: audio(),
		assertMeetingSenseCurrent() {
			if (beforePost[0]?.writableFinished) throw new TranscriptionError("source_changed", "stale");
		}
	}), expected("source_changed"));
	assert.equal(beforePost.length, 1);
});

test("T11: connection, upload and inference have independent deadlines and uncertain responses never replay", { timeout: 3000 }, async () => {
	for (const failure of ["connect", "upload", "wait", "disconnect", "early"] as const) {
		const requests = installMock({}, { failure });
		const { files, state } = synthetic();
		await assert.rejects(new MeetingSenseProvider(app, config, mockToken, { files })
			.transcribe({ audioFile: audio() }), expected(failure === "connect" ? "network_error" : "result_unknown"));
		assert.equal(requests.length, 2);
		assert.ok(requests[1].destroyed);
		assert.ok(state.closed);
	}
});

test("T11: abort before a request and after submission retain distinct outcomes", { timeout: 3000 }, async () => {
	const requests = installMock({}, { failure: "wait" });
	const provider = new MeetingSenseProvider(app, config, mockToken, synthetic());
	await assert.rejects(provider.transcribe({ audioFile: audio(), signal: AbortSignal.abort() }), expected("cancelled"));
	assert.equal(requests.length, 0);
	const controller = new AbortController();
	await assert.rejects(provider.transcribe({
		audioFile: audio(), signal: controller.signal,
		onProgress(p) {
			if (p.type === "local-asr-progress" && p.phase === "waiting") controller.abort();
		}
	}), expected("result_unknown"));
	assert.equal(requests.length, 2);
	assert.ok(requests[1].destroyed);
	requests[1].respond();
	assert.equal(requests.length, 2);
});

test("a revoked grant or stale configuration during the last async check blocks the POST", async () => {
	for (const revokePolicy of [true, false]) {
		const requests = installMock();
		const { state, files } = synthetic();
		let valid = true;
		const provider = new MeetingSenseProvider(app, config, mockToken, { files });
		await assert.rejects(provider.transcribe({
			audioFile: audio(),
			assertMeetingSenseCurrent() {
				if (!valid) throw new TranscriptionError("source_changed", "stale");
			},
			async beforeMeetingSenseUpload() {
				assert.equal(requests.length, 1);
				assert.equal(requests[0].options.method, "GET");
				if (revokePolicy) Object.assign(window, { process: { env: {} } });
				else valid = false;
			}
		}), expected(revokePolicy ? "api_error" : "source_changed"));
		assert.equal(requests.length, 1);
		assert.ok(state.closed);
	}
});

test("synthetic concurrent users keep their own credentials, never exposing a reflected key or path in diagnostics", async () => {
	const requests = installMock({}, { id: "secret-payload", body: JSON.stringify({ ...JSON.parse(transcript), elapsed_seconds: 0.371 }) });
	const tokens = [mockToken, crypto.randomUUID()];
	const events: unknown[] = [];
	const results = await Promise.all(tokens.map((token) => new MeetingSenseProvider(app, config, token, synthetic()).transcribe({
		audioFile: audio(),
		diagnostics: { event(category, name, data) { events.push({ category, name, data }); } }
	})));
	assert.equal(requests.length, 4);
	for (const token of tokens) {
		const authorized = requests.filter((r) => r.options.headers.Authorization === "Bearer " + token);
		assert.deepEqual(authorized.map((r) => r.options.method), ["GET", "POST"]);
		assert.ok(!JSON.stringify(events).includes(token));
	}
	assert.match(JSON.stringify(events), /"serviceElapsedMs":371/);
	assert.match(JSON.stringify(events), /"responseWaitMs":\d+/);
	assert.doesNotMatch(JSON.stringify(events), /private-agenda|secret-payload|company\.test|完成/);
	assert.ok(results.every((result) => result.traceId === undefined));
});

test("T16: distinct synthetic accounts receive their own audio results even when replies arrive in reverse order", async () => {
	const users = [
		{ key: crypto.randomUUID(), size: 23569, language: "zh", line: "仅甲的结果", trace: crypto.randomUUID() },
		{ key: crypto.randomUUID(), size: 27301, language: "auto", line: "仅乙的结果", trace: crypto.randomUUID() }
	];
	let revoked = false;
	const requests = installMock({}, {}, options => {
		const user = users.find(candidate => options.headers.Authorization === "Bearer " + candidate.key);
		if (!user || revoked && user === users[0]) return { status: 403 };
		if (options.method === "GET") return {};
		return {
			// Finish B first even though A submitted first. Release A explicitly after checking B.
			failure: user === users[0] ? "wait" : undefined, id: user.trace,
			body: JSON.stringify({ segments: [{ start: 0, end: 1, speaker: "S01", text: user.line }] })
		};
	});
	const run = (user: typeof users[number]) =>
		new MeetingSenseProvider(app, config, user.key, synthetic(user.size)).transcribe({
			audioFile: audio(user.size), language: user.language
		});
	const pending = run(users[0]);
	const other = await run(users[1]);
	assert.equal(other.text, users[1].line);
	assert.equal(other.traceId, users[1].trace);
	const posts = requests.filter(r => r.options.method === "POST");
	assert.equal(posts.length, 2);
	for (const user of users) {
		const post = posts.find(r => r.options.headers.Authorization === "Bearer " + user.key);
		assert.ok(post?.writableFinished);
		assert.ok(post.prefix.includes('name="language"\r\n\r\n' + user.language + "\r\n"));
		const ending = "\r\n--" + post.options.headers["Content-Type"].split("boundary=")[1] + "--\r\n";
		assert.equal(post.bytes - Buffer.byteLength(post.prefix + ending), user.size);
	}
	posts.find(r => r.scenario.failure === "wait")!.respond();
	const first = await pending;
	assert.equal(first.text, users[0].line);
	assert.equal(first.traceId, users[0].trace);
	revoked = true;
	await Promise.all([assert.rejects(run(users[0]), expected("authentication_failed")), run(users[1]).then(result => {
		assert.equal(result.text, users[1].line);
	})]);
	assert.equal(requests.length, 7);
	assert.deepEqual(requests.slice(4).filter(r => r.options.method === "POST").map(r => r.options.headers.Authorization === "Bearer " + users[1].key), [true]);
});

test("post-response source changes and native file errors never expose paths or stale content", async () => {
	installMock();
	const { files, state } = synthetic();
	const provider = new MeetingSenseProvider(app, config, mockToken, { files });
	await assert.rejects(provider.transcribe({
		audioFile: audio(),
		onProgress(p) { if (p.type === "local-asr-progress" && p.phase === "waiting") state.revision++; }
	}), expected("source_changed"));
	const requests = installMock();
	const broken = { ...files, async openVaultFile() { throw new Error("/private-agenda/secret-payload"); } };
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, { files: broken }).transcribe({ audioFile: audio() }),
		expected("unsupported_audio"));
	assert.equal(requests.length, 0);
});

test("mobile without desktop modules cannot open the managed HTTPS service", async () => {
	Object.assign(globalThis, { window: { process: { env: { ECHO_NOTES_MEETINGSENSE_ORIGINS: origin } } } });
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken).transcribe({ audioFile: audio() }),
		expected("unsupported_audio", /桌面/));
});

test("revoke an endpoint after streaming starts and preserve the unknown server outcome", async () => {
	const requests = installMock();
	const { files, state } = synthetic(LOCAL_UPLOAD_CHUNK_BYTES + 128);
	await assert.rejects(new MeetingSenseProvider(app, config, mockToken, { files }).transcribe({
		audioFile: audio(state.size),
		onProgress(progress) {
			if (progress.type === "local-asr-progress" && progress.uploadedBytes) Object.assign(window, { process: { env: {} } });
		}
	}), expected("result_unknown", /未知/));
	assert.equal(requests.length, 2);
	assert.ok(requests[1].bytes < Number(requests[1].options.headers["Content-Length"]));
	assert.ok(requests[1].destroyed && state.closed);
});
