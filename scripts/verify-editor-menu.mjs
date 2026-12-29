import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	stat,
	writeFile
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRealLocalMLXChain } from "./verify-local-mlx-chain.mjs";
import { verifyLocalOpenAIChain } from "./verify-local-openai-chain.mjs";
import { chromium } from "playwright-core";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const pluginId = "echo-notes";
const checkMenuTitle = "Echo Notes · 检查并补全本篇录音";
const menuTitle = "转写当前笔记音频";
const obsidianBinary = path.resolve(
	process.env.OBSIDIAN_BINARY_PATH ?? "/Applications/Obsidian.app/Contents/MacOS/Obsidian"
);
const obsidianDataDir = path.resolve(
	process.env.OBSIDIAN_DATA_DIR ?? path.join(os.homedir(), "Library/Application Support/obsidian")
);
const outputDir = path.resolve(
	process.env.ECHO_NOTES_EDITOR_MENU_OUTPUT_DIR ?? path.join(projectRoot, "output/playwright/editor-menu")
);
const startupTimeoutMs = 30_000;
const workflowTimeoutMs = 45_000;

function assert(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

function compareVersions(left, right) {
	const leftParts = left.split(".").map(Number);
	const rightParts = right.split(".").map(Number);
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
		const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
		if (difference !== 0) {
			return difference;
		}
	}
	return 0;
}

async function requirePath(targetPath, description) {
	try {
		await stat(targetPath);
	} catch {
		throw new Error(`${description}不存在：${targetPath}`);
	}
}

async function validateWorkspace() {
	// 自动验证只读取当前工程产物；人工安装目录和真实 Vault 配置不参与前置检查。
	const manifestPath = path.join(projectRoot, "manifest.json");
	await Promise.all([
		requirePath(obsidianBinary, "Obsidian 可执行文件"),
		requirePath(manifestPath, "插件 manifest"),
		requirePath(path.join(projectRoot, "main.js"), "插件构建产物 main.js"),
		requirePath(path.join(projectRoot, "styles.css"), "插件样式 styles.css")
	]);
	return JSON.parse(await readFile(manifestPath, "utf8"));
}

async function findLatestObsidianAsar() {
	const candidates = (await readdir(obsidianDataDir))
		.map((fileName) => ({
			fileName,
			match: fileName.match(/^obsidian-(\d+\.\d+\.\d+)\.asar$/)
		}))
		.filter((candidate) => candidate.match)
		.map((candidate) => ({
			path: path.join(obsidianDataDir, candidate.fileName),
			version: candidate.match[1]
		}))
		.sort((left, right) => compareVersions(right.version, left.version));
	assert(candidates.length > 0, `未在 ${obsidianDataDir} 找到 Obsidian 版本化 ASAR`);
	return candidates[0];
}

async function reservePort() {
	const server = createNetServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert(address && typeof address === "object", "无法分配本地端口");
	await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	return address.port;
}

async function startTranscriptionMock() {
	const calls = [];
	let nextFailureStatus = null;
	const analyses = [];
	let failAnalysis = false;
	const server = createHttpServer((request, response) => {
		const bodyChunks = [];
		let bodyBytes = 0;
		request.on("data", (chunk) => {
			bodyBytes += chunk.byteLength;
			if (bodyBytes > 5 * 1024 * 1024) {
				request.destroy(new Error("本地转写 mock 请求超过 5 MB"));
				return;
			}
			bodyChunks.push(chunk);
		});
		request.on("end", () => {
			const callIndex = calls.length + 1;
			const contentType = request.headers["content-type"] ?? "";
			const body = Buffer.concat(bodyChunks);
			if (request.url === "/v1/chat/completions" && request.method === "POST") {
				const valid = JSON.parse(body.toString("utf8")).model === "isolated-editor-summary";
				const status = !valid ? 400 : failAnalysis ? 401 : 200;
				analyses.push(status);
				response.writeHead(status, { "content-type": "application/json" });
				const content = "## 合成会议纪要\n\n按会议安排核对客户沟通流程。\n\n" +
					"<!-- echo-notes-recording-summary:start -->客户沟通流程培训与会议纪要整理工作安排<!-- echo-notes-recording-summary:end -->";
				response.end(JSON.stringify(status === 200 ? { choices: [{ message: { content } }] } : { error: { message: "invalid api key" } }));
				return;
			}
			// The uploader deliberately strips filenames. Count tone crossings to identify
			// each synthetic half by the audio actually sent, independently of any label.
			let sample;
			if (body.length > 1_000_000) {
				const offset = body.indexOf("RIFF") + 44 + 3 * 32000;
				let hz = 0;
				for (let i = offset; i < offset + 32000; i += 2) {
					if (body.readInt16LE(i) < 0 && body.readInt16LE(i + 2) >= 0) hz++;
				}
				const tone = Math.round(hz / 10) * 10;
				const prefix = tone % 1000 > 700 ? "only-" : "full-";
				const row = tone % 200 === 160 ? "long" : "resume";
				const suffix = body.length > 4_000_000 ? "" : tone > 1000 ? ".segment-02" : ".segment-01";
				sample = prefix + row + suffix + ".wav";
			}
			const interrupted = sample?.endsWith("-resume.segment-02.wav") && !calls.some(call => call.sample === sample);
			const oversized = /-(long|resume)\.wav$/.test(sample ?? "");
			const status = nextFailureStatus ?? (oversized ? 413 : interrupted ? 400 : 200);
			nextFailureStatus = null;
			calls.push({
				sample, status,
				method: request.method,
				url: request.url,
				bodyBytes: body.byteLength,
				multipart: contentType.startsWith("multipart/form-data; boundary="),
				local: request.socket.remoteAddress === "127.0.0.1" || request.socket.remoteAddress === "::1"
			});
			if (request.method !== "POST" || request.url !== "/v1/audio/transcriptions") {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "unknown local mock route" } }));
				return;
			}
			if (!contentType.startsWith("multipart/form-data; boundary=") || body.byteLength === 0) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "invalid local multipart request" } }));
				return;
			}
			if (status !== 200) {
				response.writeHead(status, {
					"content-type": "application/json",
					"x-siliconcloud-trace-id": `local-failure-${callIndex}`
				});
				response.end(JSON.stringify({ error: { message: "local mock rejected request" } }));
				return;
			}
			response.writeHead(200, {
				"content-type": "application/json",
				"x-siliconcloud-trace-id": `local-success-${callIndex}`
			});
			response.end(JSON.stringify({ text: `本地模拟转写 ${callIndex}` }));
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert(address && typeof address === "object", "无法启动本地转写 mock");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		calls, analyses,
		setAnalysisFailure(value) { failAnalysis = value; },
		failNext(status = 400) {
			nextFailureStatus = status;
		},
		async close() {
			if (!server.listening) {
				return;
			}
			await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	};
}

