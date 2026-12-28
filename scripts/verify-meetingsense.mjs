import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import os from "node:os";
import path from "node:path";

// Only ever invoked in verify-settings-ui's isolated Vault. Neither credential nor recording is real.
const origin = "https://asr.echo-notes.test";
const identity = "isolated-test-meetingsense";
const model = "sensevoice-meeting";
const localProvider = "local-openai-compatible";
const localModel = "mlx-community/Qwen3-ASR-0.6B-8bit";
const localIdentity = "isolated-loopback-only";
const seconds = 3600;
const bytes = seconds * 8000 * 2 + 44;

async function testGateway() {
	const dir = await mkdtemp(path.join(os.tmpdir(), "echo-test-tls-"));
	let tls;
	try {
		await writeFile(path.join(dir, "tls.cnf"), [
			"[req]", "distinguished_name=dn", "prompt=no", "x509_extensions=ext", "[dn]",
			"CN=asr.echo-notes.test", "[ext]", "subjectAltName=DNS:asr.echo-notes.test",
			"basicConstraints=critical,CA:TRUE", "extendedKeyUsage=serverAuth"
		].join("\n"));
		execFileSync("openssl", ["req", "-config", "tls.cnf", "-x509", "-newkey", "rsa:2048", "-nodes",
			"-days", "1", "-keyout", "test.key", "-out", "test.crt"], { cwd: dir, stdio: "ignore" });
		tls = { key: await readFile(path.join(dir, "test.key")), cert: await readFile(path.join(dir, "test.crt"), "utf8") };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	const requests = [];
	const server = createServer(tls, (req, res) => {
		const entry = { method: req.method, path: req.url, authorized: req.headers.authorization === "Bearer " + identity };
		requests.push(entry);
		res.setHeader("Content-Type", "application/json");
		res.setHeader("X-Request-ID", "00000000-1000-4000-8000-111111111111");
		if (!entry.authorized) { res.writeHead(401).end(); return; }
		if (req.method === "GET" && req.url === "/v1/models") {
			res.end(JSON.stringify({ data: [{ id: model }] }));
			return;
		}
		if (req.method !== "POST" || req.url !== "/v1/audio/transcriptions") { res.writeHead(400).end(); return; }
		let size = 0, prefix = Buffer.alloc(0), suffix = Buffer.alloc(0);
		req.on("data", data => {
			size += data.length;
			if (prefix.length < 1024) prefix = Buffer.concat([prefix, data]).subarray(0, 1024);
			suffix = Buffer.concat([suffix, data]).subarray(-128);
		});
		req.on("end", () => {
			const boundary = req.headers["content-type"]?.split("boundary=")[1];
			const headerBytes = prefix.indexOf("RIFF");
			const header = prefix.subarray(0, headerBytes).toString();
			const ending = "\r\n--" + boundary + "--\r\n";
			entry.validForm = headerBytes > 0 && !!boundary && size === Number(req.headers["content-length"]) &&
				header.includes('name="language"\r\n\r\nauto\r\n') && header.includes('name="model"\r\n\r\n' + model + "\r\n") &&
				header.includes('name="response_format"\r\n\r\njson\r\n') && header.includes('name="file"; filename="audio.wav"') &&
				header.includes("Content-Type: audio/wav") && (header.match(/Content-Disposition/g) ?? []).length === 4 &&
				!header.includes("sensitive") && !header.includes("speaker") && suffix.toString().endsWith(ending) &&
				size - headerBytes - Buffer.byteLength(ending) === bytes;
			entry.received = size;
			const segments = Array.from({ length: 6 }, (_, i) => ({
				speaker: "S0" + (i + 1), start: i, end: i + 1.5, text: "隔离测试发言" + (i + 1) + "。"
			}));
			segments.push({ speaker: "S06", start: 3598, end: 3600, text: "最后决定暂缓。" });
			res.end(JSON.stringify({ model, duration: seconds, segments, speaker_count: 6, speaker_detection: "automatic" }));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		cert: tls.cert, port: server.address().port, requests,
		close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
	};
}

export async function verifyMeetingSense(page, {
	pluginId, getActivePanel, getActiveSetting, selectSettingOption, setViewportMode, viewports, themes, outputDir
}) {
	const gateway = await testGateway();
	try {
		await page.evaluate(async ({ pluginId, port, cert }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			const previous = structuredClone(plugin.settings);
			const previousLocalKey = plugin.getApiKey("local-openai-compatible");
			const tab = plugin.settingTab;
			const stage = tab.activeSettingsStage, section = tab.activeTranscriptionSettingsSection;
			const https = window.require("https");
			const request = https.request;
			const state = window.echoTestMeetingSense = {
				plugin, attempts: 0,
				restore: async () => {
					https.request = request;
					await plugin.saveApiKey("meetingsense", "", plugin.settings.offlineTranscription.baseUrl);
					await plugin.saveApiKey("local-openai-compatible", previousLocalKey);
					Object.assign(plugin.settings, previous);
					await plugin.saveSettings();
					tab.activeSettingsStage = stage;
					tab.activeTranscriptionSettingsSection = section;
				}
			};
			// The gateway's test CA is scoped to this socket. Still require certificate and hostname validation.
			https.request = options => {
				++state.attempts;
				if (options.hostname !== "asr.echo-notes.test" || options.rejectUnauthorized !== true || options.agent !== false) {
					throw new Error("Unexpected destination or TLS policy");
				}
				return request.call(https, { ...options, port, hostname: "127.0.0.1", servername: options.hostname, ca: cert });
			};
			Object.assign(plugin.settings, {
				offlineTranscription: { provider: "lm-studio", baseUrl: "http://localhost:1234/v1", model: "lm/test", language: "zh" },
				offlineTranscriptionByProvider: {}, transcriptionMode: "offline", confirmBeforeTranscription: false,
				autoTranscribeOnAudioCreated: false, autoTranscribeOnAudioLink: false, copyLanguage: "zh"
			});
			await plugin.saveSettings();
			tab.showDestination("transcription-service");
		}, { pluginId, port: gateway.port, cert: gateway.cert });
		const setting = name => getActiveSetting(page, name);
		const select = async name => (await setting(name)).locator('select:not([aria-hidden="true"])');
		const provider = await select("服务商");
		const services = await provider.locator("option").evaluateAll(options => options.map(o => o.value));
		assert.deepEqual(services, ["aliyun-bailian", "siliconflow", "mosi", "google-transcribe", "ollama", "lm-studio", localProvider]);
		await provider.focus();
		await selectSettingOption(page, "服务商", localProvider);
		await page.waitForFunction(() => document.activeElement?.closest('[data-echo-notes-guide-target="transcription-provider"]'));
		const modelSelect = await select("转写模型");
		assert.equal(await modelSelect.inputValue(), localModel);
		assert.equal(await modelSelect.locator(`option[value="${model}"]`).textContent(), "SenseVoice");
		assert.equal(await getActivePanel(page).locator('[data-capability-tab="local-asr"]').count(), 1);
		const localKey = (await setting("API Key（可选）")).locator('input[type="password"]');
		await localKey.fill(localIdentity);
		await modelSelect.focus();
		await selectSettingOption(page, "转写模型", model);
		await page.waitForFunction(() => document.activeElement?.matches("select[data-local-transcription-model]"));
		const checkSelection = async () => {
			assert.equal(await provider.inputValue(), localProvider);
			assert.equal(await modelSelect.inputValue(), model);
			assert.equal(await provider.locator('option[value="meetingsense"]').count(), 0);
			assert.match(await (await setting("服务商")).textContent(), /确认后.*上传.*公司 Windows/);
			assert.equal(await getActivePanel(page).getByText("本地模型能力", { exact: true }).count(), 0);
			assert.equal(await getActivePanel(page).locator('[data-capability-tab="local-asr"]').count(), 0);
			assert.equal(await page.evaluate(() => window.echoTestMeetingSense.plugin.settings.offlineTranscription.provider), "meetingsense");
		};
		await checkSelection();
		const key = (await setting("API Key")).locator('input[type="password"]');
		assert(await key.isDisabled(), "未配置获准地址时不能使用个人密钥");
		assert.equal(await key.inputValue(), "", "不能复用本机密钥");
		await getActivePanel(page).locator('.echo-notes-settings-section-panel[id$="-transcription-service"]').screenshot({
			path: path.join(outputDir, "meetingsense-local-model.png")
		});
		const base = (await setting("Base URL")).locator("input");
		if (!await base.isVisible()) await base.locator("xpath=ancestor::details[1]/summary").click();
		const language = await select("默认转写语言");
		assert.deepEqual(await language.locator("option").evaluateAll(items => items.map(item => item.value)), ["zh", "auto"]);
		assert.equal(await language.inputValue(), "zh");
		await language.selectOption("auto");
		await base.fill("https://asr.echo-notes.test.invalid/v1");
		await base.press("Tab");
		await page.waitForFunction(() => document.querySelector('.echo-notes-settings-panel:not([hidden]) input[aria-invalid="true"]'));
		assert(await key.isDisabled(), "不能为伪装域名填写密钥");
		const setUrl = async url => {
			await base.fill(url);
			await base.press("Tab");
			await page.waitForFunction(url => window.echoTestMeetingSense.plugin.settings.offlineTranscription.baseUrl === url + "/v1", url);
			await page.waitForFunction(() => !document.querySelector('[data-echo-notes-guide-target="transcription-api-key"] input')?.disabled);
			assert.equal(await key.inputValue(), "");
		};
		const setKey = async value => {
			await key.fill(value);
			await key.press("Tab");
			await page.waitForFunction(value => window.echoTestMeetingSense.plugin.getApiKey("meetingsense") === value, value);
		};
		await setUrl(origin);
		await setKey("isolated-first-identity");
		await setUrl("https://second.echo-notes.test");
		await setUrl(origin);
		// Switch immediately with an outstanding key write, then reload from the isolated vault.
		await key.fill(identity);
		await selectSettingOption(page, "转写模型", localModel);
		assert.equal(await modelSelect.inputValue(), localModel);
		assert.equal(await localKey.inputValue(), localIdentity);
		assert.equal(await (await setting("Base URL")).locator("input").inputValue(), "http://127.0.0.1:18080/v1");
		await selectSettingOption(page, "转写模型", model);
		await checkSelection();
		assert.equal(await key.inputValue(), identity);
		await selectSettingOption(page, "服务商", "lm-studio");
		await page.evaluate(async () => {
			const p = window.echoTestMeetingSense.plugin;
			await p.loadSettings();
			p.settingTab.showDestination("transcription-service");
		});
		await selectSettingOption(page, "服务商", localProvider);
		await checkSelection();
		assert.equal(await key.inputValue(), identity);
		assert.equal(await base.inputValue(), origin + "/v1");
		assert.equal(await language.inputValue(), "auto");
		// A failed selection change must restore both the visible picker and the upload destination.
		await page.evaluate(() => {
			const p = window.echoTestMeetingSense.plugin;
			const save = p.saveSettings;
			p.saveSettings = async function() {
				p.saveSettings = save;
				throw new Error("isolated model switch failure");
			};
		});
		await selectSettingOption(page, "转写模型", "__custom__");
		await checkSelection();
		assert.equal(await key.inputValue(), identity);
		const failedSwitch = page.locator(".notice").filter({ hasText: "isolated model switch failure" });
		await failedSwitch.waitFor({ state: "visible" });
		await selectSettingOption(page, "转写模型", "__custom__");
		assert.equal(await localKey.inputValue(), localIdentity);
		const customModel = (await setting("自定义转写模型")).locator("input");
		await customModel.fill(model);
		await selectSettingOption(page, "转写模型", model);
		await selectSettingOption(page, "转写模型", "__custom__");
		assert.equal(await customModel.inputValue(), model);
		assert.equal(await page.evaluate(() => window.echoTestMeetingSense.plugin.settings.offlineTranscription.provider), localProvider);
		await selectSettingOption(page, "转写模型", model);
		await page.evaluate(async () => {
			const p = window.echoTestMeetingSense.plugin;
			await p.loadSettings();
			p.settingTab.showDestination("transcription-service");
		});
		await checkSelection();
		assert.equal(await key.inputValue(), identity);
		if (!await base.isVisible()) await base.locator("xpath=ancestor::details[1]/summary").click();
		await failedSwitch.waitFor({ state: "hidden", timeout: 10000 });
		const layouts = [];
		for (const viewport of viewports) {
			for (const theme of themes) {
				await setViewportMode(page, viewport, theme);
				await base.scrollIntoViewIfNeeded();
				const overflow = await getActivePanel(page).evaluate(panel => panel.scrollWidth - panel.clientWidth);
				assert(overflow <= 1, "MeetingSense 设置横向溢出 " + viewport.width + "px " + theme + " " + overflow);
				assert(await key.isEnabled() && await base.isEnabled() && await language.isVisible());
				layouts.push({ width: viewport.width, theme, overflow });
				await page.screenshot({ path: path.join(outputDir, "meetingsense-" + viewport.width + "-" + theme + ".png") });
			}
		}
		await setViewportMode(page, viewports[0], "light");
		await (await setting("转写配置自检")).getByRole("button", { name: "检查转写配置", exact: true }).click();
		const modal = page.locator(".echo-notes-provider-diagnostics-modal");
		await modal.waitFor({ state: "visible" });
		assert((await modal.textContent()).includes("未发现阻塞性问题"));
		await page.keyboard.press("Escape");
		await modal.waitFor({ state: "hidden" });
		assert.equal(await page.evaluate(() => window.echoTestMeetingSense.attempts), 0, "自检不得联网");

		await page.evaluate(async ({ bytes, identity }) => {
			const state = window.echoTestMeetingSense;
			const p = state.plugin;
			window.app.setting.close();
			if (JSON.stringify(await p.loadData()).includes(identity)) throw new Error("个人凭据进入配置");
			const vault = window.app.vault;
			const audioData = new ArrayBuffer(bytes);
			const header = new DataView(audioData);
			const ascii = (offset, text) => [...text].forEach((char, i) => header.setUint8(offset + i, char.charCodeAt(0)));
			ascii(0, "RIFF"); ascii(8, "WAVEfmt "); ascii(36, "data");
			for (const [offset, value] of [[4, bytes - 8], [16, 16], [24, 8000], [28, 16000], [40, bytes - 44]]) header.setUint32(offset, value, true);
			for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) header.setUint16(offset, value, true);
			const audio = await vault.createBinary("sensitive-meeting.wav", audioData);
			const content = "![[sensitive-meeting.wav]]\n";
			const note = await vault.create("sensitive-source.md", content);
			const secret = await vault.create("sensitive-private.md", "---\necho_notes_private: true\n---\n" + content);
			state.note = note;
			state.task = () => p.taskCenter.getTasks().find(item => item.provider === "meetingsense" && item.kind === "transcription");
			const anchor = p.transcriptLinkService.captureAnchor(note, audio, audio.name, content);
			const options = {
				forceTranscription: true, audioLinkPath: audio.name,
				onTranscriptFileReady: (file, final) => p.insertTranscriptLink(anchor, file, final)
			};
			await p.processAudioToTranscript(audio, secret, options);
			await p.processAudioToTranscript(audio, note, { ...options, allowUploadConfirmation: false });
			if (state.attempts || document.querySelector(".echo-notes-upload-confirm-modal")) throw new Error("私密或自动化任务触发了请求");
			const service = p.transcriptService;
			const prepare = service.prepareMeetingSenseSave;
			service.prepareMeetingSenseSave = async function(...args) {
				service.prepareMeetingSenseSave = prepare;
				const save = await prepare.apply(this, args);
				let first = true;
				return async () => {
					if (first) { first = false; throw new Error("simulated transient disk error"); }
					return save();
				};
			};
			state.start = () => p.processAudioToTranscript(audio, note, options);
			state.originalContent = content;
			state.promise = state.start();
		}, { bytes, identity });
		const confirm = page.locator(".echo-notes-upload-confirm-modal");
		await confirm.waitFor({ state: "visible", timeout: 10000 });
		assert.equal(await confirm.count(), 1);
		assert.equal(gateway.requests.length, 0);
		assert.equal(await page.evaluate(() => window.echoTestMeetingSense.attempts), 0);
		const preview = await confirm.textContent();
		for (const expected of [origin, "Windows", model, "自动识别", "离开本机"]) assert(preview.includes(expected), "确认内容缺少 " + expected);
		const submit = confirm.getByRole("button", { name: "确认上传", exact: true });
		// Editing the open note can change authorization after the modal has opened.
		await page.evaluate(async () => {
			const state = window.echoTestMeetingSense;
			await window.app.vault.modify(state.note, "---\necho_notes_private: true\n---\n" + state.originalContent);
		});
		await submit.click();
		await page.evaluate(async () => {
			const state = window.echoTestMeetingSense;
			if (await state.promise || state.attempts) throw new Error("确认期间改成私密的来源仍然发出了请求");
			await window.app.vault.modify(state.note, "段落已移动\n\n" + state.originalContent);
			state.promise = Promise.all([state.start(), state.start()]);
		});
		await confirm.waitFor({ state: "visible" });
		assert.equal(await confirm.count(), 1);
		await submit.click();
		const paused = await page.evaluate(async () => {
			const state = window.echoTestMeetingSense;
			await state.promise;
			const task = state.task();
			return { status: task?.status, stage: task?.stage, retry: task?.retry?.label, attempts: state.attempts };
		});
		assert.equal(paused.status, "paused", JSON.stringify(paused));
		assert.equal(paused.retry, "仅重试保存");
		const result = await page.evaluate(async () => {
			const state = window.echoTestMeetingSense;
			const p = state.plugin;
			const vault = window.app.vault;
			if (!await p.retryTaskCenterTask(state.task().id)) throw new Error("未执行保存重试");
			const task = state.task();
			const file = vault.getAbstractFileByPath(task.outputPath);
			const text = file ? await vault.read(file) : "";
			const note = await vault.read(state.note);
			const diagnostics = JSON.stringify(p.diagnostics.getState().sessions.filter(session => session.id === task.diagnosticSessionId));
			const selected = await p.collectDiagnosticExportContent({ includeTranscript: true, includeAnalyses: true }, [task]);
			const blocked = async action => {
				try { await action(); } catch (error) { return error.message.includes("尚无获准的后续处理服务"); }
				return false;
			};
			const analysisBlocked = await blocked(() => p.analysisService.readTranscriptText(file));
			const memoryBlocked = await blocked(() => p.memoryService.extractFromTranscript(p.settings, file, {}));
			return {
				analysisBlocked, memoryBlocked,
				diagnosticsSafe: !selected && !/sensitive-|echo-notes\.test|最后决定暂缓|isolated-test-meetingsense/.test(diagnostics),
				status: task.status, attempts: state.attempts,
				backlink: !!file && note.includes(file.basename),
				complete: /^provider: ["']?meetingsense["']?$/m.test(text) && text.includes("00:00-00:01.5") &&
					text.includes("59:58-01:00:00") && text.split("最后决定暂缓。").length === 2,
				sixSpeakers: Array.from({ length: 6 }, (_, i) => text.includes("说话人 " + (i + 1)) && text.split("隔离测试发言" + (i + 1) + "。").length === 2).every(Boolean),
				privateContentExcluded: !JSON.stringify(task).includes("最后决定暂缓") && !JSON.stringify(task).includes("isolated-test-meetingsense"),
				released: p.processingAudio.size === 0 && p.meetingSenseRequests.size === 0
			};
		});
		assert.deepEqual(result, { analysisBlocked: true, memoryBlocked: true, diagnosticsSafe: true, status: "success", attempts: 2, backlink: true, complete: true, sixSpeakers: true, privateContentExcluded: true, released: true });
		assert.deepEqual(gateway.requests.map(r => r.method), ["GET", "POST"]);
		assert(gateway.requests.every(r => r.authorized) && gateway.requests[1].validForm, "请求字段、授权、文件长度或表单有误");
		return { layouts, services, selectedService: localProvider, selectedModel: model, modelProfileIsolation: true,
			switchRollback: true, restoredAfterReload: true, sameNameCustomStaysLocal: true, keyboardFocusRestored: true,
			privateWhileConfirmingBlocked: true, isolatedTls: true, localCheckRequests: 0, syntheticSeconds: seconds, fileBytes: bytes,
			uploadRequests: 1, multipartBytes: gateway.requests[1].received, saveOnlyRetry: true, ...result };
	} finally {
		await gateway.close();
		await page.evaluate(async pluginId => {
			const state = window.echoTestMeetingSense;
			if (!state) return;
			await state.restore();
			delete window.echoTestMeetingSense;
			window.app.setting.close();
			window.app.setting.open();
			await window.app.setting.openTabById(pluginId);
		}, pluginId);
	}
}