function createSyntheticWav(frequency, seconds = 0.5) {
	const sampleRate = 16_000;
	const sampleCount = Math.round(sampleRate * seconds);
	const dataBytes = sampleCount * 2;
	const buffer = Buffer.alloc(44 + dataBytes);
	buffer.write("RIFF", 0, "ascii");
	buffer.writeUInt32LE(36 + dataBytes, 4);
	buffer.write("WAVE", 8, "ascii");
	buffer.write("fmt ", 12, "ascii");
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE(sampleRate * 2, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write("data", 36, "ascii");
	buffer.writeUInt32LE(dataBytes, 40);
	for (let index = 0; index < sampleCount; index += 1) {
		const hz = seconds === 128 && index >= sampleCount / 2 ? frequency + 1000 : frequency;
		const value = Math.round(Math.sin((2 * Math.PI * hz * index) / sampleRate) * 5000);
		buffer.writeInt16LE(value, 44 + index * 2);
	}
	return buffer;
}

async function createIsolatedProfile(obsidianAsar) {
	const profileDir = await mkdtemp(path.join(os.tmpdir(), "echo-notes-editor-menu-"));
	const vault = path.join(profileDir, "vault");
	const pluginDir = path.join(vault, ".obsidian/plugins", pluginId);
	await mkdir(pluginDir, { recursive: true });
	const wavFiles = ["confirm.wav", "single.wav", "one.wav", "two.wav", "failure.wav"];
	await Promise.all([
		copyFile(path.join(projectRoot, "main.js"), path.join(pluginDir, "main.js")),
		copyFile(path.join(projectRoot, "styles.css"), path.join(pluginDir, "styles.css")),
		copyFile(path.join(projectRoot, "manifest.json"), path.join(pluginDir, "manifest.json")),
		writeFile(path.join(vault, ".obsidian/community-plugins.json"), `${JSON.stringify([pluginId])}\n`),
		writeFile(path.join(vault, ".obsidian/app.json"), `${JSON.stringify({ promptDelete: false })}\n`),
		writeFile(path.join(vault, "empty.md"), "# 无音频\n\n用于验证空分支。\n"),
		writeFile(path.join(vault, "confirm.md"), "# 上传确认\n\n![[confirm.wav]]\n"),
		writeFile(path.join(vault, "single.md"), "# 单音频\n\n![[single.wav]]\n"),
		writeFile(path.join(vault, "multiple.md"), "# 多音频\n\n![[one.wav]]\n\n![[two.wav]]\n"),
		writeFile(path.join(vault, "failure.md"), "# 失败分支\n\n![[failure.wav]]\n"),
		...wavFiles.map((fileName, index) =>
			writeFile(path.join(vault, fileName), createSyntheticWav(320 + index * 40))
		)
	]);
	// Two independent copies for “一键补全” and “仅补转写”. The synthetic server's limit is 120 s.
	for (const prefix of ["full", "only"]) {
		const rows = ["history", "long", "minutes", "resume", "save"];
		const times = ["15:00", "16:39", "16:51", "17:31", "19:47"];
		const note = ["# 会议日记", ...rows.map((key, index) => times[index] + " ![[" + prefix + "-" + key + ".wav]]"),
			"重复引用 [[" + prefix + "-minutes.wav]]", ""];
		await writeFile(path.join(vault, prefix + "-2026-12-11.md"), note.join("\n\n"));
		for (const [index, key] of rows.entries()) {
			await writeFile(path.join(vault, prefix + "-" + key + ".wav"),
				createSyntheticWav(520 + index * 40 + (prefix === "only" ? 200 : 0), ["long", "resume"].includes(key) ? 128 : 0.5));
		}
	}
	const vaultId = createHash("sha256").update(vault).digest("hex").slice(0, 16);
	await writeFile(
		path.join(profileDir, "obsidian.json"),
		`${JSON.stringify({
			vaults: { [vaultId]: { path: vault, ts: Date.now(), open: true } },
			frame: "custom",
			updateDisabled: true
		}, null, "\t")}\n`
	);
	await copyFile(obsidianAsar.path, path.join(profileDir, path.basename(obsidianAsar.path)));
	return { profileDir, vault };
}

function launchObsidian(profileDir, port) {
	const child = spawn(
		obsidianBinary,
		[
			`--user-data-dir=${profileDir}`,
			`--remote-debugging-port=${port}`,
			"--window-size=1280,900",
			"--no-first-run"
		],
		{ cwd: projectRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] }
	);
	let output = "";
	const capture = (chunk) => {
		output = `${output}${chunk.toString()}`.slice(-20_000);
	};
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	return { child, getOutput: () => output.trim() };
}

async function waitForObsidianPage(port, child) {
	const endpoint = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + startupTimeoutMs;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(`隔离 Obsidian 提前退出，退出码 ${child.exitCode}`);
		}
		try {
			const response = await fetch(`${endpoint}/json/list`);
			if (response.ok) {
				const targets = await response.json();
				if (targets.some((target) => target.type === "page" && target.url === "app://obsidian.md/index.html")) {
					return endpoint;
				}
			}
		} catch {
			// Renderer 启动期间继续轮询。
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`等待隔离 Obsidian renderer 超时（${startupTimeoutMs} ms）`);
}

async function ensurePluginLoaded(page) {
	await page.waitForFunction(
		(id) => Boolean(window.app?.workspace?.layoutReady && window.app?.plugins?.manifests?.[id]),
		pluginId,
		{ timeout: startupTimeoutMs }
	);
	await page.evaluate(async (id) => {
		await window.app.plugins.setEnable(true);
		if (!window.app.plugins.plugins[id]) {
			await window.app.plugins.enablePluginAndSave(id);
		}
	}, pluginId);
	await page.waitForFunction((id) => Boolean(window.app.plugins.plugins[id]), pluginId);
}

async function closeStartupModals(page) {
	// Obsidian 1.13 可能将首次第三方插件确认放进独立设置窗口；必须先处理全部 CDP 页面，
	// 否则后续 Modal 会跟随该窗口，令主编辑器页的验收选择器产生假阴性。
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		let handled = false;
		for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
			const welcomeClose = candidate.locator(
				".echo-notes-getting-started-modal-shell:visible .modal-close-button"
			);
			if (await welcomeClose.count()) {
				await welcomeClose.click();
				await candidate.locator(".echo-notes-getting-started-modal-shell").waitFor({ state: "detached" });
				handled = true;
			}
			const trustButton = candidate.locator(".modal-container:visible")
				.getByRole("button", { name: "信任仓库作者并启用插件", exact: true });
			if (await trustButton.count()) {
				await trustButton.click();
				handled = true;
			}
		}
		if (!handled) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	await page.bringToFront();
	await page.evaluate(() => window.focus());
	await page.waitForFunction((id) => Boolean(window.app.plugins.plugins[id]), pluginId);
}

async function configurePlugin(page, baseUrl) {
	const localSecret = `local-mock-${randomUUID()}`;
	await page.evaluate(async ({ id, localBaseUrl, secret }) => {
		const plugin = window.app.plugins.plugins[id];
		Object.assign(plugin.settings, {
			transcriptionMode: "offline",
			offlineTranscription: {
				...plugin.settings.offlineTranscription,
				provider: "siliconflow",
				baseUrl: localBaseUrl,
				model: "local-editor-menu-mock",
				language: "auto"
			},
			analysisEnabled: false,
			confirmBeforeTranscription: false,
			skipExistingTranscript: false,
			verboseLog: false,
			gettingStartedState: {
				...plugin.settings.gettingStartedState,
				status: "dismissed",
				dismissedAt: Date.now()
			}
		});
		await plugin.saveApiKey("siliconflow", secret);
		await plugin.saveSettings();
		plugin.refreshServices();
	}, { id: pluginId, localBaseUrl: baseUrl, secret: localSecret });
}

async function openNote(page, notePath) {
	await page.evaluate(async (targetPath) => {
		const file = window.app.vault.getAbstractFileByPath(targetPath);
		if (!file?.path?.endsWith(".md")) {
			throw new Error(`隔离验收笔记不存在：${targetPath}`);
		}
		const leaf = window.app.workspace.getLeaf(false);
		window.app.workspace.setActiveLeaf(leaf, { focus: true });
		await leaf.openFile(file);
	}, notePath);
	await page.waitForFunction(
		async (targetPath) => {
			const activeFile = window.app.workspace.getActiveFile();
			const view = window.app.workspace.activeLeaf?.view;
			if (activeFile?.path !== targetPath || !view?.editor) {
				return false;
			}
			return view.editor.getValue() === await window.app.vault.read(activeFile);
		},
		notePath
	);
	await page.locator(".workspace-leaf.mod-active .cm-editor .cm-content").waitFor({ state: "visible" });
}

async function openEditorMenu(page) {
	return page.evaluate(({ expectedTitle, checkTitle, id }) => {
		const view = window.app.workspace.activeLeaf?.view;
		if (!view?.editor) {
			throw new Error("当前活动视图不是 Markdown 编辑器");
		}
		const items = [];
		const menuTarget = {
			addItem(callback) {
				const state = { title: "", icon: "", onClick: null };
				let item;
				item = new Proxy({
					setTitle(value) {
						state.title = String(value);
						return item;
					},
					setIcon(value) {
						state.icon = String(value);
						return item;
					},
					onClick(handler) {
						state.onClick = handler;
						return item;
					}
				}, {
					get(target, property) {
						if (property in target) {
							return target[property];
						}
						return () => item;
					}
				});
				callback(item);
				items.push(state);
				return menu;
			},
			addSeparator() {
				return menu;
			}
		};
		let menu;
		menu = new Proxy(menuTarget, {
			get(target, property) {
				if (property in target) {
					return target[property];
				}
				return () => menu;
			}
		});
		window.app.workspace.trigger("editor-menu", menu, view.editor, view);
		globalThis.__echoNotesEditorMenuItems = items;
		const matches = items.filter((item) => item.title === expectedTitle);
		if (matches.some((item) => item.icon !== "audio-lines" || typeof item.onClick !== "function")) {
			throw new Error("右键菜单项的图标或点击回调不正确");
		}
		const checkItems = items.filter(item => item.title === checkTitle);
		const command = window.app.commands.commands[id + ":check-recordings-in-current-note"];
		if (checkItems.length !== matches.length || checkItems.some(item => item.icon !== "list-checks" ||
			typeof item.onClick !== "function") || Boolean(command) !== (matches.length === 1)) {
			throw new Error("检查并补全录音的入口注册、清理或菜单数量异常");
		}
		return matches.length;
	}, { expectedTitle: menuTitle, checkTitle: checkMenuTitle, id: pluginId });
}

async function clickTranscriptionMenuItem(page, title = menuTitle) {
	await page.evaluate((expectedTitle) => {
		// 菜单回调在 CDP 中直接调用，不会产生真实的 Electron 焦点事件；显式模拟用户
		// 在编辑器窗口点击，保证 Obsidian Modal 挂载到当前受测窗口而非旧设置 popout。
		window.activeWindow = window;
		const matches = (globalThis.__echoNotesEditorMenuItems ?? [])
			.filter((item) => item.title === expectedTitle);
		if (matches.length !== 1 || typeof matches[0].onClick !== "function") {
			throw new Error(`右键菜单项数量不正确：${matches.length}`);
		}
		globalThis.__echoNotesEditorMenuClickPromise = Promise.resolve(matches[0].onClick());
		return true;
	}, title);
}

async function waitForNotice(page, text) {
	try {
		await page.locator(".notice").filter({ hasText: text }).last().waitFor({
			state: "visible",
			timeout: workflowTimeoutMs
		});
	} catch (error) {
		const notices = await page.locator(".notice").allTextContents();
		console.error(`等待 notice "${text}" 失败，当前 .notice 内容：`, JSON.stringify(notices));
		throw error;
	}
}

async function waitForTask(page, targetPath, status) {
	await page.waitForFunction(
		({ id, audioPath, expectedStatus }) => {
			const plugin = window.app.plugins.plugins[id];
			return plugin?.taskCenter.getTasks().some(
				(task) => task.kind === "transcription" && task.targetPath === audioPath && task.status === expectedStatus
			);
		},
		{ id: pluginId, audioPath: targetPath, expectedStatus: status },
		{ timeout: workflowTimeoutMs }
	);
}

async function inspectSuccessfulTranscription(page, audioPath, minimumLinks) {
	return page.evaluate(async ({ id, targetPath, expectedLinks }) => {
		const plugin = window.app.plugins.plugins[id];
		const task = plugin.taskCenter.getTasks().find(
			(candidate) => candidate.kind === "transcription" && candidate.targetPath === targetPath
		);
		const transcriptFile = task?.outputPath
			? window.app.vault.getAbstractFileByPath(task.outputPath)
			: null;
		const transcriptContent = transcriptFile ? await window.app.vault.read(transcriptFile) : "";
		const editorValue = window.app.workspace.activeLeaf?.view?.editor?.getValue?.() ?? "";
		return {
			task,
			transcriptPath: transcriptFile?.path ?? null,
			transcriptContent,
			linkCount: (editorValue.match(/\.transcript(?:\.md)?(?:\||\]\])/g) ?? []).length,
			expectedLinks
		};
	}, { id: pluginId, targetPath: audioPath, expectedLinks: minimumLinks });
}

async function verifyRateConfirmation(page) {
	const view = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
	const modal = page.locator(".echo-notes-asr-billing");
	// Exercise the real confirmation dialog with a fixed clock and a synthetic plan.
	// This fixture invokes only the billing guard. It never creates a Provider or reads audio.
	await page.evaluate(id => {
		const plugin = window.app.plugins.plugins[id];
		const original = plugin.settings;
		window.activeWindow = window;
		globalThis.__restoreRateSettings = () => { plugin.settings = original; };
		const config = {
			...original.offlineTranscription, provider: "siliconflow", baseUrl: "https://api.siliconflow.cn",
			model: "XingChenAGI/XingChenASR-Diarize-V3.0"
		};
		plugin.settings = {
			...original, offlineTranscription: config,
			dualModelProofreading: { ...original.dualModelProofreading, enabled: true, auxiliaryModel: "Qwen/Qwen3-ASR-1.7B" }
		};
		const file = { name: "fee.wav", path: "fee.wav", stat: { mtime: 1, size: 2 } };
		const billing = plugin.billingFor(config, [{ file, durationSeconds: 5400 }], true);
		billing.now = () => Date.parse("2026-12-14T00:00:00+08:00");
		globalThis.__echoNotesRatePromise = billing.input("primary").siliconFlowBilling.authorize({
			file, baseUrl: config.baseUrl, model: config.model, startSeconds: 0, totalSeconds: 5400
		}).then(() => false, error => error.name === "SiliconFlowBillingError" && error.message.includes("费用待确认"));
	}, pluginId);
	try {
		await modal.waitFor({ state: "visible", timeout: 6000 });
		const quote = await modal.innerText();
		assert(["主模型", "辅助模型", "¥2.0952", "重试", "AI 分析另计"].every(text => quote.includes(text)), "双模型计费提示缺失");
		assert(!await modal.getByRole("checkbox").isChecked(), "费用授权不得默认记住");
		await page.setViewportSize({ width: 375, height: 812 });
		const narrow = await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
			Array.from(el.querySelectorAll("button")).every(btn => btn.getBoundingClientRect().height >= 44));
		assert(narrow, "窄屏确认费用弹窗横向溢出或按钮过小");
		await page.locator(".echo-notes-asr-billing-dialog").screenshot({ path: path.join(outputDir, "billing-375.png") });
		await page.keyboard.press("Escape");
		await modal.waitFor({ state: "hidden", timeout: 6000 });
		assert(await page.evaluate(() => globalThis.__echoNotesRatePromise), "Esc 关闭计费确认没有取消授权");
		return { estimatedCny: 2.0952, cancelWithEscape: true, narrow };
	} finally {
		await page.evaluate(() => globalThis.__restoreRateSettings());
		await page.setViewportSize(view);
	}
}


async function verifyRecordingCompletion(page, mock, originalPath) {
	// A failed attempt must leave both manually edited body and user notes byte-identical.
	mock.failNext(400);
	const protectedBody = await page.evaluate(async ({ id, originalPath }) => {
		const app = window.app;
		const plugin = app.plugins.plugins[id];
		const file = app.vault.getAbstractFileByPath(originalPath);
		const before = await app.vault.process(file, text => text.replace("本地模拟转写 1", "人工校改第一场") + "\n批注：保留此处。\n");
		if (!before.includes("人工校改第一场")) throw new Error("测试稿件缺少人工校改标记");
		const result = await plugin.processAudioToTranscript(app.vault.getAbstractFileByPath("single.wav"),
			app.vault.getAbstractFileByPath("single.md"), { forceTranscription: true });
		const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
			new TextEncoder().encode(text))), x => x.toString(16).padStart(2, "0")).join("");
		return { eligible: Boolean(result?.analysisEligible), before: await hash(before), after: await hash(await app.vault.read(file)) };
	}, { id: pluginId, originalPath });
	assert(!protectedBody.eligible && protectedBody.before === protectedBody.after && mock.calls.length === 5,
		"失败重转覆盖了旧稿、批注或触发重复请求");
	await openNote(page, originalPath);
	const card = page.locator(".workspace-leaf.mod-active .echo-notes-transcript-status");
	await card.filter({ hasText: "重新转写失败 · 已保留原稿" }).waitFor({ state: "visible", timeout: workflowTimeoutMs });
	assert(!/正在转写/.test(await card.innerText()) && await card.getByRole("button", { name: "历史版本" }).isVisible(),
		"失败重转后稿顶状态或历史入口异常");
	await openNote(page, "empty.md");
	await page.evaluate(({ id, baseUrl }) => {
		const plugin = window.app.plugins.plugins[id];
		const template = plugin.settings.analysisTemplates.find(t => t.id === "work-minutes");
		if (!template) throw new Error("未找到隔离验收用的纪要模板");
		const settings = plugin.settings;
		const originalKey = plugin.getAnalysisApiKey;
		globalThis.__restoreCompletionSettings = async () => {
			plugin.settings = settings;
			plugin.getAnalysisApiKey = originalKey;
			plugin.refreshServices();
			await plugin.saveSettings();
		};
		plugin.settings = {
			...JSON.parse(JSON.stringify(settings)), analysisEnabled: true, analysisProvider: "custom-openai-compatible",
			analysisBaseUrl: baseUrl + "/v1", analysisModel: "isolated-editor-summary", analysisLongTextEnabled: false,
			analysisTemplates: [{ ...template, enabled: true }], defaultAnalysisTemplateId: template.id,
			memoryEnabled: false, memoryInitialized: false, skipExistingTranscript: true, copyLanguage: "zh-CN",
			autoTranscribeOnAudioCreated: false, autoTranscribeOnAudioLink: false, outputStrategy: "same-folder"
		};
		plugin.getAnalysisApiKey = () => "isolated-editor-local-key";
		plugin.refreshServices();
	}, { id: pluginId, baseUrl: mock.baseUrl });
	try {
		const full = await verifyDiaryCase(page, mock, "full");
		const only = await verifyDiaryCase(page, mock, "only");
		return { protectedBody, full, only };
	} finally {
		await page.evaluate(() => globalThis.__restoreCompletionSettings());
	}
}

async function verifyDiaryCase(page, mock, prefix) {
	const initialASR = mock.calls.length;
	const initialAI = mock.analyses.length;
	const note = prefix + "-2026-12-11.md";
	// Prepare a verifiable legacy backup and placeholder, a split interrupted after one
	// segment, and a failed publish where an already validated candidate survives.
	const setup = await page.evaluate(async ({ id, prefix, note }) => {
		const app = window.app;
		const plugin = app.plugins.plugins[id];
		const service = plugin.transcriptService;
		const noteFile = app.vault.getAbstractFileByPath(note);
		const audio = key => app.vault.getAbstractFileByPath(prefix + "-" + key + ".wav");
		const model = "local-editor-menu-mock";
		const generate = async key => service.writeSuccessTranscript(audio(key), noteFile, {
			provider: "siliconflow", model, text: "客户培训会核对工作流程和议程安排。" + key
		});
		const failed = await service.writeFailedTranscript(audio("history"), noteFile, "siliconflow", model, "合成失败占位");
		const placeholder = await app.vault.read(failed);
		await service.beginAttempt(audio("history"));
		const history = await generate("history");
		await plugin.runAnalysisBatch(history, plugin.settings.analysisTemplates);
		await app.vault.create(history.path.slice(0, -3) + ".backup-20261211-161200.md", await app.vault.read(history));
		await app.vault.modify(history, placeholder);
		const minutes = await generate("minutes");
		const process = key => plugin.processAudioToTranscript(audio(key), noteFile, { forceTranscription: true });
		await process("resume");
		const originalProcess = app.vault.process;
		let interrupted = false;
		app.vault.process = function(file, callback, options) {
			if (file.path === service.getTranscriptPath(audio("save"))) {
				return originalProcess.call(this, file, text => {
					const target = callback(text);
					if (!interrupted && /^status: done/m.test(target)) {
						interrupted = true;
						throw new Error("模拟保存中断");
					}
					return target;
				}, options);
			}
			return originalProcess.call(this, file, callback, options);
		};
		try { await process("save"); } finally { app.vault.process = originalProcess; }
		return {
			minutes: minutes.path, interrupted,
			resumable: (await service.inspect(audio("resume"))).hasCheckpoint,
			resumeStage: plugin.taskCenter.getTasks().find(t => t.targetPath === audio("resume").path)?.stage,
			candidate: (await service.inspect(audio("save"))).history.some(v => v.kind === "candidate" && v.restorable)
		};
	}, { id: pluginId, prefix, note });
	assert(setup.interrupted && setup.candidate && setup.resumable, "断点或保存失败样本准备未成功 " + JSON.stringify([setup, mock.calls.slice(initialASR)]));
	mock.setAnalysisFailure(true);
	await page.evaluate(async ({ id, minutes }) => {
		const plugin = window.app.plugins.plugins[id];
		await plugin.runAnalysisBatch(window.app.vault.getAbstractFileByPath(minutes), plugin.settings.analysisTemplates);
	}, { id: pluginId, minutes: setup.minutes });
	assert(mock.calls.length - initialASR === 4 && mock.analyses.slice(initialAI).join() === "200,401", "五场初始请求计数不符");
	await openNote(page, setup.minutes);
	const card = page.locator(".workspace-leaf.mod-active .echo-notes-transcript-status");
	await card.filter({ hasText: "会议纪要生成失败" }).waitFor({ state: "visible", timeout: workflowTimeoutMs });
	assert(await card.getByRole("button", { name: "修改配置" }).isVisible() && !/\b401\b/.test(await card.innerText()),
		"稿顶未正确呈现 AI 认证失败");
	await openNote(page, note);
	const modal = page.locator(".echo-notes-recording-check").first();
	const rows = modal.locator(".echo-notes-check-row");
	const summary = modal.locator(".echo-notes-check-summary");
	const button = name => modal.getByRole("button", { name, exact: true });
	const sequence = [];
	const expectTotals = async (transcripts, done) => {
		const expected = new RegExp("已完整\\s+" + done + "\\s*/\\s*5\\s+转写 " + transcripts + "/5\\s+纪要 " + done + "/5");
		await summary.filter({ hasText: expected }).waitFor({ state: "visible", timeout: workflowTimeoutMs });
		assert(await rows.count() === 5, "清单未按音频去重");
		sequence.push({ transcripts, done });
	};
	const open = async () => {
		assert(await openEditorMenu(page) === 1, "清单入口未保留原转写菜单");
		await clickTranscriptionMenuItem(page, checkMenuTitle);
	};
	// Preparing the diary or completing repairs writes fixtures, inserts transcript links into
	// the open MarkdownView editor (which Obsidian flushes on its ~2s requestSave debounce), and
	// schedules the workspace's 350 ms projection refresh. Let those prior writes settle before
	// measuring the first read and the post-repair read. The two consecutive initial scans still
	// run back to back with no intervening wait.
	const settleFixtureWrites = async () => {
		await page.evaluate(async id => {
			const vault = window.app.vault;
			const workspace = window.app.plugins.plugins[id].meetingWorkspace;
			const hasDirtyMarkdownEditor = async () => {
				for (const leaf of window.app.workspace.getLeavesOfType("markdown")) {
					const view = leaf.view;
					if (!view?.file) continue;
					if (view.dirty === true) return true;
					if (typeof view.editor?.getValue === "function") {
						const disk = (await vault.read(view.file)).replace(/\r\n/g, "\n");
						if (view.editor.getValue().replace(/\r\n/g, "\n") !== disk) return true;
					}
				}
				return false;
			};
			const start = performance.now();
			let last = start;
			const refs = ["modify", "create", "delete", "rename"].map(type => vault.on(type, () => { last = performance.now(); }));
			try {
				while (performance.now() - last < 550 || workspace.refreshTimer != null || await hasDirtyMarkdownEditor()) {
					if (performance.now() - start > 10_000) throw new Error("制作测试笔记后仍有持续写入");
					await new Promise(resolve => setTimeout(resolve, 50));
				}
			} finally { refs.forEach(ref => vault.offref(ref)); }
		}, pluginId);
	};
	const scan = async (transcripts, done) => {
		const before = [mock.calls.length, mock.analyses.length];
		await page.evaluate(() => {
			const vault = window.app.vault;
			const writes = [];
			const events = ["modify", "create", "delete", "rename"].map(type => vault.on(type, file => writes.push([type, file.path])));
			globalThis.__endRecordingCheck = () => { events.forEach(e => vault.offref(e)); return writes; };
		});
		await open();
		await expectTotals(transcripts, done);
		// Include a whole projection refresh cycle in the read-only assertion.
		await page.waitForTimeout(450);
		const writes = await page.evaluate(() => globalThis.__endRecordingCheck());
		const asr = mock.calls.length - before[0], ai = mock.analyses.length - before[1];
		assert(writes.length === 0 && asr === 0 && ai === 0, "只读检查产生额外请求或写入 " + JSON.stringify({ writes, asr, ai }));
	};
	const close = async () => {
		await button("取消").click();
		await modal.waitFor({ state: "detached" });
	};
	const restore = async (index, name) => {
		await rows.nth(index).getByRole("button", { name: "查看历史" }).click();
		const versions = page.locator(".echo-notes-recording-check").filter({ hasText: "历史转写版本" });
		const panel = versions.locator(".modal-content > details").filter({ has: page.getByRole("button", { name, includeHidden: true }) }).first();
		await panel.locator("summary").first().click();
		await panel.getByRole("button", { name }).click();
		await versions.waitFor({ state: "detached" });
	};
	const execute = async (name, count) => {
		await button(name).click();
		assert(await modal.locator("li").count() === count, "核对清单包含非预期项：" + name);
		if (name === "仅补纪要") assert((await modal.innerText()).includes("不重新上传音频"), "仅补纪要缺少上传说明");
		else assert((await modal.innerText()).includes("从已保存进度继续"), "未提示断点续转");
		await button("开始处理").click();
		await summary.waitFor({ state: "visible", timeout: workflowTimeoutMs });
	};
	await settleFixtureWrites();
	await scan(1, 0);
	assert(await rows.nth(2).getByText("生成失败", { exact: true }).isVisible(), "分析失败未在清单呈现");
	assert(await rows.nth(3).getByRole("button", { name: "断点续转" }).isVisible(), "未识别断点");
	await close();
	await scan(1, 0);
	await restore(0, "恢复此版本");
	await expectTotals(2, 1);
	await execute("仅补纪要", 1);
	await expectTotals(2, 1);
	assert(mock.analyses.at(-1) === 401 && mock.analyses.length === initialAI + 3, "模拟分析认证失败未如实保留");
	mock.setAnalysisFailure(false);
	await execute("仅补纪要", 1);
	await expectTotals(2, 2);
	assert(mock.calls.length === initialASR + 4 && mock.analyses.length === initialAI + 4, "恢复版本或补纪要重新调用转写");
	await restore(4, "应用新稿");
	await expectTotals(3, 2);
	assert(mock.calls.length === initialASR + 4 && mock.analyses.length === initialAI + 4, "重试保存重新调用推理");
	const only = prefix === "only";
	await execute(only ? "仅补转写" : "一键补全", only ? 2 : 3);
	await expectTotals(5, only ? 2 : 5);
	const requests = mock.calls.slice(initialASR + 4);
	const countSegment = key => requests.filter(call => call.sample === prefix + "-" + key + ".wav" && call.status === 200).length;
	assert(requests.length === 4 && requests.filter(c => c.status === 413).length === 1 &&
		["long.segment-01", "long.segment-02", "resume.segment-02"].every(name => countSegment(name) === 1),
		"分段补转或断点续转推理次数不符 " + JSON.stringify(requests));
	assert(mock.analyses.length === initialAI + (only ? 4 : 7), "纪要生成次数异常");
	await close();
	await settleFixtureWrites();
	await scan(5, only ? 2 : 5);
	assert(await button("仅补转写").isDisabled() && (only || await button("一键补全").isDisabled()), "复查仍允许重复补转");
	await close();
	await openNote(page, "empty.md");
	return { sequence, newAsrRequests: requests.length, reusedSegments: 1, newMinutes: only ? 0 : 3, recheckRequests: 0 };
}


async function stopChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	child.kill("SIGTERM");
	await Promise.race([
		once(child, "exit"),
		new Promise((resolve) => setTimeout(resolve, 3_000))
	]);
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL");
		await once(child, "exit");
	}
}

async function removeIsolatedProfile(profileDir) {
	if (!profileDir) {
		return;
	}
	const expectedPrefix = path.resolve(os.tmpdir(), "echo-notes-editor-menu-");
	const resolvedProfile = path.resolve(profileDir);
	assert(resolvedProfile.startsWith(expectedPrefix), `拒绝清理非预期目录：${resolvedProfile}`);
	await rm(resolvedProfile, { force: true, recursive: true });
}

let isolatedProfile;
let obsidianProcess;
let getObsidianOutput = () => "";
let browser;
let transcriptionMock;
const startedAt = Date.now();

try {
	const manifest = await validateWorkspace();
	const obsidianAsar = await findLatestObsidianAsar();
	assert(
		compareVersions(obsidianAsar.version, manifest.minAppVersion) >= 0,
		`Obsidian ${obsidianAsar.version} 低于插件最低要求 ${manifest.minAppVersion}`
	);
	await mkdir(outputDir, { recursive: true });
	await rm(path.join(outputDir, "summary.json"), { force: true });
	transcriptionMock = await startTranscriptionMock();
	const isolated = await createIsolatedProfile(obsidianAsar);
	isolatedProfile = isolated.profileDir;
	const cdpPort = await reservePort();
	const launched = await launchObsidian(isolatedProfile, cdpPort);
	obsidianProcess = launched.child;
	getObsidianOutput = launched.getOutput;
	const endpoint = await waitForObsidianPage(cdpPort, obsidianProcess);
	browser = await chromium.connectOverCDP(endpoint);
	const page = browser.contexts().flatMap((context) => context.pages())
		.find((candidate) => candidate.url() === "app://obsidian.md/index.html");
	assert(page, "CDP 中未找到 Obsidian renderer 页面");
	page.setDefaultTimeout(10_000);
	const pageErrors = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await ensurePluginLoaded(page);
	await closeStartupModals(page);
	await configurePlugin(page, transcriptionMock.baseUrl);
	const billing = await verifyRateConfirmation(page);
	const runtimeVersion = await page.evaluate((id) => window.app.plugins.manifests[id]?.version ?? null, pluginId);
	assert(runtimeVersion === manifest.version, `宿主插件版本不匹配：${runtimeVersion ?? "未找到"}`);

	await openNote(page, "empty.md");
	assert(await openEditorMenu(page) === 1, "无音频笔记右键菜单项不是唯一实例");
	const emptyBefore = await page.evaluate((id) => ({
		tasks: window.app.plugins.plugins[id].taskCenter.getTasks().length,
		files: window.app.vault.getMarkdownFiles().length
	}), pluginId);
	const emptyResult = await page.evaluate(async (expectedTitle) => {
		const item = (globalThis.__echoNotesEditorMenuItems ?? [])
			.find((candidate) => candidate.title === expectedTitle);
		return await item.onClick();
	}, menuTitle);
	assert(emptyResult === "no-audio", `无音频分支结果不正确：${emptyResult}`);
	const emptyAfter = await page.evaluate((id) => ({
		tasks: window.app.plugins.plugins[id].taskCenter.getTasks().length,
		files: window.app.vault.getMarkdownFiles().length
	}), pluginId);
	assert(JSON.stringify(emptyAfter) === JSON.stringify(emptyBefore), "无音频分支创建了任务或文件");
	assert(transcriptionMock.calls.length === 0, "无音频分支调用了本地转写 mock");

	await openNote(page, "confirm.md");
	await page.evaluate(async (id) => {
		const plugin = window.app.plugins.plugins[id];
		plugin.settings.confirmBeforeTranscription = true;
		await plugin.saveSettings();
	}, pluginId);
	const confirmTaskCount = await page.evaluate(
		(id) => window.app.plugins.plugins[id].taskCenter.getTasks().length,
		pluginId
	);
	assert(await openEditorMenu(page) === 1, "上传确认笔记右键菜单项不是唯一实例");
	await clickTranscriptionMenuItem(page);
	const confirmInvocation = await page.evaluate(async () => Promise.race([
		globalThis.__echoNotesEditorMenuClickPromise.then((result) => ({ done: true, result })),
		new Promise((resolve) => setTimeout(() => resolve({ done: false }), 300))
	]));
	assert(!confirmInvocation.done, `上传确认菜单回调意外提前结束：${confirmInvocation.result}`);
	try {
		await page.locator(".modal-title").filter({ hasText: "确认上传音频" }).waitFor({ state: "visible" });
	} catch (error) {
		const snapshot = await page.evaluate((id) => ({
			editorValue: window.app.workspace.activeLeaf?.view?.editor?.getValue?.(),
			activeFile: window.app.workspace.getActiveFile()?.path,
			tasks: window.app.plugins.plugins[id]?.taskCenter.getTasks(),
			modals: [...document.querySelectorAll(".modal-container")].map((modal) => modal.textContent?.trim())
		}), pluginId);
		console.error("等待上传确认弹窗失败，运行时快照：", JSON.stringify(snapshot));
		throw error;
	}
	assert(transcriptionMock.calls.length === 0, "确认前已发送音频请求");
	await page.getByRole("button", { name: "取消", exact: true }).click();
	await waitForNotice(page, "已取消转写：confirm.wav");
	const confirmTaskCountAfter = await page.evaluate(
		(id) => window.app.plugins.plugins[id].taskCenter.getTasks().length,
		pluginId
	);
	assert(confirmTaskCountAfter === confirmTaskCount, "取消上传后仍创建了转写任务");
	await page.evaluate(async (id) => {
		const plugin = window.app.plugins.plugins[id];
		plugin.settings.confirmBeforeTranscription = false;
		await plugin.saveSettings();
	}, pluginId);

	await openNote(page, "single.md");
	assert(await openEditorMenu(page) === 1, "单音频笔记右键菜单项不是唯一实例");
	await clickTranscriptionMenuItem(page);
	await waitForTask(page, "single.wav", "success");
	const singleResult = await inspectSuccessfulTranscription(page, "single.wav", 1);
	assert(singleResult.task?.traceId?.startsWith("local-success-"), "单音频任务缺少本地 mock Trace ID");
	assert(singleResult.transcriptPath?.endsWith("single.transcript.md"), "单音频未生成 transcript");
	assert(/^status: done/m.test(singleResult.transcriptContent), "单音频 transcript 状态不是 done");
	assert(/source_audio:/m.test(singleResult.transcriptContent), "单音频 transcript 缺少音频来源");
	assert(/source_note:/m.test(singleResult.transcriptContent), "单音频 transcript 缺少笔记来源");
	assert(singleResult.linkCount >= singleResult.expectedLinks, "单音频笔记未回写 transcript 链接");

	await openNote(page, "multiple.md");
	assert(await openEditorMenu(page) === 1, "多音频笔记右键菜单项不是唯一实例");
	await clickTranscriptionMenuItem(page);
	await Promise.all([
		waitForTask(page, "one.wav", "success"),
		waitForTask(page, "two.wav", "success")
	]);
	const multipleResult = await inspectSuccessfulTranscription(page, "one.wav", 2);
	assert(multipleResult.linkCount >= multipleResult.expectedLinks, "多音频笔记未回写全部 transcript 链接");
	const multipleTasks = await page.evaluate((id) => window.app.plugins.plugins[id].taskCenter.getTasks()
		.filter((task) => ["one.wav", "two.wav"].includes(task.targetPath))
		.map((task) => ({ status: task.status, outputPath: task.outputPath, traceId: task.traceId })), pluginId);
	assert(multipleTasks.length === 2 && multipleTasks.every(
		(task) => task.status === "success" && task.outputPath && task.traceId?.startsWith("local-success-")
	), "多音频任务状态不完整");

	await openNote(page, "failure.md");
	transcriptionMock.failNext(400);
	assert(await openEditorMenu(page) === 1, "失败分支右键菜单项不是唯一实例");
	await clickTranscriptionMenuItem(page);
	await waitForTask(page, "failure.wav", "failed");
	await waitForNotice(page, "转写未完成");
	const failureTask = await page.evaluate((id) => window.app.plugins.plugins[id].taskCenter.getTasks()
		.find((task) => task.targetPath === "failure.wav"), pluginId);
	assert(failureTask?.status === "failed" && failureTask.error, "本地 mock 失败未记录到任务中心");
	assert(transcriptionMock.calls.length === 4, "原转写入口请求次数异常");
	const recordingCompletion = await verifyRecordingCompletion(page, transcriptionMock, singleResult.transcriptPath);

	await page.evaluate(async (id) => {
		await window.app.plugins.disablePlugin(id);
	}, pluginId);
	assert(await openEditorMenu(page) === 0, "禁用插件后右键菜单监听器未清理");
	await page.evaluate(async (id) => {
		await window.app.plugins.enablePluginAndSave(id);
	}, pluginId);
	await page.waitForFunction((id) => Boolean(window.app.plugins.plugins[id]), pluginId);
	assert(await openEditorMenu(page) === 1, "重新启用插件后右键菜单数量不正确");
	await page.evaluate(async (id) => {
		await window.app.plugins.disablePlugin(id);
		await window.app.plugins.enablePluginAndSave(id);
	}, pluginId);
	await page.waitForFunction((id) => Boolean(window.app.plugins.plugins[id]), pluginId);
	assert(await openEditorMenu(page) === 1, "重载插件后出现重复右键菜单项");

	const localOpenAI = await verifyLocalOpenAIChain(page);
	const realLocalMLX = await verifyRealLocalMLXChain(page, isolated.vault, outputDir);
	assert(transcriptionMock.calls.length === 21, `本地转写 mock 请求数量不正确：${transcriptionMock.calls.length}`);
	assert(transcriptionMock.calls.every((call) => call.local && call.multipart), "转写验收出现非本机或非 multipart 请求");
	assert(pageErrors.length === 0, `右键菜单验收出现运行时错误：${pageErrors.join(" | ")}`);
	const summary = {
		pluginVersion: manifest.version,
		runtimePluginVersion: runtimeVersion,
		obsidianVersion: obsidianAsar.version,
		sourceProjectRoot: projectRoot,
		validationEnvironment: "isolated-temporary-vault",
		externalAudioUploads: 0,
		localMockRequests: transcriptionMock.calls.length,
		localOpenAI,
		realLocalMLX,
		checks: {
			uniqueMenuItem: true,
			emptyNote: true,
			uploadConfirmationCancel: true,
			singleAudio: true,
			multipleAudio: true,
			failureTask: true,
			recordingCompletion,
			billing,
			listenerCleanup: true,
			runtimeErrors: pageErrors.length
		},
		durationMs: Date.now() - startedAt,
		generatedAt: new Date().toISOString()
	};
	await writeFile(path.join(outputDir, "summary.json"), `${JSON.stringify(summary, null, "\t")}\n`);
	console.log(`Echo Notes 编辑器右键菜单隔离验收通过：Obsidian ${obsidianAsar.version}`);
	console.log(`本地 mock 请求 ${summary.localMockRequests} 次；外部音频上传 ${summary.externalAudioUploads} 次。`);
} catch (error) {
	console.error(error instanceof Error ? error.stack : error);
	const obsidianOutput = getObsidianOutput();
	if (obsidianOutput) {
		console.error(`隔离 Obsidian 输出：\n${obsidianOutput}`);
	}
	process.exitCode = 1;
} finally {
	if (browser) {
		await browser.close().catch(() => undefined);
	}
	await stopChild(obsidianProcess);
	await transcriptionMock?.close().catch(() => undefined);
	await removeIsolatedProfile(isolatedProfile);
}
