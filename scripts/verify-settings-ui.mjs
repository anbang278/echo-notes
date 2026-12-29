import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { verifyAliyunUpgrade } from "./verify-aliyun-upgrade.mjs";
import { verifyMeetingSense } from "./verify-meetingsense.mjs";
import { verifyLocalAsrLifecycle } from "./verify-local-asr-lifecycle.mjs";
import { verifyWorkspaceAgentUi, verifyWorkspaceOfflineReader } from "./verify-workspace-agent-ui.mjs";
import { verifyMeetingWorkspace } from "./verify-workspace-ui.mjs";
import { verifyRecordingSummary } from "./verify-recording-summary.mjs";
import { verifySettingsLayout } from "./verify-settings-layout.mjs";
import { verifyCoreRecordingStorage, verifyRecordingStorageSettings } from "./verify-recording-storage.mjs";

// 该脚本只用于本地验收，通过隔离的 Obsidian renderer 调用内部 API，不进入插件运行时代码。
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, "..");
const PLUGIN_ID = "echo-notes";
const OBSIDIAN_BINARY = path.resolve(
	process.env.OBSIDIAN_BINARY_PATH ?? "/Applications/Obsidian.app/Contents/MacOS/Obsidian"
);
const OBSIDIAN_DATA_DIR = path.resolve(
	process.env.OBSIDIAN_DATA_DIR ?? path.join(os.homedir(), "Library/Application Support/obsidian")
);
const OUTPUT_DIR = path.resolve(
	process.env.ECHO_NOTES_UI_OUTPUT_DIR ?? path.join(PROJECT_ROOT, "output/playwright/settings-ui")
);
const README_URL = "https://github.com/anbang278/echo-notes/blob/main/README.zh-CN.md";
const EXPECTED_TITLE = "记录行动，构建面向未来的 AI Memory";
const EXPECTED_INTRO =
	"Echo Notes 以录音为入口，将转写与 AI 分析沉淀为 Vault 中可搜索、可链接、可长期复用的 Markdown 上下文，并为未来的 Personal Agent 构建个人记忆。";
const EXPECTED_README_LINK_TEXT = "查看完整设计理念";
const EXPECTED_GUIDE =
	"操作指引：请按下方工作流选择阶段，再进入对应分类完成必要配置。";
const STARTUP_TIMEOUT_MS = 30_000;
const MOBILE_SHELL_CLASS = "echo-notes-verify-mobile-shell";

const MOBILE_SHELL_CSS = `
body.${MOBILE_SHELL_CLASS} .modal-container.mod-dim {
	align-items: stretch !important;
	justify-content: stretch !important;
}

body.${MOBILE_SHELL_CLASS} .modal.mod-settings {
	inset: 0 !important;
	width: 100vw !important;
	height: 100vh !important;
	max-width: none !important;
	max-height: none !important;
	margin: 0 !important;
	border-radius: 0 !important;
	transform: none !important;
}

body.${MOBILE_SHELL_CLASS} .modal.mod-settings .vertical-tabs-container {
	display: block !important;
}

body.${MOBILE_SHELL_CLASS} .modal.mod-settings .vertical-tab-header {
	display: none !important;
}

body.${MOBILE_SHELL_CLASS} .modal.mod-settings .vertical-tab-content-container,
body.${MOBILE_SHELL_CLASS} .modal.mod-settings .vertical-tab-content {
	width: 100% !important;
	max-width: none !important;
	min-width: 0 !important;
}

body.${MOBILE_SHELL_CLASS} .modal.mod-settings .vertical-tab-content {
	padding: 24px 16px !important;
}

body.${MOBILE_SHELL_CLASS} .workspace-split.mod-right-split:not(.is-sidedock-collapsed):has(.echo-notes-task-center) {
	position: fixed !important;
	inset: 0 !important;
	z-index: var(--layer-popover) !important;
	display: flex !important;
	width: 100vw !important;
	max-width: none !important;
	transform: none !important;
}

body.${MOBILE_SHELL_CLASS} .workspace-split.mod-right-split:not(.is-sidedock-collapsed):has(.echo-notes-task-center) > .workspace-tabs {
	width: 100% !important;
	max-width: none !important;
}

body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal button.echo-notes-memory-center-tab,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal button.echo-notes-memory-quick-link,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal button.echo-notes-memory-tool,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal .echo-notes-memory-inbox-bulk-button,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal .echo-notes-memory-inbox-actions button,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal .echo-notes-memory-inbox-empty button,
body.${MOBILE_SHELL_CLASS} .echo-notes-memory-center-modal .echo-notes-memory-relation-suggestion-actions button {
	min-height: 44px !important;
}
`;

// Obsidian 1.13 hides the real <select> used by DropdownComponent and overlays a custom UI.
// Playwright's selectOption needs the native <select> to be visible, so we force opacity on it
// while leaving the .is-measuring helper select untouched.
const DROPDOWN_VISIBILITY_CSS = `
body .modal.mod-settings select.dropdown:not(.is-measuring) {
	opacity: 1 !important;
}
`;

const EXPECTED_OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go";
const EXPECTED_OPENCODE_GO_LEGACY_BASE_URL = "https://opencode.ai/zen/go/v1";
const EXPECTED_OPENCODE_GO_DEFAULT_MODEL = "deepseek-v4.1-flash";
const EXPECTED_OPENCODE_GO_MODELS = [
	{ id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash 1214" },
	{ id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" },
	{ id: "glm-5.3", label: "GLM-5.3" },
	{ id: "grok-4.7", label: "Grok 4.7" },
	{ id: "glm-5.3-flash", label: "GLM-5.3-Flash" },
	{ id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
	{ id: "gpt-6-luna", label: "GPT-6 Luna" },
	{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
	{ id: "kimi-k3", label: "Kimi K3" },
	{ id: "mimo-v2.6-flash", label: "MiMo-V2.6-Flash" },
	{ id: "mimo-v2.6-pro", label: "MiMo-V2.6-Pro" },
	{ id: "minimax-m3", label: "MiniMax-M3" },
	{ id: "minimax-m3.1-flash", label: "MiniMax M3.1 Flash" },
	{ id: "qwen3.8-max", label: "Qwen3.8 Max" },
	{ id: "qwen3.8-flash", label: "Qwen3.8 Flash" },
	{ id: "qwen3.7-plus", label: "Qwen3.7 Plus" },
	{ id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro" },
	{ id: "gemini-4-argon", label: "Gemini 4 Argon" },
	{ id: "hy4", label: "Hy4" },
	{ id: "qwen4-max", label: "Qwen4 Max" },
	{ id: "longcat-2.5", label: "LongCat-2.5" },
	{ id: "step-5", label: "Step 5" },
	{ id: "hy4-flash", label: "Hy4.1 flash" },
	{ id: "glm-5.4", label: "GLM-5.4" },
	{ id: "minimax-m4", label: "MiniMax M4" },
	{ id: "muse-ember-1.1", label: "Muse Ember 1.1" },
	{ id: "deepseek-v4.1-flash-fast", label: "DeepSeek V4.1 Flash 1214 Fast" },
	{ id: "glm-5.3-fast", label: "GLM-5.3 Fast" },
	{ id: "kimi-k3.1-pro-fast", label: "Kimi K3.1 Pro Fast" },
	{ id: "kimi-k3.2-flash", label: "Kimi K3.2 Flash" },
	{ id: "subq-savant-1.4", label: "SubQ Savant 1.4" },
	{ id: "subq-savant-1.5", label: "SubQ Savant 1.5" }
];
const EXCLUDED_OPENCODE_GO_MODEL_IDS = [
	"iceman-contributor-free",
	"beam-contributor",
	"grok-4.5",
	"glm-5.2",
	"glm-5.1",
	"kimi-k2.7-code",
	"kimi-k2.6",
	"mimo-v2.5",
	"mimo-v2.5-pro",
	"minimax-m2.7",
	"qwen3.7-max",
	"qwen3.6-plus",
	"deepseek-v4-flash",
	"hy3",
	"jev-1.14",
	"gemini-decision-1",
	"gpt-6-luna-decision",
	"gemini-decision-2",
	"jev-1.16",
	"text-embedding-3-small",
	"qwen3-embedding-8b",
	"gemini-embedding-2"
];

const VIEWPORTS = [
	{ name: "desktop-1280", width: 1280, height: 900, mobileShell: false, stackedSettings: false },
	{ name: "desktop-768", width: 768, height: 900, mobileShell: false, stackedSettings: true },
	{ name: "mobile-content-375", width: 375, height: 812, mobileShell: true, stackedSettings: true }
];

const THEMES = ["light", "dark"];
const SCREENSHOT_STAGES = [
	{ id: "transcription", section: "转写服务", providerSetting: "服务商" },
	{ id: "analysis", section: "模型配置", providerSetting: "分析服务商" },
	{ id: "memory", section: "模型配置", providerSetting: "记忆服务商" }
];

function assert(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

function transcriptUsesModel(content, model) {
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content ?? "")?.[1];
	return frontmatter?.split(/\r?\n/).some((line) => line === `model: ${model}` || line === `model: "${model}"`) ?? false;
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

async function findLatestObsidianAsar() {
	if (process.env.OBSIDIAN_ASAR_PATH) {
		const explicitPath = path.resolve(process.env.OBSIDIAN_ASAR_PATH);
		await requirePath(explicitPath, "OBSIDIAN_ASAR_PATH");
		const match = path.basename(explicitPath).match(/^obsidian-(\d+\.\d+\.\d+)\.asar$/);
		assert(match, "OBSIDIAN_ASAR_PATH 必须指向 obsidian-x.y.z.asar");
		return { path: explicitPath, version: match[1] };
	}

	await requirePath(OBSIDIAN_DATA_DIR, "Obsidian 数据目录");
	const candidates = (await readdir(OBSIDIAN_DATA_DIR))
		.map((fileName) => ({
			fileName,
			match: fileName.match(/^obsidian-(\d+\.\d+\.\d+)\.asar$/)
		}))
		.filter((candidate) => candidate.match)
		.map((candidate) => ({
			path: path.join(OBSIDIAN_DATA_DIR, candidate.fileName),
			version: candidate.match[1]
		}))
		.sort((left, right) => compareVersions(right.version, left.version));

	assert(
		candidates.length > 0,
		`未在 ${OBSIDIAN_DATA_DIR} 找到 obsidian-x.y.z.asar，请先启动并更新 Obsidian`
	);
	return candidates[0];
}

async function validateWorkspace() {
	// 自动验证只读取当前工程产物；人工安装目录和真实 Vault 配置不参与前置检查。
	const manifestPath = path.join(PROJECT_ROOT, "manifest.json");
	await Promise.all([
		requirePath(OBSIDIAN_BINARY, "Obsidian 可执行文件"),
		requirePath(manifestPath, "插件 manifest"),
		requirePath(path.join(PROJECT_ROOT, "main.js"), "插件构建产物 main.js"),
		requirePath(path.join(PROJECT_ROOT, "styles.css"), "插件样式 styles.css")
	]);
	return JSON.parse(await readFile(manifestPath, "utf8"));
}

async function prepareOutputDirectory() {
	await mkdir(OUTPUT_DIR, { recursive: true });
	const entries = await readdir(OUTPUT_DIR, { withFileTypes: true });
	await Promise.all(
		entries
			.filter(
				(entry) =>
					entry.isFile() &&
					(entry.name === "summary.json" || /^(?:settings|getting-started|task-center|memory-review|memory-relation|memory-context|google-transcribe)-[a-z0-9-]+\.png$/.test(entry.name))
			)
			.map((entry) => rm(path.join(OUTPUT_DIR, entry.name), { force: true }))
	);
}

async function reservePort() {
	const server = createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert(address && typeof address === "object", "无法分配本地 CDP 端口");
	const { port } = address;
	await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return port;
}

async function startMemoryProviderMock() {
	const calls = [];
	let failSecondChunkOnce = true;
	const server = createHttpServer((request, response) => {
		const bodyChunks = [];
		request.on("data", (chunk) => bodyChunks.push(chunk));
		request.on("end", () => {
			try {
				assert(request.method === "POST", "Memory mock 只接受 POST");
				assert(request.url === "/v1/chat/completions", `Memory mock 收到未知路径：${request.url}`);
				const body = JSON.parse(Buffer.concat(bodyChunks).toString("utf8"));
				const systemMessage = body.messages?.find((message) => message.role === "system")?.content ?? "";
				const userMessage = body.messages?.find((message) => message.role === "user")?.content ?? "";
				assert(
					systemMessage.includes("evidenceQuote 只能逐字复制 <echo-memory-source> 标签内部的文本"),
					"Memory 系统提示未限定 evidenceQuote 的证据边界"
				);
				assert(
					userMessage.includes("<echo-memory-metadata>") &&
					userMessage.includes("</echo-memory-metadata>") &&
					userMessage.includes("不得作为 evidenceQuote"),
					"Memory 运行元数据未与证据源隔离"
				);
				const chunkMatch = /分块：(\d+)\/(\d+)/.exec(userMessage);
				const sourceMatch = /<echo-memory-source>\n([\s\S]*?)\n<\/echo-memory-source>/.exec(userMessage);
				assert(chunkMatch && sourceMatch, "Memory mock 请求缺少分块或来源数据");
				const chunkIndex = Number(chunkMatch[1]);
				const totalChunks = Number(chunkMatch[2]);
				calls.push({ chunkIndex, totalChunks });
				if (chunkIndex === 2 && failSecondChunkOnce) {
					failSecondChunkOnce = false;
					response.writeHead(500, { "content-type": "application/json" });
					response.end(JSON.stringify({ error: { message: "isolated failure" } }));
					return;
				}
				const sourceText = sourceMatch[1];
				const evidenceQuote = sourceText.slice(0, 48).trim();
				const result = {
					assertions: [
						...(chunkIndex === 1 ? [{
							subjectType: "user",
							subjectName: "测试用户",
							category: "background",
							memoryType: "fact",
							proposedTier: "long_term",
							predicate: "身份为",
							value: "本次会话的初始化用户",
							confidence: 0.9,
							evidenceQuote: "初始化用户：测试用户"
						}] : []),
						{
							subjectType: "user",
							subjectName: "测试用户",
							category: "other",
							memoryType: "experience",
							proposedTier: "working",
							predicate: `隔离分块 ${chunkIndex}`,
							value: `已完成第 ${chunkIndex}/${totalChunks} 块验证`,
							confidence: 0.9,
							evidenceQuote
						}
					]
				};
				response.writeHead(200, {
					"content-type": "application/json",
					"x-request-id": `memory-mock-${chunkIndex}`
				});
				response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
			} catch (error) {
				response.writeHead(500, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
			}
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert(address && typeof address === "object", "无法启动 Memory mock 服务");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		calls,
		close: async () => {
			if (!server.listening) {
				return;
			}
			await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	};
}

async function startSiliconFlowTranscriptionMock() {
	const calls = [];
	let holdNext = false;
	let nextResponse = { status: 200, body: { text: "Speaker 1: 本地 Mock 转写正文。", segments: [{ speaker: "A", text: "不应额外解析" }] } };
	const queuedResponses = [];
	let heldResponse = null;
	const server = createHttpServer(async (request, response) => {
		try {
			assert(request.method === "POST" && request.url === "/v1/audio/transcriptions", "SiliconFlow Mock 收到非转写请求");
			assert(request.headers.authorization === "Bearer isolated-mock-key", "Mock 请求没有使用本次任务的测试密钥快照");
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const form = await new Request("http://127.0.0.1/", {
				method: "POST",
				headers: { "content-type": request.headers["content-type"] },
				body: Buffer.concat(chunks)
			}).formData();
			const model = form.get("model");
			const file = form.get("file");
			assert(typeof model === "string" && file?.size > 44, "multipart 必须包含纯 model 与有效 file");
			assert([...form.keys()].every((key) => key === "model" || key === "file"), "请求添加了未经确认的转写参数");
			calls.push({ model, audioBytes: file.size });
			const responseSpec = queuedResponses.shift() ?? nextResponse;
			const send = () => {
				response.writeHead(responseSpec.status, {
					"content-type": "application/json",
					"x-siliconcloud-trace-id": `local-mock-${calls.length}`
				});
				response.end(JSON.stringify(responseSpec.body));
			};
			if (holdNext) {
				holdNext = false;
				heldResponse = send;
			} else {
				send();
			}
		} catch (error) {
			response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert(address && typeof address === "object", "无法启动 SiliconFlow Mock 服务");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		calls,
		hold: () => { holdNext = true; },
		release: () => { heldResponse?.(); heldResponse = null; },
		respondWith: (status, body) => { nextResponse = { status, body }; },
		queueResponses: (...responses) => { queuedResponses.push(...responses); },
		waitForCalls: async (count) => {
			const deadline = Date.now() + 10_000;
			while (calls.length < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			assert(calls.length >= count, `SiliconFlow Mock 等待 ${count} 次调用超时`);
		},
		close: async () => {
			heldResponse?.();
			if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	};
}

async function createIsolatedProfile(obsidianAsar) {
	const profileDir = await mkdtemp(path.join(os.tmpdir(), "echo-notes-settings-ui-"));
	const validationVault = path.join(profileDir, "vault");
	const validationPluginDir = path.join(validationVault, ".obsidian/plugins", PLUGIN_ID);
	await mkdir(validationPluginDir, { recursive: true });
	await Promise.all([
		copyFile(path.join(PROJECT_ROOT, "main.js"), path.join(validationPluginDir, "main.js")),
		copyFile(path.join(PROJECT_ROOT, "styles.css"), path.join(validationPluginDir, "styles.css")),
		copyFile(path.join(PROJECT_ROOT, "manifest.json"), path.join(validationPluginDir, "manifest.json")),
		writeFile(
			path.join(validationVault, ".obsidian/community-plugins.json"),
			`${JSON.stringify([PLUGIN_ID], null, "\t")}\n`,
			"utf8"
		),
		writeFile(
			path.join(validationVault, ".obsidian/app.json"),
			`${JSON.stringify({ promptDelete: false }, null, "\t")}\n`,
			"utf8"
		)
	]);

	const vaultId = createHash("sha256").update(validationVault).digest("hex").slice(0, 16);
	const profileConfig = {
		vaults: {
			[vaultId]: {
				path: validationVault,
				ts: Date.now(),
				open: true
			}
		},
		frame: "custom",
		updateDisabled: true
	};

	await writeFile(
		path.join(profileDir, "obsidian.json"),
		`${JSON.stringify(profileConfig, null, "\t")}\n`,
		"utf8"
	);
	await copyFile(obsidianAsar.path, path.join(profileDir, path.basename(obsidianAsar.path)));
	return { profileDir, validationVault };
}

function launchObsidian(profileDir, port) {
	const child = spawn(
		OBSIDIAN_BINARY,
		[
			`--user-data-dir=${profileDir}`,
			`--remote-debugging-port=${port}`,
			"--window-size=1280,900",
			"--no-first-run"
		],
		{
			cwd: PROJECT_ROOT,
			env: { ...process.env, ECHO_NOTES_MEETINGSENSE_ORIGINS: "https://asr.echo-notes.test,https://second.echo-notes.test" },
			stdio: ["ignore", "pipe", "pipe"]
		}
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
	const deadline = Date.now() + STARTUP_TIMEOUT_MS;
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
			// Renderer 启动期间端口暂不可用，继续轮询。
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`等待 Obsidian CDP renderer 超时（${STARTUP_TIMEOUT_MS} ms）`);
}

async function reloadPlugin(page) {
	await page.waitForFunction(
		() => Boolean(window.app?.plugins && window.app?.setting),
		undefined,
		{ timeout: STARTUP_TIMEOUT_MS }
	);
	await page.waitForFunction(
		(pluginId) => Boolean(window.app?.workspace?.layoutReady && window.app?.plugins?.manifests?.[pluginId]),
		PLUGIN_ID,
		{ timeout: STARTUP_TIMEOUT_MS }
	);
	const result = await page.evaluate(async (pluginId) => {
		const obsidianApp = window.app;
		if (!obsidianApp.plugins.plugins[pluginId]) {
			await obsidianApp.plugins.setEnable(true);
			await obsidianApp.plugins.enablePluginAndSave(pluginId);
		}
		return {
			manifest: Boolean(obsidianApp.plugins.manifests[pluginId]),
			loaded: Boolean(obsidianApp.plugins.plugins[pluginId]),
			enabled: obsidianApp.plugins.isEnabled(pluginId)
		};
	}, PLUGIN_ID);
	assert(
		result.manifest && result.loaded && result.enabled,
		`Echo Notes 重载后未处于启用状态：${JSON.stringify(result)}`
	);
}

async function restartPlugin(page) {
	await page.evaluate(async (pluginId) => {
		const obsidianApp = window.app;
		if (obsidianApp.plugins.plugins[pluginId]) {
			await obsidianApp.plugins.disablePlugin(pluginId);
		}
		await obsidianApp.plugins.enablePluginAndSave(pluginId);
	}, PLUGIN_ID);
	await reloadPlugin(page);
}

async function openSettings(page) {
	await disableSettingsPopout(page);
	await page.addStyleTag({ content: DROPDOWN_VISIBILITY_CSS });
	await page.evaluate(async (pluginId) => {
		window.app.setting.open();
		await window.app.setting.openTabById(pluginId);
	}, PLUGIN_ID);
	await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
}

async function disableSettingsPopout(page) {
	await page.evaluate(() => {
		const setting = window.app.setting;
		if (setting && typeof setting.shouldUsePopout === "function") {
			// Obsidian 1.13+ opens Settings in a separate popout window on desktop.
			// For automated UI verification, force it back to the in-window modal so the
			// existing page-based assertions and screenshots work without needing to
			// attach to a second renderer target.
			setting.shouldUsePopout = () => false;
		}
	});
}

async function captureGettingStartedInitialLayouts(page) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			const metrics = await page.evaluate(() => {
				const taskCenter = document.querySelector(".echo-notes-task-center");
				const guide = taskCenter?.querySelector(".echo-notes-getting-started-guide");
				const tabs = [...(taskCenter?.querySelectorAll('[role="tab"]') ?? [])];
				const steps = [...(guide?.querySelectorAll(".echo-notes-getting-started-progress-step") ?? [])];
				const guideRect = guide?.getBoundingClientRect();
				return {
					innerWidth: window.innerWidth,
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					taskCenterOverflow: taskCenter
						? taskCenter.scrollWidth - taskCenter.clientWidth
						: Number.POSITIVE_INFINITY,
					guideOverflow: guide ? guide.scrollWidth - guide.clientWidth : Number.POSITIVE_INFINITY,
					guideFits: Boolean(guideRect) && guideRect.left >= -1 && guideRect.right <= window.innerWidth + 1,
					stepCount: steps.length,
					stepsFit: steps.every((step) => step.scrollWidth <= step.clientWidth + 1),
					modalCount: document.querySelectorAll(".echo-notes-getting-started-modal-shell").length,
					tabLabels: tabs.map((tab) => tab.textContent?.trim()),
					selectedTab: tabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent?.trim(),
					taskCardCount: taskCenter?.querySelectorAll(".echo-notes-task-card").length ?? 0
				};
			});
			const context = `getting-started/${viewport.name}/${theme}`;
			assert(metrics.innerWidth === viewport.width, `${context} 的 viewport 宽度不匹配`);
			assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
			assert(metrics.taskCenterOverflow <= 1, `${context} 任务中心出现横向溢出`);
			assert(metrics.guideOverflow <= 1 && metrics.guideFits, `${context} 新人边栏超出可视区域`);
			assert(metrics.stepCount === 3 && metrics.stepsFit, `${context} 三阶段边栏布局不完整`);
			assert(metrics.modalCount === 0, `${context} 仍出现新人弹窗`);
			assert(
				JSON.stringify(metrics.tabLabels) === JSON.stringify(["新人指引", "任务列表"]) &&
				metrics.selectedTab === "新人指引" &&
				metrics.taskCardCount === 0,
				`${context} 未只显示新人指引：${JSON.stringify(metrics)}`
			);
			const fileName = `getting-started-initial-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.locator(".echo-notes-task-center").screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 5_000, `${fileName} 截图可能为空白`);
			results.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}
	return results;
}

async function captureTaskCenterLayouts(page) {
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.__taskCenterUiOriginalTasks = plugin.taskCenter.getTasks();
		const now = Date.now();
		plugin.taskCenter.restoreTasks([
			{
				id: "ui-running-transcription",
				kind: "transcription",
				title: "转写产品评审录音",
				status: "running",
				stage: "正在转写第 2/4 段",
				provider: "siliconflow",
				model: "FunAudioLLM/SenseVoiceSmall",
				targetPath: "Echo Notes/Transcripts/2026-08-10-产品评审会议-长文件名.transcript.md",
				sourcePath: "01 项目/录音/2026-08-10-产品评审会议-长文件名.m4a",
				bytes: 18_874_368,
				currentSegment: 2,
				totalSegments: 4,
				traceId: "trace-ui-running-20260810",
				createdAt: now - 94_000,
				updatedAt: now
			},
			{
				id: "ui-failed-analysis",
				kind: "analysis",
				title: "生成产品评审纪要",
				status: "failed",
				stage: "等待 AI 分析返回",
				provider: "aliyun-bailian",
				model: "deepseek-v4-pro",
				targetPath: "Echo Notes/Transcripts/2026-08-10-产品评审会议-长文件名.transcript.md",
				sourcePath: "Echo Notes/Transcripts/2026-08-10-产品评审会议-长文件名.transcript.md",
				error: "请求超时，请检查网络与服务商配置后重试。",
				traceId: "trace-ui-failed-20260810",
				createdAt: now - 420_000,
				updatedAt: now - 1_000,
				completedAt: now - 1_000
			},
			{
				id: "ui-success-memory",
				kind: "memory",
				title: "提取候选记忆",
				status: "success",
				stage: "3 条候选记忆已写入",
				provider: "aliyun-bailian",
				model: "deepseek-v4-pro",
				targetPath: "Echo Memory/Candidates/2026-08-10-产品评审会议.md",
				outputPath: "Echo Memory/Candidates/2026-08-10-产品评审会议.md",
				createdAt: now - 620_000,
				updatedAt: now - 2_000,
				completedAt: now - 2_000
			}
		]);
	}, PLUGIN_ID);

	const taskCenter = page.locator(".echo-notes-task-center");
	await taskCenter.getByRole("tab", { name: "任务列表", exact: true }).click();
	await taskCenter.locator(".echo-notes-task-card").first().waitFor({ state: "visible" });
	await taskCenter.getByRole("tab", { name: "任务列表", exact: true }).press("ArrowLeft");
	await taskCenter.locator(".echo-notes-getting-started-guide").waitFor({ state: "visible" });
	await page.waitForFunction(() => document.activeElement?.id === "echo-notes-task-center-tab-guide");
	await taskCenter.getByRole("tab", { name: "新人指引", exact: true }).press("ArrowRight");
	await taskCenter.locator(".echo-notes-task-card").first().waitFor({ state: "visible" });
	await page.waitForFunction(() => document.activeElement?.id === "echo-notes-task-center-tab-tasks");
	const results = [];
	for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await taskCenter.locator(".echo-notes-task-details").first().evaluate((details) => {
				details.open = true;
			});
			const metrics = await page.evaluate(() => {
				const center = document.querySelector(".echo-notes-task-center");
				const cards = [...(center?.querySelectorAll(".echo-notes-task-card") ?? [])];
				const cardLayouts = cards.map((card) => {
					const main = card.querySelector(".echo-notes-task-card-main");
					const actions = card.querySelector(".echo-notes-task-card-actions");
					const mainRect = main?.getBoundingClientRect();
					const actionsRect = actions?.getBoundingClientRect();
					return {
						flow: getComputedStyle(card).flexDirection,
						actionsBelowContent: Boolean(mainRect && actionsRect) && actionsRect.top >= mainRect.bottom - 1
					};
				});
				const statuses = [...(center?.querySelectorAll(".echo-notes-task-status.echo-notes-status-indicator") ?? [])];
				const pathValues = [...(center?.querySelectorAll(".echo-notes-task-meta-item.is-path .echo-notes-task-meta-value") ?? [])];
				const tabs = [...(center?.querySelectorAll('[role="tab"]') ?? [])];
				return {
					innerWidth: window.innerWidth,
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					centerOverflow: center ? center.scrollWidth - center.clientWidth : Number.POSITIVE_INFINITY,
					cardCount: cards.length,
					cardsFit: cards.every((card) => card.scrollWidth <= card.clientWidth + 1),
					cardLayouts,
					selectedTab: tabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent?.trim(),
					selectedTabControlsPanel: tabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.getAttribute("aria-controls"),
					visiblePanelId: center?.querySelector('[role="tabpanel"]:not([hidden])')?.id,
					guideCount: center?.querySelectorAll(".echo-notes-getting-started-guide").length ?? 0,
					statusCount: statuses.length,
					statusTones: statuses.map((status) => status.getAttribute("data-status-tone")),
					statusesComplete: statuses.every((status) =>
						Boolean(status.querySelector(".echo-notes-status-indicator-icon svg")) &&
						Boolean(status.querySelector(".echo-notes-status-indicator-text")?.textContent?.trim())
					),
					detailOpen: Boolean(center?.querySelector(".echo-notes-task-details[open]")),
					pathValues: pathValues.map((value) => value.textContent?.trim()),
					pathTitles: pathValues.map((value) => value.getAttribute("title")),
					diagnosticExportButtonCount: center?.querySelectorAll('[aria-label="导出诊断包"]').length ?? 0
				};
			});
			const context = `task-center/${viewport.name}/${theme}`;
			assert(metrics.innerWidth === viewport.width, `${context} 的 viewport 宽度不匹配`);
			assert(metrics.documentOverflow <= 1 && metrics.centerOverflow <= 1, `${context} 出现横向溢出`);
			assert(metrics.cardCount === 3 && metrics.cardsFit, `${context} 任务卡片尺寸异常`);
			assert(
				metrics.cardLayouts.every((layout) => layout.flow === "column" && layout.actionsBelowContent),
				`${context} 窄任务中心仍将操作按钮挤在正文右侧：${JSON.stringify(metrics.cardLayouts)}`
			);
			assert(
				metrics.selectedTab === "任务列表" &&
				metrics.selectedTabControlsPanel === metrics.visiblePanelId &&
				metrics.guideCount === 0,
				`${context} 页签 ARIA 或分区显隐错误：${JSON.stringify(metrics)}`
			);
			assert(
				metrics.statusCount === 3 &&
				metrics.statusesComplete &&
				JSON.stringify(metrics.statusTones) === JSON.stringify(["running", "failed", "success"]),
				`${context} 状态未同时包含图标和文字：${JSON.stringify(metrics)}`
			);
			assert(metrics.detailOpen, `${context} 任务详情未能展开`);
			assert(metrics.diagnosticExportButtonCount === 3, `${context} 未为每张任务卡提供导出诊断包操作`);
			assert(
				metrics.pathValues.every((value) => value && !value.includes("/")) &&
				metrics.pathTitles.every((value) => value?.includes("/")),
				`${context} 路径摘要或完整路径提示不正确：${JSON.stringify(metrics)}`
			);
			const fileName = `task-center-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await taskCenter.screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 5_000, `${fileName} 截图可能为空白`);
			results.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}

	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.taskCenter.restoreTasks(plugin.__taskCenterUiOriginalTasks ?? []);
		delete plugin.__taskCenterUiOriginalTasks;
	}, PLUGIN_ID);
	await taskCenter.getByRole("tab", { name: "新人指引", exact: true }).click();
	await taskCenter.locator(".echo-notes-getting-started-guide").waitFor({ state: "visible" });
	return results;
}

async function verifyDiagnosticPackageUi(page) {
	const layouts = [];
	await page.locator('[data-settings-stage="transcription"]').click();
	await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
	const setting = await getActiveSetting(page, "保留脱敏诊断记录");
	assert(await setting.isVisible(), "自动化与日志中未显示诊断留存设置");
	assert(await setting.getByRole("button", { name: "导出近期诊断包", exact: true }).isVisible(), "未显示近期诊断包导出按钮");
	assert(await setting.locator('[aria-label="清空已保存的诊断记录"]').isVisible(), "未显示清空诊断记录操作");

	await setting.getByRole("button", { name: "导出近期诊断包", exact: true }).click();
	const modal = page.locator(".modal").filter({ hasText: "导出 Echo Notes 诊断包" });
	await modal.waitFor({ state: "visible" });
	assert(await modal.getByText("不会自动上传", { exact: false }).isVisible(), "导出弹窗缺少本地生成说明");
	assert(await modal.getByText("音频、API Key、鉴权头", { exact: false }).isVisible(), "导出弹窗缺少隐私确认说明");
	const toggles = modal.locator('input[type="checkbox"]');
	assert(await toggles.count() === 3, "导出弹窗必须提供三项独立的可选内容开关");
	for (let index = 0; index < await toggles.count(); index += 1) {
		assert(!(await toggles.nth(index).isChecked()), "诊断包的可选内容必须默认关闭");
	}
	await modal.getByRole("button", { name: "取消", exact: true }).click();
	await modal.waitFor({ state: "hidden" });
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		await plugin.exportDiagnosticPackage({
			includeTranscript: false,
			includeAnalyses: false,
			includeMemoryCandidate: false
		});
	}, PLUGIN_ID);
	const completedModal = page.locator(".modal").filter({ hasText: "诊断包已生成" });
	await completedModal.waitFor({ state: "visible" });
	const expectedRevealLabel = process.platform === "darwin"
		? "在访达中打开"
		: process.platform === "win32"
			? "在文件资源管理器中打开"
			: "在文件管理器中打开";
	assert(
		await completedModal.getByRole("button", { name: expectedRevealLabel, exact: true }).isVisible(),
		`诊断包完成弹窗未显示 ${expectedRevealLabel} 操作`
	);
	assert(
		await completedModal.getByText("会在系统文件管理器中定位并选中此诊断包。", { exact: true }).isVisible(),
		"诊断包完成弹窗未说明定位行为"
	);
	await completedModal.getByRole("button", { name: "关闭", exact: true }).click();
	await completedModal.waitFor({ state: "hidden" });

	for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await page.locator('[data-settings-stage="transcription"]').click();
			await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
			const metrics = await setting.evaluate((element) => {
				const rect = element.getBoundingClientRect();
				const parent = element.closest(".echo-notes-settings-section-panel");
				return {
					settingWidth: rect.width,
					settingOverflow: element.scrollWidth - element.clientWidth,
					panelOverflow: parent ? parent.scrollWidth - parent.clientWidth : Number.POSITIVE_INFINITY,
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
				};
			});
			const context = `diagnostic-package/${viewport.name}/${theme}`;
			assert(metrics.settingWidth > 0, `${context} 未渲染诊断留存设置`);
			assert(metrics.settingOverflow <= 1 && metrics.panelOverflow <= 1 && metrics.documentOverflow <= 1, `${context} 出现横向溢出`);
			const fileName = `settings-diagnostic-package-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.locator(".modal.mod-settings").screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
			layouts.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}
	return layouts;
}

async function verifyRealtimeStatusIndicator(page) {
	const metrics = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const originalRecording = plugin.activeRealtimeRecording;
		if (originalRecording) {
			throw new Error("实时录音状态 UI fixture 发现已有活动录音");
		}
		plugin.activeRealtimeRecording = {
			startedAt: Date.now() - 7_000,
			streamingState: { connectionStatus: "测试连接" }
		};
		plugin.updateRealtimeUi();
		const statusEl = plugin.realtimeStatusEl;
		const result = {
			visible: Boolean(statusEl) && statusEl.style.display !== "none",
			tone: statusEl?.getAttribute("data-status-tone"),
			hasIcon: Boolean(statusEl?.querySelector(".echo-notes-status-indicator-icon svg")),
			text: statusEl?.querySelector(".echo-notes-status-indicator-text")?.textContent?.trim() ?? ""
		};
		plugin.activeRealtimeRecording = originalRecording;
		plugin.updateRealtimeUi();
		return result;
	}, PLUGIN_ID);
	assert(metrics.visible, "实时录音状态栏 fixture 未显示");
	assert(metrics.tone === "running", `实时录音状态栏未使用进行中状态：${JSON.stringify(metrics)}`);
	assert(metrics.hasIcon && metrics.text, `实时录音状态栏缺少图标或文字：${JSON.stringify(metrics)}`);
	return metrics;
}

async function captureGettingStartedGuideLayouts(page, phase) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			const taskCenter = page.locator(".echo-notes-task-center");
			await taskCenter.waitFor({ state: "visible" });
			const metrics = await page.evaluate(() => {
				const content = document.querySelector(".echo-notes-getting-started-guide");
				const steps = [...(content?.querySelectorAll(".echo-notes-getting-started-progress-step") ?? [])];
				const buttons = [...(content?.querySelectorAll("button") ?? [])];
				const contentRect = content?.getBoundingClientRect();
				return {
					innerWidth: window.innerWidth,
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
					contentFits: Boolean(contentRect) && contentRect.left >= -1 && contentRect.right <= window.innerWidth + 1,
					stepCount: steps.length,
					stepsFit: steps.every((step) => step.scrollWidth <= step.clientWidth + 1),
					buttonsFit: buttons.every((button) => {
						const rect = button.getBoundingClientRect();
						return Boolean(contentRect && rect.left >= contentRect.left - 1 && rect.right <= contentRect.right + 1);
					}),
					hotkeyRowsFit: [...(content?.querySelectorAll(".echo-notes-getting-started-hotkey-row") ?? [])]
						.every((row) => row.scrollWidth <= row.clientWidth + 1)
				};
			});
			const context = `getting-started-${phase}/${viewport.name}/${theme}`;
			assert(metrics.innerWidth === viewport.width, `${context} 的 viewport 宽度不匹配`);
			assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
			assert(metrics.contentOverflow <= 1, `${context} 新人边栏内容出现横向溢出`);
			assert(metrics.contentFits, `${context} 新人边栏超出 viewport`);
			assert(metrics.stepCount === 3 && metrics.stepsFit, `${context} 三阶段进度布局不完整`);
			assert(metrics.buttonsFit && metrics.hotkeyRowsFit, `${context} 控件超出新人边栏`);
			const fileName = `getting-started-${phase}-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await taskCenter.screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 5_000, `${fileName} 截图可能为空白`);
			results.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}
	return results;
}

async function inspectSettingsSpotlight(
	page,
	{
		targetName,
		stepLabel,
		actionLabel,
		actionDisabled = false,
		secondaryActionLabel = null,
		expectFocus = true
	}
) {
	const layer = page.locator(".echo-notes-settings-spotlight-layer");
	await layer.waitFor({ state: "visible" });
	if (expectFocus) {
		await page.waitForFunction((expectedTargetName) => {
			const target = document.querySelector(`[data-echo-notes-guide-target="${expectedTargetName}"]`);
			const popover = document.querySelector(".echo-notes-settings-spotlight-popover");
			return Boolean(
				document.activeElement &&
				((target?.contains(document.activeElement) ?? false) || (popover?.contains(document.activeElement) ?? false))
			);
		}, targetName);
	}
	await page.waitForFunction((expectedTargetName) => {
		const target = document.querySelector(`[data-echo-notes-guide-target="${expectedTargetName}"]`);
		const popover = document.querySelector(".echo-notes-settings-spotlight-popover");
		const targetRect = target?.getBoundingClientRect();
		const popoverRect = popover?.getBoundingClientRect();
		if (!target || !targetRect || !popoverRect) {
			return false;
		}
		const targetCenterElement = document.elementFromPoint(
			targetRect.left + targetRect.width / 2,
			targetRect.top + targetRect.height / 2
		);
		return Boolean(
			targetRect.width > 0 &&
			targetRect.height > 0 &&
			targetRect.bottom > 0 &&
			targetRect.top < window.innerHeight &&
			targetCenterElement &&
			(target.contains(targetCenterElement) || targetCenterElement.contains(target)) &&
			popoverRect.left >= -1 &&
			popoverRect.right <= window.innerWidth + 1 &&
			popoverRect.top >= -1 &&
			popoverRect.bottom <= window.innerHeight + 1
		);
	}, targetName);
	const metrics = await page.evaluate(
		({ expectedTargetName, expectedStepLabel }) => {
			const spotlightLayers = [...document.querySelectorAll(".echo-notes-settings-spotlight-layer")];
			const spotlightLayer = spotlightLayers[0];
			const popover = spotlightLayer?.querySelector(".echo-notes-settings-spotlight-popover");
			const target = document.querySelector(`[data-echo-notes-guide-target="${expectedTargetName}"]`);
			const action = popover?.querySelector(".echo-notes-settings-spotlight-action");
			const secondaryAction = popover?.querySelector(".echo-notes-settings-spotlight-secondary-action");
			const close = popover?.querySelector(".echo-notes-settings-spotlight-close");
			const footerButtons = [...(popover?.querySelectorAll(".echo-notes-settings-spotlight-footer button") ?? [])];
			const description = popover?.querySelector(".echo-notes-settings-spotlight-description");
			const describedElement = description?.id
				? document.querySelector(`[aria-describedby~="${description.id}"]`)
				: null;
			const targetRect = target?.getBoundingClientRect();
			const popoverRect = popover?.getBoundingClientRect();
			const targetCenterElement = targetRect
				? document.elementFromPoint(
					targetRect.left + targetRect.width / 2,
					targetRect.top + targetRect.height / 2
				)
				: null;
			const overlapWidth = targetRect && popoverRect
				? Math.max(0, Math.min(targetRect.right, popoverRect.right) - Math.max(targetRect.left, popoverRect.left))
				: Number.POSITIVE_INFINITY;
			const overlapHeight = targetRect && popoverRect
				? Math.max(0, Math.min(targetRect.bottom, popoverRect.bottom) - Math.max(targetRect.top, popoverRect.top))
				: Number.POSITIVE_INFINITY;
			return {
				layerCount: spotlightLayers.length,
				maskCount: spotlightLayer?.querySelectorAll(".echo-notes-settings-spotlight-mask").length ?? 0,
				step: spotlightLayer?.getAttribute("data-spotlight-step"),
				stepLabel: popover?.querySelector(".echo-notes-settings-spotlight-step")?.textContent?.trim(),
				targetFound: Boolean(target),
				targetHighlighted: target?.classList.contains("is-echo-notes-spotlight-target") ?? false,
				targetVisible: Boolean(
					targetRect &&
					targetRect.width > 0 &&
					targetRect.height > 0 &&
					targetRect.bottom > 0 &&
					targetRect.top < window.innerHeight
				),
				targetCenterInteractive: Boolean(
					target && targetCenterElement &&
					(target.contains(targetCenterElement) || targetCenterElement.contains(target))
				),
				popoverVisible: Boolean(
					popoverRect &&
					popoverRect.width > 0 &&
					popoverRect.height > 0 &&
					popoverRect.left >= -1 &&
					popoverRect.right <= window.innerWidth + 1 &&
					popoverRect.top >= -1 &&
					popoverRect.bottom <= window.innerHeight + 1
				),
				popoverOverflow: popover ? popover.scrollWidth - popover.clientWidth : Number.POSITIVE_INFINITY,
				targetPopoverOverlap: overlapWidth * overlapHeight,
				targetRect: targetRect ? {
					left: targetRect.left,
					top: targetRect.top,
					right: targetRect.right,
					bottom: targetRect.bottom,
					width: targetRect.width,
					height: targetRect.height
				} : null,
				popoverRect: popoverRect ? {
					left: popoverRect.left,
					top: popoverRect.top,
					right: popoverRect.right,
					bottom: popoverRect.bottom,
					width: popoverRect.width,
					height: popoverRect.height
				} : null,
				viewport: { width: window.innerWidth, height: window.innerHeight },
				actionLabel: action?.textContent?.trim(),
				actionDisabled: action?.hasAttribute("disabled") ?? false,
				secondaryActionLabel: secondaryAction?.textContent?.trim() ?? null,
				footerButtonCount: footerButtons.length,
				footerButtonsFit: footerButtons.every((button) => (
					button.scrollWidth <= button.clientWidth + 1 &&
					button.getBoundingClientRect().right <= (popoverRect?.right ?? Number.NEGATIVE_INFINITY) + 1
				)),
				closeVisible: Boolean(close && close.getBoundingClientRect().width > 0),
				descriptionLinked: Boolean(describedElement && description && describedElement.getAttribute("aria-describedby")?.split(/\s+/).includes(description.id)),
				focusInside: Boolean(
					document.activeElement &&
					((target?.contains(document.activeElement) ?? false) || (popover?.contains(document.activeElement) ?? false))
				),
				documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				expectedStepLabel
			};
		},
		{ expectedTargetName: targetName, expectedStepLabel: stepLabel }
	);
	const context = `Spotlight/${targetName}/${stepLabel}`;
	assert(metrics.layerCount === 1, `${context} 应只有一个引导层`);
	assert(metrics.maskCount === 4, `${context} 应使用四块遮罩留出可交互目标`);
	assert(metrics.stepLabel === stepLabel, `${context} 步骤标签不正确：${metrics.stepLabel ?? "缺失"}`);
	assert(metrics.targetFound && metrics.targetHighlighted, `${context} 未解析到稳定引导锚点`);
	assert(metrics.targetVisible && metrics.targetCenterInteractive, `${context} 目标未保持可见、可交互`);
	assert(metrics.popoverVisible && metrics.popoverOverflow <= 1, `${context} 提示卡溢出或不可见`);
	assert(
		metrics.targetPopoverOverlap <= 1,
		`${context} 提示卡遮挡目标控件：${JSON.stringify({
			targetRect: metrics.targetRect,
			popoverRect: metrics.popoverRect,
			viewport: metrics.viewport,
			overlap: metrics.targetPopoverOverlap
		})}`
	);
	assert(metrics.actionLabel === actionLabel, `${context} 操作标签不正确`);
	assert(metrics.actionDisabled === actionDisabled, `${context} 操作可用状态不正确`);
	assert(metrics.secondaryActionLabel === secondaryActionLabel, `${context} 次操作标签不正确`);
	assert(
		metrics.footerButtonCount === (secondaryActionLabel ? 2 : 1),
		`${context} 页脚按钮数量不正确`
	);
	assert(metrics.footerButtonsFit, `${context} 页脚按钮文字裁切或溢出`);
	assert(metrics.closeVisible, `${context} 缺少可见关闭按钮`);
	assert(metrics.descriptionLinked, `${context} aria-describedby 关系无效`);
	if (expectFocus) {
		assert(metrics.focusInside, `${context} 初始焦点未落在目标或提示卡中`);
	}
	assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
	return metrics;
}

async function verifySettingsSpotlightFocusOrder(page, targetName) {
	const target = page.locator(`[data-echo-notes-guide-target="${targetName}"] input[type="password"]`);
	await target.focus();
	for (const expectedSelector of [
		".echo-notes-settings-spotlight-secondary-action",
		".echo-notes-settings-spotlight-action",
		".echo-notes-settings-spotlight-close"
	]) {
		await page.keyboard.press("Tab");
		assert(
			await page.locator(expectedSelector).evaluate((element) => element === document.activeElement),
			`Spotlight 焦点未按预期移动到 ${expectedSelector}`
		);
	}
	await page.keyboard.press("Shift+Tab");
	assert(
		await page.locator(".echo-notes-settings-spotlight-action").evaluate(
			(element) => element === document.activeElement
		),
		"Spotlight Shift+Tab 未返回主操作"
	);
}

async function captureSettingsSpotlightLayouts(page, phase, expectation) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await page.locator(`[data-echo-notes-guide-target="${expectation.targetName}"]`).evaluate((target) => {
				target.scrollIntoView({ block: "center", inline: "nearest", behavior: "auto" });
			});
			await page.waitForTimeout(200);
			const metrics = await inspectSettingsSpotlight(page, { ...expectation, expectFocus: false });
			const fileName = `settings-spotlight-${phase}-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 10_000, `${fileName} 截图可能为空白`);
			results.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}
	return results;
}


async function verifyGettingStarted(page) {
	const guide = page.locator(".echo-notes-getting-started-guide");
	await guide.waitFor({ state: "visible" });
	const semantics = await page.evaluate((pluginId) => {
		const section = document.querySelector(".echo-notes-getting-started-guide");
		const title = section?.querySelector(".echo-notes-getting-started-guide-title");
		const toggle = section?.querySelector(".echo-notes-getting-started-guide-toggle");
		const plugin = window.app.plugins.plugins[pluginId];
		return {
			modalCount: document.querySelectorAll(".echo-notes-getting-started-modal-shell").length,
			title: title?.textContent?.trim(),
			labelledBy: section?.getAttribute("aria-labelledby"),
			titleId: title?.id,
			copy: section?.querySelector(".echo-notes-getting-started-guide-copy")?.textContent?.trim(),
			steps: [...(section?.querySelectorAll(".echo-notes-getting-started-progress-step-copy > span:first-child") ?? [])]
				.map((step) => step.textContent?.trim()),
			expanded: toggle?.getAttribute("aria-expanded"),
			inRightSidebar: Boolean(section?.closest(".mod-right-split")),
			mainLeafCount: document.querySelectorAll(".workspace-split.mod-root .workspace-leaf").length,
			status: plugin.settings.gettingStartedState.status,
			schemaVersion: plugin.settings.gettingStartedState.schemaVersion,
			stateJson: JSON.stringify(plugin.settings.gettingStartedState)
		};
	}, PLUGIN_ID);
	assert(semantics.modalCount === 0, "首次启用不应显示新人弹窗");
	assert(semantics.title === "开始使用 Echo Notes", "新人边栏标题不正确");
	assert(semantics.labelledBy === semantics.titleId && Boolean(semantics.titleId), "新人边栏 ARIA 标题关系无效");
	assert(semantics.copy?.includes("Obsidian SecretStorage"), "新人边栏缺少密钥存储说明");
	assert(
		JSON.stringify(semantics.steps) === JSON.stringify(["第一次转写", "快捷转写与分析", "记忆准入"]),
		"新人边栏三阶段标签不正确"
	);
	assert(semantics.expanded === "true", "未完成新人边栏首次打开时应展开");
	assert(semantics.inRightSidebar && semantics.mainLeafCount > 0, "新人指引未在右侧栏打开或主编辑区不可用");
	assert(semantics.status === "in-progress" && semantics.schemaVersion === 3, "新人状态未迁移到 schema v3");
	assert(!/api.?key|secret|sk-/i.test(semantics.stateJson), "新人状态包含密钥或 Secret 字段");

	const trustButton = page.locator(".modal-container.mod-confirmation:visible")
		.getByRole("button", { name: "信任仓库作者并启用插件", exact: true });
	if (await trustButton.count()) {
		await trustButton.click();
		await page.waitForFunction((pluginId) => Boolean(window.app.plugins.plugins[pluginId]), PLUGIN_ID);
		await page.evaluate(() => window.app.setting.close());
		await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
		await guide.waitFor({ state: "visible" });
	}
	const blockingConfirmations = await page.locator(".modal-container.mod-confirmation:visible").allTextContents();
	assert(blockingConfirmations.length === 0, `新人边栏被意外确认框阻塞：${blockingConfirmations.join(" | ")}`);
	const initialLayouts = await captureGettingStartedInitialLayouts(page);
	await setViewportMode(page, VIEWPORTS[0], "light");
	await guide.getByRole("heading", { name: "配置转写服务", exact: true }).waitFor({ state: "visible" });
	assert(await guide.getByText("0/3", { exact: true }).isVisible(), "新人边栏初始章节进度不正确");
	assert((await page.locator(".echo-notes-getting-started-checklist").count()) === 0, "任务中心旧新人清单仍存在");

	await disableSettingsPopout(page);
	await guide.getByRole("button", { name: "去配置", exact: true }).click();
	await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
	await inspectSettingsSpotlight(page, {
		targetName: "transcription-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	const providerSpotlightLayouts = await captureSettingsSpotlightLayouts(page, "provider-v2", {
		targetName: "transcription-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await setViewportMode(page, VIEWPORTS[0], "light");
	await page.keyboard.press("Escape");
	await page.locator(".echo-notes-settings-spotlight-layer").waitFor({ state: "detached" });
	assert(await page.locator(".modal.mod-settings").isVisible(), "Escape 不应关闭设置窗口");
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "配置转写服务", exact: true }).waitFor({ state: "visible" });

	await guide.getByRole("button", { name: "去配置", exact: true }).click();
	await inspectSettingsSpotlight(page, {
		targetName: "transcription-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.locator(".echo-notes-settings-spotlight-action").click();
	await inspectSettingsSpotlight(page, {
		targetName: "transcription-api-key",
		stepLabel: "2/2",
		actionLabel: "返回新人指引",
		secondaryActionLabel: "留在设置"
	});
	const apiKeySpotlightLayouts = await captureSettingsSpotlightLayouts(page, "api-key-v2", {
		targetName: "transcription-api-key",
		stepLabel: "2/2",
		actionLabel: "返回新人指引",
		secondaryActionLabel: "留在设置"
	});
	await setViewportMode(page, VIEWPORTS[0], "light");
	await verifySettingsSpotlightFocusOrder(page, "transcription-api-key");
	const stayInSettingsBefore = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const target = document.querySelector('[data-echo-notes-guide-target="transcription-api-key"]');
		const scrollContainer = document.querySelector(".modal.mod-settings .vertical-tab-content-container");
		return {
			activeStage: plugin.settingTab?.activeSettingsStage,
			activeSection: plugin.settingTab?.activeTranscriptionSettingsSection,
			targetTop: target?.getBoundingClientRect().top,
			scrollTop: scrollContainer?.scrollTop
		};
	}, PLUGIN_ID);
	await page.getByRole("button", { name: "留在设置", exact: true }).click();
	await page.locator(".echo-notes-settings-spotlight-layer").waitFor({ state: "detached" });
	assert(await page.locator(".modal.mod-settings").isVisible(), "留在设置后设置窗口被意外关闭");
	const stayInSettingsAfter = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const target = document.querySelector('[data-echo-notes-guide-target="transcription-api-key"]');
		const scrollContainer = document.querySelector(".modal.mod-settings .vertical-tab-content-container");
		return {
			activeGuide: plugin.settingTab?.activeSettingsGuide ?? null,
			activeStage: plugin.settingTab?.activeSettingsStage,
			activeSection: plugin.settingTab?.activeTranscriptionSettingsSection,
			targetTop: target?.getBoundingClientRect().top,
			scrollTop: scrollContainer?.scrollTop,
			targetHighlighted: target?.classList.contains("is-echo-notes-spotlight-target") ?? false
		};
	}, PLUGIN_ID);
	assert(
		stayInSettingsAfter.activeGuide === null &&
		stayInSettingsAfter.activeStage === stayInSettingsBefore.activeStage &&
		stayInSettingsAfter.activeSection === stayInSettingsBefore.activeSection &&
		Math.abs((stayInSettingsAfter.targetTop ?? 0) - (stayInSettingsBefore.targetTop ?? 0)) <= 1 &&
		Math.abs((stayInSettingsAfter.scrollTop ?? 0) - (stayInSettingsBefore.scrollTop ?? 0)) <= 1 &&
		!stayInSettingsAfter.targetHighlighted,
		`留在设置未保持当前位置或未清理 Spotlight：${JSON.stringify({
			before: stayInSettingsBefore,
			after: stayInSettingsAfter
		})}`
	);
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "配置转写服务", exact: true }).waitFor({ state: "visible" });
	assert((await page.locator(".echo-notes-settings-spotlight-layer").count()) === 0, "退出设置后仍残留 Spotlight");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		await plugin.saveApiKey(plugin.settings.offlineTranscription.provider, "ui-test-transcription-key");
		plugin.__gettingStartedOriginalRecorderCheck = plugin.isOfficialAudioRecorderEnabled;
		plugin.isOfficialAudioRecorderEnabled = () => false;
		plugin.settings.gettingStartedState = {
			schemaVersion: 3,
			status: "in-progress",
			step: "recorder",
			practiceStage: "idle",
			chapters: {
				first: { outcome: "pending" },
				shortcut: { outcome: "pending" },
				memory: { outcome: "pending" }
			},
			firstShownAt: Date.now()
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "启用 Obsidian 核心录音机", exact: true }).waitFor({ state: "visible" });
	assert(await guide.getByRole("button", { name: "立即启用", exact: true }).isVisible(), "核心录音机步骤缺少启用操作");
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.isOfficialAudioRecorderEnabled = () => null;
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	assert(await guide.getByRole("button", { name: "打开核心插件设置", exact: true }).isVisible(), "核心录音机内部 API 缺失时未提供设置降级入口");
	assert(await guide.getByRole("button", { name: "我已手动开启", exact: true }).isVisible(), "核心录音机状态不可读时未提供手动确认");
	assert(await guide.getByRole("button", { name: "重新检测", exact: true }).isVisible(), "核心录音机状态不可读时未提供重新检测");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.isOfficialAudioRecorderEnabled = plugin.__gettingStartedOriginalRecorderCheck;
		delete plugin.__gettingStartedOriginalRecorderCheck;
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			step: "first-practice",
			practiceStage: "idle",
			experienceNotePath: undefined,
			recorderManuallyConfirmedAt: Date.now()
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "任务一：完成第一次转写", exact: true }).waitFor({ state: "visible" });
	await guide.getByRole("button", { name: "跳过此阶段", exact: true }).click();
	assert(
		await guide.getByText("跳过后不会生成本阶段的新人产物，但会解锁下一阶段。之后仍可再学一次。", { exact: true }).isVisible(),
		"第一次点击跳过未显示边栏内确认"
	);
	await guide.getByRole("button", { name: "取消", exact: true }).click();
	assert(await guide.getByRole("button", { name: "跳过此阶段", exact: true }).isVisible(), "取消跳过后未恢复阶段操作");
	const firstPracticeLayouts = await captureGettingStartedGuideLayouts(page, "first-practice");
	await setViewportMode(page, VIEWPORTS[0], "light");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			step: "analysis",
			practiceStage: "idle",
			chapters: {
				...plugin.settings.gettingStartedState.chapters,
				first: { outcome: "completed" }
			},
			experienceNotePath: "Echo Notes 首次体验.md",
			firstAudioPath: "Recordings/first.webm",
			firstTranscriptPath: "Recordings/first.transcript.md",
			firstSuccessfulTranscriptionAt: Date.now(),
			firstChapterAcknowledgedAt: Date.now()
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "配置 AI 分析", exact: true }).waitFor({ state: "visible" });
	await guide.getByRole("button", { name: "去配置", exact: true }).click();
	await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
	await page.waitForTimeout(100);
	const analysisGuideState = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		return {
			activeGuide: plugin.settingTab?.activeSettingsGuide ?? null,
			activeStage: plugin.settingTab?.activeSettingsStage ?? null,
			analysisEnabled: plugin.settings.analysisEnabled,
			layerCount: document.querySelectorAll(".echo-notes-settings-spotlight-layer").length,
			enableTargetCount: document.querySelectorAll('[data-echo-notes-guide-target="analysis-enabled"]').length
		};
	}, PLUGIN_ID);
	assert(analysisGuideState.layerCount === 1, `AI 分析配置引导未建立：${JSON.stringify(analysisGuideState)}`);
	await inspectSettingsSpotlight(page, {
		targetName: "analysis-enabled",
		stepLabel: "准备步骤",
		actionLabel: "开启后继续",
		actionDisabled: true
	});
	await page.locator('[data-echo-notes-guide-target="analysis-enabled"] .checkbox-container').click();
	await inspectSettingsSpotlight(page, {
		targetName: "analysis-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.locator(".echo-notes-settings-spotlight-mask").evaluateAll((masks) => {
		const visibleMask = masks.find((mask) => {
			const rect = mask.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		}) ?? masks[0];
		visibleMask?.click();
	});
	await page.locator(".echo-notes-settings-spotlight-layer").waitFor({ state: "detached" });
	assert(await page.locator(".modal.mod-settings").isVisible(), "点击 Spotlight 遮罩不应关闭设置窗口");
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "配置 AI 分析", exact: true }).waitFor({ state: "visible" });

	await guide.getByRole("button", { name: "去配置", exact: true }).click();
	await inspectSettingsSpotlight(page, {
		targetName: "analysis-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.locator(".echo-notes-settings-spotlight-action").click();
	await inspectSettingsSpotlight(page, {
		targetName: "analysis-api-key",
		stepLabel: "2/2",
		actionLabel: "返回新人指引",
		secondaryActionLabel: "留在设置"
	});
	await page.keyboard.press("Escape");
	await page.locator(".echo-notes-settings-spotlight-layer").waitFor({ state: "detached" });
	assert(await page.locator(".modal.mod-settings").isVisible(), "API Key 步骤按 Escape 不应关闭设置窗口");
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "配置 AI 分析", exact: true }).waitFor({ state: "visible" });

	const conflictCommandInfo = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		await plugin.saveAnalysisApiKey("ui-test-analysis-key");
		plugin.settings.analysisEnabled = true;
		const template = plugin.settings.analysisTemplates.find((candidate) => candidate.enabled) ?? plugin.settings.analysisTemplates[0];
		template.enabled = true;
		const manager = window.app.hotkeyManager;
		for (const commandId of [
			"audio-recorder:start",
			"audio-recorder:stop",
			`${pluginId}:transcribe-all-audio-files-in-current-note`
		]) {
			manager.setHotkeys(commandId, []);
		}
		const conflictCommand = Object.entries(window.app.commands.commands)
			.find(([commandId]) => !commandId.includes("audio-recorder") && !commandId.includes(pluginId));
		if (conflictCommand) {
			manager.setHotkeys(conflictCommand[0], [{ modifiers: ["Ctrl", "Shift"], key: "R" }]);
		}
		await manager.save();
		plugin.settings.officialRecorderStartHotkey = null;
		plugin.settings.officialRecorderStopHotkey = null;
		plugin.settings.transcribeAllAudioHotkey = null;
		delete plugin.settings.gettingStartedState.hotkeysManuallyConfirmedAt;
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
		return conflictCommand
			? {
				id: conflictCommand[0],
				label: conflictCommand[1]?.name ?? conflictCommand[0],
				hotkeys: manager.getHotkeys(conflictCommand[0])
			}
			: null;
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "配置三组快捷键", exact: true }).waitFor({ state: "visible" });
	assert(
		await guide.getByText(
			"Mac 统一推荐：Control+L 开始录音，Control+S 停止录音，Control+Z 转写。",
			{ exact: true }
		).isVisible(),
		"Mac 新人快捷键推荐提示缺失"
	);
	const recommendedHotkeyLabels = await guide
		.locator(".echo-notes-getting-started-hotkey-capture")
		.allTextContents();
	assert(
		JSON.stringify(recommendedHotkeyLabels) === JSON.stringify(["Ctrl+L", "Ctrl+S", "Ctrl+Z"]),
		`Mac 新人快捷键未按统一组合预填：${JSON.stringify(recommendedHotkeyLabels)}`
	);
	const hotkeyLayouts = await captureGettingStartedGuideLayouts(page, "hotkeys");
	await setViewportMode(page, VIEWPORTS[0], "light");
	const captureButtons = guide.locator(".echo-notes-getting-started-hotkey-capture");
	const captureHotkey = async (index, hotkey) => {
		await captureButtons.nth(index).click();
		await page.waitForFunction(() => document.activeElement?.classList.contains("is-recording"));
		await page.keyboard.press(hotkey);
	};
	await captureHotkey(0, "Control+Shift+R");
	if (conflictCommandInfo) {
		const conflictLocator = guide.locator(".echo-notes-getting-started-hotkey-conflict");
		const conflictText = await conflictLocator.count() > 0 ? await conflictLocator.first().textContent() : null;
		const conflictDebug = await page.evaluate(({ pluginId, commandId }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			const taskCenterView = window.app.workspace.getLeavesOfType("echo-notes-task-center")[0]?.view;
			const draft = taskCenterView?.gettingStartedGuide?.hotkeyDraft ?? null;
			return {
				draft,
				conflicts: draft ? plugin.getGettingStartedHotkeyConflicts(draft) : null,
				commandHotkeys: window.app.hotkeyManager.getHotkeys(commandId)
			};
		}, { pluginId: PLUGIN_ID, commandId: conflictCommandInfo.id });
		assert(
			conflictText?.includes(conflictCommandInfo.label),
			`快捷键草稿未实时显示全局冲突：${JSON.stringify({ conflictCommandInfo, conflictText, conflictDebug })}`
		);
		assert(
			await conflictLocator.first().getAttribute("role") === "status" &&
			await conflictLocator.first().getAttribute("aria-live") === "polite" &&
			await conflictLocator.first().getAttribute("data-status-tone") === "warning" &&
			await conflictLocator.first().locator(".echo-notes-status-indicator-icon svg").count() === 1 &&
			Boolean((await conflictLocator.first().locator(".echo-notes-status-indicator-text").textContent())?.trim()),
			"新人快捷键冲突提示缺少可访问状态播报"
		);
		assert(
			await guide.getByRole("button", { name: "保存并继续", exact: true }).isDisabled(),
			"新人快捷键与其他命令冲突时保存按钮仍可用"
		);
		await page.evaluate(async ({ pluginId, commandId }) => {
			window.app.hotkeyManager.setHotkeys(commandId, []);
			await window.app.hotkeyManager.save();
			window.app.plugins.plugins[pluginId].notifyGettingStartedChanged();
		}, { pluginId: PLUGIN_ID, commandId: conflictCommandInfo.id });
		await conflictLocator.waitFor({ state: "detached" });
	}
	await captureHotkey(1, "Control+Shift+R");
	assert(await guide.getByText("三组快捷键不能重复，请重新录入。", { exact: true }).isVisible(), "重复快捷键未被阻止");
	assert(await guide.getByRole("button", { name: "保存并继续", exact: true }).isDisabled(), "重复快捷键时保存按钮仍可用");
	await captureHotkey(1, "Control+Shift+S");
	await captureHotkey(2, "Control+Shift+T");
	assert(
		await guide.getByRole("button", { name: "保存并继续", exact: true }).isEnabled(),
		"合法新人快捷键组合未恢复保存能力"
	);
	await page.evaluate(() => {
		window.app.hotkeyManager.__echoNotesOriginalSave = window.app.hotkeyManager.save;
		window.app.hotkeyManager.save = async () => {
			throw new Error("模拟快捷键批量保存失败");
		};
	});
	await guide.getByRole("button", { name: "保存并继续", exact: true }).click();
	await page.waitForTimeout(100);
	const rollbackState = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const commandIds = [
			"audio-recorder:start",
			"audio-recorder:stop",
			`${pluginId}:transcribe-all-audio-files-in-current-note`
		];
		return {
			managerHotkeys: commandIds.map((commandId) => window.app.hotkeyManager.getHotkeys(commandId)),
			settingsHotkeys: [
				plugin.settings.officialRecorderStartHotkey,
				plugin.settings.officialRecorderStopHotkey,
				plugin.settings.transcribeAllAudioHotkey
			]
		};
	}, PLUGIN_ID);
	assert(
		rollbackState.managerHotkeys.every((hotkeys) => hotkeys.length === 0) &&
		rollbackState.settingsHotkeys.every((hotkey) => hotkey === null),
		`快捷键批量保存失败后未完整回滚：${JSON.stringify(rollbackState)}`
	);
	await page.evaluate(() => {
		window.app.hotkeyManager.save = window.app.hotkeyManager.__echoNotesOriginalSave;
		delete window.app.hotkeyManager.__echoNotesOriginalSave;
	});
	await guide.getByRole("button", { name: "保存并继续", exact: true }).click();
	await guide.getByRole("heading", { name: "任务二：快捷转写并生成 AI 分析", exact: true }).waitFor({ state: "visible" });

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			step: "shortcut-practice",
			practiceStage: "waiting-for-shortcut-audio",
			shortcutPracticeStartedAt: Date.now()
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	assert(await guide.getByText("等待你用快捷键开始和停止录音", { exact: true }).isVisible(), "快捷键实操等待状态不正确");
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			practiceStage: "waiting-for-shortcut-transcription",
			shortcutAudioPath: "Recordings/shortcut.webm"
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	assert(
		await guide.getByText(
			"录音已保存，请按 Ctrl+Shift+T 转写当前笔记全部音频",
			{ exact: true }
		).isVisible(),
		"录音保存后未显示具体转写快捷键提示"
	);

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.memoryInitialized = true;
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			step: "memory",
			practiceStage: "idle",
			chapters: {
				first: { outcome: "completed" },
				shortcut: { outcome: "completed" },
				memory: { outcome: "pending" }
			},
			shortcutAudioPath: "Recordings/shortcut.webm",
			shortcutTranscriptPath: "getting-started-ui.transcript.md",
			memorySourceTranscriptPath: "getting-started-ui.transcript.md",
			firstSuccessfulAnalysisAt: Date.now(),
			shortcutChapterAcknowledgedAt: Date.now()
		};
		if (!window.app.vault.getAbstractFileByPath("getting-started-ui.transcript.md")) {
			await window.app.vault.create("getting-started-ui.transcript.md", "# UI 验证转写稿\n\n无敏感内容。\n");
		}
		await plugin.saveMemoryApiKey("");
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "任务三：提取并审核第一份记忆", exact: true }).waitFor({ state: "visible" });
	await guide.getByRole("button", { name: "配置模型连接", exact: true }).click();
	await inspectSettingsSpotlight(page, {
		targetName: "memory-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.locator(".echo-notes-settings-spotlight-close").click();
	await page.locator(".echo-notes-settings-spotlight-layer").waitFor({ state: "detached" });
	assert(await page.locator(".modal.mod-settings").isVisible(), "Spotlight 关闭按钮不应关闭设置窗口");
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "任务三：提取并审核第一份记忆", exact: true }).waitFor({ state: "visible" });

	await guide.getByRole("button", { name: "配置模型连接", exact: true }).click();
	await inspectSettingsSpotlight(page, {
		targetName: "memory-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.evaluate(() => window.app.setting.close());
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "任务三：提取并审核第一份记忆", exact: true }).waitFor({ state: "visible" });

	await guide.getByRole("button", { name: "配置模型连接", exact: true }).click();
	await inspectSettingsSpotlight(page, {
		targetName: "memory-provider",
		stepLabel: "1/2",
		actionLabel: "下一步"
	});
	await page.locator(".echo-notes-settings-spotlight-action").click();
	await inspectSettingsSpotlight(page, {
		targetName: "memory-api-key",
		stepLabel: "2/2",
		actionLabel: "返回新人指引",
		secondaryActionLabel: "留在设置"
	});
	await page.getByRole("button", { name: "返回新人指引", exact: true }).click();
	await page.locator(".modal.mod-settings").waitFor({ state: "detached" });
	await guide.getByRole("heading", { name: "任务三：提取并审核第一份记忆", exact: true }).waitFor({ state: "visible" });
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		await plugin.saveMemoryApiKey("ui-test-memory-key");
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("button", { name: "提取候选记忆", exact: true }).waitFor({ state: "visible" });
	await page.waitForFunction(() => document.querySelectorAll(".notice").length === 0, undefined, { timeout: 10_000 });
	const memoryLayouts = await captureGettingStartedGuideLayouts(page, "memory");
	await setViewportMode(page, VIEWPORTS[0], "light");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			status: "completed",
			step: "completed",
			practiceStage: "completed",
			chapters: {
				first: { outcome: "completed" },
				shortcut: { outcome: "completed" },
				memory: { outcome: "completed" }
			},
			firstSuccessfulMemoryAt: Date.now(),
			memoryCandidatePath: "Echo Memory/Candidates/first.md",
			completedAt: Date.now()
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	assert(await guide.getByText("3/3", { exact: true }).isVisible(), "完成摘要章节进度不正确");
	assert(
		(await guide.getByRole("button", { name: "展开新人指引", exact: true }).getAttribute("aria-expanded")) === "false",
		"三阶段完成后新人边栏未默认折叠"
	);
	await page.evaluate(async (pluginId) => {
		await window.app.commands.executeCommandById(`${pluginId}:open-getting-started`);
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "三阶段新人旅程已结束", exact: true }).waitFor({ state: "visible" });
	assert(
		(await guide.getByRole("button", { name: "收起新人指引", exact: true }).getAttribute("aria-expanded")) === "true",
		"新人指引命令未重新展开完成摘要"
	);
	await guide.getByRole("button", { name: /第一次转写/ }).click();
	await guide.getByRole("heading", { name: "第一次转写已完成", exact: true }).waitFor({ state: "visible" });
	assert(await guide.getByRole("button", { name: "再学一次", exact: true }).isVisible(), "已完成阶段缺少再学一次操作");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.gettingStartedState = {
			...plugin.settings.gettingStartedState,
			chapters: {
				...plugin.settings.gettingStartedState.chapters,
				first: { outcome: "skipped", skippedAt: Date.now() }
			}
		};
		await plugin.saveSettings();
		plugin.notifyGettingStartedChanged();
	}, PLUGIN_ID);
	await guide.getByRole("heading", { name: "第一次转写已跳过", exact: true }).waitFor({ state: "visible" });
	await guide.getByRole("button", { name: "再学一次", exact: true }).click();
	await guide.getByText("正在复习：第一次转写", { exact: true }).waitFor({ state: "visible" });
	assert(await guide.getByRole("button", { name: "结束本次复习", exact: true }).isVisible(), "复习状态缺少退出操作");
	await guide.getByRole("button", { name: "结束本次复习", exact: true }).click();
	await guide.getByRole("heading", { name: "第一次转写已跳过", exact: true }).waitFor({ state: "visible" });
	assert((await page.locator(".echo-notes-getting-started-checklist").count()) === 0, "任务中心仍渲染旧新人清单");
	assert((await page.locator(".echo-notes-getting-started-modal-shell").count()) === 0, "完成阶段仍出现新人弹窗");

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.analysisEnabled = false;
		plugin.settings.gettingStartedState = {
			schemaVersion: 3,
			status: "not-started",
			step: "transcription",
			practiceStage: "idle",
			chapters: {
				first: { outcome: "pending" },
				shortcut: { outcome: "pending" },
				memory: { outcome: "pending" }
			}
		};
		await plugin.saveSettings();
		await plugin.maybeOpenGettingStartedGuide();
	}, PLUGIN_ID);
	await guide.getByRole("button", { name: "稍后", exact: true }).click();
	await guide.waitFor({ state: "detached" });
	const dismissedState = await page.evaluate((pluginId) => ({
		...window.app.plugins.plugins[pluginId].settings.gettingStartedState
	}), PLUGIN_ID);
	assert(dismissedState.status === "dismissed", "稍后操作未持久停止自动提醒");
	await page.evaluate(async (pluginId) => {
		await window.app.plugins.plugins[pluginId].maybeOpenGettingStartedGuide();
	}, PLUGIN_ID);
	assert((await page.locator(".echo-notes-getting-started-guide").count()) === 0, "已稍后的新人边栏被自动重新打开");
	await page.evaluate(async (pluginId) => {
		await window.app.commands.executeCommandById(`${pluginId}:open-getting-started`);
	}, PLUGIN_ID);
	await guide.waitFor({ state: "visible" });
	const resumedState = await page.evaluate((pluginId) => ({
		...window.app.plugins.plugins[pluginId].settings.gettingStartedState
	}), PLUGIN_ID);
	assert(resumedState.status === "in-progress", "新人指引命令未恢复已稍后的流程");
	await guide.getByRole("button", { name: "跳过此阶段", exact: true }).click();
	await guide.getByRole("button", { name: "确认跳过", exact: true }).click();
	await guide.getByRole("heading", { name: "配置 AI 分析", exact: true }).waitFor({ state: "visible" });
	const skippedFirstState = await page.evaluate((pluginId) => ({
		...window.app.plugins.plugins[pluginId].settings.gettingStartedState
	}), PLUGIN_ID);
	assert(skippedFirstState.chapters.first.outcome === "skipped", "确认跳过后未持久化第一阶段状态");
	assert(
		await guide.getByText("1/3", { exact: true }).isVisible(),
		"跳过阶段未计入新人旅程进度"
	);
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.analysisEnabled = false;
		plugin.settings.memoryInitialized = false;
		plugin.settings.memoryEnabled = false;
		await plugin.saveSettings();
		plugin.settingTab?.showDestination("transcription-service");
	}, PLUGIN_ID);

	return {
		initialLayouts,
		guideLayouts: [...firstPracticeLayouts, ...hotkeyLayouts, ...memoryLayouts],
		spotlightLayouts: [...providerSpotlightLayouts, ...apiKeySpotlightLayouts]
	};
}

async function verifyDeclarativeSettingsCompatibility(page) {
	const result = await page.evaluate((pluginId) => {
		const settingTab = window.app.setting.pluginTabs.find((tab) => tab.id === pluginId);
		if (!settingTab || typeof settingTab.getSettingDefinitions !== "function") {
			return { error: "未找到 Echo Notes 设置页声明式定义" };
		}

		const definition = settingTab
			.getSettingDefinitions()
			.find((candidate) => typeof candidate.render === "function");
		if (!definition) {
			return { error: "未找到 Echo Notes 自定义 render 定义" };
		}

		const previousStage = settingTab.activeSettingsStage;
		const previousTranscriptionSection = settingTab.activeTranscriptionSettingsSection;
		settingTab.activeSettingsStage = "transcription";
		settingTab.activeTranscriptionSettingsSection = "service";
		const scratchEl = document.body.createDiv({ cls: "echo-notes-declarative-settings-test" });
		scratchEl.style.position = "fixed";
		scratchEl.style.left = "-10000px";
		scratchEl.style.top = "0";
		scratchEl.style.width = "900px";
		const frameworkStyleEl = document.createElement("style");
		frameworkStyleEl.textContent = `
.echo-notes-declarative-settings-test .setting-item {
	display: grid;
	grid-template-columns: repeat(5, minmax(0, 1fr));
	column-gap: 16px;
	align-items: start;
}`;
		frameworkStyleEl.textContent += `
.echo-notes-declarative-settings-test .echo-notes-settings-shell {
	padding: 0;
	border: 0;
}`;
		document.head.append(frameworkStyleEl);
		const groupEl = scratchEl.createDiv({ cls: "setting-group-list" });
		const beforeEl = groupEl.createDiv({ cls: "echo-notes-framework-sentinel-before" });
		const settingEl = groupEl.createDiv({ cls: "setting-item" });
		const afterEl = groupEl.createDiv({ cls: "echo-notes-framework-sentinel-after" });

		const cleanup = definition.render({ settingEl }, { listEl: groupEl });
		const hostEl = settingEl.querySelector(":scope > .echo-notes-settings-definition-host");
		const introEl = hostEl?.querySelector(".echo-notes-settings-intro");
		const workflowEl = hostEl?.querySelector(".echo-notes-settings-workflow");
		const initialPanelEl = hostEl?.querySelector(".echo-notes-settings-panel:not([hidden])");
		const hostRect = hostEl?.getBoundingClientRect();
		const introRect = introEl?.getBoundingClientRect();
		const workflowRect = workflowEl?.getBoundingClientRect();
		const initialPanelRect = initialPanelEl?.getBoundingClientRect();
		const rowStyle = getComputedStyle(settingEl);
		const initial = {
			introCount: settingEl.querySelectorAll(".echo-notes-settings-intro").length,
			workflowCount: settingEl.querySelectorAll(".echo-notes-settings-workflow").length,
			panelCount: settingEl.querySelectorAll(".echo-notes-settings-panel").length,
			directChildCount: settingEl.childElementCount,
			parentPreserved:
				groupEl.contains(beforeEl) &&
				groupEl.contains(settingEl) &&
				groupEl.contains(afterEl) &&
				groupEl.children.length === 3,
			orphanHeading: settingEl.textContent?.includes("Echo Notes settings") ?? false,
			rowClass: settingEl.classList.contains("echo-notes-settings-definition-row"),
			hostClass: hostEl?.classList.contains("echo-notes-settings-definition-host") ?? false,
			hostClassNotOnRow: !settingEl.classList.contains("echo-notes-settings-definition-host"),
			rowDisplay: getComputedStyle(settingEl).display,
			rowBackgroundColor: rowStyle.backgroundColor,
			rowBackgroundImage: rowStyle.backgroundImage,
			rowBorderRadius: rowStyle.borderRadius,
			rowBoxShadow: rowStyle.boxShadow,
			verticalFlow: Boolean(
				introRect &&
				workflowRect &&
				initialPanelRect &&
				introRect.bottom <= workflowRect.top + 1 &&
				workflowRect.bottom <= initialPanelRect.top + 1
			),
			panelFillsHost: Boolean(
				hostRect && initialPanelRect && Math.abs(hostRect.width - initialPanelRect.width) <= 1
			)
		};

		const outputTabEl = [...settingEl.querySelectorAll("button.echo-notes-settings-section-tab")]
			.find((button) => button.textContent?.trim() === "输出规则");
		outputTabEl?.click();
		const outputSelectedBeforeRefresh = outputTabEl?.getAttribute("aria-selected") === "true";
		settingEl.querySelector('[data-settings-stage="analysis"]')?.click();
		const analysisSelectedBeforeRefresh =
			settingEl.querySelector('[data-settings-stage="analysis"]')?.getAttribute("aria-selected") === "true";
		const analysisPanelEl = settingEl.querySelector(".echo-notes-settings-panel:not([hidden])");
		const analysisToggleEl = analysisPanelEl?.querySelector(".checkbox-container");
		const analysisPanelRect = analysisPanelEl?.getBoundingClientRect();
		const analysisToggleRect = analysisToggleEl?.getBoundingClientRect();
		const controlContained = Boolean(
			analysisPanelEl &&
			analysisToggleEl &&
			analysisPanelRect &&
			analysisToggleRect &&
			analysisPanelEl.contains(analysisToggleEl) &&
			analysisToggleRect.left >= analysisPanelRect.left - 1 &&
			analysisToggleRect.right <= analysisPanelRect.right + 1 &&
			analysisToggleRect.top >= analysisPanelRect.top - 1 &&
			analysisToggleRect.bottom <= analysisPanelRect.bottom + 1
		);
		if (typeof settingTab.refreshSettings === "function") {
			settingTab.refreshSettings();
		}
		const afterRefresh = {
			introCount: settingEl.querySelectorAll(".echo-notes-settings-intro").length,
			directChildCount: settingEl.childElementCount,
			sameHost: settingEl.querySelector(":scope > .echo-notes-settings-definition-host") === hostEl,
			analysisSelected:
				settingEl.querySelector('[data-settings-stage="analysis"]')?.getAttribute("aria-selected") === "true",
			outputSelected: [...settingEl.querySelectorAll("button.echo-notes-settings-section-tab")]
				.some((button) => button.textContent?.trim() === "输出规则" && button.getAttribute("aria-selected") === "true"),
			parentPreserved:
				groupEl.contains(beforeEl) &&
				groupEl.contains(settingEl) &&
				groupEl.contains(afterEl) &&
				groupEl.children.length === 3
		};

		if (typeof cleanup === "function") {
			cleanup();
		}
		const cleanupResult = {
			hostRemoved: !settingEl.contains(hostEl),
			rowEmpty: settingEl.childElementCount === 0,
			rowClassRemoved: !settingEl.classList.contains("echo-notes-settings-definition-row"),
			activeHostReleased: settingTab.settingsContainerEl === null
		};
		settingTab.activeSettingsStage = previousStage;
		settingTab.activeTranscriptionSettingsSection = previousTranscriptionSection;
		frameworkStyleEl.remove();
		scratchEl.remove();

		return {
			initial,
			analysisSelectedBeforeRefresh,
			outputSelectedBeforeRefresh,
			controlContained,
			afterRefresh,
			cleanupResult
		};
	}, PLUGIN_ID);

	assert(!result.error, result.error ?? "声明式设置兼容验证失败");
	assert(result.initial.introCount === 1, "声明式入口应渲染一个引导区");
	assert(result.initial.workflowCount === 1, "声明式入口应渲染一个工作流");
	assert(result.initial.panelCount === 3, "声明式入口应渲染三个已启用阶段面板");
	assert(result.initial.directChildCount === 1, "声明式框架行应只有一个 Echo Notes 内容根节点");
	assert(result.initial.parentPreserved, "声明式入口不得清空 Obsidian 管理的父分组或相邻节点");
	assert(!result.initial.orphanHeading, "声明式入口不得留下孤立的 Echo Notes settings 标题");
	assert(result.initial.rowClass, "声明式入口缺少框架行兼容样式类");
	assert(result.initial.hostClass, "声明式入口缺少独立内容宿主样式类");
	assert(result.initial.hostClassNotOnRow, "声明式内容宿主不得与 Obsidian 框架行共用同一节点");
	assert(result.initial.rowDisplay === "block", `声明式框架行应为块级布局，实际为 ${result.initial.rowDisplay}`);
	assert(
		result.initial.rowBackgroundColor === "rgba(0, 0, 0, 0)" || result.initial.rowBackgroundColor === "transparent",
		`声明式框架行背景应透明，实际为 ${result.initial.rowBackgroundColor}`
	);
	assert(result.initial.rowBackgroundImage === "none", `声明式框架行不应有背景图片，实际为 ${result.initial.rowBackgroundImage}`);
	assert(result.initial.rowBorderRadius === "0px", `声明式框架行不应有圆角，实际为 ${result.initial.rowBorderRadius}`);
	assert(result.initial.rowBoxShadow === "none", `声明式框架行不应有阴影，实际为 ${result.initial.rowBoxShadow}`);
	assert(result.initial.verticalFlow, "声明式入口的引导区、工作流和面板应纵向排列");
	assert(result.initial.panelFillsHost, "声明式入口的活动面板应填满内容宿主宽度");
	assert(result.analysisSelectedBeforeRefresh, "声明式入口应支持阶段切换");
	assert(result.outputSelectedBeforeRefresh, "声明式入口应支持分类切换");
	assert(result.controlContained, "声明式入口的开关控件应保持在活动面板内");
	assert(result.afterRefresh.introCount === 1, "声明式入口重绘后引导区不得重复");
	assert(result.afterRefresh.directChildCount === 1, "声明式入口重绘后不得重复生成内容宿主");
	assert(result.afterRefresh.sameHost, "声明式入口重绘应复用当前自定义内容宿主");
	assert(result.afterRefresh.analysisSelected, "声明式入口重绘后应保持当前阶段");
	assert(result.afterRefresh.outputSelected, "声明式入口重绘后应保持当前分类");
	assert(result.afterRefresh.parentPreserved, "声明式入口重绘后不得破坏父分组");
	assert(
		result.cleanupResult.hostRemoved &&
			result.cleanupResult.rowEmpty &&
			result.cleanupResult.rowClassRemoved &&
			result.cleanupResult.activeHostReleased,
		"声明式入口卸载时应清理宿主并释放活动容器"
	);

	await page.evaluate(async (pluginId) => {
		window.app.setting.close();
		window.app.setting.open();
		await window.app.setting.openTabById(pluginId);
	}, PLUGIN_ID);
	await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
}

async function verifySettingsSurface(page) {
	const result = await page.evaluate(() => {
		const wrapper = document.querySelector(".echo-notes-settings-root-wrapper");
		const row = document.querySelector(".echo-notes-settings-definition-row");
		const host = document.querySelector(".echo-notes-settings-definition-host");
		const intro = document.querySelector(".echo-notes-settings-intro-copy");
		const workflow = document.querySelector(".echo-notes-settings-workflow");
		const stepStatuses = [...(workflow?.querySelectorAll(".echo-notes-settings-step-status") ?? [])]
			.map((el) => el.textContent?.trim());
		const activeSteps = [...(workflow?.querySelectorAll('.echo-notes-settings-step.is-active') ?? [])].length;
		const agentStep = document.querySelector('[data-settings-stage="agent"]');

		const wrapperStyle = wrapper ? getComputedStyle(wrapper) : null;
		const rowStyle = row ? getComputedStyle(row) : null;
		return {
			wrapperExists: Boolean(wrapper),
			rowExists: Boolean(row),
			hostExists: Boolean(host),
			wrapperBackground: wrapperStyle?.backgroundColor ?? null,
			wrapperBorderRadius: wrapperStyle?.borderRadius ?? null,
			wrapperBoxShadow: wrapperStyle?.boxShadow ?? null,
			rowBackground: rowStyle?.backgroundColor ?? null,
			rowBorderRadius: rowStyle?.borderRadius ?? null,
			rowPadding: rowStyle?.padding ?? null,
			introText: intro?.textContent?.trim() ?? null,
			stepStatuses,
			activeSteps,
			agentDisabled: agentStep?.disabled ?? null,
			documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
		};
	});

	assert(result.wrapperExists, "Echo Notes 设置未标记 echo-notes-settings-root-wrapper");
	assert(result.hostExists, "Echo Notes 设置根 Host 不存在");
	assert(
		result.wrapperBackground === "rgba(0, 0, 0, 0)",
		`外层 Surface 背景应为透明，当前：${result.wrapperBackground}`
	);
	assert(result.wrapperBorderRadius === "0px", `外层 Surface 圆角应为 0，当前：${result.wrapperBorderRadius}`);
	assert(result.wrapperBoxShadow === "none", `外层 Surface 阴影应为 none，当前：${result.wrapperBoxShadow}`);
	assert(result.rowBackground === "rgba(0, 0, 0, 0)", `Definition Row 背景应为透明，当前：${result.rowBackground}`);
	assert(result.rowBorderRadius === "0px", `Definition Row 圆角应为 0，当前：${result.rowBorderRadius}`);
	assert(result.rowPadding === "0px", `Definition Row padding 应为 0，当前：${result.rowPadding}`);
	assert(result.activeSteps === 1, `应只有一个激活的阶段，当前：${result.activeSteps}`);
	assert(result.agentDisabled === true, "外部 Agent 阶段必须 disabled");
	assert(result.documentOverflow <= 1, `桌面 1280 设置页存在横向溢出：${result.documentOverflow}px`);

	const progressMatch = result.introText?.match(/^(\d+)\/3 个阶段已就绪/);
	if (progressMatch) {
		const completed = Number.parseInt(progressMatch[1], 10);
		assert(completed >= 0 && completed <= 3, `新人阶段进度越界：${completed}/3`);
	}
}

async function verifySurfaceAcrossViewports(page) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			const metrics = await page.evaluate(() => {
				const host = document.querySelector(".echo-notes-settings-definition-host");
				const wrapper = document.querySelector(".echo-notes-settings-root-wrapper");
				return {
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					hostOverflow: host ? host.scrollWidth - host.clientWidth : Number.POSITIVE_INFINITY,
					wrapperBackground: wrapper ? getComputedStyle(wrapper).backgroundColor : null,
					wrapperBorderRadius: wrapper ? getComputedStyle(wrapper).borderRadius : null
				};
			});
			assert(
				metrics.documentOverflow <= 1 && metrics.hostOverflow <= 1,
				`${viewport.name}/${theme} 设置页出现横向溢出：document=${metrics.documentOverflow}, host=${metrics.hostOverflow}`
			);
			assert(
				metrics.wrapperBackground === "rgba(0, 0, 0, 0)",
				`${viewport.name}/${theme} 外层 Surface 背景非透明：${metrics.wrapperBackground}`
			);
			assert(metrics.wrapperBorderRadius === "0px", `${viewport.name}/${theme} 外层 Surface 圆角非 0：${metrics.wrapperBorderRadius}`);
			results.push({ viewport: viewport.name, theme, ...metrics });
		}
	}
	return results;
}

async function verifyIntroduction(page) {
	const result = await page.evaluate(() => {
		const intro = document.querySelector(".echo-notes-settings-intro");
		const copy = intro?.querySelector(".echo-notes-settings-intro-copy");
		const guide = document.querySelector(".echo-notes-settings-intro-guide");
		const heading = intro?.querySelector(".echo-notes-settings-intro-title");
		const headingSetting = heading?.closest(".setting-item");
		const titleMark = heading?.querySelector(".echo-notes-settings-intro-title-mark");
		const link = intro?.querySelector(".echo-notes-settings-intro-link");
		const icon = link?.querySelector(".echo-notes-settings-intro-link-icon");
		const gettingStartedAction = intro?.querySelector(".echo-notes-settings-intro-guide-link");
		const gettingStartedSeparator = intro?.querySelector(".echo-notes-settings-intro-link-separator");
		const gettingStartedLabel = gettingStartedAction?.querySelector(".echo-notes-settings-intro-guide-link-label");
		const gettingStartedIcon = gettingStartedAction?.querySelector(".echo-notes-settings-intro-guide-link-icon");
		const separatorStyle = gettingStartedSeparator ? getComputedStyle(gettingStartedSeparator) : null;
		const inlineActionStyle = gettingStartedAction ? getComputedStyle(gettingStartedAction) : null;
		const gettingStartedLabelRect = gettingStartedLabel?.getBoundingClientRect();
		const gettingStartedIconRect = gettingStartedIcon?.getBoundingClientRect();
		const workflow = document.querySelector(".echo-notes-settings-workflow");
		return {
			count: document.querySelectorAll(".echo-notes-settings-intro").length,
			guideCount: document.querySelectorAll(".echo-notes-settings-intro-guide").length,
			title: heading?.textContent?.trim(),
			copy: copy?.firstChild?.textContent?.trim(),
			guide: guide?.textContent?.trim(),
			linkText: link?.firstChild?.textContent?.trim(),
			linkInConcept: link?.parentElement === copy,
			href: link?.getAttribute("href"),
			target: link?.getAttribute("target"),
			rel: link?.getAttribute("rel"),
			iconHidden: icon?.getAttribute("aria-hidden"),
			hasSvg: Boolean(icon?.querySelector("svg")),
			titleIconHidden: titleMark?.getAttribute("aria-hidden"),
			titleHasSvg: Boolean(titleMark?.querySelector("svg")),
			standardHeading: Boolean(
				headingSetting?.classList.contains("setting-item-heading") &&
				headingSetting?.classList.contains("echo-notes-settings-intro-heading") &&
				heading?.classList.contains("setting-item-name")
			),
			gettingStartedAction: gettingStartedAction?.textContent?.trim(),
			gettingStartedInConcept: gettingStartedAction?.parentElement === copy,
			gettingStartedLabelFirst:
				gettingStartedLabel === gettingStartedAction?.firstElementChild,
			gettingStartedIconLast:
				gettingStartedIcon === gettingStartedAction?.lastElementChild,
			gettingStartedWhiteSpace: inlineActionStyle?.whiteSpace,
			gettingStartedVerticalAlign: inlineActionStyle?.verticalAlign,
			gettingStartedLabelIconAligned: Boolean(
				gettingStartedLabelRect &&
				gettingStartedIconRect &&
				Math.abs(
					(gettingStartedLabelRect.top + gettingStartedLabelRect.height / 2) -
					(gettingStartedIconRect.top + gettingStartedIconRect.height / 2)
				) <= 2
			),
			gettingStartedAfterReadme:
				gettingStartedSeparator?.previousElementSibling === link &&
				gettingStartedSeparator?.nextElementSibling === gettingStartedAction,
			gettingStartedIconHidden: gettingStartedIcon?.getAttribute("aria-hidden"),
			gettingStartedIconHasSvg: Boolean(gettingStartedIcon?.querySelector("svg")),
			gettingStartedSpacing:
				Number.parseFloat(separatorStyle?.marginInlineStart ?? "0") >= 6 &&
				Number.parseFloat(separatorStyle?.marginInlineEnd ?? "0") >= 4,
			legacyGettingStartedActionCount: document.querySelectorAll(".echo-notes-settings-intro-action").length,
			spotlightLayerCount: document.querySelectorAll(".echo-notes-settings-spotlight-layer").length,
			headingRelation: intro?.getAttribute("aria-labelledby") === heading?.id,
			correctOrder: guide
				? intro?.nextElementSibling === guide && guide.nextElementSibling === workflow
				: intro?.nextElementSibling === workflow
		};
	});

	assert(result.count === 1, `引导区数量应为 1，实际为 ${result.count}`);
	const compactIntro = result.title === "Echo Notes 设置";
	assert(result.guideCount === (compactIntro ? 0 : 1), `操作指引数量不正确，实际为 ${result.guideCount}`);
	assert(compactIntro || result.title === EXPECTED_TITLE, "引导区标题不匹配");
	assert(result.copy === EXPECTED_INTRO, "引导区理念文案不匹配");
	assert(compactIntro ? result.guide === undefined : result.guide === EXPECTED_GUIDE, "引导区指引文案不匹配");
	assert(result.linkText === EXPECTED_README_LINK_TEXT, "README 链接文案不匹配");
	assert(result.linkInConcept, "README 链接必须位于理念说明末尾");
	assert(result.href === README_URL, "README 链接地址不匹配");
	assert(result.target === "_blank", "README 链接必须在新窗口打开");
	assert(result.rel === "noopener noreferrer", "README 链接缺少安全 rel 属性");
	assert(result.iconHidden === "true" && result.hasSvg, "外链图标或辅助技术属性不完整");
	assert(result.titleIconHidden === "true" && result.titleHasSvg, "标题图标或辅助技术属性不完整");
	assert(result.standardHeading, "引导区标题必须使用 Obsidian Setting heading 结构");
	assert(result.gettingStartedAction === "新人指引", "设置页缺少内联新人指引入口");
	assert(result.gettingStartedInConcept, "新人指引入口必须位于理念说明内");
	assert(result.gettingStartedLabelFirst, "新人指引文字必须位于图标之前");
	assert(result.gettingStartedIconLast, "新人指引图标必须位于文字之后");
	assert(result.gettingStartedWhiteSpace === "nowrap", "新人指引文字与图标不得在控件内部拆行");
	assert(result.gettingStartedVerticalAlign === "middle", "新人指引内联控件必须使用居中对齐");
	assert(result.gettingStartedLabelIconAligned, "新人指引文字与图标未处于同一水平线");
	assert(result.gettingStartedAfterReadme, "新人指引入口必须紧跟完整设计理念链接");
	assert(
		result.gettingStartedIconHidden === "true" && result.gettingStartedIconHasSvg,
		"新人指引入口缺少小图标或辅助技术属性"
	);
	assert(result.gettingStartedSpacing, "新人指引与前方链接的间距不足");
	assert(result.legacyGettingStartedActionCount === 0, "设置页仍存在占空间的旧新人指引卡片");
	assert(result.spotlightLayerCount === 0, "普通打开设置页不应自动启动 Spotlight");
	assert(result.headingRelation, "引导区 aria-labelledby 关系无效");
	assert(result.correctOrder, "引导内容与工作流步骤轴顺序不正确");
}

function getActivePanel(page) {
	return page.locator(".echo-notes-settings-panel:not([hidden]):visible");
}

async function getActiveSetting(page, name) {
	const settingItems = getActivePanel(page).locator(".setting-item:not(.setting-item-heading)");
	for (let index = 0; index < (await settingItems.count()); index += 1) {
		const settingItem = settingItems.nth(index);
		const settingName = (await settingItem.locator(".setting-item-name").textContent())?.trim();
		if (settingName === name) {
			return settingItem;
		}
	}
	throw new Error(`当前分类中未找到设置项：${name}`);
}

async function getSettingsRenderId(page) {
	return page.locator(".echo-notes-settings-intro-title").getAttribute("id");
}

async function waitForSettingsRerender(page, previousRenderId) {
	await page.waitForFunction(
		(previousId) => {
			const heading = document.querySelector(".echo-notes-settings-intro-title");
			return Boolean(heading?.id && heading.id !== previousId);
		},
		previousRenderId
	);
}

async function selectSettingOption(page, name, value) {
	const settingItem = await getActiveSetting(page, name);
	const selectEl = settingItem.locator("select:not([aria-hidden=\"true\"])");
	assert((await selectEl.count()) === 1, `${name} 应包含一个下拉选择器`);
	const previousRenderId = await getSettingsRenderId(page);
	await selectEl.evaluate((element, optionValue) => {
		element.value = optionValue;
		element.dispatchEvent(new Event("change", { bubbles: true }));
		if (element.form) {
			element.form.dispatchEvent(new Event("change", { bubbles: true }));
		}
	}, value);
	await waitForSettingsRerender(page, previousRenderId);
}

async function getSettingOptionValues(page, name) {
	const settingItem = await getActiveSetting(page, name);
	const selectEl = settingItem.locator("select:not([aria-hidden=\"true\"])");
	assert((await selectEl.count()) === 1, `${name} 应包含一个下拉选择器`);
	return selectEl.locator("option").evaluateAll((options) => options.map((option) => option.value));
}

async function getSettingOptionLabels(page, name) {
	const settingItem = await getActiveSetting(page, name);
	const selectEl = settingItem.locator("select:not([aria-hidden=\"true\"])");
	assert((await selectEl.count()) === 1, `${name} 应包含一个下拉选择器`);
	return selectEl.locator("option").evaluateAll((options) => options.map((option) => option.textContent.trim()));
}

async function getSettingTextValue(page, name) {
	const settingItem = await getActiveSetting(page, name);
	const inputEl = settingItem.locator('input[type="text"]');
	assert((await inputEl.count()) === 1, `${name} 应包含一个文本输入框`);
	return inputEl.inputValue();
}

async function setSettingToggle(page, name, enabled) {
	const settingItem = await getActiveSetting(page, name);
	const toggleEl = settingItem.locator(".checkbox-container");
	const checkboxEl = settingItem.locator('input[type="checkbox"]');
	assert((await toggleEl.count()) === 1 && (await checkboxEl.count()) === 1, `${name} 应包含一个开关`);
	if ((await toggleEl.evaluate((element) => element.classList.contains("is-enabled"))) !== enabled) {
		const previousRenderId = await getSettingsRenderId(page);
		await checkboxEl.evaluate((element) => element.click());
		await waitForSettingsRerender(page, previousRenderId);
		const updatedSettingItem = await getActiveSetting(page, name);
		const updatedEnabled = await updatedSettingItem
			.locator(".checkbox-container")
			.evaluate((element) => element.classList.contains("is-enabled"));
		const settingsState = name === "说话人分离"
			? await page.evaluate((pluginId) => ({
				provider: window.app.plugins.plugins[pluginId].settings.offlineTranscription.provider,
				diarizationEnabled: window.app.plugins.plugins[pluginId].settings.offlineTranscription.aliyunFiletrans?.diarizationEnabled
			}), PLUGIN_ID)
			: null;
		assert(
			updatedEnabled === enabled,
			`${name} 重绘后的开关状态不正确：期望 ${enabled}，实际 ${updatedEnabled}，设置 ${JSON.stringify(settingsState)}`
		);
	}
}

async function verifySettingsHotkeyConflicts(page) {
	await reopenSettings(page);
	const setup = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const manager = window.app.hotkeyManager;
		const targetCommandId = "audio-recorder:start";
		const conflictCommand = Object.entries(window.app.commands.commands)
			.find(([commandId]) => commandId !== targetCommandId && !commandId.includes("audio-recorder"));
		if (!conflictCommand) {
			throw new Error("找不到用于设置页快捷键冲突验收的命令");
		}
		const originalTargetHotkeys = manager.getHotkeys(targetCommandId) ?? [];
		const originalConflictHotkeys = manager.getHotkeys(conflictCommand[0]) ?? [];
		const originalSetting = plugin.settings.officialRecorderStartHotkey;
		const originalTranscriptionMode = plugin.settings.transcriptionMode;
		const originalActiveSettingsStage = plugin.settingTab.activeSettingsStage;
		const originalActiveTranscriptionSettingsSection = plugin.settingTab.activeTranscriptionSettingsSection;
		const originalActiveAnalysisSettingsSection = plugin.settingTab.activeAnalysisSettingsSection;
		manager.setHotkeys(targetCommandId, []);
		manager.setHotkeys(conflictCommand[0], [{ modifiers: ["Ctrl", "Shift"], key: "R" }]);
		await manager.save();
		plugin.settings.officialRecorderStartHotkey = null;
		plugin.settings.transcriptionMode = "offline";
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-recording");
		return {
			targetCommandId,
			conflictCommandId: conflictCommand[0],
			conflictLabel: conflictCommand[1]?.name ?? conflictCommand[0],
			originalTargetHotkeys,
			originalConflictHotkeys,
			originalSetting,
			originalTranscriptionMode,
			originalActiveSettingsStage,
			originalActiveTranscriptionSettingsSection,
			originalActiveAnalysisSettingsSection
		};
	}, PLUGIN_ID);
	await page.evaluate((pluginId) => {
		window.app.plugins.plugins[pluginId].settingTab.showDestination("transcription-recording");
	}, PLUGIN_ID);

	const settingItem = await getActiveSetting(page, "开始录音");
	const captureButton = settingItem.locator('.echo-notes-quick-recording-hotkey-capture');
	const status = settingItem.locator('.echo-notes-hotkey-validation[role="status"]');
	await captureButton.click();
	assert((await captureButton.textContent())?.includes("请按组合键"), "快捷键记录状态不明确");
	await page.keyboard.press("Control+Shift+R");
	assert(
		(await status.getAttribute("aria-live")) === "polite" &&
		(await status.getAttribute("data-status-tone")) === "failed" &&
		(await status.textContent())?.includes(setup.conflictLabel) &&
		await status.locator(".echo-notes-status-indicator-icon svg").count() === 1 &&
		Boolean((await status.locator(".echo-notes-status-indicator-text").textContent())?.trim()),
		"设置页快捷键冲突提示不明确或缺少可访问状态播报"
	);
	assert(
		await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.officialRecorderStartHotkey,
			PLUGIN_ID
		) === null,
		"冲突快捷键不应覆盖原绑定"
	);
	const bypassResult = await page.evaluate(async ({ pluginId, targetCommandId }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const manager = window.app.hotkeyManager;
		const beforeManager = manager.getHotkeys(targetCommandId) ?? [];
		const beforeSetting = plugin.settings.officialRecorderStartHotkey;
		const saved = await plugin.setOfficialAudioRecorderStartHotkey({ modifiers: ["Ctrl", "Shift"], key: "R" });
		return {
			saved,
			beforeManager,
			afterManager: manager.getHotkeys(targetCommandId) ?? [],
			beforeSetting,
			afterSetting: plugin.settings.officialRecorderStartHotkey
		};
	}, { pluginId: PLUGIN_ID, targetCommandId: setup.targetCommandId });
	assert(
		bypassResult.saved === false &&
		JSON.stringify(bypassResult.beforeManager) === JSON.stringify(bypassResult.afterManager) &&
		JSON.stringify(bypassResult.beforeSetting) === JSON.stringify(bypassResult.afterSetting),
		`设置页单项保存绕过了冲突校验：${JSON.stringify(bypassResult)}`
	);

	await page.evaluate(async (commandId) => {
		window.app.hotkeyManager.setHotkeys(commandId, []);
		await window.app.hotkeyManager.save();
	}, setup.conflictCommandId);
	const refreshedSettingItem = await getActiveSetting(page, "开始录音");
	const refreshedCaptureButton = refreshedSettingItem.locator('.echo-notes-quick-recording-hotkey-capture');
	await refreshedCaptureButton.click();
	await page.keyboard.press("Escape");
	const cancelledCaptureButton = (await getActiveSetting(page, "开始录音")).locator('.echo-notes-quick-recording-hotkey-capture');
	assert((await cancelledCaptureButton.textContent())?.trim() === "记录热键", "Esc 未取消热键记录或修改原绑定");
	await cancelledCaptureButton.click();
	await page.keyboard.press("Control+Shift+Y");
	await page.waitForFunction((pluginId) => (
		window.app.plugins.plugins[pluginId].settings.officialRecorderStartHotkey?.key === "Y"
	), PLUGIN_ID);
	const savedSettingItem = await getActiveSetting(page, "开始录音");
	const savedCaptureButton = savedSettingItem.locator('.echo-notes-quick-recording-hotkey-capture');
	assert((await savedCaptureButton.textContent())?.trim() === "Ctrl+Shift+Y", "合法快捷键未即时显示");
	const clearButton = savedSettingItem.getByRole("button", { name: "清除“开始录音”快捷键", exact: true });
	await clearButton.click();
	await page.waitForFunction((pluginId) => (
		window.app.plugins.plugins[pluginId].settings.officialRecorderStartHotkey === null
	), PLUGIN_ID);
	assert((await (await getActiveSetting(page, "开始录音")).locator('.echo-notes-quick-recording-hotkey-capture').textContent())?.trim() === "记录热键", "清除后未恢复记录热键状态");

	await page.evaluate(async ({ pluginId, setup }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const manager = window.app.hotkeyManager;
		manager.setHotkeys(setup.targetCommandId, setup.originalTargetHotkeys);
		manager.setHotkeys(setup.conflictCommandId, setup.originalConflictHotkeys);
		await manager.save();
		plugin.settings.officialRecorderStartHotkey = setup.originalSetting;
		plugin.settings.transcriptionMode = setup.originalTranscriptionMode;
		await plugin.saveSettings();
		plugin.settingTab.activeSettingsStage = setup.originalActiveSettingsStage;
		plugin.settingTab.activeTranscriptionSettingsSection = setup.originalActiveTranscriptionSettingsSection;
		plugin.settingTab.activeAnalysisSettingsSection = setup.originalActiveAnalysisSettingsSection;
		plugin.settingTab.display();
	}, { pluginId: PLUGIN_ID, setup });
}

async function getTemplateGroupState(page) {
	return getActivePanel(page).locator(".echo-notes-template-group").evaluateAll((groups) =>
		groups.map((group) => ({
			category: group.getAttribute("data-template-category"),
			label: group.querySelector(".echo-notes-template-group-title")?.textContent?.trim(),
			count: group.querySelector(".echo-notes-template-group-count")?.textContent?.trim(),
			heading: group.querySelector(".echo-notes-template-group-heading")?.classList.contains("setting-item-heading") ?? false,
			templates: [...group.querySelectorAll(".echo-notes-template-card-title")].map((title) => title.textContent?.trim())
		}))
	);
}

async function getTemplateCategoryTabState(page) {
	return getActivePanel(page).locator(".echo-notes-template-category-tab").evaluateAll((tabs) =>
		tabs.map((tab) => ({
			category: tab.getAttribute("data-template-category-tab"),
			label: tab.querySelector(".echo-notes-template-category-tab-label")?.textContent?.trim(),
			count: tab.querySelector(".echo-notes-template-category-tab-count")?.textContent?.trim(),
			selected: tab.getAttribute("aria-selected") === "true"
		}))
	);
}

async function setTemplateCardToggle(page, templateName, enabled) {
	const card = getActivePanel(page).locator(".echo-notes-template-card").filter({ hasText: templateName });
	assert((await card.count()) === 1, `${templateName} 应匹配一个模板卡片`);
	const toggleEl = card.locator(".checkbox-container");
	const checkboxEl = card.locator('input[type="checkbox"]');
	assert((await toggleEl.count()) === 1 && (await checkboxEl.count()) === 1, `${templateName} 应包含一个直接启用开关`);
	if ((await toggleEl.evaluate((element) => element.classList.contains("is-enabled"))) !== enabled) {
		const previousRenderId = await getSettingsRenderId(page);
		await checkboxEl.evaluate((element) => element.click());
		await waitForSettingsRerender(page, previousRenderId);
	}
	const updatedCard = getActivePanel(page).locator(".echo-notes-template-card").filter({ hasText: templateName });
	assert(
		(await updatedCard.locator(".checkbox-container").evaluate((element) => element.classList.contains("is-enabled"))) === enabled,
		`${templateName} 的直接启用状态不正确`
	);
}

async function verifyTabRelationships(page) {
	const result = await page.evaluate(() => {
		const allIds = [...document.querySelectorAll("[id]")].map((element) => element.id);
		const invalidTabs = [];
		for (const tab of document.querySelectorAll('[role="tab"]')) {
			if (tab instanceof HTMLButtonElement && tab.disabled) {
				if (
					tab.tabIndex !== -1 ||
					tab.getAttribute("aria-disabled") !== "true" ||
					tab.getAttribute("aria-selected") !== "false"
				) {
					invalidTabs.push(`${tab.textContent?.trim()}:disabled-state`);
				}
				continue;
			}

			const controls = tab.getAttribute("aria-controls");
			const panel = controls ? document.getElementById(controls) : null;
			const selected = tab.getAttribute("aria-selected") === "true";
			const isCapabilityTab = tab.closest(".echo-notes-settings-capability-tabs") !== null;
			const hasValidRelationship = isCapabilityTab
				? panel?.getAttribute("aria-labelledby") === tab.closest('[role="tablist"]')?.querySelector('[role="tab"][aria-selected="true"]')?.id
				: panel?.getAttribute("aria-labelledby") === tab.id;
			if (
				!tab.id ||
				!panel ||
				panel.getAttribute("role") !== "tabpanel" ||
				!hasValidRelationship ||
				tab.tabIndex !== (selected ? 0 : -1)
			) {
				invalidTabs.push(tab.textContent?.trim() || "未命名 Tab");
			}
		}

		const invalidTablists = [...document.querySelectorAll('[role="tablist"]')]
			.filter((tablist) => tablist.querySelectorAll(':scope > [role="tab"][aria-selected="true"]').length !== 1)
			.map((tablist) => tablist.getAttribute("aria-label") || "未命名 Tablist");

		return {
			duplicateIdCount: allIds.length - new Set(allIds).size,
			invalidTabs,
			invalidTablists
		};
	});

	assert(result.duplicateIdCount === 0, `设置页存在 ${result.duplicateIdCount} 个重复 DOM ID`);
	assert(result.invalidTabs.length === 0, `Tab ARIA 关系无效：${result.invalidTabs.join(" | ")}`);
	assert(result.invalidTablists.length === 0, `Tablist 选中状态无效：${result.invalidTablists.join(" | ")}`);
}

async function verifySiliconFlowSettingsSaveFailure(page) {
	const result = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const original = JSON.parse(JSON.stringify(plugin.settings));
		const save = plugin.saveSettings;
		try {
			plugin.settings.offlineTranscription.provider = "siliconflow";
			plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
			plugin.saveSettings = async () => { throw new Error("模型设置失败注入"); };
			try { await plugin.settingTab.saveSiliconFlowModel("Qwen/Qwen3-ASR-1.7B"); } catch { /* 预期失败。 */ }
			const rolledBack = plugin.settings.offlineTranscription.model === "FunAudioLLM/SenseVoiceSmall";
			let rejectFirst;
			let call = 0;
			plugin.saveSettings = () => ++call === 1 ? new Promise((_resolve, reject) => { rejectFirst = reject; }) : Promise.resolve();
			const first = plugin.settingTab.saveSiliconFlowModel("Qwen/Qwen3-ASR-1.7B").catch(() => undefined);
			await plugin.settingTab.saveSiliconFlowModel("XingChenAGI/XingChenGSR-V1.0");
			rejectFirst(new Error("旧请求迟到失败"));
			await first;
			return { rolledBack, newerPreserved: plugin.settings.offlineTranscription.model === "XingChenAGI/XingChenGSR-V1.0" };
		} finally {
			plugin.settings = original;
			plugin.saveSettings = save;
		}
	}, PLUGIN_ID);
	assert(result.rolledBack && result.newerPreserved, "模型保存失败必须回滚自身，不能覆盖较新选择");
}

async function verifySiliconFlowMockChain(page, mock) {
	const models = [
		"Qwen/Qwen3-ASR-1.7B",
		"XingChenAGI/XingChenASR-Diarize-V3.0",
		"XingChenAGI/XingChenASR-V3.2-Ultra",
		"XingChenAGI/XingChenGSR-V1.0",
		"FunAudioLLM/SenseVoiceSmall"
	];
	await page.evaluate(({ pluginId, baseUrl }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesMockSettings = JSON.parse(JSON.stringify(plugin.settings));
		window.__echoNotesMockTasks = plugin.taskCenter.getTasks();
		window.__echoNotesMockGetApiKey = plugin.getApiKey;
		window.__echoNotesMockConfirmUpload = plugin.confirmTranscriptionUpload;
		window.__echoNotesMockFiles = [];
		plugin.settings.autoTranscribeOnAudioCreated = false;
		plugin.settings.autoTranscribeOnAudioLink = false;
		plugin.settings.skipExistingTranscript = false;
		plugin.settings.confirmBeforeTranscription = true;
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
		plugin.settings.offlineTranscription.provider = "siliconflow";
		plugin.settings.offlineTranscription.baseUrl = baseUrl;
		plugin.getApiKey = () => "isolated-mock-key";
		plugin.confirmTranscriptionUpload = async (_file, settings) => {
			if (settings.offlineTranscription.provider !== "siliconflow" || settings.offlineTranscription.baseUrl !== baseUrl) {
				throw new Error("上传确认未使用转写任务配置快照");
			}
			return true;
		};
	}, { pluginId: PLUGIN_ID, baseUrl: mock.baseUrl });
	try {
		const createFileAndStart = async (model, index, start = true, durationSeconds = 1) => page.evaluate(
			({ pluginId, modelId, fileIndex, shouldStart, audioDurationSeconds }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = modelId;
			const sampleRate = audioDurationSeconds > 1 ? 48000 : 8000;
			const samples = sampleRate * audioDurationSeconds;
			const buffer = new ArrayBuffer(44 + samples * 2);
			const view = new DataView(buffer);
			const ascii = (offset, text) => [...text].forEach((letter, pos) => view.setUint8(offset + pos, letter.charCodeAt(0)));
			ascii(0, "RIFF"); view.setUint32(4, buffer.byteLength - 8, true); ascii(8, "WAVE");
			ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
			view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
			view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true);
			view.setUint16(34, 16, true); ascii(36, "data"); view.setUint32(40, samples * 2, true);
			return window.app.vault.createBinary(`SiliconFlow 本地 Mock ${fileIndex}.wav`, buffer).then((file) => {
				window.__echoNotesMockFiles.push(file);
				if (shouldStart) window.__echoNotesMockPending = plugin.processAudioToTranscript(file, undefined);
				return file.path;
			});
		}, { pluginId: PLUGIN_ID, modelId: model, fileIndex: index, shouldStart: start, audioDurationSeconds: durationSeconds });
		const resultFor = async (path) => page.evaluate(async ({ pluginId, audioPath }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			const result = await window.__echoNotesMockPending;
			const task = plugin.taskCenter.getTasks().find((item) => item.targetPath === audioPath);
			return {
				task: task && { status: task.status, provider: task.provider, model: task.model, traceId: task.traceId, error: task.error },
				transcriptPath: result?.transcriptFile?.path ?? null,
				text: result?.transcriptFile ? await window.app.vault.read(result.transcriptFile) : null,
				drafts: result?.transcriptFile ? (await plugin.transcriptService.journal.list(result.transcriptFile.path, ["draft"])).entries.length : null
			};
		}, { pluginId: PLUGIN_ID, audioPath: path });
		mock.hold();
		let audioPath = await createFileAndStart(models[0], 1);
		await mock.waitForCalls(1);
		const waiting = await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			const file = window.__echoNotesMockFiles[0];
			window.__echoNotesMockFollower = plugin.processAudioToTranscript(file, undefined);
			const transcript = plugin.transcriptService.getTranscriptFile(file);
			const task = plugin.taskCenter.getTasks().find((entry) => entry.targetPath === file.path);
			const drafts = transcript ? (await plugin.transcriptService.journal.list(transcript.path, ["draft"])).entries : [];
			return { status: task?.status, model: task?.model, text: transcript ? await window.app.vault.read(transcript) : null,
				checkpoint: drafts.length === 1 ? drafts[0].content : null };
		}, PLUGIN_ID);
		assert(waiting.status === "running" && waiting.model === models[0] &&
			transcriptUsesModel(waiting.text, models[0]) && /^status: pending/m.test(waiting.text) &&
			!waiting.text.includes("%% echo-notes-checkpoint:start") && transcriptUsesModel(waiting.checkpoint, models[0]) &&
			waiting.checkpoint.includes("%% echo-notes-checkpoint:start"),
			"请求等待期间 running 任务、配置技术信息与检查点须使用启动模型");
		assert(mock.calls.length === 1, "同音频在途第二次调用不能重复上传");
		await page.evaluate((pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = "XingChenAGI/XingChenASR-Diarize-V3.0";
			plugin.getApiKey = () => "later-task-key";
		}, PLUGIN_ID);
		mock.release();
		let outcome = await resultFor(audioPath);
		const followerPath = await page.evaluate(async () => (await window.__echoNotesMockFollower)?.transcriptFile?.path);
		assert(followerPath === outcome.transcriptPath && mock.calls.length === 1,
			"同音频并发等待者须共享一次上传和同一转写稿");
		assert(outcome.task?.status === "success" && outcome.task.model === models[0] &&
			transcriptUsesModel(outcome.text, models[0]) && outcome.text.includes("Speaker 1: 本地 Mock 转写正文。"),
			"运行中修改设置不能改变 Qwen 任务的模型、输出正文和状态");
		assert(!outcome.text.includes("不应额外解析") && outcome.drafts === 0 && !outcome.text.includes("%% echo-notes-checkpoint:start"),
			"额外响应结构不得进入插件正文，成功后应清理检查点");
		await page.evaluate((pluginId) => { window.app.plugins.plugins[pluginId].getApiKey = () => "isolated-mock-key"; }, PLUGIN_ID);
		for (let index = 1; index < models.length; index++) {
			audioPath = await createFileAndStart(models[index], index + 1);
			outcome = await resultFor(audioPath);
			assert(outcome.task?.status === "success" && outcome.task.provider === "siliconflow" &&
				outcome.task.model === models[index] && transcriptUsesModel(outcome.text, models[index]),
				`本地 Mock 模型 ${models[index]} 的请求与结果不一致`);
		}
		assert(mock.calls.length === models.length && mock.calls.every((call, index) => call.model === models[index]),
			"五个模型的本地 multipart 请求必须按顺序使用纯 ID，不能包含展示标签");

		const longAudioCallCount = mock.calls.length;
		audioPath = await createFileAndStart(models[4], 9, true, 661);
		outcome = await resultFor(audioPath);
		const longAudioCalls = mock.calls.slice(longAudioCallCount);
		assert(longAudioCalls.length === 2 && longAudioCalls.every((call) => call.model === models[4]),
			"超过 10 分钟的 WAV 应切为两个请求，且所有分段使用同一任务模型");
		assert(outcome.task?.status === "success" && outcome.task.model === models[4] &&
			transcriptUsesModel(outcome.text, models[4]) && outcome.drafts === 0 && !outcome.text.includes("%% echo-notes-checkpoint:start"),
			"长音频最终任务、稿件技术信息与检查点清理必须使用同一模型");

		const gsrLongAudioCallCount = mock.calls.length;
		const gsrLongAudioPath = await createFileAndStart(models[3], 13, true, 661);
		const gsrOutcome = await resultFor(gsrLongAudioPath);
		const gsrLongAudioCalls = mock.calls.slice(gsrLongAudioCallCount);
		assert(gsrLongAudioCalls.length === 4 && gsrLongAudioCalls.every((call) => call.model === models[3]),
			"GSR 超过 10 分钟的 WAV 应切为约 3 分钟共四个请求，且所有分段使用同一任务模型");
		assert(gsrOutcome.task?.status === "success" && gsrOutcome.task.model === models[3] &&
			transcriptUsesModel(gsrOutcome.text, models[3]) && gsrOutcome.drafts === 0 && !gsrOutcome.text.includes("%% echo-notes-checkpoint:start"),
			"GSR 长音频最终任务、稿件技术信息与检查点清理必须使用同一模型");

		const oldFilePath = await createFileAndStart(models[4], 7);
		outcome = await resultFor(oldFilePath);
		assert(outcome.task?.status === "success" && outcome.task.model === models[4], "批次预置旧稿创建失败");
		const missingFilePath = await createFileAndStart(models[4], 8, false);
		const priorCalls = mock.calls.length;
		await page.evaluate(async ({ pluginId, paths }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
			plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
			plugin.settings.skipExistingTranscript = true;
			const content = paths.map((filePath) => `![[${filePath}]]`).join("\n");
			window.__echoNotesMockBatchNote = await window.app.vault.create("SiliconFlow 本地 Mock 批次.md", content);
			window.__echoNotesMockBatchPending = plugin.handleTranscribeAllAudioInCurrentNote(
				{ getValue: () => content }, { file: window.__echoNotesMockBatchNote }
			);
		}, { pluginId: PLUGIN_ID, paths: ["SiliconFlow 本地 Mock 5.wav", "SiliconFlow 本地 Mock 7.wav", missingFilePath] });
		await page.locator(".echo-notes-siliconflow-upgrade-modal").waitFor();
		await page.locator(".echo-notes-siliconflow-upgrade-modal").getByRole("button", { name: "一键更换并转写" }).click();
		await Promise.race([
			page.evaluate(() => window.__echoNotesMockBatchPending),
			new Promise((_, reject) => setTimeout(() => reject(new Error("三文件最终模型重检未完成")), 15_000))
		]);
		assert(mock.calls.length === priorCalls + 3 && mock.calls.slice(priorCalls).every((call) => call.model === models[0]),
			"选择 Qwen 后三文件批次必须重新转写旧 SenseVoice 稿与缺稿");
		const batchState = await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			return Promise.all([5, 7, 8].map(async (index) => {
				const audio = window.app.vault.getAbstractFileByPath(`SiliconFlow 本地 Mock ${index}.wav`);
				const task = plugin.taskCenter.getTasks().find((item) => item.targetPath === audio.path);
				const transcript = plugin.transcriptService.getTranscriptFile(audio);
				return {
					model: task?.model, status: task?.status, transcriptPath: transcript?.path,
					text: transcript ? await window.app.vault.read(transcript) : null
				};
			}));
		}, PLUGIN_ID);
		assert(batchState.every((entry) => entry.model === models[0] && entry.status === "success" &&
			transcriptUsesModel(entry.text, models[0])),
			"批次任务中心与最终稿必须统一使用 Qwen");

		const failedBatchPaths = [
			await createFileAndStart(models[1], 11, false),
			await createFileAndStart(models[1], 12, false)
		];
		const failedBatchCallCount = mock.calls.length;
		mock.queueResponses(
			{ status: 200, body: { text: "批量中成功的本地 Mock 转写正文。" } },
			{ status: 200, body: { segments: [{ text: "不能假装是转写正文" }] } }
		);
		await page.evaluate(async ({ pluginId, paths, batchModel }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = batchModel;
			plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
			plugin.settings.skipExistingTranscript = false;
			const content = paths.map((filePath) => `![[${filePath}]]`).join("\n");
			window.__echoNotesMockFailedBatchNote = await window.app.vault.create("SiliconFlow 本地 Mock 部分失败批次.md", content);
			window.__echoNotesMockFailedBatchPending = plugin.handleTranscribeAllAudioInCurrentNote(
				{ getValue: () => content }, { file: window.__echoNotesMockFailedBatchNote }
			);
		}, { pluginId: PLUGIN_ID, paths: failedBatchPaths, batchModel: models[1] });
		await Promise.race([
			page.evaluate(() => window.__echoNotesMockFailedBatchPending),
			new Promise((_, reject) => setTimeout(() => reject(new Error("部分失败批次未完成")), 15000))
		]);
		const failedBatchState = await page.evaluate(({ pluginId, paths }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			return paths.map((audioPath) => {
				const task = plugin.taskCenter.getTasks().find((item) => item.targetPath === audioPath);
				return { path: audioPath, status: task?.status, model: task?.model, error: task?.error };
			});
		}, { pluginId: PLUGIN_ID, paths: failedBatchPaths });
		const failedBatchTask = failedBatchState.find((entry) => entry.status === "failed");
		assert(mock.calls.length === failedBatchCallCount + 2 &&
			mock.calls.slice(failedBatchCallCount).every((call) => call.model === models[1]) &&
			failedBatchState.filter((entry) => entry.status === "success").length === 1 &&
			failedBatchTask?.error?.includes("缺少 text 字段"),
			"批量中的成功项应完成，缺少 text 的单项应明确失败且不得回退重传");

		mock.respondWith(200, { text: "批量失败项重试后的本地 Mock 转写正文。" });
		const retryCallCount = mock.calls.length;
		await page.evaluate(async ({ pluginId, failedAudioPath, retryModel }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = retryModel;
			await plugin.retryTranscriptionTask(failedAudioPath, undefined, undefined);
		}, { pluginId: PLUGIN_ID, failedAudioPath: failedBatchTask.path, retryModel: models[2] });
		const retryState = await page.evaluate(async ({ pluginId, retriedAudioPath }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			const audio = window.app.vault.getAbstractFileByPath(retriedAudioPath);
			const task = plugin.taskCenter.getTasks().find((item) => item.targetPath === retriedAudioPath);
			const transcript = plugin.transcriptService.getTranscriptFile(audio);
			return {
				status: task?.status,
				model: task?.model,
				text: transcript ? await window.app.vault.read(transcript) : null
			};
		}, { pluginId: PLUGIN_ID, retriedAudioPath: failedBatchTask.path });
		assert(mock.calls.length === retryCallCount + 1 && mock.calls.at(-1)?.model === models[2] &&
			retryState.status === "success" && retryState.model === models[2] && transcriptUsesModel(retryState.text, models[2]),
			"批量失败项手动重试必须使用重试时的新配置，并统一更新任务与最终稿模型");

		mock.respondWith(200, { segments: [{ text: "升级后失败不能作为正文" }] });
		await page.evaluate((pluginId) => {
			window.app.plugins.plugins[pluginId].settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
		}, PLUGIN_ID);
		const upgradedFailureCallCount = mock.calls.length;
		audioPath = await createFileAndStart(models[4], 10);
		await page.locator(".echo-notes-siliconflow-upgrade-modal").waitFor();
		await page.locator(".echo-notes-siliconflow-upgrade-modal").getByRole("button", { name: "一键更换并转写" }).click();
		outcome = await resultFor(audioPath);
		assert(mock.calls.length === upgradedFailureCallCount + 1 && mock.calls.at(-1)?.model === models[0] &&
			outcome.task?.status === "failed" && outcome.task.model === models[0] &&
			transcriptUsesModel(outcome.text, models[0]) && outcome.task.error?.includes("缺少 text 字段"),
			"升级后请求失败时，失败任务与稿件仍必须记录最终保存的模型");
		mock.respondWith(200, { text: "Speaker 1: 本地 Mock 转写正文。", segments: [{ speaker: "A", text: "不应额外解析" }] });
		const settledState = await page.evaluate((pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			return {
				processingAudio: plugin.processingAudio.size,
				upgradePending: plugin.siliconFlowUpgradePending !== null,
				upgradeModal: plugin.siliconFlowUpgradeModal !== null
			};
		}, PLUGIN_ID);
		assert(settledState.processingAudio === 0 && !settledState.upgradePending && !settledState.upgradeModal,
			`专项结束后不应残留在途任务或共享提醒：${JSON.stringify(settledState)}`);
		return {
			models,
			batchRechecked: batchState.length,
			partialBatchFailed: 1,
			longAudioSegments: longAudioCalls.length,
			missingTextFailed: true,
			retryUsedLatestModel: true,
			upgradedFailureKeptFinalModel: true,
			settledState
		};
	} finally {
		mock.release();
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.getApiKey = window.__echoNotesMockGetApiKey;
			plugin.confirmTranscriptionUpload = window.__echoNotesMockConfirmUpload;
			plugin.taskCenter.restoreTasks(window.__echoNotesMockTasks);
			Object.assign(plugin.settings, window.__echoNotesMockSettings);
			await plugin.saveSettings();
			for (const file of window.__echoNotesMockFiles) {
				const transcript = plugin.transcriptService.getTranscriptFile(file);
				if (transcript) await window.app.vault.delete(transcript);
				await window.app.vault.delete(file);
			}
			if (window.__echoNotesMockBatchNote) await window.app.vault.delete(window.__echoNotesMockBatchNote);
			if (window.__echoNotesMockFailedBatchNote) await window.app.vault.delete(window.__echoNotesMockFailedBatchNote);
		}, PLUGIN_ID);
	}
}

function expectedSiliconFlowRates(now = Date.now()) {
	const retired = now >= Date.parse("2026-12-25T00:00:00+08:00");
	return {
		retired,
		changed: now < Date.parse("2026-12-14T00:00:00+08:00") ? "【限免 · 12/14 起 ¥0.6048/小时】" : "【¥0.6048/小时】",
		gsr: retired ? "【已到计划下线日】" : "【¥0 · 12/25 计划下线】"
	};
}

async function verifySiliconFlowUpgradeModal(page) {
	const rates = expectedSiliconFlowRates();
	const selector = ".echo-notes-siliconflow-upgrade-modal";
	const open = () => page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesUpgradeResult = plugin.resolveSiliconFlowUpgrade().then((decision) => {
			window.__echoNotesUpgradeDecision = decision;
		});
	}, PLUGIN_ID);
	const result = () => page.evaluate(async () => {
		await window.__echoNotesUpgradeResult;
		return window.__echoNotesUpgradeDecision;
	});

	await open();
	await page.locator(selector).waitFor();
	const dialog = page.locator(".echo-notes-siliconflow-upgrade-dialog");
	assert(await dialog.getByText("Echo Notes", { exact: true }).count() === 1,
		"模型提醒缺少 Echo Notes 品牌眉题");
	assert(await dialog.getByText("选择更适合的转写模型", { exact: true }).count() === 1,
		"模型提醒缺少冻结原型标题");
	assert(await dialog.getByText("有新的模型可选。按录音特点选择，也可以继续使用当前模型。", { exact: true }).count() === 1,
		"模型提醒缺少冻结原型副标题");
	assert(await page.locator(selector).getByText("FunAudioLLM/SenseVoiceSmall", { exact: true }).count() === 1,
		"模型提醒缺少当前 SenseVoiceSmall 完整 ID");
	assert(await page.locator(selector).locator('input[type="radio"]').count() === (rates.retired ? 3 : 4),
		"模型提醒应只提供仍在推荐期的升级候选");
	assert(await page.locator(selector).getByText("【¥0/千字符】", { exact: true }).count() === 1,
		"默认模型价格必须保留千字符单位");
	for (const copy of [
		"支持 52 种语言和方言识别，适合日常录音与多语言内容。",
		"针对多人会议优化，结合语音识别与说话人分离，适应复杂交流场景。",
		"当前插件使用服务返回的文本；结构化说话人展示尚未接入。",
		"支持中英与 60 种方言混合识别，可将粤语、上海话转为普通话文本。",
		...(rates.retired ? [] : ["融合上下文理解，在语音识别的同时优化语义，让转写更符合自然表达。"])
	]) {
		assert(await page.locator(selector).getByText(copy, { exact: true }).count() === 1,
			`模型提醒缺少冻结描述文案：${copy}`);
	}
	for (const expectedTitle of [
		"【¥0.792/小时】综合且快速",
		rates.changed + "说话人分离",
		rates.changed + "方言优化",
		...(rates.retired ? [] : [rates.gsr + "语义理解矫正"])
	]) {
		assert(await page.locator(selector).getByText(expectedTitle, { exact: true }).count() === 1,
			`模型提醒缺少带价格的标题文案：${expectedTitle}`);
	}
	const radioGroup = page.locator(selector).locator('input[type="radio"]');
	await radioGroup.first().focus();
	await page.keyboard.press("ArrowRight");
	assert(await radioGroup.nth(1).isChecked(), "方向键应切换原生模型单选项");
	await page.keyboard.press("ArrowLeft");
	assert(await radioGroup.first().isChecked(), "方向键应可返回默认 Qwen 单选项");
	await page.locator(selector).screenshot({ path: path.join(OUTPUT_DIR, "siliconflow-upgrade-modal-desktop.png") });
	const originalViewport = page.viewportSize();
	await page.setViewportSize({ width: 375, height: 500 });
	try {
		const overflow = await page.locator(selector).evaluate((element) => element.scrollWidth > element.clientWidth + 1);
		assert(!overflow, "375px 模型提醒的长 ID 不应水平溢出");
		const footerVisible = await page.locator(selector).locator(".echo-notes-siliconflow-upgrade-footer").evaluate((footer) => {
			const rect = footer.getBoundingClientRect();
			return rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth;
		});
		assert(footerVisible, "短窗口模型提醒的固定操作区必须保持可见");
		const buttonsVisible = await page.locator(selector).locator(".echo-notes-siliconflow-upgrade-footer button").evaluateAll((buttons) => buttons.every((button) => {
			const rect = button.getBoundingClientRect();
			return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= window.innerWidth;
		}));
		assert(buttonsVisible, "375px 模型提醒的全部动作必须可见且满足 44px 触控目标");
		await page.locator(".echo-notes-siliconflow-upgrade-dialog").screenshot({ path: path.join(OUTPUT_DIR, "siliconflow-upgrade-modal-375.png") });
	} finally {
		if (originalViewport) await page.setViewportSize(originalViewport);
	}
	await page.evaluate(() => {
		const content = document.querySelector(".echo-notes-siliconflow-upgrade-modal");
		const container = content?.closest(".modal-container");
		const close = container?.querySelector(".echo-notes-siliconflow-upgrade-dialog .modal-header-button.mod-raised");
		if (!close) throw new Error("未找到升级提醒 X");
		const bounds = close.getBoundingClientRect();
		if (bounds.width < 44 || bounds.height < 44) throw new Error(`升级提醒 X 触控目标不足 44px：${bounds.width}x${bounds.height}`);
		close.click();
	});
	assert((await result())?.kind === "close", "X 应等价于本次关闭");

	await open();
	await page.locator(selector).waitFor();
	await page.evaluate(() => {
		const modal = document.querySelector(".echo-notes-siliconflow-upgrade-modal");
		const backdrop = modal?.closest(".modal-container")?.querySelector(".modal-bg");
		if (!backdrop) throw new Error("未找到升级提醒遮罩");
		backdrop.click();
	});
	assert(await page.locator(selector).count() === 1, "遮罩点击不应关闭升级提醒");
	await page.keyboard.press("Escape");
	assert((await result())?.kind === "close", "Esc 应等价于本次关闭");

	await open();
	await page.locator(selector).waitFor();
	await page.locator(selector).locator('input[value="XingChenAGI/XingChenASR-Diarize-V3.0"]').check();
	await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
	assert((await result())?.kind === "close", "本次关闭不应修改配置");
	assert(
		await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model, PLUGIN_ID) ===
			"FunAudioLLM/SenseVoiceSmall",
		"选择候选后本次关闭不应保存草稿模型"
	);

	for (const modelId of [
		"XingChenAGI/XingChenASR-Diarize-V3.0",
		"XingChenAGI/XingChenASR-V3.2-Ultra",
		...(rates.retired ? [] : ["XingChenAGI/XingChenGSR-V1.0"])
	]) {
		await open();
		await page.locator(selector).waitFor();
		await page.locator(selector).locator(`input[value="${modelId}"]`).check();
		await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).click();
		const decision = await result();
		assert(decision?.kind === "switch" && decision.modelId === modelId,
			`升级提醒未返回所选模型：${modelId}`);
		assert(
			await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model, PLUGIN_ID) === modelId,
			`升级提醒未保存纯模型 ID：${modelId}`
		);
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
			await plugin.saveSettings();
		}, PLUGIN_ID);
	}

	await open();
	await page.locator(selector).waitFor();
	await page.locator(selector).getByRole("button", { name: "不再提醒" }).click();
	assert((await result())?.kind === "dont-remind", "不再提醒应在保存成功后结算");
	assert(
		await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.siliconflowSenseVoiceUpgradeNoticeDismissed, PLUGIN_ID) === true,
		"不再提醒没有持久化严格布尔 true"
	);
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
		await plugin.saveSettings();
	}, PLUGIN_ID);

	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesOriginalSave = plugin.saveSettings;
		window.__echoNotesSaveCallCount = 0;
		plugin.saveSettings = () => {
			window.__echoNotesSaveCallCount += 1;
			return new Promise((resolve, reject) => {
				window.__echoNotesResolveSave = resolve;
				window.__echoNotesRejectSave = reject;
			});
		};
	}, PLUGIN_ID);
	try {
		await open();
		await page.locator(selector).waitFor();
		await page.locator(selector).getByRole("button", { name: "不再提醒" }).click();
		await page.locator(selector).getByText("正在保存…").waitFor();
		assert(await page.locator(selector).locator("button, input").evaluateAll((elements) => elements.every((element) => element.disabled)),
			"保存中必须禁用全部候选和操作按钮");
		await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).dispatchEvent("click");
		await page.locator(selector).getByRole("button", { name: "不再提醒" }).dispatchEvent("click");
		assert(await page.evaluate(() => window.__echoNotesSaveCallCount) === 1, "保存中重复操作不得触发第二次设置保存");
		await page.keyboard.press("Escape");
		assert(await page.locator(selector).count() === 1, "保存中 Esc 不应关闭 Modal");
		await page.evaluate(() => window.__echoNotesRejectSave(new Error("隔离保存失败")));
		await page.locator(selector).getByText(/保存失败/).waitFor();
		await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
		assert((await result())?.kind === "close", "保存失败后仍应允许本次关闭");
	} finally {
		await page.evaluate((pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.saveSettings = window.__echoNotesOriginalSave;
			delete window.__echoNotesOriginalSave;
			delete window.__echoNotesResolveSave;
			delete window.__echoNotesRejectSave;
			delete window.__echoNotesSaveCallCount;
		}, PLUGIN_ID);
	}

	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesConcurrent = Promise.all([
			plugin.resolveSiliconFlowUpgrade(),
			plugin.resolveSiliconFlowUpgrade()
		]);
	}, PLUGIN_ID);
	await page.locator(selector).waitFor();
	assert(await page.locator(selector).count() === 1, "并发任务应共享一个提醒 Modal");
	await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
	const concurrent = await page.evaluate(() => window.__echoNotesConcurrent);
	assert(concurrent.length === 2 && concurrent.every((decision) => decision?.kind === "close"), "并发等待者应收到同一决策");

	await open();
	await page.locator(selector).waitFor();
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesPreviousModel = plugin.settings.offlineTranscription.model;
		plugin.settings.offlineTranscription.model = "外部修改的模型/ID";
	}, PLUGIN_ID);
	try {
		await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).click();
		await page.locator(selector).getByText(/转写配置已变化/).waitFor();
		assert(await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model, PLUGIN_ID) ===
			"外部修改的模型/ID", "旧草稿不能覆盖弹窗等待期间的新配置");
		await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
		assert((await result())?.kind === "close", "配置变化后仍应允许关闭旧弹窗");
	} finally {
		await page.evaluate((pluginId) => {
			window.app.plugins.plugins[pluginId].settings.offlineTranscription.model = window.__echoNotesPreviousModel;
		}, PLUGIN_ID);
	}

	await open();
	await page.locator(selector).waitFor();
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesPreviousBaseUrl = plugin.settings.offlineTranscription.baseUrl;
		plugin.settings.offlineTranscription.baseUrl = "http://127.0.0.1:12345";
	}, PLUGIN_ID);
	try {
		await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).click();
		await page.locator(selector).getByText(/转写配置已变化/).waitFor();
		await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
		assert((await result())?.kind === "close", "Base URL 变化后不能提交旧弹窗的模型选择");
	} finally {
		await page.evaluate((pluginId) => {
			window.app.plugins.plugins[pluginId].settings.offlineTranscription.baseUrl = window.__echoNotesPreviousBaseUrl;
		}, PLUGIN_ID);
	}

	await open();
	await page.locator(selector).waitFor();
	await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].siliconFlowUpgradeModal.abort(), PLUGIN_ID);
	assert((await result()) === null && await page.locator(selector).count() === 0,
		"程序性销毁提醒必须结算 aborted，不能当作用户本次关闭");

	const gateFilePath = "硅基流动模型提醒隔离.wav";
	await page.evaluate(async ({ pluginId, filePath }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesGateSettings = JSON.parse(JSON.stringify(plugin.settings));
		window.__echoNotesConfirmUpload = plugin.confirmTranscriptionUpload;
		window.__echoNotesGateGetApiKey = plugin.getApiKey;
		plugin.getApiKey = () => "isolated-gate-key";
		plugin.settings.autoTranscribeOnAudioCreated = false;
		plugin.settings.autoTranscribeOnAudioLink = false;
		plugin.settings.skipExistingTranscript = false;
		plugin.settings.confirmBeforeTranscription = true;
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
		plugin.settings.offlineTranscription.provider = "siliconflow";
		plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
		plugin.confirmTranscriptionUpload = async () => false;
		const bytes = new Uint8Array(44);
		bytes.set([82, 73, 70, 70], 0);
		bytes.set([87, 65, 86, 69], 8);
		const file = await window.app.vault.createBinary(filePath, bytes.buffer);
		window.__echoNotesGateFile = file;
		window.__echoNotesGateResult = plugin.processAudioToTranscript(file, undefined);
	}, { pluginId: PLUGIN_ID, filePath: gateFilePath });
	try {
		await page.locator(selector).waitFor();
		const before = await page.evaluate(({ pluginId, filePath }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			return {
				tasks: plugin.taskCenter.getTasks().filter((task) => task.targetPath === filePath && task.status === "running").length,
				transcript: Boolean(plugin.transcriptService.getTranscriptFile(window.__echoNotesGateFile))
			};
		}, { pluginId: PLUGIN_ID, filePath: gateFilePath });
		assert(before.tasks === 0 && !before.transcript, "gate 等待期间不应创建 running 任务或转写稿");
		await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).click();
		const after = await page.evaluate(async (pluginId) => {
			const result = await window.__echoNotesGateResult;
			return {
				result,
				model: window.app.plugins.plugins[pluginId].settings.offlineTranscription.model
			};
		}, PLUGIN_ID);
		assert(after.result === null && after.model === "Qwen/Qwen3-ASR-1.7B", "选 Qwen 并取消上传后不能继续转写，模型应保存纯 ID");
	} finally {
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.confirmTranscriptionUpload = window.__echoNotesConfirmUpload;
			plugin.getApiKey = window.__echoNotesGateGetApiKey;
			Object.assign(plugin.settings, window.__echoNotesGateSettings);
			await plugin.saveSettings();
			await window.app.vault.delete(window.__echoNotesGateFile);
		}, PLUGIN_ID);
	}

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesSingleCloseSettings = JSON.parse(JSON.stringify(plugin.settings));
		window.__echoNotesSingleCloseUpload = plugin.confirmTranscriptionUpload;
		window.__echoNotesSingleCloseGetApiKey = plugin.getApiKey;
		plugin.getApiKey = () => "isolated-gate-key";
		plugin.settings.autoTranscribeOnAudioCreated = false;
		plugin.settings.skipExistingTranscript = false;
		plugin.settings.confirmBeforeTranscription = true;
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
		plugin.settings.offlineTranscription.provider = "siliconflow";
		plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
		plugin.confirmTranscriptionUpload = async () => false;
		const bytes = new Uint8Array(44);
		bytes.set([82, 73, 70, 70], 0);
		bytes.set([87, 65, 86, 69], 8);
		window.__echoNotesSingleCloseFile = await window.app.vault.createBinary("模型提醒单文件关闭隔离.wav", bytes.buffer);
		window.__echoNotesSingleCloseResult = plugin.processAudioToTranscript(window.__echoNotesSingleCloseFile, undefined);
	}, PLUGIN_ID);
	try {
		await page.locator(selector).waitFor();
		await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
		await Promise.race([
			page.evaluate(() => window.__echoNotesSingleCloseResult),
			new Promise((_, reject) => setTimeout(() => reject(new Error("单文件本次关闭后再次弹出模型提醒")), 10000))
		]);
		assert(await page.locator(selector).count() === 0, "单文件本次关闭不应在本次动作中重复弹窗");
		assert(await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model, PLUGIN_ID) ===
			"FunAudioLLM/SenseVoiceSmall", "单文件本次关闭不应变更旧模型");
	} finally {
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.siliconFlowUpgradeModal?.abort();
			plugin.confirmTranscriptionUpload = window.__echoNotesSingleCloseUpload;
			plugin.getApiKey = window.__echoNotesSingleCloseGetApiKey;
			Object.assign(plugin.settings, window.__echoNotesSingleCloseSettings);
			await plugin.saveSettings();
			await window.app.vault.delete(window.__echoNotesSingleCloseFile);
		}, PLUGIN_ID);
	}

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesBatchSettings = JSON.parse(JSON.stringify(plugin.settings));
		window.__echoNotesBatchUpload = plugin.confirmTranscriptionUpload;
		window.__echoNotesBatchGetApiKey = plugin.getApiKey;
		plugin.getApiKey = () => "isolated-gate-key";
		plugin.settings.autoTranscribeOnAudioCreated = false;
		plugin.settings.autoTranscribeOnAudioLink = false;
		plugin.settings.skipExistingTranscript = false;
		plugin.settings.confirmBeforeTranscription = true;
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
		plugin.settings.offlineTranscription.provider = "siliconflow";
		plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
		plugin.confirmTranscriptionUpload = async () => false;
		const bytes = new Uint8Array(44);
		bytes.set([82, 73, 70, 70], 0);
		bytes.set([87, 65, 86, 69], 8);
		const paths = [1, 2, 3].map((index) => `模型提醒批次隔离-${index}.wav`);
		window.__echoNotesBatchFiles = [];
		for (const path of paths) window.__echoNotesBatchFiles.push(await window.app.vault.createBinary(path, bytes.buffer));
		const content = paths.map((path) => `![[${path}]]`).join("\n");
		const note = await window.app.vault.create("模型提醒批次隔离.md", content);
		window.__echoNotesBatchNote = note;
		window.__echoNotesBatchResult = plugin.handleTranscribeAllAudioInCurrentNote({ getValue: () => content }, { file: note });
	}, PLUGIN_ID);
	try {
		await page.locator(selector).waitFor();
		assert(await page.locator(selector).count() === 1, "三文件批次应只弹一个模型提醒");
		await page.locator(selector).getByRole("button", { name: "本次关闭" }).click();
		await Promise.race([
			page.evaluate(() => window.__echoNotesBatchResult),
			new Promise((_, reject) => setTimeout(() => reject(new Error("批次本次关闭后仍有未结算的模型提醒")), 10000))
		]);
		assert(await page.locator(selector).count() === 0, "本次关闭后批内不应重复弹窗");
	} finally {
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.siliconFlowUpgradeModal?.abort();
			plugin.confirmTranscriptionUpload = window.__echoNotesBatchUpload;
			plugin.getApiKey = window.__echoNotesBatchGetApiKey;
			Object.assign(plugin.settings, window.__echoNotesBatchSettings);
			await plugin.saveSettings();
			for (const file of window.__echoNotesBatchFiles) await window.app.vault.delete(file);
			await window.app.vault.delete(window.__echoNotesBatchNote);
		}, PLUGIN_ID);
	}
}

async function verifySiliconFlowUpgradeUnload(page) {
	const selector = ".echo-notes-siliconflow-upgrade-modal";
	const modelBeforeUnload = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesUnloadOriginalSave = plugin.saveSettings;
		window.__echoNotesUnloadPendingSave = new Promise((resolve) => {
			window.__echoNotesUnloadResolveSave = resolve;
		});
		plugin.saveSettings = () => window.__echoNotesUnloadPendingSave;
		window.__echoNotesUnloadDecisionPromise = plugin.resolveSiliconFlowUpgrade();
		return plugin.settings.offlineTranscription.model;
	}, PLUGIN_ID);
	await page.locator(selector).waitFor();
	// Earlier synthetic transcription notices can overlap this modal's action.
	await page.evaluate(() => document.querySelectorAll(".notice").forEach((notice) => notice.remove()));
	await page.locator(selector).getByRole("button", { name: "一键更换并转写" }).click();
	await page.locator(selector).getByText("正在保存…").waitFor();
	await page.evaluate(async (pluginId) => {
		await window.app.plugins.disablePlugin(pluginId);
	}, PLUGIN_ID);
	const unloadDecision = await Promise.race([
		page.evaluate(() => window.__echoNotesUnloadDecisionPromise),
		new Promise((_, reject) => setTimeout(() => reject(new Error("插件卸载后模型提醒仍未结算")), 10000))
	]);
	assert(unloadDecision === null && await page.locator(selector).count() === 0,
		"保存等待期间卸载插件应关闭提醒并以 null 结算");
	await page.evaluate(() => window.__echoNotesUnloadResolveSave());
	await page.evaluate(async (pluginId) => {
		await window.app.plugins.enablePluginAndSave(pluginId);
	}, PLUGIN_ID);
	await reloadPlugin(page);
	assert(await page.evaluate((pluginId) => (
		window.app.plugins.plugins[pluginId].settings.offlineTranscription.model
	), PLUGIN_ID) === modelBeforeUnload, "卸载期间未完成的保存不能污染重载后的持久化模型");
	await page.evaluate(() => {
		delete window.__echoNotesUnloadOriginalSave;
		delete window.__echoNotesUnloadPendingSave;
		delete window.__echoNotesUnloadResolveSave;
		delete window.__echoNotesUnloadDecisionPromise;
	});
}

async function verifySiliconFlowModelPersistence(page) {
	const original = await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		return {
			offlineTranscription: JSON.parse(JSON.stringify(plugin.settings.offlineTranscription)),
			reminderDismissed: plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed
		};
	}, PLUGIN_ID);
	const modelIds = [
		"Qwen/Qwen3-ASR-1.7B",
		"XingChenAGI/XingChenASR-Diarize-V3.0",
		"XingChenAGI/XingChenASR-V3.2-Ultra",
		"XingChenAGI/XingChenGSR-V1.0",
		"FunAudioLLM/SenseVoiceSmall",
		"TeleAI/TeleSpeechASR",
		"custom/future-asr"
	];
	try {
		for (const modelId of modelIds) {
			await page.evaluate(async ({ pluginId, modelId: selectedModelId }) => {
				const plugin = window.app.plugins.plugins[pluginId];
				plugin.settings.offlineTranscription.provider = "siliconflow";
				plugin.settings.offlineTranscription.model = selectedModelId;
				await plugin.saveSettings();
			}, { pluginId: PLUGIN_ID, modelId });
			await restartPlugin(page);
			const persisted = await page.evaluate((pluginId) => {
				const settings = window.app.plugins.plugins[pluginId].settings.offlineTranscription;
				return { provider: settings.provider, model: settings.model };
			}, PLUGIN_ID);
			assert(persisted.provider === "siliconflow" && persisted.model === modelId,
				`SiliconFlow 模型跨插件重载后未原样保留：${JSON.stringify({ modelId, persisted })}`);
		}
		await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.provider = "siliconflow";
			plugin.settings.offlineTranscription.model = "FunAudioLLM/SenseVoiceSmall";
			plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
			await plugin.saveSettings();
		}, PLUGIN_ID);
		await restartPlugin(page);
		assert(await page.evaluate((pluginId) => (
			window.app.plugins.plugins[pluginId].settings.siliconflowSenseVoiceUpgradeNoticeDismissed
		), PLUGIN_ID) === true, "不再提醒偏好跨插件重启后未保留");
	} finally {
		await page.evaluate(async ({ pluginId, snapshot }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription = snapshot.offlineTranscription;
			plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = snapshot.reminderDismissed;
			await plugin.saveSettings();
		}, { pluginId: PLUGIN_ID, snapshot: original });
		await restartPlugin(page);
	}
}

async function verifyLocalOpenAISettings(page) {
	await reopenSettings(page);
	const snapshot = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const previous = {
			offline: structuredClone(plugin.settings.offlineTranscription),
			memoryInitialized: plugin.settings.memoryInitialized,
			profiles: structuredClone(plugin.settings.offlineTranscriptionByProvider),
			mode: plugin.settings.transcriptionMode,
			stage: plugin.settingTab.activeSettingsStage,
			transcriptionSection: plugin.settingTab.activeTranscriptionSettingsSection,
			analysisSection: plugin.settingTab.activeAnalysisSettingsSection,
			capability: plugin.settingTab.activeTranscriptionCapability,
			localKey: plugin.getApiKey("local-openai-compatible"),
			lmKey: plugin.getApiKey("lm-studio")
		};
		plugin.settings.transcriptionMode = "offline";
		plugin.settings.offlineTranscriptionByProvider = {};
		plugin.settings.offlineTranscription = {
			provider: "lm-studio", baseUrl: "http://localhost:1234/custom", model: "lm/original", language: "yue"
		};
		await plugin.saveApiKey("lm-studio", "ui-test-lm-only-key");
		await plugin.saveApiKey("local-openai-compatible", "");
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-service");
		return previous;
	}, PLUGIN_ID);
	try {
		const lmInput = (await getActiveSetting(page, "转写模型")).locator('input[type="text"]');
		await lmInput.fill("lm/immediate-switch");
		// No debounce delay: provider switching itself must flush the old provider's pending input.
		await selectSettingOption(page, "服务商", "local-openai-compatible");
		const localDefaults = await page.evaluate((pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			return { ...plugin.settings.offlineTranscription, keyEmpty: plugin.getApiKey("local-openai-compatible") === "" };
		}, PLUGIN_ID);
		assert(localDefaults.baseUrl === "http://127.0.0.1:18080/v1" &&
			localDefaults.model === "mlx-community/Qwen3-ASR-0.6B-8bit" && localDefaults.language === "auto" && localDefaults.keyEmpty,
			"本地模型默认值或独立空 Key 不正确");
		assert(JSON.stringify(await getSettingOptionValues(page, "转写模型")) === JSON.stringify([
			"mlx-community/Qwen3-ASR-0.6B-8bit", "local/qwen3-asr-0.6b-sortformer-4spk", "OpenMOSS-Team/MOSS-Transcribe-Diarize",
			"sensevoice-meeting", "__custom__"
		]), "本地模型应包含原有模型、内网 SenseVoice 和自定义模型");
		assert(await (await getActiveSetting(page, "API Key（可选）")).isVisible(), "本地模型未说明 Key 可选");
		await (await getActiveSetting(page, "转写配置自检")).getByRole("button", { name: "检查转写配置", exact: true }).click();
		const diagnosticModal = page.locator(".echo-notes-provider-diagnostics-modal");
		await diagnosticModal.waitFor({ state: "visible" });
		assert((await diagnosticModal.textContent()).includes("未发现阻塞性问题"), "本机模型无 Key 时被自检阻断");
		assert(!(await diagnosticModal.textContent()).includes("长音频分段暂不支持"), "本地长音频能力仍显示旧限制");
		await page.keyboard.press("Escape");
		await diagnosticModal.waitFor({ state: "hidden" });

		await selectSettingOption(page, "转写模型", "OpenMOSS-Team/MOSS-Transcribe-Diarize");
		const mossInfo = await (await getActiveSetting(page, "本地模型能力")).textContent();
		assert(mossInfo.includes("18083") && mossInfo.includes("人数上限未声明"), "MOSS 不应沿用 Qwen 四人限制或声称探测成功");
		await selectSettingOption(page, "转写模型", "local/qwen3-asr-0.6b-sortformer-4spk");
		await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
		await getActivePanel(page).locator('[data-capability-tab="speaker"]').click();
		assert((await getActivePanel(page).textContent()).includes("随模型启用"), "本地分说话人模型未正确显示已启用状态");
		assert(!(await (await getActiveSetting(page, "说话人标签样式")).locator('select:not([aria-hidden="true"])').isDisabled()), "本地分说话人模型无法设置标签样式");
		assert(localDefaults.localEnhancement?.hotwordEnhancementEnabled === false && localDefaults.localEnhancement?.contextEnhancementEnabled === false,
			"本地增强必须默认关闭");
		await page.evaluate((pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.memoryInitialized = true;
			plugin.settingTab.refreshSettings();
		}, PLUGIN_ID);
		await getActivePanel(page).locator('[data-capability-tab="hotwords"]').click();
		assert((await getActivePanel(page).textContent()).includes("合计 1000 字"), "本地热词预算未展示");
		assert(!(await getActivePanel(page).textContent()).includes("审核候选"), "本地增强不得自动使用 AI 候选");
		await setSettingToggle(page, "热词增强", true);
		assert(!(await (await getActiveSetting(page, "人工术语")).getByRole("button").isDisabled()), "本地人工词库入口未启用");
		await getActivePanel(page).locator('[data-capability-tab="context"]').click();
		assert((await getActivePanel(page).textContent()).includes("不会自动加入 Memory"), "本地背景缺少人工来源说明");
		await setSettingToggle(page, "会议背景", true);
		const localFlags = await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.localEnhancement, PLUGIN_ID);
		assert(localFlags.hotwordEnhancementEnabled && localFlags.contextEnhancementEnabled, "本地两个增强开关未独立保存");
		await setSettingToggle(page, "会议背景", false);
		await getActivePanel(page).locator('[data-capability-tab="hotwords"]').click();
		await setSettingToggle(page, "热词增强", false);
		await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
		await selectSettingOption(page, "转写模型", "__custom__");
		await (await getActiveSetting(page, "自定义转写模型")).locator('input[type="text"]').fill("custom/immediate-local");
		await selectSettingOption(page, "服务商", "lm-studio");
		assert(await getSettingTextValue(page, "转写模型") === "lm/immediate-switch", "快速切换服务商丢失 LM Studio 自定义模型");
		await selectSettingOption(page, "服务商", "local-openai-compatible");
		assert(await getSettingTextValue(page, "自定义转写模型") === "custom/immediate-local", "本地自定义模型在切换后丢失");
		const advanced = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
		await advanced.locator("summary").click();
		const baseSetting = await getActiveSetting(page, "Base URL");
		await baseSetting.locator('input[type="text"]').fill("http://192.168.1.2:18080/v1");
		await baseSetting.locator('input[type="text"]').blur();
		await baseSetting.getByText("本地模型只支持", { exact: false }).waitFor({ state: "visible" });
		assert(await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.baseUrl, PLUGIN_ID) ===
			"http://127.0.0.1:18080/v1", "非本机地址不应写入本地服务商配置");
		await baseSetting.locator('input[type="text"]').fill("http://[::1]:23456/v1");
		await baseSetting.locator('input[type="text"]').blur();
		await baseSetting.getByText("已保存", { exact: true }).waitFor({ state: "visible" });
		const language = (await getActiveSetting(page, "默认转写语言")).locator('select:not([aria-hidden="true"])');
		await language.selectOption("en");
		await page.waitForFunction((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.language === "en", PLUGIN_ID);
		await (await getActiveSetting(page, "自定义语言代码")).locator('input[type="text"]').fill("fr");
		await selectSettingOption(page, "服务商", "lm-studio");
		await selectSettingOption(page, "服务商", "local-openai-compatible");
		const restored = await page.evaluate(async (pluginId) => {
			const plugin = window.app.plugins.plugins[pluginId];
			await plugin.loadSettings();
			plugin.settingTab.showDestination("transcription-service");
			return {
				local: plugin.settings.offlineTranscription,
				lm: plugin.settings.offlineTranscriptionByProvider["lm-studio"],
				keyIsolated: plugin.getApiKey("local-openai-compatible") === "" && plugin.getApiKey("lm-studio") === "ui-test-lm-only-key"
			};
		}, PLUGIN_ID);
		assert(restored.local.model === "custom/immediate-local" && restored.local.baseUrl === "http://[::1]:23456/v1" &&
			restored.local.language === "fr" && restored.lm.model === "lm/immediate-switch" &&
			restored.lm.baseUrl === "http://localhost:1234/custom" && restored.lm.language === "yue" && restored.keyIsolated,
			"重载设置后各服务商的地址、模型、语言或 Key 隔离不正确");

		// T19: 通过本地 Provider 的服务页入口进入能力增强；校验、草稿及本机存储保持有效。
		// 服务商切换会重绘面板并折叠高级配置，先确保高级 details 展开。
		if (await advanced.getAttribute("open") === null) {
			await advanced.locator("summary").click();
		}
		assert(await advanced.locator(".echo-notes-local-asr-service-block").count() === 0, "服务页不再内嵌启停配置");
		await advanced.locator(".echo-notes-local-asr-jump button").click();
		const asrBlock = getActivePanel(page).locator(".echo-notes-local-asr-service-block");
		await asrBlock.waitFor({ state: "visible" });
		await asrBlock.locator(".echo-notes-local-asr-config-toggle").click();
		const beforeRepairLayout = await asrBlock.locator(".echo-notes-local-asr-parameter-grid").evaluate((grid) => {
			const bounds = grid.getBoundingClientRect();
			return [...grid.querySelectorAll("input")].every((input) => input.getBoundingClientRect().right <= bounds.right + 1);
		});
		assert(beforeRepairLayout, "本地 ASR 时间输入越出参数区");
		await asrBlock.locator(".echo-notes-local-asr-config-toggle").click();
		assert((await asrBlock.locator(".echo-notes-local-asr-status").textContent()).includes("自动管理已关闭"), "本地服务自动管理应显示关闭状态");
		assert((await asrBlock.locator(".echo-notes-local-asr-summary").textContent()).includes("尚未配置启停命令"), "摘要行应反映未配置状态");
		const asrToggleButton = asrBlock.locator(".echo-notes-local-asr-config-toggle");
		assert((await asrToggleButton.getAttribute("aria-expanded")) === "false", "启停配置默认折叠");
		const asrToggle = asrBlock.locator('input[type="checkbox"]').last();

		await asrToggle.click();
		const validationError = asrBlock.locator("[role=\"alert\"]");
		await validationError.waitFor({ state: "visible" });
		assert((await validationError.textContent()).includes("请先填写启动命令和关闭命令。"), "未配置命令时启用应被拒绝");
		await page.waitForFunction((toggle) => !toggle.checked, await asrToggle.elementHandle());
		assert(!(await asrToggle.isChecked()), "启用失败后开关应回退为关闭");
		assert((await asrToggleButton.getAttribute("aria-expanded")) === "true", "启用失败应展开配置");
		const commandInputs = asrBlock.locator(".echo-notes-local-asr-command-input");
		await commandInputs.nth(0).fill("/opt/asr/start.sh");
		await commandInputs.nth(1).fill("/opt/asr/stop.sh");
		await commandInputs.nth(1).blur();
		await asrBlock.locator(".echo-notes-local-asr-summary").waitFor();
		assert((await asrBlock.locator(".echo-notes-local-asr-summary").textContent()).includes("已配置启动与关闭命令"), "填写命令后摘要应更新");
		await asrToggle.click();
		await validationError.waitFor({ state: "hidden" });
		assert(await asrToggle.isChecked(), "配置完整后启用应成功");
		assert((await asrBlock.locator(".echo-notes-local-asr-status").textContent()).includes("已启用，等待转写"), "启用后状态应更新");
		const persistedProfile = await page.evaluate(() => window.app.loadLocalStorage("echo-notes:local-asr-lifecycle:v1"));
		assert(typeof persistedProfile === "string" && persistedProfile.includes("/opt/asr/start.sh"), "配置应保存到设备级 localStorage");
		assert((await page.evaluate((pluginId) => JSON.stringify(window.app.plugins.plugins[pluginId].settings), PLUGIN_ID)).indexOf("/opt/asr/start.sh") === -1,
			"命令不得写入 data.json 同步设置");
		return { defaults: true, presets: true, optionalKey: true, diagnostics: true, providerDraftFlush: true, persistedProfiles: true };
	} finally {
		await page.evaluate(async ({ pluginId, previous }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription = previous.offline;
			plugin.settings.memoryInitialized = previous.memoryInitialized;
			plugin.settings.offlineTranscriptionByProvider = previous.profiles;
			plugin.settings.transcriptionMode = previous.mode;
			await plugin.saveApiKey("lm-studio", previous.lmKey);
			await plugin.saveApiKey("local-openai-compatible", previous.localKey);
			await plugin.saveSettings();
			plugin.settingTab.activeSettingsStage = previous.stage;
			plugin.settingTab.activeTranscriptionSettingsSection = previous.transcriptionSection;
			plugin.settingTab.activeAnalysisSettingsSection = previous.analysisSection;
			plugin.settingTab.activeTranscriptionCapability = previous.capability;
			plugin.settingTab.refreshSettings();
			try { window.app.saveLocalStorage("echo-notes:local-asr-lifecycle:v1", "{}"); } catch { /* absent is fine */ }
		}, { pluginId: PLUGIN_ID, previous: snapshot });
	}
}

async function verifyTabs(page) {
	const transcriptionTab = page.locator('[data-settings-stage="transcription"]');
	const analysisTab = page.locator('[data-settings-stage="analysis"]');
	const memoryTab = page.locator('[data-settings-stage="memory"]');
	const agentTab = page.locator('[data-settings-stage="agent"]');

	assert(await transcriptionTab.getAttribute("aria-selected") === "true", "首次打开应选中录音转写");
	assert(await agentTab.isDisabled(), "外部 Agent 步骤必须保持禁用");
	assert((await agentTab.getAttribute("tabindex")) === "-1", "外部 Agent 步骤必须移出键盘顺序");
	await verifyTabRelationships(page);

	await analysisTab.click();
	assert(await analysisTab.getAttribute("aria-selected") === "true", "点击后应选中 AI 分析");
	assert(
		(await getActivePanel(page).locator(".echo-notes-settings-section-tabs").count()) === 0,
		"AI 分析关闭时不应显示二级分类"
	);
	await analysisTab.press("Home");
	assert(await transcriptionTab.getAttribute("aria-selected") === "true", "顶层 Home 应切到录音转写");
	await transcriptionTab.press("End");
	assert(await memoryTab.getAttribute("aria-selected") === "true", "顶层 End 应切到记忆提取");
	await memoryTab.press("ArrowLeft");
	assert(await analysisTab.getAttribute("aria-selected") === "true", "记忆提取左方向键应切到 AI 分析");
	await analysisTab.press("ArrowLeft");
	assert(await transcriptionTab.getAttribute("aria-selected") === "true", "顶层左方向键应切换阶段");
	await transcriptionTab.press("ArrowRight");
	assert(await analysisTab.getAttribute("aria-selected") === "true", "顶层右方向键应切换阶段");

	await transcriptionTab.click();
	const activePanel = getActivePanel(page);
	const sectionTabs = activePanel.locator(".echo-notes-settings-section-tab");
	assert((await sectionTabs.allTextContents()).join("|") === "转写服务|能力增强|输出规则|自动化与日志", "转写二级分类不完整");
	const serviceTab = sectionTabs.filter({ hasText: "转写服务" });
	const advancedTab = sectionTabs.filter({ hasText: "能力增强" });
	const outputTab = sectionTabs.filter({ hasText: "输出规则" });
	const automationTab = sectionTabs.filter({ hasText: "自动化与日志" });
	await outputTab.click();
	const outputSelected = await outputTab.getAttribute("aria-selected");
	assert(
		outputSelected === "true",
		`点击后应选中输出规则：${JSON.stringify(await sectionTabs.evaluateAll((tabs) => tabs.map((tab) => ({ text: tab.textContent, selected: tab.getAttribute("aria-selected"), connected: tab.isConnected }))))}`
	);
	await outputTab.press("End");
	assert(await automationTab.getAttribute("aria-selected") === "true", "二级 End 应切到末项");
	await automationTab.press("Home");
	assert(await serviceTab.getAttribute("aria-selected") === "true", "二级 Home 应切回首项");
	await serviceTab.press("ArrowLeft");
	assert(await automationTab.getAttribute("aria-selected") === "true", "二级左方向键应循环切换");
	await automationTab.press("ArrowRight");
	assert(await serviceTab.getAttribute("aria-selected") === "true", "二级右方向键应循环切换");
	assert(
		await activePanel.locator(".echo-notes-settings-section-tabs").evaluate((element) => getComputedStyle(element).position) !== "sticky",
		"转写二级分类不应在滚动时遮挡内容"
	);
	assert(
		JSON.stringify(await getSettingOptionValues(page, "服务商")) ===
			JSON.stringify(["aliyun-bailian", "siliconflow", "mosi", "google-transcribe", "ollama", "lm-studio", "local-openai-compatible"]),
		"离线转写服务商的成员或顺序不正确"
	);
	assert(
		JSON.stringify(await getSettingOptionValues(page, "转写模型")) ===
			JSON.stringify(["qwen-audio-3.1-asr-flash-filetrans", "qwen-audio-3.0-asr-flash-filetrans", "qwen3-asr-flash"]),
		"阿里百炼转写模型选项不完整"
	);
	await advancedTab.click();
	const serviceContext = activePanel.locator('.echo-notes-transcription-context');
	assert(await serviceContext.locator('.echo-notes-transcription-context-provider').count() === 1, "当前服务卡缺少服务商主信息");
	assert(await serviceContext.locator('.echo-notes-transcription-context-model').count() === 1, "当前服务卡缺少模型主信息");
	assert(await serviceContext.locator('.echo-notes-transcription-context-current').count() === 1, "当前服务卡缺少当前模型标识");
	assert(await serviceContext.getByRole("button", { name: "切换服务", exact: true }).count() === 1, "当前服务信息栏缺少切换服务入口");
	assert(await serviceContext.locator('.echo-notes-transcription-context-chip, .echo-notes-transcription-context-details').count() === 0,
		"当前服务信息栏不应继续展示能力 Tag 或技术详情");
	const capabilityTabs = activePanel.locator('.echo-notes-settings-capability-tab');
	assert(
		JSON.stringify(await capabilityTabs.locator('.echo-notes-settings-capability-tab-title > span:first-child').allTextContents()) ===
			JSON.stringify(["快捷键配置", "融合转写", "说话人分离", "术语增强", "上下文增强"]),
		"能力增强未按固定五卡顺序组织"
	);
	assert(await capabilityTabs.locator('.echo-notes-settings-capability-tab-description').count() === 0, "V6 能力入口不应包含描述段落");
	assert(await activePanel.locator('.echo-notes-settings-capability-panel').count() === 1, "V6 应复用单一详情容器");
	assert(await capabilityTabs.evaluateAll((tabs) => tabs.every((tab) => tab.getAttribute("aria-controls") === tabs[0]?.getAttribute("aria-controls"))), "能力入口应关联同一详情容器");
	assert(await capabilityTabs.evaluateAll((tabs) => {
		const firstRow = tabs.slice(0, 3).map((tab) => tab.getBoundingClientRect());
		return firstRow.length === 3 && firstRow.every((rect) => Math.abs(rect.width - firstRow[0].width) <= 1) &&
			new Set(firstRow.map((rect) => Math.round(rect.top))).size === 1;
	}), "能力入口应保持三列等宽布局");
	assert(await capabilityTabs.first().getAttribute("aria-selected") === "true", "首次进入能力增强应默认选择快捷键配置");
	await capabilityTabs.first().press("ArrowRight");
	await page.waitForFunction(() => document.querySelector('[data-capability-tab="fusion"]')?.getAttribute("aria-selected") === "true");
	assert(await activePanel.locator('[data-capability-tab="fusion"]').getAttribute("aria-selected") === "true", "右方向键未切换到融合转写");
	const fusionPanel = activePanel.locator('.echo-notes-settings-capability-panel:not([hidden])');
	assert(await fusionPanel.getByText("融合转写", { exact: false }).count() >= 1, "融合面板缺少功能标题");
	assert(await fusionPanel.getByText("只支持硅基流动", { exact: false }).count() === 1, "非硅基流动配置应明确双模型不可用原因");
	assert(await fusionPanel.getByText("不保证准确率提升", { exact: false }).count() === 0, "不可用状态不应伪造已启用后的上传说明");
	await activePanel.locator('[data-capability-tab="speaker"]').click();
	assert(
		await (await getActiveSetting(page, "说话人分离")).locator(".checkbox-container")
			.evaluate((element) => element.classList.contains("is-enabled")),
		"阿里 filetrans 说话人分离应默认开启"
	);
	assert((await getSettingTextValue(page, "说话人数")) === "", "阿里 filetrans 说话人数应默认自动判断");
	assert(await activePanel.getByText("效果预览（示例）", { exact: true }).count() === 1, "说话人面板缺少示例标识");
	const memoryInitialized = await page.evaluate(
		(pluginId) => window.app.plugins.plugins[pluginId].settings.memoryInitialized,
		PLUGIN_ID
	);
	await activePanel.locator('[data-capability-tab="hotwords"]').click();
	const hotwordEnhancementSetting = await getActiveSetting(page, "术语增强");
	assert(
		await hotwordEnhancementSetting.locator(".checkbox-container")
			.evaluate((element) => element.classList.contains("is-disabled")) === !memoryInitialized,
		"术语增强开关的 Memory 初始化限制不正确"
	);
	assert(await (await getActiveSetting(page, "人工术语")).isVisible(), "术语关闭时应保留配置布局");
	assert(await (await getActiveSetting(page, "人工术语")).getByRole("button").isDisabled(), "术语关闭时配置入口应禁用");
	await activePanel.locator('[data-capability-tab="context"]').click();
	assert(await (await getActiveSetting(page, "预览实际内容")).isVisible(), "上下文关闭时应保留配置布局");
	assert(await (await getActiveSetting(page, "预览实际内容")).getByRole("button").isDisabled(), "上下文关闭时预览入口应禁用");
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.memoryInitialized = true;
		plugin.settings.offlineTranscription.aliyunFiletrans.hotwordEnhancementEnabled = false;
		plugin.settings.offlineTranscription.aliyunFiletrans.contextEnhancementEnabled = false;
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-recording");
	}, PLUGIN_ID);
	await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
	await activePanel.locator('[data-capability-tab="speaker"]').click();
	const speakerCountSetting = await getActiveSetting(page, "说话人数");
	const speakerCountInput = speakerCountSetting.locator('input[type="text"]');
	await speakerCountInput.fill("3");
	await speakerCountInput.blur();
	await speakerCountSetting.getByText("已保存", { exact: true }).waitFor({ state: "visible" });
	await setSettingToggle(page, "说话人分离", false);
	assert(await (await getActiveSetting(page, "说话人数")).locator("input").isDisabled(), "关闭说话人分离后人数输入应禁用但保留");
	assert(
		await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.aliyunFiletrans.speakerCount, PLUGIN_ID) === 3,
		"关闭说话人分离时不应清除已保存的说话人数"
	);
	await setSettingToggle(page, "说话人分离", true);
	assert((await getSettingTextValue(page, "说话人数")) === "3", "重新开启后未恢复说话人数");
	await activePanel.locator('[data-capability-tab="hotwords"]').click();
	await setSettingToggle(page, "术语增强", true);
	assert(!(await (await getActiveSetting(page, "人工术语")).getByRole("button").isDisabled()), "开启术语增强后配置入口仍禁用");
	await setSettingToggle(page, "术语增强", false);
	assert(await (await getActiveSetting(page, "人工术语")).getByRole("button").isDisabled(), "关闭术语增强后配置入口未禁用");
	await activePanel.locator('[data-capability-tab="context"]').click();
	await setSettingToggle(page, "上下文增强", true);
	assert(!(await (await getActiveSetting(page, "预览实际内容")).getByRole("button").isDisabled()), "开启上下文增强后预览入口仍禁用");
	await setSettingToggle(page, "上下文增强", false);
	assert(await (await getActiveSetting(page, "预览实际内容")).getByRole("button").isDisabled(), "关闭上下文增强后预览入口未禁用");
	await page.evaluate(async ({ pluginId, memoryInitialized }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.memoryInitialized = memoryInitialized;
		plugin.settings.offlineTranscription.aliyunFiletrans.hotwordEnhancementEnabled = false;
		plugin.settings.offlineTranscription.aliyunFiletrans.contextEnhancementEnabled = false;
		delete plugin.settings.offlineTranscription.aliyunFiletrans.speakerCount;
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-recording");
	}, { pluginId: PLUGIN_ID, memoryInitialized });
	await transcriptionTab.click();
	await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
	await serviceTab.click();
	await selectSettingOption(page, "服务商", "siliconflow");
	await advancedTab.click();
	assert(await serviceContext.locator('.echo-notes-transcription-context-chip').count() === 0,
		"SiliconFlow 服务信息栏不应展示旧能力 Tag");
	for (const capabilityId of ["speaker", "hotwords", "context"]) {
		await activePanel.locator(`[data-capability-tab="${capabilityId}"]`).click();
		assert(await activePanel.locator('.echo-notes-settings-capability-panel:not([hidden]) .echo-notes-transcription-capability-empty').count() === 1,
			`${capabilityId} 不支持状态缺少恢复说明`);
		assert(await activePanel.locator('.echo-notes-settings-capability-panel:not([hidden]) .checkbox-container').count() === 0 &&
			await activePanel.locator('.echo-notes-settings-capability-panel:not([hidden]) .echo-notes-transcription-capability-status.is-unsupported').count() === 1,
			`${capabilityId} 不支持状态仍含开关或缺少状态`);
	}
	await activePanel.getByRole("button", { name: "前往转写服务", exact: true }).click();
	await page.waitForFunction(() => (
		document.activeElement?.closest('[data-echo-notes-guide-target="transcription-provider"]') !== null
	));
	assert(await serviceTab.getAttribute("aria-selected") === "true", "空状态操作未返回转写服务");
	const transcriptionAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).first();
	assert(await transcriptionAdvanced.getAttribute("open") === null, "转写高级配置应默认折叠");
	assert(await (await getActiveSetting(page, "转写模型")).isVisible(), "转写模型应在基础配置中可见");
	assert(await (await getActiveSetting(page, "转写配置自检")).isVisible(), "转写配置自检应在基础配置中可见");
	const serviceOrder = await activePanel.locator('.echo-notes-settings-section-panel:not([hidden])').evaluate((panel) => (
		[...panel.children]
			.map((element) => {
				if (element.matches(".setting-item")) {
					return element.querySelector(".setting-item-name")?.textContent?.trim() ?? "";
				}
				if (element.matches(".echo-notes-provider-capability")) {
					return "当前服务商能力";
				}
				if (element.matches(".echo-notes-settings-advanced")) {
					return "高级配置";
				}
				return "";
			})
			.filter(Boolean)
	));
	const orderIndex = (label) => serviceOrder.findIndex((item) => item.includes(label));
	assert(
		orderIndex("服务商") < orderIndex("API Key") &&
		orderIndex("API Key") < orderIndex("转写模型") &&
		orderIndex("转写模型") < orderIndex("转写配置自检") &&
		orderIndex("转写配置自检") < orderIndex("高级配置"),
		`转写服务设置顺序不符合信息架构：${JSON.stringify(serviceOrder)}`
	);
	assert(
		JSON.stringify(await getSettingOptionValues(page, "转写模型")) ===
			JSON.stringify([
				"Qwen/Qwen3-ASR-1.7B",
				"XingChenAGI/XingChenASR-Diarize-V3.0",
				"XingChenAGI/XingChenASR-V3.2-Ultra",
				"XingChenAGI/XingChenGSR-V1.0",
				"FunAudioLLM/SenseVoiceSmall",
				"__custom__"
			]),
		"SiliconFlow 转写模型选项不完整"
	);
	const sf = expectedSiliconFlowRates();
	const priceDetails = activePanel.locator(".echo-notes-asr-price-details");
	await priceDetails.locator("summary").click();
	assert(await priceDetails.locator(".echo-notes-asr-rate").count() === 7, "价目表应包含七个已核对的中国站 ASR ID");
	const priceText = await priceDetails.textContent();
	assert(priceText.includes("仅支持英文") && priceText.includes("¥0.000220/秒") && priceText.includes("¥0/千字符"), "七款模型的适用语言或计费单位不完整");
	await priceDetails.locator("summary").click();
	assert(
		JSON.stringify(await getSettingOptionLabels(page, "转写模型")) ===
			JSON.stringify([
				"【¥0.792/小时】Qwen/Qwen3-ASR-1.7B（综合且快速）",
				sf.changed + "XingChenAGI/XingChenASR-Diarize-V3.0（说话人分离）",
				sf.changed + "XingChenAGI/XingChenASR-V3.2-Ultra（方言优化）",
				sf.gsr + "XingChenAGI/XingChenGSR-V1.0（语义理解矫正）",
				"【¥0/千字符】FunAudioLLM/SenseVoiceSmall",
				"自定义模型"
			]),
		"SiliconFlow 转写模型展示名称与价格标签不符合要求"
	);
	for (const advancedSettingName of ["Base URL", "默认转写语言", "自定义语言代码"]) {
		const advancedSetting = await getActiveSetting(page, advancedSettingName);
		assert(!(await advancedSetting.isVisible()), `${advancedSettingName} 应在高级配置折叠时隐藏`);
	}
	assert((await activePanel.getByText("硅基流动注册链接", { exact: true }).count()) === 0, "服务商注册入口不应再单独占用设置行");
	assert(
		(await activePanel.getByText("自定义转写模型", { exact: true }).count()) === 0,
		"使用官方模型时不应显示自定义模型输入框"
	);
	const presetModels = [
		{
			id: "Qwen/Qwen3-ASR-1.7B",
			description: "支持多语言与中文方言识别，兼顾准确性与效率。",
			note: "实际耗时受音频长度、网络与服务负载影响。"
		},
		{
			id: "XingChenAGI/XingChenASR-Diarize-V3.0",
			description: "面向复杂会议的语音转写，侧重区分不同话者。",
			note: "当前插件使用服务返回的文本；结构化说话人展示尚未接入。"
		},
		{
			id: "XingChenAGI/XingChenASR-V3.2-Ultra",
			description: "面向中英与方言混合语音，增强方言识别。",
			note: "具体覆盖与效果以服务商说明和实际音频测试为准。"
		},
		{
			id: "XingChenAGI/XingChenGSR-V1.0",
			description: "结合上下文进行语义增强，改善转写内容。",
			note: "关键人名、数字和专有名词建议对照原始录音复核。"
		},
		{
			id: "FunAudioLLM/SenseVoiceSmall",
			description: "通用多语言语音识别，适合日常录音与常见中英文内容。",
			note: "保留现有默认值；发起转写时可选择更换，不会强制替换。"
		}
	];
	for (const model of presetModels) {
		await selectSettingOption(page, "转写模型", model.id);
		const savedModel = await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
			PLUGIN_ID
		);
		assert(savedModel === model.id, `转写模型未保存纯 ID：${model.id}`);
		const activeModelSetting = await getActiveSetting(page, "转写模型");
		const modelSelect = activeModelSetting.locator('select:not([aria-hidden="true"])');
		const displayedModel = await modelSelect.inputValue();
		assert(displayedModel === savedModel, `转写模型无法在设置页回显：${JSON.stringify({ displayedModel, savedModel })}`);
		const descriptionId = await modelSelect.getAttribute("aria-describedby");
		const descriptionText = descriptionId ? await page.locator(`#${descriptionId}`).textContent() : null;
		assert(descriptionText?.includes(model.description) && descriptionText.includes(model.note),
			`转写模型说明或 ARIA 关联不正确：${model.id}`);
	}
	const officialTranscriptionModel = await page.evaluate(
		(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
		PLUGIN_ID
	);
	await selectSettingOption(page, "转写模型", "__custom__");
	const customModelSetting = await getActiveSetting(page, "自定义转写模型");
	assert(await customModelSetting.isVisible(), "选择自定义模型后应在基础配置中就地显示模型 ID 输入框");
	assert(
		(await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
			PLUGIN_ID
		)) === officialTranscriptionModel,
		"选择自定义模型时不应覆盖当前有效模型"
	);
	const customModelInput = customModelSetting.locator('input[type="text"]');
	await customModelInput.fill(" ");
	await customModelInput.blur();
	await customModelSetting.getByText("模型 ID 不能为空。", { exact: true }).waitFor({ state: "visible" });
	assert(
		(await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
			PLUGIN_ID
		)) === officialTranscriptionModel,
		"无效自定义模型不应写入设置"
	);
	await customModelInput.fill("XingChenAGI/Xing-Audio4.0-ASR-Preview");
	await customModelInput.blur();
	await activePanel.locator(".echo-notes-asr-current-price").filter({ hasText: "仅支持英文" }).waitFor();
	await customModelInput.fill("custom/test-asr");
	await customModelInput.blur();
	await customModelSetting.getByText("已保存", { exact: true }).waitFor({ state: "visible" });
	assert(
		(await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
			PLUGIN_ID
		)) === "custom/test-asr",
		"合法自定义模型未保存"
	);
	await customModelInput.fill("custom/delayed-overwrite");
	await selectSettingOption(page, "转写模型", "Qwen/Qwen3-ASR-1.7B");
	await page.waitForTimeout(800);
	assert(
		(await page.evaluate(
			(pluginId) => window.app.plugins.plugins[pluginId].settings.offlineTranscription.model,
			PLUGIN_ID
		)) === "Qwen/Qwen3-ASR-1.7B",
		"已离开页面的自定义模型延迟保存覆盖了较新的预设选择"
	);
	await selectSettingOption(page, "转写模型", "FunAudioLLM/SenseVoiceSmall");
	assert(
		(await activePanel.getByText("自定义转写模型", { exact: true }).count()) === 0,
		"切回官方模型后应隐藏自定义模型输入框"
	);
	for (const [modelId, expectedDescription] of [
		["TeleAI/TeleSpeechASR", "当前为旧版保留的模型 ID"],
		["custom/future-asr", "当前使用自定义模型"]
	]) {
		await page.evaluate(async ({ pluginId, selectedModelId }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.offlineTranscription.model = selectedModelId;
			await plugin.saveSettings();
			plugin.settingTab.showDestination("transcription-service");
		}, { pluginId: PLUGIN_ID, selectedModelId: modelId });
		const savedCustomSetting = await getActiveSetting(page, "转写模型");
		assert(await savedCustomSetting.locator('select:not([aria-hidden="true"])').inputValue() === "__custom__",
			`已保存的兼容模型未按自定义模式展示：${modelId}`);
		assert(await (await getActiveSetting(page, "自定义转写模型")).locator('input[type="text"]').inputValue() === modelId,
			`已保存的兼容模型 ID 未原样回显：${modelId}`);
		assert((await savedCustomSetting.textContent())?.includes(expectedDescription),
			`已保存的兼容模型缺少正确说明：${modelId}`);
	}
	await selectSettingOption(page, "转写模型", "FunAudioLLM/SenseVoiceSmall");
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-service");
	}, PLUGIN_ID);
	const upgradeReminderSetting = await getActiveSetting(page, "模型升级提醒");
	await upgradeReminderSetting.getByRole("button", { name: "恢复提醒", exact: true }).click();
	await page.waitForFunction((pluginId) => (
		window.app.plugins.plugins[pluginId].settings.siliconflowSenseVoiceUpgradeNoticeDismissed === false
	), PLUGIN_ID);
	await activePanel.getByText("模型升级提醒", { exact: true }).waitFor({ state: "detached", timeout: 10_000 });

	await selectSettingOption(page, "服务商", "mosi");
	const fixedTranscriptionModel = (await getActiveSetting(page, "转写模型")).locator('input[type="text"]');
	assert(await fixedTranscriptionModel.isDisabled(), "MOSI 固定模型应不可编辑");
	await advancedTab.click();
	await activePanel.locator('[data-capability-tab="speaker"]').click();
	await setSettingToggle(page, "说话人分离", false);
	assert(
		(await serviceContext.locator('.echo-notes-transcription-context-model').textContent()) === "moss-transcribe",
		"关闭 MOSI 说话人分离后固定模型不正确"
	);
	await setSettingToggle(page, "说话人分离", true);
	assert(
		(await serviceContext.locator('.echo-notes-transcription-context-model').textContent()) === "moss-transcribe-diarize",
		"开启 MOSI 说话人分离后固定模型不正确"
	);

	await selectSettingOption(page, "转写模式", "realtime");
	assert(
		(await serviceContext.locator('.echo-notes-transcription-context-model').textContent()) === "doubao-seed-asr-2.0",
		"AgentPlan 实时转写固定模型未在摘要中展示"
	);
	assert(
		await (await getActiveSetting(page, "说话人分离"))
			.locator('.echo-notes-transcription-capability-status.is-fixed')
			.getByText("始终开启", { exact: true })
			.count() === 1,
		"AgentPlan 说话人分离缺少“始终开启”特殊状态"
	);
	await selectSettingOption(page, "转写模式", "offline");
	await serviceTab.click();
	await selectSettingOption(page, "服务商", "siliconflow");
	await transcriptionAdvanced.locator("summary").click();
	for (const advancedSettingName of ["Base URL", "默认转写语言", "自定义语言代码"]) {
		assert(await (await getActiveSetting(page, advancedSettingName)).isVisible(), `${advancedSettingName} 应在展开高级配置后显示`);
	}

	await outputTab.click();
	await selectSettingOption(page, "输出目录策略", "custom-folder");
	await activePanel.getByText("自定义输出目录", { exact: true }).waitFor({ state: "visible" });
	assert(await outputTab.getAttribute("aria-selected") === "true", "输出策略重绘后应保留输出规则分类");

	await serviceTab.click();
	await selectSettingOption(page, "转写模式", "realtime");
	await activePanel.getByText("麦克风", { exact: true }).waitFor({ state: "visible" });
	assert(await serviceTab.getAttribute("aria-selected") === "true", "实时模式重绘后应保留转写服务分类");
	await selectSettingOption(page, "转写模式", "offline");
	const activeServiceSection = activePanel.locator('.echo-notes-settings-section-panel:not([hidden])');
	assert((await activeServiceSection.getByText("快捷录音", { exact: true }).count()) === 0, "快捷录音不应显示在转写服务");
	assert(await serviceTab.getAttribute("aria-selected") === "true", "离线模式重绘后应保留转写服务分类");
	await advancedTab.click();
	await activePanel.locator('[data-capability-tab="shortcuts"]').click();
	const activeAdvancedSection = activePanel.locator('.echo-notes-settings-section-panel:not([hidden])');
	const recordingSection = activeAdvancedSection.locator('.echo-notes-settings-capability-panel:not([hidden])');
	await recordingSection.getByText("快捷键配置", { exact: true }).waitFor({ state: "visible" });
	assert(
		(await recordingSection.getByText("核心录音机", { exact: false }).count()) >= 1 &&
		(await recordingSection.getByText("不控制 Echo Notes 实时采集", { exact: false }).count()) === 1,
		"快捷键配置面板缺少核心录音机和实时模式边界说明"
	);
	assert(
		await recordingSection.locator('input[type="text"]').count() === 0 &&
		await recordingSection.getByRole("button", { name: "保存", exact: true }).count() === 0 &&
		await recordingSection.locator('.echo-notes-quick-recording-hotkey-capture').count() === 3,
		"快捷键配置包含文本参数或保存按钮，或缺少三项热键记录控件"
	);
	const recorderAutoEnable = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const manager = window.app.internalPlugins;
		if (typeof manager?.setEnable !== "function") {
			return { supported: false };
		}
		await manager.setEnable("audio-recorder", false);
		const before = plugin.isOfficialAudioRecorderEnabled();
		const result = await plugin.ensureOfficialAudioRecorderEnabled();
		return { supported: true, before, result, after: plugin.isOfficialAudioRecorderEnabled() };
	}, PLUGIN_ID);
	assert(
		!recorderAutoEnable.supported || (
			recorderAutoEnable.before === false &&
			recorderAutoEnable.result === "enabled" &&
			recorderAutoEnable.after === true
		),
		`核心录音机未按约定自动开启：${JSON.stringify(recorderAutoEnable)}`
	);
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		window.__echoNotesQuickRecordingMocks = {
			isEnabled: plugin.isOfficialAudioRecorderEnabled,
			ensureEnabled: plugin.ensureOfficialAudioRecorderEnabled,
			canWriteShortcuts: plugin.canWriteObsidianShortcutBindings
		};
		plugin.isOfficialAudioRecorderEnabled = () => false;
		plugin.ensureOfficialAudioRecorderEnabled = async () => "failed";
		plugin.canWriteObsidianShortcutBindings = () => false;
		plugin.settingTab.showDestination("transcription-recording");
	}, PLUGIN_ID);
	const failedRecordingCard = getActivePanel(page).locator('.echo-notes-settings-capability-panel:not([hidden])');
	await failedRecordingCard.getByText("自动开启失败", { exact: true }).waitFor({ state: "visible" });
	assert(
		await failedRecordingCard.locator('.echo-notes-quick-recording-hotkey-capture:disabled').count() === 3 &&
		await failedRecordingCard.getByRole("button", { name: "打开快捷键设置", exact: true }).count() === 1 &&
		await failedRecordingCard.getByRole("button", { name: "打开核心插件设置", exact: true }).count() === 1,
		"自动开启失败或快捷键管理器不可写时缺少正确降级入口"
	);
	await page.evaluate((pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const mocks = window.__echoNotesQuickRecordingMocks;
		plugin.isOfficialAudioRecorderEnabled = mocks.isEnabled;
		plugin.ensureOfficialAudioRecorderEnabled = mocks.ensureEnabled;
		plugin.canWriteObsidianShortcutBindings = mocks.canWriteShortcuts;
		delete window.__echoNotesQuickRecordingMocks;
		plugin.settingTab.showDestination("transcription-recording");
	}, PLUGIN_ID);

	await memoryTab.click();
	const memorySectionTabs = activePanel.locator(".echo-notes-settings-section-tab");
	assert(
		(await memorySectionTabs.allTextContents()).join("|") === "模型配置|配置与规则|维护",
		"记忆阶段应按模型配置、配置与规则、维护的顺序展示"
	);
	const agentStage = page.locator('[data-settings-stage="agent"]');
	assert(await agentStage.getAttribute("aria-disabled") === "true", "外部 Agent 阶段应保持不可操作");
	assert((await agentStage.locator(".echo-notes-settings-step-status").textContent())?.trim() === "规划中", "外部 Agent 阶段应显示规划中而不是研发中");
	const memoryModelTab = memorySectionTabs.filter({ hasText: "模型配置" });
	await memoryModelTab.click();
	assert(
		JSON.stringify(await getSettingOptionValues(page, "记忆服务商")) ===
			JSON.stringify([
				"siliconflow",
				"aliyun-bailian",
				"deepseek",
				"volcengine-agentplan",
				"ollama",
				"lm-studio",
				"custom-openai-compatible"
			]),
		"记忆服务商的成员或顺序不正确"
	);
	await selectSettingOption(page, "记忆服务商", "siliconflow");
	assert((await getSettingTextValue(page, "记忆模型")) === "Qwen/Qwen3.5-4B", "硅基流动默认记忆模型不正确");
	await memorySectionTabs.filter({ hasText: "配置与规则" }).click();
	assert(await activePanel.getByText("确认 3 件事，就可以开始", { exact: true }).count() === 1, "提取设置缺少准备度分组");
	assert(await activePanel.getByText("隐私与费用", { exact: true }).count() === 1, "提取设置缺少隐私与费用说明");
	await setSettingToggle(page, "长文本分块提取", false);
	assert((await activePanel.getByText("记忆分块字符数", { exact: true }).count()) === 0, "关闭记忆分块后不应显示分块字符数");
	await setSettingToggle(page, "长文本分块提取", true);
	const memoryAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).filter({ hasText: "高级：分块参数" });
	assert(await memoryAdvanced.getAttribute("open") === null, "记忆分块高级配置应默认折叠");
	await memoryAdvanced.locator("summary").click();
	await activePanel.getByText("记忆分块字符数", { exact: true }).waitFor({ state: "visible" });
	await memorySectionTabs.filter({ hasText: "维护" }).click();


	// 记忆中心已改为独立 Modal，不再内嵌在设置 Tab 中

	await analysisTab.click();
	await setSettingToggle(page, "启用 AI 纪要分析", true);
	const analysisSectionTabs = activePanel.locator(".echo-notes-settings-section-tab");
	await analysisSectionTabs.first().waitFor({ state: "visible" });
	assert(
		(await analysisSectionTabs.allTextContents()).join("|") === "模型配置|处理策略|模板管理",
		"AI 分析二级分类不完整"
	);
	const modelTab = analysisSectionTabs.filter({ hasText: "模型配置" });
	const processingTab = analysisSectionTabs.filter({ hasText: "处理策略" });
	const templatesTab = analysisSectionTabs.filter({ hasText: "模板管理" });
	assert(
		JSON.stringify(await getSettingOptionValues(page, "分析服务商")) ===
			JSON.stringify([
				"siliconflow",
				"opencode-go",
				"aliyun-bailian",
				"deepseek",
				"openai-official",
				"volcengine-agentplan",
				"ollama",
				"lm-studio",
				"custom-openai-compatible"
			]),
		"AI 分析服务商的成员或顺序不正确"
	);
	const analysisProviderOptions = await (await getActiveSetting(page, "分析服务商")).locator('select:not([aria-hidden="true"]) option').allTextContents();
	assert(
		JSON.stringify(analysisProviderOptions) ===
			JSON.stringify([
				"【免费】硅基流动（SiliconFlow）",
				"【推荐】OpenCode Go",
				"阿里百炼（Alibaba Bailian）",
				"DeepSeek",
				"OpenAI 官方",
				"火山引擎 AgentPlan",
				"Ollama",
				"LM Studio",
				"自定义兼容接口（Custom OpenAI-compatible）"
			]),
		"AI 分析服务商展示名称或顺序不正确"
	);

	await selectSettingOption(page, "分析服务商", "siliconflow");
	assert(
		(await getSettingTextValue(page, "分析模型")) === "Qwen/Qwen3.5-4B",
		"硅基流动默认分析模型不正确"
	);
	assert(await (await getActiveSetting(page, "分析模型")).isVisible(), "分析模型应在基础配置中可见");
	let analysisAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).first();
	assert(await analysisAdvanced.getAttribute("open") === null, "分析高级配置应默认折叠");
	assert(!(await (await getActiveSetting(page, "分析 Base URL")).isVisible()), "分析 Base URL 应在高级配置折叠时隐藏");
	assert(!(await (await getActiveSetting(page, "分析配置自检")).isVisible()), "分析配置自检应在高级配置折叠时隐藏");

	await selectSettingOption(page, "分析服务商", "opencode-go");
	const openCodeGoAnalysisModel = await getActiveSetting(page, "分析模型");
	assert(
		await openCodeGoAnalysisModel.isVisible() && (await openCodeGoAnalysisModel.locator("select:not([aria-hidden=\"true\"])").count()) === 1,
		"OpenCode Go 分析模型应在基础配置中使用下拉框展示"
	);
	assert(
		await openCodeGoAnalysisModel.locator("select:not([aria-hidden=\"true\"])").inputValue() === EXPECTED_OPENCODE_GO_DEFAULT_MODEL,
		"OpenCode Go 默认分析模型不正确"
	);
	assert(
		JSON.stringify(await getSettingOptionValues(page, "分析模型")) ===
			JSON.stringify(EXPECTED_OPENCODE_GO_MODELS.map((item) => item.id)),
		"OpenCode Go 模型清单 ID 或顺序不符合 32 款官方文档快照"
	);
	assert(
		JSON.stringify(await getSettingOptionLabels(page, "分析模型")) ===
			JSON.stringify(EXPECTED_OPENCODE_GO_MODELS.map((item) => item.label)),
		"OpenCode Go 模型展示名称不符合 32 款官方文档快照"
	);
	analysisAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).first();
	await verifyApiKeyLink(page, "OpenCode Go 分析 API Key", "OpenCode Go 分析", {
		label: "获取 OpenCode Go API Key",
		href: "https://opencode.ai/go?ref=YD4XM7Z5CY"
	});
	await analysisAdvanced.locator("summary").click();
	const openCodeGoBaseUrl = (await getActiveSetting(page, "分析 Base URL")).locator("input");
	assert(
		await openCodeGoBaseUrl.isDisabled() &&
		await openCodeGoBaseUrl.inputValue() === EXPECTED_OPENCODE_GO_BASE_URL,
		"OpenCode Go Base URL 应为只读官方新根地址"
	);

	await selectSettingOption(page, "分析服务商", "volcengine-agentplan");
	const agentPlanAnalysisModel = await getActiveSetting(page, "分析模型");
	assert(
		await agentPlanAnalysisModel.isVisible() && (await agentPlanAnalysisModel.locator("select:not([aria-hidden=\"true\"])").count()) === 1,
		"AgentPlan 分析模型应在基础配置中使用下拉框展示"
	);

	await selectSettingOption(page, "分析服务商", "ollama");
	analysisAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).first();
	assert(await analysisAdvanced.getAttribute("open") === null, "分析高级配置应在服务商重绘后保持默认折叠");
	assert(await (await getActiveSetting(page, "分析模型")).isVisible(), "Ollama 分析模型应在基础配置中可见");
	await analysisAdvanced.locator("summary").click();
	await activePanel.getByText("分析 Base URL", { exact: true }).waitFor({ state: "visible" });
	assert(await (await getActiveSetting(page, "分析配置自检")).isVisible(), "展开高级配置后应显示分析配置自检");
	assert(await modelTab.getAttribute("aria-selected") === "true", "分析服务商重绘后应保留模型配置分类");

	await processingTab.click();
	const processingOrder = await activePanel.locator('.echo-notes-settings-section-panel:not([hidden])').evaluate((panel) => (
		[...panel.querySelectorAll(":scope > .setting-item .setting-item-name")].map((element) => element.textContent?.trim() ?? "")
	));
	assert(
		processingOrder.findIndex((item) => item.includes("AI 分析前脱敏")) <
		processingOrder.findIndex((item) => item.includes("长文本分块分析")),
		`AI 分析处理策略顺序不符合隐私优先：${JSON.stringify(processingOrder)}`
	);
	await setSettingToggle(page, "长文本分块分析", false);
	await activePanel.getByText("AI 分析前脱敏 transcript", { exact: true }).waitFor({ state: "visible" });
	assert(await processingTab.getAttribute("aria-selected") === "true", "长文本开关重绘后应保留处理策略分类");
	assert(
		(await activePanel.getByText("分析分块字符数", { exact: true }).count()) === 0,
		"关闭长文本分块后不应显示分块字符数"
	);
	await setSettingToggle(page, "长文本分块分析", true);
	const analysisProcessingAdvanced = activePanel.locator(
		'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
	).first();
	assert(await analysisProcessingAdvanced.getAttribute("open") === null, "分析分块高级配置应默认折叠");
	await analysisProcessingAdvanced.locator("summary").click();
	await activePanel.getByText("分析分块字符数", { exact: true }).waitFor({ state: "visible" });

	await modelTab.click();
	await selectSettingOption(page, "分析服务商", "aliyun-bailian");
	assert(await modelTab.getAttribute("aria-selected") === "true", "恢复分析服务商后应保留模型配置分类");
	await templatesTab.click();
	await activePanel.getByText("默认分析模板", { exact: true }).waitFor({ state: "visible" });
	assert(await templatesTab.getAttribute("aria-selected") === "true", "模板管理分类应可访问");
	assert(
		JSON.stringify(await getTemplateCategoryTabState(page)) ===
			JSON.stringify([
				{ category: "general", label: "通用场景", count: "2/2", selected: true },
				{ category: "management-people", label: "管理与组织", count: "0/2", selected: false },
				{ category: "product-delivery", label: "产品与交付", count: "1/3", selected: false },
				{ category: "engineering", label: "技术研发", count: "0/1", selected: false },
				{ category: "customer-growth", label: "客户与增长", count: "0/3", selected: false },
				{ category: "custom", label: "自定义", count: "0/0", selected: false }
			]),
		"模板分类切换器的顺序、计数或默认选中状态不正确"
	);
	assert(
		(await getActivePanel(page).locator(".echo-notes-template-group:not([hidden])").getAttribute("data-template-category")) === "general",
		"首次进入模板管理应只显示通用场景"
	);
	const generalCategoryTab = getActivePanel(page).locator('[data-template-category-tab="general"]');
	await generalCategoryTab.focus();
	await generalCategoryTab.press("End");
	assert(
		(await getActivePanel(page).locator(".echo-notes-template-group:not([hidden])").getAttribute("data-template-category")) === "custom",
		"End 键应切换到最后一个模板分类"
	);
	await getActivePanel(page).locator('[data-template-category-tab="custom"]').press("Home");
	assert(
		(await getActivePanel(page).locator(".echo-notes-template-group:not([hidden])").getAttribute("data-template-category")) === "general",
		"Home 键应切换到第一个模板分类"
	);
	assert(
		JSON.stringify(await getTemplateGroupState(page)) ===
			JSON.stringify([
				{ category: "general", label: "通用场景", count: "2/2 已启用", heading: true, templates: ["工作纪要", "学习纪要"] },
				{ category: "management-people", label: "管理与组织", count: "0/2 已启用", heading: true, templates: ["管理者纪要", "HR/人力纪要"] },
				{ category: "product-delivery", label: "产品与交付", count: "1/3 已启用", heading: true, templates: ["产品需求挖掘纪要", "产品经理纪要", "项目经理纪要"] },
				{ category: "engineering", label: "技术研发", count: "0/1 已启用", heading: true, templates: ["研发/技术纪要"] },
				{ category: "customer-growth", label: "客户与增长", count: "0/3 已启用", heading: true, templates: ["销售纪要", "客户成功纪要", "运营纪要"] },
				{ category: "custom", label: "自定义", count: "0/0 已启用", heading: true, templates: [] }
			]),
		"模板管理的角色分类、计数或模板顺序不正确"
	);
	const defaultTemplateSetting = await getActiveSetting(page, "默认分析模板");
	assert(
		JSON.stringify(await defaultTemplateSetting.locator("optgroup").evaluateAll((groups) => groups.map((group) => group.label))) ===
			JSON.stringify(["通用场景", "管理与组织", "产品与交付", "技术研发", "客户与增长"]),
		"默认分析模板下拉的 optgroup 不完整"
	);

	await getActivePanel(page).locator('[data-template-category-tab="management-people"]').click();
	await setTemplateCardToggle(page, "管理者纪要", true);
	assert(
		(await getTemplateGroupState(page)).find((group) => group.category === "management-people")?.count === "1/2 已启用",
		"直接启用模板后分组计数未更新"
	);
	assert(
		(await getTemplateCategoryTabState(page)).find((tab) => tab.category === "management-people")?.selected === true,
		"模板启用触发设置页重绘后应保留当前分类"
	);

	const beforeCreateRenderId = await getSettingsRenderId(page);
	await getActivePanel(page).getByRole("button", { name: "新增模板", exact: true }).click();
	await waitForSettingsRerender(page, beforeCreateRenderId);
	const templateModal = page.locator(".echo-notes-template-modal");
	await templateModal.waitFor({ state: "visible" });
	const categorySetting = templateModal.locator(".setting-item").filter({ hasText: "角色分类" });
	assert((await categorySetting.count()) === 1, "自定义模板编辑器应包含角色分类");
	const categoryOptions = await categorySetting.locator('select:not([aria-hidden="true"]) option').allTextContents();
	assert(
		JSON.stringify(categoryOptions) ===
			JSON.stringify(["通用场景", "管理与组织", "产品与交付", "技术研发", "客户与增长", "自定义"]),
		"自定义模板角色分类选项不完整"
	);
	await categorySetting.locator("select:not([aria-hidden=\"true\"])").selectOption("engineering");
	const beforeSaveRenderId = await getSettingsRenderId(page);
	await templateModal.getByRole("button", { name: "保存", exact: true }).click();
	await templateModal.waitFor({ state: "detached" });
	await waitForSettingsRerender(page, beforeSaveRenderId);
	const engineeringGroup = (await getTemplateGroupState(page)).find((group) => group.category === "engineering");
	assert(
		JSON.stringify(engineeringGroup) ===
			JSON.stringify({ category: "engineering", label: "技术研发", count: "1/2 已启用", heading: true, templates: ["研发/技术纪要", "自定义模板"] }),
		"自定义模板保存后未进入技术研发分类"
	);
	assert(
		(await getActivePanel(page).locator(".echo-notes-template-group:not([hidden])").getAttribute("data-template-category")) === "engineering",
		"自定义模板改分类并保存后应自动显示目标分类"
	);
	await verifyTabRelationships(page);
	assert((await page.locator(".echo-notes-settings-intro").count()) === 1, "Tab 切换后引导区不应重复");

	await page.evaluate(async (commandId) => {
		const filePath = "Echo Notes UI Picker.transcript.md";
		const existing = window.app.vault.getAbstractFileByPath(filePath);
		const file = existing ?? await window.app.vault.create(filePath, "# 转写稿\n\n用于隔离 UI 验证。\n");
		await window.app.workspace.getLeaf(false).openFile(file);
		await window.app.commands.executeCommandById(commandId);
	}, `${PLUGIN_ID}:analyze-current-transcript-with-template`);
	const pickerModal = page.locator(".echo-notes-analysis-template-picker-modal");
	await pickerModal.waitFor({ state: "visible" });
	assert(
		JSON.stringify(await pickerModal.locator(".echo-notes-analysis-template-picker-group").evaluateAll((groups) =>
			groups.map((group) => group.getAttribute("data-template-category"))
		)) === JSON.stringify(["general", "management-people", "product-delivery", "engineering"]),
		"手动模板选择弹窗未按已启用角色分类分组"
	);
	assert(
		JSON.stringify(await pickerModal.locator(".echo-notes-analysis-template-picker-title").allTextContents()) ===
			JSON.stringify(["工作纪要", "学习纪要", "管理者纪要", "产品需求挖掘纪要", "自定义模板"]),
		"手动模板选择弹窗的模板顺序不正确"
	);
	if (await page.locator(".modal-close-button").count() === 0) {
		await page.keyboard.press("Escape");
	} else {
		if (await page.locator(".modal-close-button").count() === 0) {
		await page.keyboard.press("Escape");
	} else {
		await page.locator(".modal-close-button").last().click();
	}
	}
	await pickerModal.waitFor({ state: "detached" });
}

async function verifyOpenCodeGoSettings(page) {
	const secretIds = [
		"echo-notes-analysis-api-key-opencode-go",
		"echo-notes-analysis-api-key-custom-openai-compatible"
	];
	const snapshot = await page.evaluate(({ id, secretIds }) => {
		const plugin = window.app.plugins.plugins[id];
		return {
			settings: JSON.stringify(plugin.settings),
			navigation: {
				activeSettingsStage: plugin.settingTab.activeSettingsStage,
				activeAnalysisSettingsSection: plugin.settingTab.activeAnalysisSettingsSection
			},
			secrets: secretIds.map((key) => window.app.secretStorage.getSecret(key))
		};
	}, { id: PLUGIN_ID, secretIds });
	const outboundRequests = [];
	const onRequest = (request) => {
		const url = request.url();
		if (/^https?:\/\//i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(url)) {
			outboundRequests.push(url);
		}
	};
	page.on("request", onRequest);
	const layouts = [];
	try {
		// 安装渲染器级外发请求观测，并用非外发 data: URL 做 positive-control 验证观测链路有效。
		const probeCount = await page.evaluate(async () => {
			window.__echoGoOrigFetch = window.fetch;
			window.__echoGoFetchUrls = [];
			window.fetch = (...args) => {
				const rawUrl = typeof args[0] === "string" ? args[0] : args[0]?.url ?? "";
				window.__echoGoFetchUrls.push(String(rawUrl));
				return window.__echoGoOrigFetch.apply(window, args);
			};
			try {
				await window.fetch("data:text/plain,echo-go-observer-probe");
			} catch {
				// 忽略 data URL 兼容差异，仅校验调用已被观测到。
			}
			const captured = window.__echoGoFetchUrls.length;
			window.__echoGoFetchUrls = [];
			return captured;
		});
		assert(probeCount === 1, `OpenCode Go 零外发观测器 positive-control 未生效：${probeCount}`);

		await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			plugin.settings.analysisEnabled = true;
			plugin.settings.copyLanguage = "zh";
			plugin.settings.analysisProvider = "aliyun-bailian";
			plugin.settings.analysisModel = "deepseek-v4-pro";
			await plugin.saveSettings();
			plugin.settingTab.showDestination("analysis-model");
		}, PLUGIN_ID);

		// 1. 首次切换至 OpenCode Go：默认 deepseek-v4.1-flash、32 款目录顺序与 Fast/普通区分、排除项检查。
		await selectSettingOption(page, "分析服务商", "opencode-go");
		let modelSetting = await getActiveSetting(page, "分析模型");
		let modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');
		assert(await modelSelect.inputValue() === EXPECTED_OPENCODE_GO_DEFAULT_MODEL, "首次切换 OpenCode Go 默认模型应为 deepseek-v4.1-flash");
		assert(await modelSelect.getAttribute("aria-invalid") === "false", "有效 Go 模型不应标记 aria-invalid");
		const optionIds = await getSettingOptionValues(page, "分析模型");
		const optionLabels = await getSettingOptionLabels(page, "分析模型");
		assert(optionIds.length === 32, `OpenCode Go 模型数量应为 32，实际 ${optionIds.length}`);
		assert(JSON.stringify(optionIds) === JSON.stringify(EXPECTED_OPENCODE_GO_MODELS.map((item) => item.id)), "OpenCode Go 32 款模型 ID/顺序不一致");
		assert(JSON.stringify(optionLabels) === JSON.stringify(EXPECTED_OPENCODE_GO_MODELS.map((item) => item.label)), "OpenCode Go 32 款模型展示名不一致");
		for (const excludedId of EXCLUDED_OPENCODE_GO_MODEL_IDS) {
			assert(!optionIds.includes(excludedId), `OpenCode Go 下拉不应包含已排除/移出模型：${excludedId}`);
		}
		assert(
			optionLabels.includes("DeepSeek V4.1 Flash 1214") &&
			optionLabels.includes("DeepSeek V4.1 Flash 1214 Fast") &&
			optionLabels.includes("GLM-5.3") &&
			optionLabels.includes("GLM-5.3 Fast") &&
			optionLabels.includes("Kimi K3.1 Pro") &&
			optionLabels.includes("Kimi K3.1 Pro Fast"),
			"OpenCode Go Fast 与普通版本展示名称必须可清晰区分"
		);

		// 2. 键盘焦点切换 + 持久化 + 仅针对当前所选模型的可操作提示（无重复冗余）。
		const defaultDesc = await modelSetting.locator(".setting-item-description").textContent();
		assert(
			(defaultDesc.match(/Global/g) ?? []).length === 1 && defaultDesc.includes("峰时") && !defaultDesc.includes("Use balance"),
			`默认 DeepSeek 模型描述应仅出现一次 Global 提示且不重复 Use balance：${defaultDesc}`
		);
		await modelSelect.focus();
		assert(await modelSelect.evaluate((el) => document.activeElement === el), "分析模型下拉框应可通过键盘获得焦点");
		await modelSelect.selectOption("grok-4.7");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.analysisModel === "grok-4.7", PLUGIN_ID);
		const grokDesc = await modelSetting.locator(".setting-item-description").textContent();
		assert(grokDesc.includes("地区可用性限制") && !grokDesc.includes("Global"), `地区受限模型描述应仅提示地区限制而不附带无关 Global 提示：${grokDesc}`);
		const savedAfterKeyboard = await page.evaluate(async (id) => (await window.app.plugins.plugins[id].loadData()).analysisModel, PLUGIN_ID);
		assert(savedAfterKeyboard === "grok-4.7", "OpenCode Go 模型选择未持久化");

		// 3. 有效态下保存失败回滚 + 并发服务商切换时旧 Go 模型延迟拒绝不得覆盖新服务商模型。
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			window.__echoGoOrigSave = plugin.saveSettings;
			plugin.saveSettings = async () => { throw new Error("synthetic-opencode-go-save-failure"); };
		}, PLUGIN_ID);
		try {
			await modelSelect.selectOption("glm-5.3");
			await page.waitForFunction((id) => {
				const item = [...document.querySelectorAll('.echo-notes-settings-panel:not([hidden]) .setting-item')]
					.find((el) => el.querySelector('.setting-item-name')?.textContent === '分析模型');
				const select = item?.querySelector('select:not([aria-hidden="true"])');
				return window.app.plugins.plugins[id].settings.analysisModel === "grok-4.7"
					&& select?.value === "grok-4.7"
					&& !select?.disabled;
			}, PLUGIN_ID);
		} finally {
			await page.evaluate((id) => {
				window.app.plugins.plugins[id].saveSettings = window.__echoGoOrigSave;
				delete window.__echoGoOrigSave;
				document.querySelectorAll(".notice").forEach((notice) => notice.remove());
			}, PLUGIN_ID);
		}

		// 3b. 挂起 Go 模型保存并延迟 reject，同时切换分析服务商：断言保存期间锁定服务商下拉且过期 reject 不覆盖新服务商模型。
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			const originalSave = plugin.saveSettings;
			window.__echoGoRaceOrigSave = originalSave;
			let interceptedFirst = false;
			plugin.saveSettings = function (...args) {
				if (!interceptedFirst) {
					interceptedFirst = true;
					return new Promise((_, reject) => {
						window.__echoGoRejectStaleSave = () => reject(new Error("synthetic-stale-go-save-rejection"));
					});
				}
				return originalSave.apply(this, args);
			};
		}, PLUGIN_ID);
		try {
			await modelSelect.selectOption("glm-5.3");
			await page.waitForFunction(() => typeof window.__echoGoRejectStaleSave === "function");
			const providerSelect = (await getActiveSetting(page, "分析服务商")).locator('select:not([aria-hidden="true"])');
			assert(await modelSelect.isDisabled() && await providerSelect.isDisabled(), "Go 模型保存期间必须同时锁定模型与分析服务商下拉框");
			// 模拟在延迟拒绝前发生服务商切换（解除临时禁用后经真实服务商下拉切换到 siliconflow），再触发旧保存 reject。
			await providerSelect.evaluate((el) => { el.disabled = false; });
			await selectSettingOption(page, "分析服务商", "siliconflow");
			await page.evaluate(async () => {
				window.__echoGoRejectStaleSave?.();
				await new Promise((resolve) => window.setTimeout(resolve, 40));
			});
			const afterRace = await page.evaluate((id) => ({
				provider: window.app.plugins.plugins[id].settings.analysisProvider,
				model: window.app.plugins.plugins[id].settings.analysisModel
			}), PLUGIN_ID);
			assert(
				afterRace.provider === "siliconflow" && afterRace.model === "Qwen/Qwen3.5-4B",
				`过期 Go 模型保存拒绝覆盖了新服务商配置：${JSON.stringify(afterRace)}`
			);
			assert(
				(await getSettingTextValue(page, "分析模型")) === "Qwen/Qwen3.5-4B",
				"过期 Go 模型保存拒绝影响了新服务商界面"
			);
		} finally {
			await page.evaluate((id) => {
				if (window.__echoGoRaceOrigSave) {
					window.app.plugins.plugins[id].saveSettings = window.__echoGoRaceOrigSave;
					delete window.__echoGoRaceOrigSave;
				}
				delete window.__echoGoRejectStaleSave;
				document.querySelectorAll(".notice").forEach((notice) => notice.remove());
			}, PLUGIN_ID);
		}
		await selectSettingOption(page, "分析服务商", "opencode-go");
		modelSetting = await getActiveSetting(page, "分析模型");
		modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');

		// 4. 保留的 6 款有效旧模型 + 旧 URL 归一化。
		await page.evaluate(async ({ id, legacyUrl }) => {
			const plugin = window.app.plugins.plugins[id];
			const nextData = {
				...(await plugin.loadData() ?? {}),
				...plugin.settings,
				analysisEnabled: true,
				analysisProvider: "opencode-go",
				analysisBaseUrl: legacyUrl,
				analysisModel: "gpt-5.6-luna"
			};
			await plugin.saveData(nextData);
			await plugin.loadSettings();
			window.app.setting.close();
			window.app.setting.open();
			await window.app.setting.openTabById(id);
			plugin.settingTab.showDestination("analysis-model");
		}, { id: PLUGIN_ID, legacyUrl: EXPECTED_OPENCODE_GO_LEGACY_BASE_URL });
		await getActivePanel(page).getByRole("tab", { name: "模型配置", exact: true }).waitFor();
		modelSetting = await getActiveSetting(page, "分析模型");
		modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');
		assert(await modelSelect.inputValue() === "gpt-5.6-luna", "保留的旧有效 Go 模型 gpt-5.6-luna 应原样保持");
		assert((await getSettingOptionValues(page, "分析模型")).length === 32, "有效旧模型不应插入重新选择占位项");
		assert(await modelSelect.getAttribute("aria-invalid") === "false", "有效旧模型不应标记 aria-invalid");
		assert(
			await page.evaluate((id) => window.app.plugins.plugins[id].settings.analysisBaseUrl, PLUGIN_ID) === EXPECTED_OPENCODE_GO_BASE_URL,
			"旧 OpenCode Go URL 应自动归一为新根地址"
		);

		// 5. 失效旧模型（deepseek-v4-flash）与任意非目录哨兵字符串：重新选择态 + 零回显 + 占位守卫 + 重载持久化 + 自检阻断。
		const invalidCases = [
			{ model: "deepseek-v4-flash", baseUrl: EXPECTED_OPENCODE_GO_LEGACY_BASE_URL, leakTokens: ["deepseek-v4-flash", "zen/go/v1"] },
			{ model: "untrusted-raw-go-sentinel-9f3a", baseUrl: "https://untrusted-go.invalid/v9", leakTokens: ["untrusted-raw-go-sentinel-9f3a", "untrusted-go.invalid"] }
		];
		for (const invalidCase of invalidCases) {
			await page.evaluate(async ({ id, invalidCase }) => {
				const plugin = window.app.plugins.plugins[id];
				const nextData = {
					...(await plugin.loadData() ?? {}),
					...plugin.settings,
					analysisEnabled: true,
					copyLanguage: "zh",
					analysisProvider: "opencode-go",
					analysisBaseUrl: invalidCase.baseUrl,
					analysisModel: invalidCase.model
				};
				await plugin.saveData(nextData);
				await plugin.loadSettings();
				window.app.setting.close();
				window.app.setting.open();
				await window.app.setting.openTabById(id);
				plugin.settingTab.showDestination("analysis-model");
			}, { id: PLUGIN_ID, invalidCase });
			await getActivePanel(page).getByRole("tab", { name: "模型配置", exact: true }).waitFor();

			const stateAfterLoad = await page.evaluate((id) => ({
				analysisBaseUrl: window.app.plugins.plugins[id].settings.analysisBaseUrl,
				analysisModel: window.app.plugins.plugins[id].settings.analysisModel
			}), PLUGIN_ID);
			assert(stateAfterLoad.analysisBaseUrl === EXPECTED_OPENCODE_GO_BASE_URL, "失效 Go 配置的旧/非法 URL 必须归一为新根地址");
			assert(stateAfterLoad.analysisModel === invalidCase.model, `失效 Go 模型不得在加载时静默回退：期望 ${invalidCase.model}，实际 ${stateAfterLoad.analysisModel}`);

			modelSetting = await getActiveSetting(page, "分析模型");
			modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');
			assert(await modelSelect.inputValue() === "", "失效 Go 模型下拉应选中禁用占位项");
			assert(await modelSelect.getAttribute("aria-invalid") === "true", "失效 Go 模型下拉应标记 aria-invalid=true");
			const invalidOptionInfo = await modelSelect.locator("option").evaluateAll((options) => options.map((opt) => ({
				value: opt.value,
				label: opt.textContent.trim(),
				disabled: opt.disabled,
				placeholder: opt.dataset.echoNotesPlaceholder ?? null
			})));
			assert(invalidOptionInfo.length === 33, `失效态应为 1 个禁用占位项 + 32 个有效选项，实际 ${invalidOptionInfo.length}`);
			assert(
				invalidOptionInfo[0].value === "" && invalidOptionInfo[0].disabled && invalidOptionInfo[0].placeholder === "opencode-go-reselect",
				`失效态首项必须是禁用占位项：${JSON.stringify(invalidOptionInfo[0])}`
			);
			assert(
				JSON.stringify(invalidOptionInfo.slice(1).map((item) => item.value)) === JSON.stringify(EXPECTED_OPENCODE_GO_MODELS.map((item) => item.id)),
				"失效态占位项之后必须完整保留 32 款有效选项"
			);
			const validationEl = modelSetting.locator(".echo-notes-inline-validation");
			assert(await validationEl.isVisible() && await validationEl.getAttribute("data-status-tone") === "warning", "失效 Go 模型应展示行内警告提示");

			// #12 零回显断言：设置页与选项不得出现原始失效字符串或非法 URL。
			const settingsModalText = await page.locator(".modal.mod-settings").textContent();
			for (const token of invalidCase.leakTokens) {
				assert(!settingsModalText.includes(token), `设置页 DOM 泄露了原始失效配置字符串：${token}`);
				assert(!invalidOptionInfo.some((opt) => opt.value.includes(token) || opt.label.includes(token)), `下拉选项泄露了原始失效字符串：${token}`);
			}

			// #17 占位值 onChange 守卫：尝试触发空占位值 change 不得把空值写回设置。
			await modelSelect.evaluate((el) => {
				el.value = "";
				el.dispatchEvent(new Event("change", { bubbles: true }));
			});
			assert(
				await page.evaluate((id) => window.app.plugins.plugins[id].settings.analysisModel, PLUGIN_ID) === invalidCase.model,
				"触发占位值 change 不得清空已保存的失效模型标识"
			);

			// 重载持久化断言：再次关闭、loadSettings 并重开，失效态和提示必须完整保留。
			await page.evaluate(async (id) => {
				const plugin = window.app.plugins.plugins[id];
				window.app.setting.close();
				await plugin.loadSettings();
				window.app.setting.open();
				await window.app.setting.openTabById(id);
				plugin.settingTab.showDestination("analysis-model");
			}, PLUGIN_ID);
			await getActivePanel(page).getByRole("tab", { name: "模型配置", exact: true }).waitFor();
			modelSetting = await getActiveSetting(page, "分析模型");
			modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');
			assert(
				await page.evaluate((id) => window.app.plugins.plugins[id].settings.analysisModel, PLUGIN_ID) === invalidCase.model,
				"重载插件后失效 Go 模型被意外覆盖"
			);
			assert(await modelSelect.inputValue() === "" && await modelSelect.getAttribute("aria-invalid") === "true", "重载后重新选择占位状态丢失");
			assert(await modelSetting.locator(".echo-notes-inline-validation").isVisible(), "重载后失效模型提示被冲掉");

			// 展开高级配置：检查只读新 URL 并运行本地自检（必须阻断且零回显、零外发）。
			const advanced = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
			if (await advanced.getAttribute("open") === null) {
				await advanced.locator("summary").click();
			}
			const baseUrlSetting = await getActiveSetting(page, "分析 Base URL");
			const baseUrlInput = baseUrlSetting.locator("input");
			const baseUrlDesc = await baseUrlSetting.locator(".setting-item-description").textContent();
			assert(await baseUrlInput.isDisabled() && await baseUrlInput.inputValue() === EXPECTED_OPENCODE_GO_BASE_URL, "失效态只读 Base URL 仍应显示官方新根地址");
			assert(
				!baseUrlDesc.includes("/openai/v1/chat/completions") &&
				!baseUrlDesc.includes("/openai/v1/responses") &&
				!baseUrlDesc.includes("/anthropic/v1/messages"),
				`Base URL 描述不应堆砌原始协议路径：${baseUrlDesc}`
			);
			await (await getActiveSetting(page, "分析配置自检")).getByRole("button", { name: "检查分析配置", exact: true }).click();
			const diagModal = page.locator(".modal").filter({ has: page.locator(".echo-notes-provider-diagnostics-modal") });
			await diagModal.waitFor({ state: "visible" });
			const diagSummaryTone = await diagModal.locator(".echo-notes-provider-diagnostics-summary").getAttribute("data-status-tone");
			const diagText = await diagModal.textContent();
			assert(diagSummaryTone === "failed" && diagText.includes("存在需要先处理的问题"), `失效 Go 模型本地自检未阻断：${diagText}`);
			for (const token of invalidCase.leakTokens) {
				assert(!diagText.includes(token), `本地自检弹窗泄露了原始失效配置字符串：${token}`);
			}
			if (await diagModal.locator(".modal-close-button").count() > 0) {
				await diagModal.locator(".modal-close-button").click();
			} else {
				await page.keyboard.press("Escape");
			}
			await diagModal.waitFor({ state: "detached" });
		}

		// 6. 失效态保存失败回滚 + 重新选择有效模型后恢复。
		modelSetting = await getActiveSetting(page, "分析模型");
		modelSelect = modelSetting.locator('select:not([aria-hidden="true"])');
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			window.__echoGoOrigSave = plugin.saveSettings;
			plugin.saveSettings = async () => { throw new Error("synthetic-opencode-go-reselect-failure"); };
		}, PLUGIN_ID);
		try {
			await modelSelect.selectOption("kimi-k3.1-pro");
			await page.waitForFunction((id) => {
				const item = [...document.querySelectorAll('.echo-notes-settings-panel:not([hidden]) .setting-item')]
					.find((el) => el.querySelector('.setting-item-name')?.textContent === '分析模型');
				const select = item?.querySelector('select:not([aria-hidden="true"])');
				return window.app.plugins.plugins[id].settings.analysisModel === "untrusted-raw-go-sentinel-9f3a"
					&& select?.value === ""
					&& select?.getAttribute("aria-invalid") === "true"
					&& !select?.disabled;
			}, PLUGIN_ID);
		} finally {
			await page.evaluate((id) => {
				window.app.plugins.plugins[id].saveSettings = window.__echoGoOrigSave;
				delete window.__echoGoOrigSave;
				document.querySelectorAll(".notice").forEach((notice) => notice.remove());
			}, PLUGIN_ID);
		}

		await modelSelect.selectOption("kimi-k3.1-pro");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.analysisModel === "kimi-k3.1-pro", PLUGIN_ID);
		assert(await modelSelect.inputValue() === "kimi-k3.1-pro", "重新选择有效 Go 模型后下拉值未更新");
		assert((await getSettingOptionValues(page, "分析模型")).length === 32, "重新选择有效 Go 模型后应移除占位项");
		assert(await modelSelect.getAttribute("aria-invalid") === "false", "重新选择有效 Go 模型后应清除 aria-invalid");
		assert(!(await modelSetting.locator(".echo-notes-inline-validation").isVisible()), "重新选择有效 Go 模型后应隐藏警告提示");
		const savedReselected = await page.evaluate(async (id) => (await window.app.plugins.plugins[id].loadData()).analysisModel, PLUGIN_ID);
		assert(savedReselected === "kimi-k3.1-pro", "重新选择有效 Go 模型未持久化");

		// 7. 中英文 × 视口（含 554px 窄面板与 375px 窄屏）× 深浅主题布局矩阵（覆盖失效重选态与有效态）。
		const viewports = [...VIEWPORTS, { ...VIEWPORTS[0], name: "desktop-panel-554", panelWidth: 554 }];
		const statesToCheck = [
			{ mode: "valid", model: "deepseek-v4.1-flash" },
			{ mode: "invalid", model: "deepseek-v4-flash" }
		];
		for (const lang of ["zh", "en"]) {
			for (const state of statesToCheck) {
				await page.evaluate(async ({ id, lang, model }) => {
					const plugin = window.app.plugins.plugins[id];
					plugin.settings.copyLanguage = lang;
					plugin.settings.analysisEnabled = true;
					plugin.settings.analysisProvider = "opencode-go";
					plugin.settings.analysisBaseUrl = "https://opencode.ai/inference/go";
					plugin.settings.analysisModel = model;
					plugin.settingTab.display();
					plugin.settingTab.showDestination("analysis-model");
				}, { id: PLUGIN_ID, lang, model: state.model });
				await getActivePanel(page).getByRole("tab", { name: "模型配置", exact: true }).waitFor();
				for (const viewport of viewports) {
					for (const theme of THEMES) {
						await setViewportMode(page, viewport, theme);
						const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
							.modal.mod-settings { width: 900px !important; }
							.echo-notes-settings-shell { width: 596px !important; max-width: none !important; }
						` }) : null;
						try {
							const metrics = await getActivePanel(page).evaluate(() => {
								const panel = document.querySelector(".echo-notes-settings-panel:not([hidden])");
								const items = [...panel.querySelectorAll(".setting-item")];
								const modelItem = items.find((item) => item.querySelector(".setting-item-name")?.textContent === "分析模型");
								const keyItem = items.find((item) => item.querySelector(".setting-item-name")?.textContent === "OpenCode Go 分析 API Key");
								const description = modelItem.querySelector(".setting-item-description");
								const keyDescription = keyItem.querySelector(".setting-item-description");
								const select = modelItem.querySelector('select:not([aria-hidden="true"])');
								const validation = modelItem.querySelector(".echo-notes-inline-validation");
								return {
									panelWidth: panel.getBoundingClientRect().width,
									panelOverflow: panel.scrollWidth - panel.clientWidth,
									documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
									descriptionOverflow: description.scrollWidth - description.clientWidth,
									validationOverflow: validation && !validation.hidden ? validation.scrollWidth - validation.clientWidth : 0,
									descriptionText: description.textContent.trim(),
									keyDescriptionText: keyDescription.textContent.trim(),
									placeholderText: select.options[0]?.dataset.echoNotesPlaceholder ? select.options[0].textContent.trim() : "",
									validationText: validation && !validation.hidden ? validation.textContent.trim() : ""
								};
							});
							assert(
								metrics.panelOverflow <= 1 &&
								metrics.documentOverflow <= 1 &&
								metrics.descriptionOverflow <= 1 &&
								metrics.validationOverflow <= 1,
								`OpenCode Go 布局溢出 ${lang}/${state.mode}/${viewport.name}/${theme} ${JSON.stringify(metrics)}`
							);
							if (viewport.panelWidth) {
								assert(Math.abs(metrics.panelWidth - viewport.panelWidth) <= 1, "554px 设置面板夹具不正确");
							}
							assert(metrics.keyDescriptionText.includes("Use balance"), `OpenCode Go API Key 描述缺少 Use balance 披露（${lang}）`);
							assert(!metrics.descriptionText.includes("Use balance"), `OpenCode Go 模型描述不应重复 Use balance 提示（${lang}/${state.mode}）`);
							if (lang === "zh") {
								assert(
									metrics.descriptionText.includes("不将输入用于训练") && !metrics.descriptionText.includes("非训练"),
									`中文 OpenCode Go 模型描述应明确说明不将输入用于训练：${metrics.descriptionText}`
								);
							}
							if (state.mode === "valid") {
								assert((metrics.descriptionText.match(/Global/g) ?? []).length === 1, `DeepSeek 模型描述应仅出现一次 Global 提示（${lang}）：${metrics.descriptionText}`);
							} else {
								assert(!metrics.descriptionText.includes("deepseek-v4-flash") && !metrics.validationText.includes("deepseek-v4-flash"), "布局矩阵中泄露了失效模型 ID");
								assert(!metrics.descriptionText.includes("不可用") && !metrics.descriptionText.includes("unavailable"), `失效态模型描述不应重复行内不可用警告（${lang}）：${metrics.descriptionText}`);
								assert(
									metrics.placeholderText === (lang === "en" ? "Select a model" : "请选择模型"),
									`失效态占位文案应简洁无冗余（${lang}）：${metrics.placeholderText}`
								);
								assert(
									lang === "en"
										? metrics.validationText.includes("resume analysis and proofreading")
										: metrics.validationText.includes("重新选择可用模型以恢复分析与校对"),
									`失效态应保留唯一直接重选提示（${lang}）：${metrics.validationText}`
								);
							}
							if (lang === "en") {
								assert(!/[\u4e00-\u9fff]/.test(metrics.descriptionText), `英文 OpenCode Go 模型描述含中文残留：${metrics.descriptionText}`);
								assert(!/[\u4e00-\u9fff]/.test(metrics.keyDescriptionText), `英文 OpenCode Go Key 描述含中文残留：${metrics.keyDescriptionText}`);
								if (state.mode === "invalid") {
									assert(!/[\u4e00-\u9fff]/.test(metrics.placeholderText), `英文占位项含中文残留：${metrics.placeholderText}`);
									assert(!/[\u4e00-\u9fff]/.test(metrics.validationText), `英文失效警告含中文残留：${metrics.validationText}`);
								}
							}
							if (lang === "zh" && (viewport.name === "desktop-panel-554" || viewport.name === "mobile-content-375")) {
								const fileName = `opencode-go-${state.mode}-${viewport.name}-${theme}.png`;
								await getActivePanel(page).screenshot({ path: path.join(OUTPUT_DIR, fileName) });
								layouts.push({ lang, mode: state.mode, viewport: viewport.name, theme, fileName, metrics });
							} else {
								layouts.push({ lang, mode: state.mode, viewport: viewport.name, theme, metrics });
							}
						} finally {
							if (fixture) await fixture.evaluate((element) => element.remove());
						}
					}
				}
			}
		}

		// 8. 断言全程零外发网络请求。
		const fetchUrls = await page.evaluate(() => {
			const urls = Array.isArray(window.__echoGoFetchUrls) ? [...window.__echoGoFetchUrls] : [];
			return urls.filter((url) => /^https?:\/\//i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(url));
		});
		assert(outboundRequests.length === 0 && fetchUrls.length === 0, `OpenCode Go 设置页与本地自检不应触发外发网络请求：${JSON.stringify({ outboundRequests, fetchUrls })}`);

		return {
			modelCount: optionIds.length,
			defaultModel: EXPECTED_OPENCODE_GO_DEFAULT_MODEL,
			baseUrl: EXPECTED_OPENCODE_GO_BASE_URL,
			invalidReselectionVerified: true,
			zeroRawInvalidModelEcho: true,
			zeroOutboundNetwork: true,
			layoutsCount: layouts.length
		};
	} finally {
		page.off("request", onRequest);
		await page.evaluate(async ({ id, secretIds, snapshot }) => {
			if (window.__echoGoOrigFetch) {
				window.fetch = window.__echoGoOrigFetch;
				delete window.__echoGoOrigFetch;
				delete window.__echoGoFetchUrls;
			}
			for (const [index, secretId] of secretIds.entries()) {
				window.app.secretStorage.setSecret(secretId, snapshot.secrets[index] ?? "");
			}
			const plugin = window.app.plugins.plugins[id];
			const restored = JSON.parse(snapshot.settings);
			await plugin.saveData(restored);
			await plugin.loadSettings();
			Object.assign(plugin.settingTab, snapshot.navigation);
			plugin.settingTab.display();
		}, { id: PLUGIN_ID, secretIds, snapshot });
		await setViewportMode(page, VIEWPORTS[0], "light");
	}
}

async function verifyOpenAIOfficialSettings(page) {
	const secretIds = ["echo-notes-analysis-api-key-openai-official", "echo-notes-analysis-api-key-custom-openai-compatible"];
	const snapshot = await page.evaluate(({ id, secretIds }) => {
		const plugin = window.app.plugins.plugins[id];
		return {
			settings: JSON.stringify(plugin.settings),
			navigation: { activeSettingsStage: plugin.settingTab.activeSettingsStage, activeAnalysisSettingsSection: plugin.settingTab.activeAnalysisSettingsSection },
			secrets: secretIds.map((key) => window.app.secretStorage.getSecret(key))
		};
	}, { id: PLUGIN_ID, secretIds });
	const layouts = [];
	try {
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			plugin.settings.analysisEnabled = true;
			window.app.secretStorage.setSecret("echo-notes-analysis-api-key-custom-openai-compatible", "isolated-custom-analysis-key");
			plugin.settingTab.showDestination("analysis-model");
		}, PLUGIN_ID);
		await selectSettingOption(page, "分析服务商", "openai-official");
		let modelSetting = await getActiveSetting(page, "分析模型");
		assert(await modelSetting.locator('select:not([aria-hidden="true"])').inputValue() === "gpt-6.1-sol", "OpenAI 官方默认模型应为 Sol");
		assert(JSON.stringify(await getSettingOptionValues(page, "分析模型")) === JSON.stringify([
			"gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6-astra"
		]), "OpenAI 官方模型清单不正确");
		const labels = await getSettingOptionLabels(page, "分析模型");
		for (const [index, [input, output]] of [["2", "10"], ["1", "5"], ["0.10", "0.50"], ["10", "50"]].entries()) {
			assert(labels[index].includes(`输入 $${input} / 输出 $${output}`), `OpenAI 官方模型价格错误 ${labels[index]}`);
		}
		await modelSetting.locator('select:not([aria-hidden="true"])').selectOption("gpt-6.1-terra");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.analysisModel === "gpt-6.1-terra", PLUGIN_ID);
		assert((await modelSetting.locator(".setting-item-description").textContent()).includes("输入 $1 / 输出 $5"), "已选模型价格未更新");
		await page.evaluate(async (id) => {
			window.app.setting.close();
			window.app.setting.open();
			await window.app.setting.openTabById(id);
		}, PLUGIN_ID);
		await getActivePanel(page).getByRole("tab", { name: "模型配置", exact: true }).waitFor();
		modelSetting = await getActiveSetting(page, "分析模型");
		assert(await modelSetting.locator('select:not([aria-hidden="true"])').inputValue() === "gpt-6.1-terra", "重开设置丢失官方模型选择");
		const saved = await page.evaluate(async (id) => (await window.app.plugins.plugins[id].loadData()).analysisModel, PLUGIN_ID);
		assert(saved === "gpt-6.1-terra", "官方模型选择未持久化");
		const advanced = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
		await advanced.locator("summary").click();
		const baseUrl = (await getActiveSetting(page, "分析 Base URL")).locator("input");
		assert(await baseUrl.isDisabled() && await baseUrl.inputValue() === "https://api.openai.com/v1", "OpenAI 官方地址必须固定");
		const keySetting = await getActiveSetting(page, "分析 API Key");
		assert(await keySetting.getByRole("link", { name: "获取 OpenAI API Key" }).getAttribute("href") === "https://platform.openai.com/api-keys", "OpenAI 密钥链接不正确");
		const keyInput = keySetting.locator('input[type="password"]');
		// Hold the Provider save so the old input remains mounted throughout the check.
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			const save = plugin.saveSettings;
			window.__echoNotesOfficialSave = save;
			plugin.saveSettings = function (...args) {
				return new Promise((resolve, reject) => {
					window.__echoNotesReleaseOfficialSave = () => save.apply(this, args).then(resolve, reject);
				});
			};
		}, PLUGIN_ID);
		let switching;
		try {
			await keyInput.fill("isolated-official-analysis-key");
			await keyInput.blur();
			switching = selectSettingOption(page, "分析服务商", "custom-openai-compatible");
			await page.waitForFunction(() => typeof window.__echoNotesReleaseOfficialSave === "function");
			assert(await keyInput.isDisabled(), "切换保存期间旧密钥输入必须禁用");
			assert(await (await getActiveSetting(page, "分析服务商")).locator('select:not([aria-hidden="true"])').isDisabled(), "切换保存期间必须防止重复切换");
		} finally {
			await page.evaluate(async (id) => {
				await window.__echoNotesReleaseOfficialSave?.();
				window.app.plugins.plugins[id].saveSettings = window.__echoNotesOfficialSave;
				delete window.__echoNotesOfficialSave;
				delete window.__echoNotesReleaseOfficialSave;
			}, PLUGIN_ID);
			await switching;
		}
		assert(await page.evaluate((id) => window.app.plugins.plugins[id].getAnalysisApiKey(), PLUGIN_ID) === "isolated-custom-analysis-key", "自定义接口密钥隔离失败");
		await selectSettingOption(page, "分析服务商", "openai-official");
		assert(await page.evaluate((id) => window.app.plugins.plugins[id].getAnalysisApiKey(), PLUGIN_ID) === "isolated-official-analysis-key", "官方密钥隔离失败");
		await page.evaluate((id) => {
			const plugin = window.app.plugins.plugins[id];
			window.__echoNotesOfficialSave = plugin.saveSettings;
			plugin.saveSettings = async () => { throw new Error("synthetic-analysis-save-failure"); };
		}, PLUGIN_ID);
		try {
			await (await getActiveSetting(page, "分析服务商")).locator('select:not([aria-hidden="true"])').selectOption("custom-openai-compatible");
			await page.waitForFunction((id) => {
				const provider = document.querySelector('[data-echo-notes-guide-target="analysis-provider"] select:not([aria-hidden="true"])');
				return window.app.plugins.plugins[id].settings.analysisProvider === "openai-official"
					&& provider?.value === "openai-official" && !provider.disabled;
			}, PLUGIN_ID);
			assert(!(await (await getActiveSetting(page, "分析 API Key")).locator("input").isDisabled()), "保存失败后必须恢复密钥控件");
		} finally {
			await page.evaluate((id) => {
				window.app.plugins.plugins[id].saveSettings = window.__echoNotesOfficialSave;
				delete window.__echoNotesOfficialSave;
				document.querySelectorAll(".notice").forEach((notice) => notice.remove());
			}, PLUGIN_ID);
		}
		const viewports = [...VIEWPORTS, { ...VIEWPORTS[0], name: "desktop-panel-554", panelWidth: 554 }];
		for (const viewport of viewports) {
			for (const theme of THEMES) {
				await setViewportMode(page, viewport, theme);
				const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
					.modal.mod-settings { width: 900px !important; }
					.echo-notes-settings-shell { width: 596px !important; max-width: none !important; }
				` }) : null;
				try {
					const metrics = await getActivePanel(page).evaluate((panel) => {
						const item = [...panel.querySelectorAll(".setting-item")].find((item) => item.querySelector(".setting-item-name")?.textContent === "分析模型");
						const description = item.querySelector(".setting-item-description");
						const link = description.querySelector("a");
						return {
							panelWidth: panel.getBoundingClientRect().width,
							panelOverflow: panel.scrollWidth - panel.clientWidth,
							documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
							descriptionOverflow: description.scrollWidth - description.clientWidth,
							text: description.textContent,
							priceLink: link?.getAttribute("href"),
							linkRel: link?.getAttribute("rel")
						};
					});
					assert(metrics.panelOverflow <= 1 && metrics.documentOverflow <= 1 && metrics.descriptionOverflow <= 1,
						`OpenAI 模型配置溢出 ${viewport.name}/${theme} ${JSON.stringify(metrics)}`);
					if (viewport.panelWidth) assert(Math.abs(metrics.panelWidth - viewport.panelWidth) <= 1, "554px 设置面板夹具不正确");
					for (const text of ["输入 $2 / 输出 $10", "USD / 百万 tokens", "Standard", "2026-11-09", "长上下文", "分块"]) {
						assert(metrics.text.includes(text), `OpenAI 价格说明缺少 ${text}`);
					}
					assert(metrics.priceLink === "https://developers.openai.com/api/docs/pricing" && metrics.linkRel.includes("noopener"), "官方价格链接不正确");
					const fileName = `openai-official-${viewport.name}-${theme}.png`;
					await getActivePanel(page).screenshot({ path: path.join(OUTPUT_DIR, fileName) });
					layouts.push({ viewport: viewport.name, theme, fileName, metrics });
				} finally {
					if (fixture) await fixture.evaluate((element) => element.remove());
				}
			}
		}
		return { models: labels, savedSelection: true, isolatedSecrets: true, immediateSwitchPreservesKey: true, layouts };
	} finally {
		await page.evaluate(async ({ id, secretIds, snapshot }) => {
			for (const [index, secretId] of secretIds.entries()) window.app.secretStorage.setSecret(secretId, snapshot.secrets[index] ?? "");
			const plugin = window.app.plugins.plugins[id];
			plugin.settings = JSON.parse(snapshot.settings);
			await plugin.saveSettings();
			Object.assign(plugin.settingTab, snapshot.navigation);
			plugin.settingTab.display();
		}, { id: PLUGIN_ID, secretIds, snapshot });
		await setViewportMode(page, VIEWPORTS[0], "light");
	}
}

async function verifyGoogleTranscribeSettings(page) {
	const secretIds = [
		"echo-notes-transcription-api-key-google-transcribe",
		"echo-notes-transcription-api-key-lm-studio",
		"echo-notes-analysis-api-key-google-gemini"
	];
	const snapshot = await page.evaluate(({ id, secretIds }) => {
		const plugin = window.app.plugins.plugins[id];
		return {
			settings: JSON.stringify(plugin.settings),
			tasks: JSON.stringify(plugin.taskCenter.getTasks()),
			diagnostics: JSON.stringify(plugin.diagnostics.getState()),
			navigation: {
				activeSettingsStage: plugin.settingTab.activeSettingsStage,
				activeTranscriptionSettingsSection: plugin.settingTab.activeTranscriptionSettingsSection,
				activeTranscriptionCapability: plugin.settingTab.activeTranscriptionCapability
			},
			secrets: secretIds.map((key) => window.app.secretStorage.getSecret(key))
		};
	}, { id: PLUGIN_ID, secretIds });
	const layouts = [];
	const screenshots = [];
	const tempPaths = [
		"google-transcribe-preview-test.wav",
		"google-transcribe-preview-test.md"
	];
	const waitForNoticesToClear = async () => {
		await page.waitForFunction(
			() => document.querySelectorAll(".notice").length === 0,
			undefined,
			{ timeout: 15_000 }
		);
	};
	const clearHoverTooltips = async () => {
		await page.mouse.move(2, 2);
		await page.waitForFunction(
			() => document.querySelectorAll(".tooltip").length === 0,
			undefined,
			{ timeout: 5_000 }
		).catch(() => undefined);
	};
	try {
		await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			plugin.settings.transcriptionMode = "offline";
			plugin.settings.offlineTranscriptionByProvider = {};
			plugin.settings.offlineTranscription = {
				provider: "lm-studio",
				baseUrl: "http://localhost:1234/custom-google-check",
				model: "lm/original-before-google",
				language: "yue"
			};
			plugin.settings.confirmBeforeTranscription = false;
			plugin.settings.autoTranscribeOnAudioLink = true;
			plugin.settings.autoTranscribeOnAudioCreated = true;
			plugin.settings.copyLanguage = "zh";
			await plugin.saveApiKey("lm-studio", "isolated-lm-key-google-test");
			await plugin.saveApiKey("google-transcribe", "");
			window.app.secretStorage.setSecret("echo-notes-analysis-api-key-google-gemini", "legacy-removed-gemini-key");
			await plugin.saveSettings();
			plugin.settingTab.showDestination("transcription-service");
		}, PLUGIN_ID);

		const lmModelInput = (await getActiveSetting(page, "转写模型")).locator('input[type="text"]');
		await lmModelInput.fill("lm/before-google-switch");
		const providerSelect = (await getActiveSetting(page, "服务商")).locator('select:not([aria-hidden="true"])');
		assert(
			(await providerSelect.locator('option[value="google-transcribe"]').textContent()) === "Google AI Studio",
			"服务商下拉中缺少 Google AI Studio"
		);
		await providerSelect.focus();
		await selectSettingOption(page, "服务商", "google-transcribe");

		const notice = getActivePanel(page).locator('[data-google-transcribe-notice="true"]');
		await notice.waitFor({ state: "visible" });
		const providerSettingEl = await getActiveSetting(page, "服务商");
		const modelSettingEl = await getActiveSetting(page, "转写模型");
		const isAdjacentToProvider = await providerSettingEl.evaluate(
			(providerEl, modelEl) => providerEl.nextElementSibling === modelEl,
			await modelSettingEl.elementHandle()
		);
		assert(isAdjacentToProvider, "Google AI Studio 下「转写模型」行应紧挨在「服务商」行下方");

		const zhProviderDesc = await providerSettingEl.locator(".setting-item-description").textContent();
		assert(
			zhProviderDesc.includes("手动转写已有录音；默认上传前提醒确认，不支持后台自动上传。") &&
			!zhProviderDesc.includes("每次外发前必须确认") &&
			!zhProviderDesc.includes("中国大陆") && !zhProviderDesc.includes("美国可用"),
			`Google 中文服务商摘要应更新且不重复地区原话：${zhProviderDesc}`
		);

		// 验证 Google 原生双模型下拉：无自定义项、全角价格前缀直连无空格、动态分模型直传/分段策略、切换保存生效。
		const modelSelect = modelSettingEl.locator('select[data-google-model-select="true"]');
		await modelSelect.waitFor({ state: "visible" });
		assert(!(await modelSelect.isDisabled()), "Google 转写模型应为可选原生下拉");
		assert((await modelSettingEl.locator("input").count()) === 0, "Google 转写模型不应提供自定义模型输入框");
		const zhModelOptions = await modelSelect.locator("option").evaluateAll((options) =>
			options.map((opt) => ({ value: opt.value, text: opt.textContent?.trim() }))
		);
		assert(
			JSON.stringify(zhModelOptions) === JSON.stringify([
				{ value: "gemini-transcribe-1", text: "【有免费额度】Gemini Transcribe 1" },
				{ value: "gemini-3.5-transcribe", text: "【有免费额度】Gemini 3.5 Transcribe" }
			]),
			`Google 中文模型下拉枚举或价格前缀不匹配：${JSON.stringify(zhModelOptions)}`
		);
		assert((await modelSelect.inputValue()) === "gemini-transcribe-1", "Google 默认选中模型必须为 gemini-transcribe-1");
		const zhModelV1Desc = (await modelSettingEl.locator(".setting-item-description").textContent()).trim();
		assert(
			zhModelV1Desc.includes("gemini-transcribe-1") &&
			zhModelV1Desc.includes("直传上限 15 分钟") &&
			zhModelV1Desc.includes("约 5 分钟分段") &&
			zhModelV1Desc.includes("最长 6 分钟"),
			`gemini-transcribe-1 中文模型描述未动态展示 15/5/6 分钟策略：${zhModelV1Desc}`
		);
		const zhV1PolicyNotice = (await notice.locator('[data-google-policy-notice="true"]').textContent()).trim();
		assert(
			zhV1PolicyNotice.includes("gemini-transcribe-1") &&
			zhV1PolicyNotice.includes("15 分钟") &&
			zhV1PolicyNotice.includes("5 分钟") &&
			zhV1PolicyNotice.includes("6 分钟") &&
			zhV1PolicyNotice.includes("16 MB"),
			`gemini-transcribe-1 中文说明框未展示 15/5/6/16MB 策略：${zhV1PolicyNotice}`
		);

		await modelSelect.selectOption("gemini-3.5-transcribe");
		await page.waitForFunction(
			(id) => window.app.plugins.plugins[id].settings.offlineTranscription.model === "gemini-3.5-transcribe",
			PLUGIN_ID
		);
		const zhModelV35Desc = (await modelSettingEl.locator(".setting-item-description").textContent()).trim();
		assert(
			zhModelV35Desc.includes("gemini-3.5-transcribe") &&
			zhModelV35Desc.includes("直传上限 30 分钟") &&
			zhModelV35Desc.includes("约 10 分钟分段") &&
			zhModelV35Desc.includes("最长 12 分钟"),
			`gemini-3.5-transcribe 中文模型描述未动态展示 30/10/12 分钟策略：${zhModelV35Desc}`
		);

		const zhFirstNoticeItem = (await notice.locator("li").first().textContent()).trim();
		assert(zhFirstNoticeItem === "美国可用，中国大陆地区暂未开放。", `Google 中文说明框第一条应为紧凑地区原话：${zhFirstNoticeItem}`);
		const zhServicePanelText = await getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden])').textContent();
		assert(
			(zhServicePanelText.match(/中国大陆地区暂未开放/g)?.length ?? 0) === 1,
			`Google 中文设置页地区原话不应相邻重复：${zhServicePanelText}`
		);
		const zhNoticeText = await notice.textContent();
		for (const expected of [
			"Google AI Studio 使用说明",
			"美国可用，中国大陆地区暂未开放。",
			"Free Tier",
			"建议使用专用 Free Tier API Key",
			"人工审阅",
			"gemini-3.5-transcribe",
			"30 分钟",
			"10 分钟",
			"12 分钟",
			"32 MB",
			"8 位说话人"
		]) {
			assert(zhNoticeText.includes(expected), `Google 中文说明缺少关键文案：${expected}`);
		}
		assert(!/保证免费|一定免费|永不收费|超过 15 分钟/.test(zhNoticeText), `Google 3.5 中文说明包含保障性承诺或过期 15 分钟文案：${zhNoticeText}`);
		const portalLinks = await notice.locator("a").evaluateAll((anchors) =>
			anchors.map((a) => ({ href: a.getAttribute("href"), rel: a.getAttribute("rel") ?? "" }))
		);
		assert(
			JSON.stringify(portalLinks.map((item) => item.href)) === JSON.stringify([
				"https://aistudio.google.com/api-keys",
				"https://aistudio.google.com/projects",
				"https://aistudio.google.com/rate-limit"
			]) && portalLinks.every((item) => item.rel.includes("noopener")),
			`Google 官方管理入口链接不正确：${JSON.stringify(portalLinks)}`
		);

		const apiKeySetting = await getActiveSetting(page, "API Key");
		assert(
			(await apiKeySetting.locator("a").getAttribute("href")) === "https://aistudio.google.com/api-keys",
			"Google API Key 区域链接不正确"
		);
		const apiKeyInput = apiKeySetting.locator('input[type="password"]');
		assert((await apiKeyInput.inputValue()) === "", "Google API Key 不得复用 LM Studio 或旧 google-gemini 密钥");
		await apiKeyInput.focus();
		await apiKeyInput.fill("aq.isolated_google_key_123");
		// 不等待防抖直接切换，校验防串写、独立保存以及切回后保留所选 gemini-3.5-transcribe。
		await selectSettingOption(page, "服务商", "lm-studio");
		assert((await getSettingTextValue(page, "转写模型")) === "lm/before-google-switch", "切入 Google 前未刷新 LM Studio 模型草稿");
		const afterSwitchState = await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			const dataJson = JSON.stringify(await plugin.loadData());
			return {
				googleKey: plugin.getApiKey("google-transcribe"),
				lmKey: plugin.getApiKey("lm-studio"),
				removedKey: window.app.secretStorage.getSecret("echo-notes-analysis-api-key-google-gemini"),
				leakedInData: dataJson.includes("aq.isolated_google_key_123") || dataJson.includes("isolated-lm-key-google-test")
			};
		}, PLUGIN_ID);
		assert(
			afterSwitchState.googleKey === "aq.isolated_google_key_123" &&
			afterSwitchState.lmKey === "isolated-lm-key-google-test" &&
			afterSwitchState.removedKey === "legacy-removed-gemini-key" &&
			!afterSwitchState.leakedInData,
			`Google 密钥隔离或防入配置检查失败：${JSON.stringify(afterSwitchState)}`
		);

		await selectSettingOption(page, "服务商", "google-transcribe");
		assert(
			(await (await getActiveSetting(page, "API Key")).locator('input[type="password"]').inputValue()) === "aq.isolated_google_key_123",
			"切回 Google 后未恢复独立密钥"
		);
		assert(
			(await getActivePanel(page).locator('select[data-google-model-select="true"]').inputValue()) === "gemini-3.5-transcribe",
			"切回 Google 后未恢复之前选中的 gemini-3.5-transcribe"
		);

		const advanced = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
		if ((await advanced.getAttribute("open")) === null) {
			await advanced.locator("summary").click();
		}
		const baseUrlInput = (await getActiveSetting(page, "Base URL")).locator("input");
		assert(
			(await baseUrlInput.isDisabled()) && (await baseUrlInput.inputValue()) === "https://generativelanguage.googleapis.com",
			"Google Base URL 必须固定只读"
		);
		assert(
			JSON.stringify(await getSettingOptionValues(page, "默认转写语言")) === JSON.stringify(["auto", "zh", "en"]),
			"Google 默认转写语言选项必须精确为 auto/zh/en"
		);
		assert((await (await getActiveSetting(page, "默认转写语言")).locator('select:not([aria-hidden="true"])').inputValue()) === "auto", "Google 默认语言应为 auto");
		assert((await getActivePanel(page).locator(".setting-item-name").filter({ hasText: /^自定义语言代码$/ }).count()) === 0, "Google 不应显示自定义语言代码输入");
		await (await getActiveSetting(page, "默认转写语言")).locator('select:not([aria-hidden="true"])').selectOption("en");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.offlineTranscription.language === "en", PLUGIN_ID);

		// 重载设置验证选中模型与语言回读。
		await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			await plugin.loadSettings();
			plugin.settingTab.showDestination("transcription-service");
		}, PLUGIN_ID);
		assert(
			(await getActivePanel(page).locator('select[data-google-model-select="true"]').inputValue()) === "gemini-3.5-transcribe",
			"重载后 Google 选中模型未正确回读"
		);
		const reloadedAdvanced = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
		await reloadedAdvanced.locator("summary").click();
		assert(
			(await (await getActiveSetting(page, "默认转写语言")).locator('select:not([aria-hidden="true"])').inputValue()) === "en",
			"重载后 Google 语言未正确回读"
		);

		// 清空密钥验证与本地无网自检验证（覆盖 gemini-3.5-transcribe）。
		const keyInputAfterReload = (await getActiveSetting(page, "API Key")).locator('input[type="password"]');
		await keyInputAfterReload.fill("");
		await keyInputAfterReload.blur();
		await page.waitForFunction((id) => window.app.plugins.plugins[id].getApiKey("google-transcribe") === "", PLUGIN_ID);
		assert(
			await page.evaluate((id) => window.app.plugins.plugins[id].getApiKey("lm-studio") === "isolated-lm-key-google-test", PLUGIN_ID),
			"清空 Google 密钥不应影响其他服务商密钥"
		);
		await keyInputAfterReload.fill("isolated-google-diag-key");
		await keyInputAfterReload.blur();
		await page.waitForFunction((id) => window.app.plugins.plugins[id].getApiKey("google-transcribe") === "isolated-google-diag-key", PLUGIN_ID);

		await page.evaluate(() => {
			window.__echoGoogleDiagFetchCount = 0;
			window.__echoGoogleOrigFetch = window.fetch;
			window.fetch = (...args) => {
				window.__echoGoogleDiagFetchCount += 1;
				return window.__echoGoogleOrigFetch.apply(window, args);
			};
		});
		try {
			await (await getActiveSetting(page, "转写配置自检")).getByRole("button", { name: "检查转写配置", exact: true }).click();
			const diagModal = page.locator(".echo-notes-provider-diagnostics-modal");
			await diagModal.waitFor({ state: "visible" });
			const diagText = await diagModal.textContent();
			assert(
				diagText.includes("Google AI Studio") &&
				diagText.includes("未发现阻塞性问题") &&
				diagText.includes("美国可用，中国大陆地区暂未开放") &&
				diagText.includes("30 分钟") &&
				diagText.includes("10 分钟") &&
				diagText.includes("12 分钟") &&
				diagText.includes("32 MB") &&
				diagText.includes("恢复上传提醒") &&
				diagText.includes("不联网") &&
				!diagText.includes("统一采用不超过 15 分钟") &&
				!diagText.includes("每次上传需手动逐文件确认"),
				`Google 本地自检文案不完整或含过期文案：${diagText}`
			);
			await page.keyboard.press("Escape");
			await diagModal.waitFor({ state: "hidden" });
			assert((await page.evaluate(() => window.__echoGoogleDiagFetchCount)) === 0, "Google 配置自检不得发起外部网络请求");
		} finally {
			await page.evaluate(() => {
				if (window.__echoGoogleOrigFetch) window.fetch = window.__echoGoogleOrigFetch;
				delete window.__echoGoogleOrigFetch;
				delete window.__echoGoogleDiagFetchCount;
			});
		}

		// 验证「能力增强」：服务卡展示 Google AI Studio 与选中模型，固定开启说话人分离，融合转写不支持。
		await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
		const serviceContextText = await getActivePanel(page).locator(".echo-notes-transcription-context").textContent();
		assert(
			serviceContextText.includes("Google AI Studio") && serviceContextText.includes("gemini-3.5-transcribe"),
			`能力增强服务卡未显示 Google AI Studio 与当前选中模型：${serviceContextText}`
		);
		assert((await getActivePanel(page).locator('[data-capability-tab]').count()) === 5, "Google 能力卡应为 5 项");
		await getActivePanel(page).locator('[data-capability-tab="speaker"]').click();
		const speakerPanel = getActivePanel(page).locator('.echo-notes-settings-capability-panel:not([hidden])');
		assert((await speakerPanel.textContent()).includes("始终开启"), "Google 说话人分离应显示始终开启");
		assert((await speakerPanel.locator(".checkbox-container").count()) === 0, "Google 说话人分离不应新增多余开关");
		assert(!(await (await getActiveSetting(page, "说话人标签样式")).locator('select:not([aria-hidden="true"])').isDisabled()), "Google 下说话人标签样式应保持可用");
		await getActivePanel(page).locator('[data-capability-tab="fusion"]').click();
		assert((await getActivePanel(page).locator('.echo-notes-settings-capability-panel:not([hidden])').textContent()).includes("当前模型不支持"), "Google 应禁用融合转写");

		// 验证「自动化与日志」强制确认并在切走后恢复原设置。
		await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
		const checkToggleState = async (name) => {
			const setting = await getActiveSetting(page, name);
			const toggle = setting.locator(".checkbox-container");
			return {
				enabled: await toggle.evaluate((el) => el.classList.contains("is-enabled")),
				disabled: await toggle.evaluate((el) => el.classList.contains("is-disabled"))
			};
		};
		const googleConfirmToggle = await checkToggleState("手动转写前确认上传");
		const googleLinkAutoToggle = await checkToggleState("自动识别 Markdown 音频链接");
		const googleFileAutoToggle = await checkToggleState("自动识别新音频文件");
		assert(
			googleConfirmToggle.enabled && googleConfirmToggle.disabled &&
			!googleLinkAutoToggle.enabled && googleLinkAutoToggle.disabled &&
			!googleFileAutoToggle.enabled && googleFileAutoToggle.disabled,
			`Google 下确认与自动化开关状态错误：${JSON.stringify({ googleConfirmToggle, googleLinkAutoToggle, googleFileAutoToggle })}`
		);
		await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
		await selectSettingOption(page, "服务商", "lm-studio");
		await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
		const restoredConfirm = await checkToggleState("手动转写前确认上传");
		const restoredLinkAuto = await checkToggleState("自动识别 Markdown 音频链接");
		const restoredFileAuto = await checkToggleState("自动识别新音频文件");
		assert(
			!restoredConfirm.enabled && !restoredConfirm.disabled &&
			restoredLinkAuto.enabled && !restoredLinkAuto.disabled &&
			restoredFileAuto.enabled && !restoredFileAuto.disabled,
			`切走 Google 后原确认与自动化设置未恢复：${JSON.stringify({ restoredConfirm, restoredLinkAuto, restoredFileAuto })}`
		);

		// 切回 Google，校验中英文设置页（两款模型选中态 × 1280/768/554/375 × 深浅主题）并留存可查截图。
		await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
		await selectSettingOption(page, "服务商", "google-transcribe");
		const captureGoogleSettingsLayout = async (langTag, modelTag, viewportList, themeList) => {
			const adv = getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced').first();
			if ((await adv.getAttribute("open")) === null) {
				await adv.locator("summary").click();
			}
			for (const viewport of viewportList) {
				for (const theme of themeList) {
					await setViewportMode(page, viewport, theme);
					const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
						.modal.mod-settings { width: 900px !important; }
						.echo-notes-settings-shell { width: 596px !important; max-width: none !important; }
					` }) : null;
					try {
						await clearHoverTooltips();
						await waitForNoticesToClear();
						const metrics = await getActivePanel(page).evaluate((panel) => {
							const noticeEl = panel.querySelector('[data-google-transcribe-notice="true"]');
							const selectEl = panel.querySelector('select[data-google-model-select="true"]');
							return {
								panelWidth: panel.getBoundingClientRect().width,
								panelOverflow: panel.scrollWidth - panel.clientWidth,
								documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
								modelSelectVisible: Boolean(selectEl && selectEl.getBoundingClientRect().height > 0),
								modelSelectValue: selectEl?.value ?? "",
								noticeVisible: Boolean(noticeEl && noticeEl.getBoundingClientRect().height > 0),
								noticeOverflow: noticeEl ? noticeEl.scrollWidth - noticeEl.clientWidth : Number.POSITIVE_INFINITY,
								activeToastCount: document.querySelectorAll(".notice").length,
								activeTooltipCount: document.querySelectorAll(".tooltip").length
							};
						});
						assert(
							metrics.panelOverflow <= 1 && metrics.documentOverflow <= 1 &&
							metrics.modelSelectVisible &&
							metrics.noticeVisible && metrics.noticeOverflow <= 1 &&
							metrics.activeToastCount === 0 && metrics.activeTooltipCount === 0,
							`Google 设置页溢出或存在通知/悬浮提示遮挡 ${langTag}/${modelTag}/${viewport.name}/${theme}：${JSON.stringify(metrics)}`
						);
						if (viewport.panelWidth) assert(Math.abs(metrics.panelWidth - viewport.panelWidth) <= 1, "554px 夹具宽度不匹配");
						const suffix = modelTag ? `${modelTag}-` : "";
						const fileName = `google-transcribe-settings-${suffix}${langTag}-${viewport.name}-${theme}.png`;
						const absPath = path.join(OUTPUT_DIR, fileName);
						await getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden])').screenshot({ path: absPath });
						screenshots.push({ kind: `settings-${suffix}${langTag}`, viewport: viewport.name, theme, fileName, absPath });
						layouts.push({ lang: langTag, modelTag: modelTag || "v1", viewport: viewport.name, theme, fileName, metrics });
					} finally {
						if (fixture) await fixture.evaluate((element) => element.remove());
					}
				}
			}
		};

		const fullViewports = [...VIEWPORTS, { ...VIEWPORTS[0], name: "desktop-panel-554", panelWidth: 554 }];
		const narrowAndWideViewports = [
			VIEWPORTS[0],
			{ ...VIEWPORTS[0], name: "desktop-panel-554", panelWidth: 554 },
			VIEWPORTS[2]
		];

		// 中文：先切回默认 gemini-transcribe-1 截全矩阵，再切 gemini-3.5-transcribe 截窄/宽屏选中态。
		await getActivePanel(page).locator('select[data-google-model-select="true"]').selectOption("gemini-transcribe-1");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.offlineTranscription.model === "gemini-transcribe-1", PLUGIN_ID);
		await captureGoogleSettingsLayout("zh", "", fullViewports, THEMES);

		await getActivePanel(page).locator('select[data-google-model-select="true"]').selectOption("gemini-3.5-transcribe");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.offlineTranscription.model === "gemini-3.5-transcribe", PLUGIN_ID);
		await captureGoogleSettingsLayout("zh", "model35", narrowAndWideViewports, ["light"]);

		// 验证英文文案语言：双模型标签、动态分模型描述、单处地区原话、恢复上传提醒入口及两款选中态窄/宽屏截图。
		await setViewportMode(page, VIEWPORTS[0], "light");
		await getActivePanel(page).getByRole("tab", { name: "输出规则", exact: true }).click();
		await selectSettingOption(page, "文案语言", "en");
		await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
		const enProviderDesc = await (await getActiveSetting(page, "服务商")).locator(".setting-item-description").textContent();
		assert(
			enProviderDesc.includes("Manually transcribes existing recordings; prompts before upload by default and skips background automation.") &&
			!enProviderDesc.includes("per-file confirmation before upload") &&
			!enProviderDesc.includes("mainland China") && !enProviderDesc.includes("Available in the US"),
			`Google 英文服务商摘要应更新且不重复地区原话：${enProviderDesc}`
		);
		const enModelSetting = await getActiveSetting(page, "转写模型");
		const enModelSelect = enModelSetting.locator('select[data-google-model-select="true"]');
		const enModelOptions = await enModelSelect.locator("option").evaluateAll((options) =>
			options.map((opt) => ({ value: opt.value, text: opt.textContent?.trim() }))
		);
		assert(
			JSON.stringify(enModelOptions) === JSON.stringify([
				{ value: "gemini-transcribe-1", text: "[Free tier] Gemini Transcribe 1" },
				{ value: "gemini-3.5-transcribe", text: "[Free tier] Gemini 3.5 Transcribe" }
			]),
			`Google 英文模型下拉枚举或价格前缀不匹配：${JSON.stringify(enModelOptions)}`
		);
		const enModelV35Desc = (await enModelSetting.locator(".setting-item-description").textContent()).trim();
		assert(
			enModelV35Desc.includes("gemini-3.5-transcribe") &&
			enModelV35Desc.includes("Direct upload up to 30 min") &&
			enModelV35Desc.includes("~10 min segments") &&
			enModelV35Desc.includes("max 12 min"),
			`gemini-3.5-transcribe 英文模型描述未动态展示 30/10/12 策略：${enModelV35Desc}`
		);
		const enNoticeEl = getActivePanel(page).locator('[data-google-transcribe-notice="true"]');
		const enFirstNoticeItem = (await enNoticeEl.locator("li").first().textContent()).trim();
		assert(enFirstNoticeItem === "Available in the US; not currently available in mainland China.", `Google 英文说明框第一条应为紧凑地区原话：${enFirstNoticeItem}`);
		const enServicePanelText = await getActivePanel(page).locator('.echo-notes-settings-section-panel:not([hidden])').textContent();
		assert(
			(enServicePanelText.match(/mainland China/g)?.length ?? 0) === 1,
			`Google 英文设置页地区原话不应相邻重复：${enServicePanelText}`
		);
		const enNoticeText = await enNoticeEl.textContent();
		for (const expected of [
			"Google AI Studio notice",
			"Available in the US; not currently available in mainland China.",
			"Free Tier",
			"Paid Tier",
			"dedicated Free Tier API Key is recommended",
			"reviewed by humans",
			"gemini-3.5-transcribe",
			"30 minutes",
			"10-minute",
			"12 minutes",
			"32 MB"
		]) {
			assert(enNoticeText.includes(expected), `Google 英文说明缺少关键文案：${expected}`);
		}
		assert(!/guaranteed free|always free|over 15 minutes/i.test(enNoticeText), `Google 3.5 英文说明包含保障性承诺或过期 15 分钟文案：${enNoticeText}`);
		const enReminderSetting = getActivePanel(page).locator('[data-google-upload-reminder-setting="true"]');
		await enReminderSetting.waitFor({ state: "visible" });
		assert(
			(await enReminderSetting.textContent()).includes("Restore upload reminders") &&
			(await enReminderSetting.locator('[data-google-upload-reminder-status="remind"]').count()) === 1,
			`Google 英文设置页缺少默认上传确认提醒状态与恢复按钮：${await enReminderSetting.textContent()}`
		);
		await captureGoogleSettingsLayout("en", "model35", narrowAndWideViewports, ["light"]);

		await setViewportMode(page, VIEWPORTS[0], "light");
		await getActivePanel(page).locator('select[data-google-model-select="true"]').selectOption("gemini-transcribe-1");
		await page.waitForFunction((id) => window.app.plugins.plugins[id].settings.offlineTranscription.model === "gemini-transcribe-1", PLUGIN_ID);
		const enModelV1Desc = (await (await getActiveSetting(page, "转写模型")).locator(".setting-item-description").textContent()).trim();
		assert(
			enModelV1Desc.includes("gemini-transcribe-1") &&
			enModelV1Desc.includes("Direct upload up to 15 min") &&
			enModelV1Desc.includes("~5 min segments") &&
			enModelV1Desc.includes("max 6 min"),
			`gemini-transcribe-1 英文模型描述未动态展示 15/5/6 策略：${enModelV1Desc}`
		);
		await captureGoogleSettingsLayout("en", "", narrowAndWideViewports, ["light"]);

		// 第 3 类：验证上传预览弹窗（中英文 × 1280px/375px + 双模型 + 原生 503 重试 checkbox 默认关/不持久化/零外发）。
		await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			plugin.settings.analysisEnabled = true;
			plugin.settings.confirmBeforeTranscription = false;
			await plugin.saveSettings();
			window.app.setting.close();
			const bytes = 16000 * 2 + 44;
			const buf = new ArrayBuffer(bytes);
			const view = new DataView(buf);
			const writeStr = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
			writeStr(0, "RIFF"); writeStr(8, "WAVEfmt "); writeStr(36, "data");
			for (const [offset, val] of [[4, bytes - 8], [16, 16], [24, 16000], [28, 32000], [40, bytes - 44]]) view.setUint32(offset, val, true);
			for (const [offset, val] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(offset, val, true);
			const existingAudio = window.app.vault.getAbstractFileByPath("google-transcribe-preview-test.wav");
			if (existingAudio) await window.app.vault.delete(existingAudio);
			const existingNote = window.app.vault.getAbstractFileByPath("google-transcribe-preview-test.md");
			if (existingNote) await window.app.vault.delete(existingNote);
			const audio = await window.app.vault.createBinary("google-transcribe-preview-test.wav", buf);
			const note = await window.app.vault.create("google-transcribe-preview-test.md", "![[google-transcribe-preview-test.wav]]\n");
			window.__echoGooglePreview = { audio, note };
		}, PLUGIN_ID);

		const expectedModalCopy = {
			zh: {
				title: "确认上传音频至 Google",
				lead: "即将把录音发送给 Google AI Studio：付费项目可能产生费用，免费服务提交内容可能用于产品改进和人工审阅，请勿上传个人、敏感或机密信息。确认后才会开始上传。",
				warningTitle: "完整风险与限制",
				cancelLabel: "取消",
				confirmLabel: "确认上传",
				requiredDetailsByModel: {
					"gemini-transcribe-1": ["中国大陆地区暂未开放", "人工审阅", "AI 分析", "15 分钟", "5 分钟", "6 分钟", "16 MB"],
					"gemini-3.5-transcribe": ["中国大陆地区暂未开放", "人工审阅", "AI 分析", "30 分钟", "10 分钟", "12 分钟", "32 MB"]
				},
				retryKeywords: ["仅本次文件", "HTTP 503", "最多额外 2 次", "默认关闭", "不保存到设置", "配额", "付费"],
				rememberLabel: "我已知晓，不再提醒",
				rememberKeywords: ["手动", "自动上传", "重发", "恢复提醒"]
			},
			en: {
				title: "Confirm audio upload to Google",
				lead: "Audio will be sent to Google AI Studio. Paid projects may incur charges, and free/unpaid submissions may be used for product improvement and human review—do not upload personal, sensitive, or confidential info. Upload starts only after confirmation.",
				warningTitle: "Risk and limit details",
				cancelLabel: "Cancel",
				confirmLabel: "Confirm upload",
				requiredDetailsByModel: {
					"gemini-transcribe-1": ["mainland China", "human review", "AI analysis", "15 min", "5 min", "6 min", "16 MB"],
					"gemini-3.5-transcribe": ["mainland China", "human review", "AI analysis", "30 min", "10 min", "12 min", "32 MB"]
				},
				retryKeywords: ["This file only", "HTTP 503", "2 extra", "Off by default", "never saved", "quota", "paid"],
				rememberLabel: "I understand, don't remind me again",
				rememberKeywords: ["manual", "auto-upload", "retries", "Restore reminders"]
			}
		};

		const fullWindowShotDir068 = process.env.ECHO_NOTES_GOOGLE_068_SCREENSHOT_DIR
			? path.resolve(process.env.ECHO_NOTES_GOOGLE_068_SCREENSHOT_DIR)
			: OUTPUT_DIR;
		await mkdir(fullWindowShotDir068, { recursive: true });

		const captureUploadPreview = async (langTag, modelId, viewport, cancelViaKeyboard, toggleCheckboxBeforeCancel, theme = "light") => {
			const copy = expectedModalCopy[langTag];
			await setViewportMode(page, viewport, theme);
			await waitForNoticesToClear();
			await page.evaluate(async ({ id, lang, model }) => {
				window.__echoGoogleUploadFetchCount = 0;
				window.__echoGoogleUploadOrigFetch = window.fetch;
				window.fetch = (...args) => {
					window.__echoGoogleUploadFetchCount += 1;
					return window.__echoGoogleUploadOrigFetch.apply(window, args);
				};
				const plugin = window.app.plugins.plugins[id];
				plugin.settings.copyLanguage = lang;
				plugin.settings.offlineTranscription.model = model;
				const { audio, note } = window.__echoGooglePreview;
				window.__echoGooglePreviewResult = plugin.processAudioToTranscript(audio, note, {
					forceTranscription: true,
					audioLinkPath: audio.name
				});
			}, { id: PLUGIN_ID, lang: langTag, model: modelId });
			try {
				const modal = page.locator(".modal").filter({ has: page.locator(".echo-notes-upload-confirm-modal") });
				await modal.waitFor({ state: "visible" });
				await clearHoverTooltips();
				await waitForNoticesToClear();

				const modalTitle = (await modal.locator(".modal-title").textContent()).trim();
				assert(modalTitle === copy.title, `上传预览弹窗标题不匹配（${langTag}）：期望「${copy.title}」，实际「${modalTitle}」`);
				const leadEl = modal.locator(".echo-notes-upload-confirm-modal > p").first();
				const leadText = (await leadEl.textContent()).trim();
				assert(leadText === copy.lead, `上传预览弹窗首屏风险说明不匹配（${langTag}）：${leadText}`);
				const warningTitle = (await modal.locator(".echo-notes-upload-preview-warning-title").textContent()).trim();
				assert(warningTitle === copy.warningTitle, `上传预览弹窗风险标题不匹配（${langTag}）：${warningTitle}`);

				const cancelButton = modal.getByRole("button", { name: copy.cancelLabel, exact: true });
				const confirmButton = modal.getByRole("button", { name: copy.confirmLabel, exact: true });
				assert((await cancelButton.count()) === 1 && (await confirmButton.count()) === 1, `上传预览弹窗缺少操作按钮（${langTag}）`);

				// 校验原生 503 重试 checkbox：存在、默认未勾选、风险提示清晰。
				const retryBox = modal.locator(".echo-notes-upload-confirm-retry-option");
				await retryBox.waitFor({ state: "visible" });
				const retryCheckbox = retryBox.locator('input[type="checkbox"][data-google-503-retry-checkbox="true"]');
				assert((await retryCheckbox.count()) === 1, `上传预览弹窗缺少原生 503 重试 checkbox（${langTag}）`);
				assert(!(await retryCheckbox.isChecked()), `上传预览弹窗 503 重试 checkbox 必须默认关闭（${langTag}/${viewport.name}）`);
				const retryBoxText = await retryBox.textContent();
				for (const kw of copy.retryKeywords) {
					assert(retryBoxText.includes(kw), `上传预览 503 重试说明缺少关键词「${kw}」（${langTag}）：${retryBoxText}`);
				}

				// 校验 0.6.8「我已知晓，不再提醒」checkbox：位于操作区靠近确认按钮、默认不勾选、精简文案且独立于 503。
				const rememberBox = modal.locator(".echo-notes-upload-confirm-actions .echo-notes-upload-confirm-remember-option");
				await rememberBox.waitFor({ state: "visible" });
				const rememberCheckbox = rememberBox.locator('input[type="checkbox"][data-google-remember-choice-checkbox="true"]');
				assert((await rememberCheckbox.count()) === 1, `上传预览弹窗缺少“我已知晓，不再提醒” checkbox（${langTag}）`);
				assert(!(await rememberCheckbox.isChecked()), `“我已知晓，不再提醒” checkbox 必须默认不勾选（${langTag}/${viewport.name}）`);
				const rememberTitle = (await rememberBox.locator(".echo-notes-upload-confirm-remember-title").textContent()).trim();
				const rememberDesc = (await rememberBox.locator(".echo-notes-upload-confirm-remember-desc").textContent()).trim();
				assert(rememberTitle === copy.rememberLabel, `“我已知晓，不再提醒”标题不匹配（${langTag}）：${rememberTitle}`);
				for (const kw of copy.rememberKeywords) {
					assert(rememberDesc.toLowerCase().includes(kw.toLowerCase()), `记住选择精简说明缺少关键词「${kw}」（${langTag}）：${rememberDesc}`);
				}

				const previewText = await modal.textContent();
				assert(
					previewText.includes("Google AI Studio") &&
					!previewText.includes("Google AI Studio (Google)") &&
					!previewText.includes("Google AI Studio（Google）") &&
					previewText.includes("https://generativelanguage.googleapis.com") &&
					previewText.includes(modelId),
					`上传预览弹窗缺少 Google AI Studio 目的地或模型 ${modelId}（${langTag}）：${previewText}`
				);
				for (const fragment of copy.requiredDetailsByModel[modelId]) {
					assert(previewText.includes(fragment), `上传预览弹窗缺少模型 ${modelId} 明细（${langTag}）：${fragment}`);
				}
				if (langTag === "en") {
					assert(!/[\u4e00-\u9fff]/.test(previewText), `英文上传预览弹窗存在未翻译的中文残留：${previewText}`);
				}

				const topMetrics = await modal.evaluate((el) => {
					const modalRect = el.getBoundingClientRect();
					const leadRect = el.querySelector(".echo-notes-upload-confirm-modal > p").getBoundingClientRect();
					return {
						modalOverflow: el.scrollWidth - el.clientWidth,
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
						activeToastCount: document.querySelectorAll(".notice").length,
						leadVisibleInInitialViewport:
							leadRect.height > 0 &&
							leadRect.top >= Math.max(0, modalRect.top) - 1 &&
							leadRect.bottom <= Math.min(window.innerHeight, modalRect.bottom) + 1
					};
				});
				assert(
					topMetrics.modalOverflow <= 1 &&
					topMetrics.documentOverflow <= 1 &&
					topMetrics.activeToastCount === 0 &&
					topMetrics.leadVisibleInInitialViewport,
					`上传预览弹窗首屏可见性、溢出或通知遮挡校验失败 ${langTag}/${viewport.name}：${JSON.stringify(topMetrics)}`
				);
				const topFileName = `google-transcribe-upload-preview-${langTag}-${viewport.name}-${theme}.png`;
				const topAbsPath = path.join(OUTPUT_DIR, topFileName);
				await modal.screenshot({ path: topAbsPath });
				screenshots.push({ kind: `upload-preview-${langTag}-top`, viewport: viewport.name, theme, fileName: topFileName, absPath: topAbsPath });

				// 滚动到底部，校验 503 checkbox、记住选择 checkbox 与底部操作按钮均可见且无溢出，并留存整窗截图。
				await modal.evaluate((el) => {
					const content = el.querySelector(".modal-content");
					if (content) content.scrollTop = content.scrollHeight;
				});
				await confirmButton.scrollIntoViewIfNeeded();
				await clearHoverTooltips();
				await waitForNoticesToClear();
				const bottomMetrics = await modal.evaluate((el, labels) => {
					const modalRect = el.getBoundingClientRect();
					const buttons = [...el.querySelectorAll("button")];
					const cancel = buttons.find((b) => b.textContent?.trim() === labels.cancelLabel);
					const confirm = buttons.find((b) => b.textContent?.trim() === labels.confirmLabel);
					const retryCheckboxEl = el.querySelector('input[type="checkbox"][data-google-503-retry-checkbox="true"]');
					const rememberCheckboxEl = el.querySelector('input[type="checkbox"][data-google-remember-choice-checkbox="true"]');
					const retryContainer = el.querySelector(".echo-notes-upload-confirm-retry-option");
					const rememberContainer = el.querySelector(".echo-notes-upload-confirm-remember-option");
					const inView = (node) => {
						if (!node) return false;
						const rect = node.getBoundingClientRect();
						return rect.height > 0 &&
							rect.top >= Math.max(0, modalRect.top) - 2 &&
							rect.bottom <= Math.min(window.innerHeight, modalRect.bottom) + 2;
					};
					return {
						activeToastCount: document.querySelectorAll(".notice").length,
						cancelVisible: inView(cancel),
						confirmVisible: inView(confirm),
						retryCheckboxVisible: inView(retryCheckboxEl),
						retryCheckboxChecked: Boolean(retryCheckboxEl?.checked),
						rememberCheckboxVisible: inView(rememberCheckboxEl),
						rememberCheckboxChecked: Boolean(rememberCheckboxEl?.checked),
						retryOverflow: retryContainer ? retryContainer.scrollWidth - retryContainer.clientWidth : Number.POSITIVE_INFINITY,
						rememberOverflow: rememberContainer ? rememberContainer.scrollWidth - rememberContainer.clientWidth : Number.POSITIVE_INFINITY,
						rememberAboveButtons: Boolean(
							rememberContainer && confirm &&
							rememberContainer.getBoundingClientRect().bottom <= confirm.getBoundingClientRect().top + 4
						)
					};
				}, { cancelLabel: copy.cancelLabel, confirmLabel: copy.confirmLabel });
				assert(
					bottomMetrics.activeToastCount === 0 &&
					bottomMetrics.cancelVisible &&
					bottomMetrics.confirmVisible &&
					bottomMetrics.retryCheckboxVisible &&
					!bottomMetrics.retryCheckboxChecked &&
					bottomMetrics.rememberCheckboxVisible &&
					!bottomMetrics.rememberCheckboxChecked &&
					bottomMetrics.retryOverflow <= 1 &&
					bottomMetrics.rememberOverflow <= 1 &&
					bottomMetrics.rememberAboveButtons,
					`上传预览弹窗底部按钮、503 或记住选择 checkbox 校验失败 ${langTag}/${viewport.name}/${theme}：${JSON.stringify(bottomMetrics)}`
				);
				const actionsFileName = `google-transcribe-upload-preview-${langTag}-${viewport.name}-actions-${theme}.png`;
				const actionsAbsPath = path.join(fullWindowShotDir068, actionsFileName);
				await page.screenshot({ path: actionsAbsPath, fullPage: false });
				screenshots.push({ kind: `upload-preview-${langTag}-actions-fullwindow`, viewport: viewport.name, theme, fileName: actionsFileName, absPath: actionsAbsPath });

				if (toggleCheckboxBeforeCancel) {
					// 模拟本次临时勾选两个复选框后取消，验证两个复选框互相独立且取消后绝不持久化。
					await retryCheckbox.check();
					assert((await retryCheckbox.isChecked()) && !(await rememberCheckbox.isChecked()), "勾选 503 重试不得联动勾选记住选择");
					await rememberCheckbox.check();
					assert((await retryCheckbox.isChecked()) && (await rememberCheckbox.isChecked()), "记住选择 checkbox 应支持独立勾选");
				}

				if (cancelViaKeyboard) {
					await page.keyboard.press("Escape");
				} else {
					await cancelButton.click();
				}
				await modal.waitFor({ state: "hidden" });
				const outcome = await page.evaluate(async (id) => {
					const plugin = window.app.plugins.plugins[id];
					const persisted = JSON.stringify(await plugin.loadData());
					const reminderStatus = await Promise.resolve(plugin.getGoogleUploadReminderStatus());
					return {
						resolved: await window.__echoGooglePreviewResult,
						fetchCount: window.__echoGoogleUploadFetchCount,
						transcriptCreated: Boolean(window.app.vault.getAbstractFileByPath("google-transcribe-preview-test/google-transcribe-preview-test.transcript.md")),
						persistedRetryFlag: /allowGoogle503Retry|retryOn503/i.test(persisted),
						reminderSuppressed: reminderStatus.suppressed
					};
				}, PLUGIN_ID);
				assert(
					outcome.resolved === null && outcome.fetchCount === 0 && !outcome.transcriptCreated && !outcome.persistedRetryFlag && !outcome.reminderSuppressed,
					`取消上传预览后不得外发、生成转写稿、持久化 503 重试或保存记住选择（${langTag}/${viewport.name}）：${JSON.stringify(outcome)}`
				);
			} finally {
				await page.evaluate(() => {
					if (window.__echoGoogleUploadOrigFetch) window.fetch = window.__echoGoogleUploadOrigFetch;
					delete window.__echoGoogleUploadOrigFetch;
					delete window.__echoGoogleUploadFetchCount;
				});
			}
		};

		// 覆盖中英文、3.5 与 1、1280/375、深浅主题，验证取消/Esc 绝不持久化记住选择或 503 重试。
		await captureUploadPreview("zh", "gemini-3.5-transcribe", VIEWPORTS[0], true, true, "light");
		await captureUploadPreview("zh", "gemini-3.5-transcribe", VIEWPORTS[2], false, false, "dark");
		await captureUploadPreview("en", "gemini-transcribe-1", VIEWPORTS[0], false, true, "light");
		await captureUploadPreview("en", "gemini-transcribe-1", VIEWPORTS[2], true, false, "light");

		// 第 3.5 类（0.6.8 新增）：在隔离 Obsidian 中端到端验证设置页“上传确认提醒”记住状态、自动化页签零矛盾、键盘恢复与存储失败未持久化反馈（零网络请求）。
		await page.evaluate(async (id) => {
			const plugin = window.app.plugins.plugins[id];
			plugin.settings.copyLanguage = "zh";
			plugin.settings.offlineTranscription = {
				provider: "google-transcribe",
				baseUrl: "https://generativelanguage.googleapis.com",
				model: "gemini-3.5-transcribe",
				language: "auto"
			};
			plugin.settings.confirmBeforeTranscription = false;
			await plugin.saveSettings();
			// 在弹窗确认与 remember() 落盘之后、读取音频与网络请求之前阻断，并加 fetch 守卫确保 0 外部请求。
			window.__echoGoogle068FetchCount = 0;
			window.__echoGoogle068OrigFetch = window.fetch;
			window.fetch = () => {
				window.__echoGoogle068FetchCount += 1;
				return Promise.reject(new Error("NETWORK_FORBIDDEN_IN_ISOLATED_UI_TEST"));
			};
			window.__echoGoogle068OrigReadBinary = window.app.vault.readBinary.bind(window.app.vault);
			window.app.vault.readBinary = async () => {
				throw new Error("ISOLATED_UI_STUB_STOP_BEFORE_NETWORK");
			};
			const { audio, note } = window.__echoGooglePreview;
			window.__echoGoogleRememberFlowResult = plugin.processAudioToTranscript(audio, note, {
				forceTranscription: true,
				audioLinkPath: audio.name
			}).catch(() => null);
		}, PLUGIN_ID);
		try {
			const confirmModal = page.locator(".modal").filter({ has: page.locator(".echo-notes-upload-confirm-modal") });
			await confirmModal.waitFor({ state: "visible" });
			const rememberCheckbox = confirmModal.locator('input[type="checkbox"][data-google-remember-choice-checkbox="true"]');
			await rememberCheckbox.check();
			await confirmModal.getByRole("button", { name: "确认上传", exact: true }).click();
			await confirmModal.waitFor({ state: "hidden" });
			await page.evaluate(async () => {
				await window.__echoGoogleRememberFlowResult;
			});
			assert((await page.evaluate(() => window.__echoGoogle068FetchCount)) === 0, "0.6.8 记住选择端到端 UI 验证不得发起任何外部请求");

			// 打开设置页验证「转写服务」显示已记住免提醒 + 恢复按钮启用，并截整窗图（1280 浅色、554 窄面板深色、375 移动端浅色、英文 1280 浅色）。
			await openSettings(page);
			await page.evaluate((id) => {
				window.app.plugins.plugins[id].settingTab.showDestination("transcription-service");
			}, PLUGIN_ID);
			const reminderSetting = getActivePanel(page).locator('[data-google-upload-reminder-setting="true"]');
			await reminderSetting.waitFor({ state: "visible" });
			await page.waitForFunction(
				() => Boolean(document.querySelector('[data-google-upload-reminder-status="suppressed"]')),
				undefined,
				{ timeout: 5_000 }
			);
			const restoreBtn = reminderSetting.locator('[data-google-restore-reminder-button="true"]');
			assert(!(await restoreBtn.isDisabled()), "已记住本机免提醒时，“恢复上传提醒”按钮必须启用");

			// 校验「自动化与日志」消除自相矛盾：已记住免提醒时，“手动转写前确认上传”显示关闭且禁用，且全局 confirmBeforeTranscription 原值仍为 false。
			await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
			const suppressedConfirmSetting = await getActiveSetting(page, "手动转写前确认上传");
			const suppressedConfirmToggle = suppressedConfirmSetting.locator(".checkbox-container");
			const suppressedToggleState = {
				enabled: await suppressedConfirmToggle.evaluate((el) => el.classList.contains("is-enabled")),
				disabled: await suppressedConfirmToggle.evaluate((el) => el.classList.contains("is-disabled")),
				desc: (await suppressedConfirmSetting.locator(".setting-item-description").textContent()).trim(),
				persistedGlobalConfirm: await page.evaluate((id) => window.app.plugins.plugins[id].settings.confirmBeforeTranscription, PLUGIN_ID)
			};
			assert(
				!suppressedToggleState.enabled && suppressedToggleState.disabled &&
				suppressedToggleState.persistedGlobalConfirm === false &&
				suppressedToggleState.desc.includes("记住免提醒") &&
				suppressedToggleState.desc.includes("恢复上传提醒"),
				`已记住免提醒时自动化页签确认开关与设置页状态矛盾或篡改了全局设置：${JSON.stringify(suppressedToggleState)}`
			);

			await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
			await page.waitForFunction(() => Boolean(document.querySelector('[data-google-upload-reminder-status="suppressed"]')));

			const captureFullWindowSettings068 = async (tag, viewport, theme) => {
				await setViewportMode(page, viewport, theme);
				const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
					.modal.mod-settings { width: 900px !important; }
					.echo-notes-settings-shell { width: 596px !important; max-width: none !important; }
				` }) : null;
				try {
					await reminderSetting.scrollIntoViewIfNeeded();
					await clearHoverTooltips();
					await waitForNoticesToClear();
					const overflow = await getActivePanel(page).evaluate((panel) => ({
						panelOverflow: panel.scrollWidth - panel.clientWidth,
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
					}));
					assert(overflow.panelOverflow <= 1 && overflow.documentOverflow <= 1, `0.6.8 设置页提醒区溢出 ${tag}：${JSON.stringify(overflow)}`);
					const fileName = `google-transcribe-068-settings-${tag}-${viewport.name}-${theme}.png`;
					const absPath = path.join(fullWindowShotDir068, fileName);
					await page.screenshot({ path: absPath, fullPage: false });
					screenshots.push({ kind: `settings-068-${tag}`, viewport: viewport.name, theme, fileName, absPath });
				} finally {
					if (fixture) await fixture.evaluate((el) => el.remove());
				}
			};
			await captureFullWindowSettings068("suppressed-zh", VIEWPORTS[0], "light");
			await captureFullWindowSettings068("suppressed-zh", { ...VIEWPORTS[0], name: "panel-554", panelWidth: 554 }, "dark");
			await captureFullWindowSettings068("suppressed-zh", VIEWPORTS[2], "light");

			// 注入 localStorage 写失败，验证点击“恢复上传提醒”明确显示未持久化失败态与 Notice，不伪造成功。
			await setViewportMode(page, VIEWPORTS[0], "light");
			await page.evaluate(() => {
				window.__echoGoogleOrigSaveLocalStorage = window.app.saveLocalStorage.bind(window.app);
				window.app.saveLocalStorage = () => {
					throw new Error("Simulated storage quota failure");
				};
			});
			try {
				await restoreBtn.click();
				await page.waitForFunction(
					() => Boolean(document.querySelector('[data-google-upload-reminder-status="reset_not_persisted"]')),
					undefined,
					{ timeout: 5_000 }
				);
				const failedStatusText = (await reminderSetting.textContent()).trim();
				assert(
					failedStatusText.includes("未持久化") && !(await restoreBtn.isDisabled()),
					`存储清除失败必须明确提示未持久化并保持按钮可重试：${failedStatusText}`
				);
			} finally {
				await page.evaluate(() => {
					if (window.__echoGoogleOrigSaveLocalStorage) {
						window.app.saveLocalStorage = window.__echoGoogleOrigSaveLocalStorage;
						delete window.__echoGoogleOrigSaveLocalStorage;
					}
				});
			}

			// 键盘 Focus + Enter 触发恢复上传提醒，验证状态立即切回默认提醒且按钮禁用，自动化页签同步恢复开启且禁用。
			await restoreBtn.focus();
			await page.keyboard.press("Enter");
			await page.waitForFunction(
				() => Boolean(document.querySelector('[data-google-upload-reminder-status="remind"]')),
				undefined,
				{ timeout: 5_000 }
			);
			assert(await restoreBtn.isDisabled(), "恢复上传提醒后无残留记录时按钮应置为禁用");
			await getActivePanel(page).getByRole("tab", { name: "自动化与日志", exact: true }).click();
			const restoredConfirmToggle = (await getActiveSetting(page, "手动转写前确认上传")).locator(".checkbox-container");
			assert(
				(await restoredConfirmToggle.evaluate((el) => el.classList.contains("is-enabled"))) &&
				(await restoredConfirmToggle.evaluate((el) => el.classList.contains("is-disabled"))),
				"恢复上传提醒后自动化页签确认开关应同步切回开启且禁用状态"
			);

			// 切英文再验证恢复态设置页整窗截图（1280px 浅色）
			await getActivePanel(page).getByRole("tab", { name: "输出规则", exact: true }).click();
			await selectSettingOption(page, "文案语言", "en");
			await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
			await captureFullWindowSettings068("restored-en", VIEWPORTS[0], "light");
		} finally {
			await page.evaluate(async (id) => {
				const plugin = window.app.plugins.plugins[id];
				if (window.__echoGoogle068OrigReadBinary) {
					window.app.vault.readBinary = window.__echoGoogle068OrigReadBinary;
					delete window.__echoGoogle068OrigReadBinary;
				}
				if (window.__echoGoogle068OrigFetch) {
					window.fetch = window.__echoGoogle068OrigFetch;
					delete window.__echoGoogle068OrigFetch;
				}
				delete window.__echoGoogle068FetchCount;
				delete window.__echoGoogleRememberFlowResult;
				await Promise.resolve(plugin.resetGoogleUploadReminder());
				window.app.setting.close();
			}, PLUGIN_ID);
		}

		// 第 4 类：任务中心 503 失败任务卡（纯合成数据，覆盖 0.6.5 双语 503 卡 + 0.6.4 中文旧失败卡首屏直达，均使用真实终态且无 tooltip 遮挡）。
		await page.evaluate(async (id) => {
			window.app.setting.close();
			const plugin = window.app.plugins.plugins[id];
			await plugin.activateTaskCenterView();
		}, PLUGIN_ID);
		const taskCenter = page.locator(".echo-notes-task-center");
		await taskCenter.waitFor({ state: "visible" });

		const captureTaskCenterGoogle503 = async (langTag, viewport) => {
			await setViewportMode(page, viewport, "light");
			await page.evaluate(({ id, lang }) => {
				const plugin = window.app.plugins.plugins[id];
				plugin.settings.copyLanguage = lang;
				plugin.settings.offlineTranscription = {
					provider: "google-transcribe",
					baseUrl: "https://generativelanguage.googleapis.com",
					model: "gemini-transcribe-1",
					language: "auto"
				};
				const now = Date.now();
				const sessionId = `diag-google-503-${lang}`;
				// 走真实 restoreTaskCenter -> markInterruptedTasks -> createTaskRecoveryRetry 恢复链路。
				plugin.settings.taskCenterState = {
					schemaVersion: 2,
					tasks: [
						{
							id: "transcription:google-transcribe-preview-test.wav:",
							kind: "transcription",
							title: "google-transcribe-preview-test.wav",
							status: "failed",
							// 对齐 src/main.ts 真实写入终态，英文由 task-center-view.ts 渲染为 Transcription failed。
							stage: "转写失败",
							provider: "google-transcribe",
							model: "gemini-transcribe-1",
							targetPath: "google-transcribe-preview-test.wav",
							sourcePath: "google-transcribe-preview-test.md",
							bytes: 9_600_044,
							currentSegment: 1,
							totalSegments: 4,
							completedSegments: 0,
							diagnosticSessionId: sessionId,
							recovery: {
								kind: "transcription",
								audioPath: "google-transcribe-preview-test.wav",
								sourcePath: "google-transcribe-preview-test.md",
								audioLinkPath: "google-transcribe-preview-test.wav"
							},
							googleFailure: {
								failureKind: "http_503",
								httpStatus: 503,
								model: "gemini-transcribe-1",
								audioDurationSeconds: 1213.637,
								segmentDurationSeconds: 300,
								segmentStartSeconds: 0,
								segmentEndSeconds: 300,
								segmentRangeText: "00:00-05:00",
								segmentIndex: 1,
								totalSegments: 4,
								completedSegments: 0,
								retryAttempts: 2,
								maxRetryAttempts: 2,
								retryConsentGranted: true,
								retryAfterSeconds: 15,
								suggestedWaitSeconds: 15,
								diagnosticSessionId: sessionId
							},
							error: lang === "en"
								? "Segment 1/4 (00:00-05:00) failed: Google transcription service temporarily unavailable (HTTP 503; cannot determine whether upstream busy or gateway issue from this status alone). Retried 2/2 times; retry manually after about 15 s."
								: "分段 1/4（00:00-05:00）转写失败：Google 转写服务暂不可用（HTTP 503，无法仅凭此状态码判断具体原因），已重试 2/2 次，建议等待约 15 秒后手动重试。",
							createdAt: now - 32_000,
							updatedAt: now - 1_000,
							completedAt: now - 1_000
						}
					]
				};
				plugin.restoreTaskCenter();
			}, { id: PLUGIN_ID, lang: langTag });

			const tasksTab = taskCenter.getByRole("tab", { name: "任务列表", exact: true });
			if ((await tasksTab.getAttribute("aria-selected")) !== "true") {
				await tasksTab.click();
			}
			const card = taskCenter.locator(".echo-notes-task-card").first();
			await card.waitFor({ state: "visible" });
			await card.locator(".echo-notes-task-error-details").evaluate((details) => {
				details.open = true;
			});

			const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
				.workspace-split.mod-right-split:not(.is-sidedock-collapsed):has(.echo-notes-task-center) {
					width: ${viewport.panelWidth}px !important;
					min-width: ${viewport.panelWidth}px !important;
					max-width: ${viewport.panelWidth}px !important;
				}
			` }) : null;
			try {
				await clearHoverTooltips();
				await waitForNoticesToClear();
				const metrics = await card.evaluate((cardEl) => {
					const stageText = cardEl.querySelector(".echo-notes-task-stage")?.textContent?.trim() ?? "";
					const nextStepText = cardEl.querySelector(".echo-notes-task-next-step")?.textContent?.trim() ?? "";
					const causeText = cardEl.querySelector(".echo-notes-task-error-cause")?.textContent?.trim() ?? "";
					const guidanceText = cardEl.querySelector(".echo-notes-task-error-next")?.textContent?.trim() ?? "";
					const detailsText = cardEl.querySelector(".echo-notes-task-error-details pre")?.textContent?.trim() ?? "";
					const retryButton = cardEl.querySelector('button[aria-label="重试转写"]');
					const retryRect = retryButton?.getBoundingClientRect();
					const center = document.querySelector(".echo-notes-task-center");
					return {
						cardOverflow: cardEl.scrollWidth - cardEl.clientWidth,
						centerOverflow: center ? center.scrollWidth - center.clientWidth : Number.POSITIVE_INFINITY,
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
						activeToastCount: document.querySelectorAll(".notice").length,
						activeTooltipCount: document.querySelectorAll(".tooltip").length,
						retryButtonVisible: Boolean(retryRect && retryRect.width > 0 && retryRect.height > 0),
						stageText,
						nextStepText,
						causeText,
						guidanceText,
						detailsText
					};
				});
				const combined = `${metrics.stageText}\n${metrics.nextStepText}\n${metrics.causeText}\n${metrics.guidanceText}\n${metrics.detailsText}`;
				assert(
					metrics.cardOverflow <= 1 && metrics.centerOverflow <= 1 &&
					metrics.documentOverflow <= 1 && metrics.activeToastCount === 0 &&
					metrics.activeTooltipCount === 0 && metrics.retryButtonVisible,
					`Google 503 任务卡溢出、缺真实重试按钮或被通知/悬浮提示遮挡 ${langTag}/${viewport.name}：${JSON.stringify(metrics)}`
				);
				// 校验顶部简短操作与红框处理建议去重且阶段为真实终态。
				const topActionBody = metrics.nextStepText.replace(/^(?:下一步：|Next step:\s*)/, "");
				const guidanceBody = metrics.guidanceText.replace(/^(?:处理建议：|Guidance:\s*)/, "");
				assert(topActionBody && guidanceBody && topActionBody !== guidanceBody, `503 任务卡顶部下一步与红框处理建议不得重复：${JSON.stringify(metrics)}`);
				if (langTag === "zh") {
					assert(metrics.stageText === "转写失败", `中文 503 失败卡 stage 应为真实终态「转写失败」：${metrics.stageText}`);
					assert(metrics.nextStepText.includes("约 15 秒后点击重试"), `中文 503 失败卡顶部下一步不简洁明确：${metrics.nextStepText}`);
					assert(
						metrics.causeText.includes("HTTP 503") &&
						metrics.causeText.includes("暂不可用") &&
						metrics.causeText.includes("1/4") &&
						metrics.causeText.includes("00:00-05:00") &&
						metrics.causeText.includes("2/2") &&
						metrics.causeText.includes("0/4"),
						`中文 503 失败卡首屏原因要素不全：${metrics.causeText}`
					);
					assert(metrics.detailsText.includes("Retry-After") && metrics.detailsText.includes("15"), `中文 503 技术详情缺少 Retry-After：${metrics.detailsText}`);
					assert(!/保留已完成|已保留/.test(combined), `completedSegments=0 时中文 503 任务卡绝不可误报保留已完成：${combined}`);
				} else {
					assert(metrics.stageText === "Transcription failed", `英文 503 失败卡 stage 应为真实终态「Transcription failed」：${metrics.stageText}`);
					assert(metrics.nextStepText.includes("Click Retry in about 15s"), `英文 503 失败卡顶部下一步不简洁明确：${metrics.nextStepText}`);
					assert(
						metrics.causeText.includes("HTTP 503") &&
						/temporarily unavailable/i.test(metrics.causeText) &&
						metrics.causeText.includes("1/4") &&
						metrics.causeText.includes("00:00-05:00") &&
						metrics.causeText.includes("2/2") &&
						metrics.causeText.includes("0/4"),
						`英文 503 失败卡首屏原因要素不全：${metrics.causeText}`
					);
					assert(metrics.detailsText.includes("Retry-After") && metrics.detailsText.includes("15"), `英文 503 技术详情缺少 Retry-After：${metrics.detailsText}`);
					assert(!/completed segments?\s+(?:kept|preserved|saved)|保留已完成/i.test(combined), `completedSegments=0 时英文 503 任务卡绝不可误报保留已完成：${combined}`);
					assert(!/[\u4e00-\u9fff]/.test(combined), `英文 503 任务卡错误与详情区不应包含中文残留：${combined}`);
				}

				const fileName = `google-transcribe-task-503-${langTag}-${viewport.name}-light.png`;
				const absPath = path.join(OUTPUT_DIR, fileName);
				await taskCenter.screenshot({ path: absPath });
				screenshots.push({ kind: `task-503-${langTag}`, viewport: viewport.name, theme: "light", fileName, absPath });
				layouts.push({ lang: langTag, modelTag: "task-503", viewport: viewport.name, theme: "light", fileName, metrics });
			} finally {
				if (fixture) await fixture.evaluate((element) => element.remove());
			}
		};

		// 纯合成 0.6.4 中文旧失败卡（无 googleFailure，仅唯一同 ID diagnostic session，经真实 restoreTaskCenter 绑定「重试转写」按钮并验证真实点击取消零上传）。
		const captureLegacy064TaskCenter503 = async (viewport, verifyRealRetryClick) => {
			await setViewportMode(page, viewport, "light");
			await page.evaluate((id) => {
				const plugin = window.app.plugins.plugins[id];
				plugin.settings.copyLanguage = "zh";
				plugin.settings.offlineTranscription = {
					provider: "google-transcribe",
					baseUrl: "https://generativelanguage.googleapis.com",
					model: "gemini-transcribe-1",
					language: "auto"
				};
				const now = Date.now();
				const sessionId = "diag-legacy-064-503-zh";
				plugin.diagnostics.restore({
					schemaVersion: 1,
					enabled: true,
					sessions: [
						{
							id: sessionId,
							chainId: "chain-legacy-064-503-zh",
							kind: "transcription",
							status: "failed",
							startedAt: now - 35_000,
							updatedAt: now - 2_000,
							completedAt: now - 2_000,
							events: [
								{
									id: "evt-legacy-cfg",
									timestamp: now - 34_000,
									category: "configuration",
									name: "google-transcribe-configuration",
									data: {
										provider: "google-transcribe",
										model: "gemini-transcribe-1",
										language: "auto",
										durationSeconds: 1213.637
									}
								},
								{
									id: "evt-legacy-seg",
									timestamp: now - 32_000,
									category: "progress",
									name: "google-transcribe-segment-started",
									data: {
										segmentIndex: 1,
										totalSegments: 2,
										startSeconds: 0,
										endSeconds: 848.6
									}
								},
								{
									id: "evt-legacy-fin",
									timestamp: now - 2_400,
									category: "request",
									name: "google-transcribe-request-finished",
									data: {
										status: 503,
										durationMs: 29603
									}
								},
								{
									id: "evt-legacy-fail",
									timestamp: now - 2_300,
									category: "result",
									name: "google-transcribe-request-failed",
									data: {
										code: "api_error",
										httpStatus: 503,
										stopBatch: false
									}
								}
							]
						}
					]
				});
				plugin.settings.taskCenterState = {
					schemaVersion: 2,
					tasks: [
						{
							id: "transcription:google-transcribe-preview-test.wav:",
							kind: "transcription",
							title: "google-transcribe-preview-test.wav",
							status: "failed",
							stage: "转写失败",
							provider: "google-transcribe",
							model: "gemini-transcribe-1",
							targetPath: "google-transcribe-preview-test.wav",
							sourcePath: "google-transcribe-preview-test.md",
							bytes: 27_155_244,
							currentSegment: 1,
							totalSegments: 2,
							diagnosticSessionId: sessionId,
							recovery: {
								kind: "transcription",
								audioPath: "google-transcribe-preview-test.wav",
								sourcePath: "google-transcribe-preview-test.md",
								audioLinkPath: "google-transcribe-preview-test.wav"
							},
							// 刻意不写 googleFailure，真实模拟 0.6.4 旧失败任务并经 restoreTaskCenter 走真实恢复链路。
							error: "Google 转写服务暂时不可用或返回异常，已保留已完成分段，请稍后手动重试。",
							createdAt: now - 35_000,
							updatedAt: now - 2_000,
							completedAt: now - 2_000
						}
					]
				};
				plugin.restoreTaskCenter();
			}, PLUGIN_ID);

			const tasksTab = taskCenter.getByRole("tab", { name: "任务列表", exact: true });
			if ((await tasksTab.getAttribute("aria-selected")) !== "true") {
				await tasksTab.click();
			}
			const card = taskCenter.locator(".echo-notes-task-card").first();
			await card.waitFor({ state: "visible" });

			const fixture = viewport.panelWidth ? await page.addStyleTag({ content: `
				.workspace-split.mod-right-split:not(.is-sidedock-collapsed):has(.echo-notes-task-center) {
					width: ${viewport.panelWidth}px !important;
					min-width: ${viewport.panelWidth}px !important;
					max-width: ${viewport.panelWidth}px !important;
				}
			` }) : null;
			try {
				await clearHoverTooltips();
				await waitForNoticesToClear();
				const metrics = await card.evaluate((cardEl) => {
					const stageText = cardEl.querySelector(".echo-notes-task-stage")?.textContent?.trim() ?? "";
					const nextStepText = cardEl.querySelector(".echo-notes-task-next-step")?.textContent?.trim() ?? "";
					const causeEl = cardEl.querySelector(".echo-notes-task-error-cause");
					const guidanceEl = cardEl.querySelector(".echo-notes-task-error-next");
					const detailsEl = cardEl.querySelector(".echo-notes-task-error-details");
					const retryButton = cardEl.querySelector('button[aria-label="重试转写"]');
					const center = document.querySelector(".echo-notes-task-center");
					const causeRect = causeEl?.getBoundingClientRect();
					const guidanceRect = guidanceEl?.getBoundingClientRect();
					const retryRect = retryButton?.getBoundingClientRect();
					return {
						cardOverflow: cardEl.scrollWidth - cardEl.clientWidth,
						centerOverflow: center ? center.scrollWidth - center.clientWidth : Number.POSITIVE_INFINITY,
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
						activeToastCount: document.querySelectorAll(".notice").length,
						activeTooltipCount: document.querySelectorAll(".tooltip").length,
						detailsClosedByDefault: detailsEl ? !detailsEl.open : false,
						causeVisible: Boolean(causeRect && causeRect.height > 0 && causeRect.bottom <= window.innerHeight + 2),
						guidanceVisible: Boolean(guidanceRect && guidanceRect.height > 0 && guidanceRect.bottom <= window.innerHeight + 2),
						retryButtonVisible: Boolean(retryRect && retryRect.width > 0 && retryRect.height > 0 && retryRect.bottom <= window.innerHeight + 2),
						stageText,
						nextStepText,
						causeText: causeEl?.textContent?.trim() ?? "",
						guidanceText: guidanceEl?.textContent?.trim() ?? ""
					};
				});
				const firstScreen = `${metrics.stageText}\n${metrics.nextStepText}\n${metrics.causeText}\n${metrics.guidanceText}`;
				assert(
					metrics.cardOverflow <= 1 && metrics.centerOverflow <= 1 &&
					metrics.documentOverflow <= 1 && metrics.activeToastCount === 0 &&
					metrics.activeTooltipCount === 0,
					`0.6.4 旧失败卡溢出或存在通知/悬浮提示遮挡 ${viewport.name}：${JSON.stringify(metrics)}`
				);
				assert(metrics.detailsClosedByDefault, "0.6.4 旧失败卡首屏验证应保持技术详情未展开");
				assert(metrics.causeVisible && metrics.guidanceVisible, `0.6.4 旧失败卡首屏原因或建议不可见：${JSON.stringify(metrics)}`);
				assert(metrics.retryButtonVisible, `0.6.4 旧失败卡经真实 restoreTaskCenter 后必须清晰显示真实「重试转写」按钮：${JSON.stringify(metrics)}`);
				assert(metrics.stageText === "转写失败", `0.6.4 旧失败卡 stage 必须为真实终态「转写失败」：${metrics.stageText}`);
				assert(metrics.nextStepText.includes("点击重试"), `0.6.4 旧失败卡首屏缺少明确下一步操作：${metrics.nextStepText}`);
				assert(
					metrics.causeText.includes("HTTP 503") &&
					metrics.causeText.includes("暂不可用") &&
					metrics.causeText.includes("1/2") &&
					metrics.causeText.includes("00:00-14:09") &&
					metrics.causeText.includes("本次未启用重试") &&
					metrics.causeText.includes("0/2"),
					`0.6.4 旧失败卡无需展开详情即可见首屏要素不全：${metrics.causeText}`
				);
				assert(
					metrics.guidanceText.includes("本次未启用重试") &&
					metrics.guidanceText.includes("点击重试") &&
					metrics.nextStepText.replace(/^下一步：/, "") !== metrics.guidanceText.replace(/^处理建议：/, ""),
					`0.6.4 旧失败卡处理建议应与顶部下一步区分并客观描述未启用重试：${JSON.stringify(metrics)}`
				);
				assert(
					!/未勾选|漏勾|保留已完成|已保留/.test(firstScreen),
					`0.6.4 旧失败卡首屏不得误报“未勾选”或“保留已完成”：${firstScreen}`
				);

				const fileName = `google-transcribe-task-503-legacy064-zh-${viewport.name}-light.png`;
				const absPath = path.join(OUTPUT_DIR, fileName);
				await taskCenter.screenshot({ path: absPath });
				screenshots.push({ kind: "task-503-legacy064-zh", viewport: viewport.name, theme: "light", fileName, absPath });
				layouts.push({ lang: "zh", modelTag: "task-503-legacy064", viewport: viewport.name, theme: "light", fileName, metrics });

				if (verifyRealRetryClick) {
					// 真实点击经 restoreTaskCenter 绑定的「重试转写」按钮，验证确认弹窗显示原模型、503 checkbox 默认未勾选、取消后零上传且笔记/稿件零改动。
					await page.evaluate(async () => {
						window.__echoLegacyRetryFetchCount = 0;
						window.__echoLegacyRetryOrigFetch = window.fetch;
						window.fetch = (...args) => {
							window.__echoLegacyRetryFetchCount += 1;
							return window.__echoLegacyRetryOrigFetch.apply(window, args);
						};
						const note = window.app.vault.getAbstractFileByPath("google-transcribe-preview-test.md");
						window.__echoLegacyRetryNoteBefore = note ? await window.app.vault.read(note) : null;
					});
					try {
						const retryButton = card.locator('button[aria-label="重试转写"]');
						await retryButton.click();
						const modal = page.locator(".modal").filter({ has: page.locator(".echo-notes-upload-confirm-modal") });
						await modal.waitFor({ state: "visible" });
						const modalText = await modal.textContent();
						assert(
							modalText.includes("Google AI Studio") &&
							modalText.includes("https://generativelanguage.googleapis.com") &&
							modalText.includes("【有免费额度】Gemini Transcribe 1") &&
							modalText.includes("gemini-transcribe-1"),
							`点击 0.6.4 旧失败卡「重试转写」后确认弹窗未展示原模型 gemini-transcribe-1：${modalText}`
						);
						const retryCheckbox = modal.locator('input[type="checkbox"][data-google-503-retry-checkbox="true"]');
						assert((await retryCheckbox.count()) === 1, "点击 0.6.4 重试按钮弹出的确认弹窗缺少 503 重试 checkbox");
						assert(!(await retryCheckbox.isChecked()), "点击 0.6.4 重试按钮弹出的确认弹窗 503 重试 checkbox 必须默认未勾选");

						await modal.getByRole("button", { name: "取消", exact: true }).click();
						await modal.waitFor({ state: "hidden" });
						await page.waitForTimeout(150);

						const afterCancel = await page.evaluate(async () => {
							const note = window.app.vault.getAbstractFileByPath("google-transcribe-preview-test.md");
							const noteAfter = note ? await window.app.vault.read(note) : null;
							return {
								fetchCount: window.__echoLegacyRetryFetchCount,
								transcriptCreated: Boolean(window.app.vault.getAbstractFileByPath("google-transcribe-preview-test/google-transcribe-preview-test.transcript.md")),
								noteUnchanged: noteAfter !== null && noteAfter === window.__echoLegacyRetryNoteBefore
							};
						});
						assert(
							afterCancel.fetchCount === 0 && !afterCancel.transcriptCreated && afterCancel.noteUnchanged,
							`0.6.4 旧失败卡点击重试后取消不得发起上传、写稿或改动原笔记：${JSON.stringify(afterCancel)}`
						);
					} finally {
						await page.evaluate(() => {
							if (window.__echoLegacyRetryOrigFetch) window.fetch = window.__echoLegacyRetryOrigFetch;
							delete window.__echoLegacyRetryOrigFetch;
							delete window.__echoLegacyRetryFetchCount;
							delete window.__echoLegacyRetryNoteBefore;
						});
					}
				}
			} finally {
				if (fixture) await fixture.evaluate((element) => element.remove());
			}
		};

		const taskViewports = [
			VIEWPORTS[0],
			{ ...VIEWPORTS[0], name: "panel-554", panelWidth: 554 },
			VIEWPORTS[2]
		];
		for (const viewport of taskViewports) {
			await captureTaskCenterGoogle503("zh", viewport);
			await captureTaskCenterGoogle503("en", viewport);
			await captureLegacy064TaskCenter503(viewport, viewport.name === VIEWPORTS[0].name);
		}

		// 第 5 类（0.6.6 验收修复）：隔离 Obsidian 整窗同屏同尺寸（1280x900）不裁剪验证中英文细分失败原因、历史 invalid_response 与成功态受控质量提示。
		const feedbackShotDir = process.env.ECHO_NOTES_GOOGLE_FEEDBACK_SCREENSHOT_DIR
			? path.resolve(process.env.ECHO_NOTES_GOOGLE_FEEDBACK_SCREENSHOT_DIR)
			: OUTPUT_DIR;
		await mkdir(feedbackShotDir, { recursive: true });

		const captureGoogleFeedbackWindow = async (scenario, langTag) => {
			const viewport = VIEWPORTS[0];
			await setViewportMode(page, viewport, "light");
			await page.evaluate(({ id, lang, mode }) => {
				const plugin = window.app.plugins.plugins[id];
				plugin.settings.copyLanguage = lang;
				plugin.settings.offlineTranscription = {
					provider: "google-transcribe",
					baseUrl: "https://generativelanguage.googleapis.com",
					model: "gemini-transcribe-1",
					language: "auto"
				};
				const now = Date.now();
				const baseRecovery = {
					kind: "transcription",
					audioPath: "google-transcribe-preview-test.wav",
					sourcePath: "google-transcribe-preview-test.md",
					audioLinkPath: "google-transcribe-preview-test.wav"
				};
				let task;
				if (mode === "truncated") {
					const sessionId = `diag-google-truncated-${lang}`;
					task = {
						id: "transcription:google-transcribe-preview-test.wav:",
						kind: "transcription",
						title: "google-transcribe-preview-test.wav",
						status: "failed",
						stage: "转写失败",
						provider: "google-transcribe",
						model: "gemini-transcribe-1",
						targetPath: "google-transcribe-preview-test.wav",
						sourcePath: "google-transcribe-preview-test.md",
						bytes: 9_600_044,
						currentSegment: 2,
						totalSegments: 4,
						completedSegments: 1,
						totalSeconds: 1213.637,
						diagnosticSessionId: sessionId,
						recovery: baseRecovery,
						googleFailure: {
							failureKind: "response_truncated",
							httpStatus: 200,
							finishReason: "MAX_TOKENS",
							model: "gemini-transcribe-1",
							audioDurationSeconds: 1213.637,
							segmentDurationSeconds: 308.3,
							segmentStartSeconds: 292.9,
							segmentEndSeconds: 601.2,
							segmentRangeText: "04:53-10:01",
							segmentIndex: 2,
							totalSegments: 4,
							completedSegments: 1,
							retryAttempts: 0,
							maxRetryAttempts: 2,
							retryConsentGranted: false,
							diagnosticSessionId: sessionId
						},
						error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果被截断（HTTP 200），已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
						createdAt: now - 40_000,
						updatedAt: now - 1_000,
						completedAt: now - 1_000
					};
				} else if (mode === "legacy-invalid") {
					const sessionId = `diag-google-legacy-invalid-${lang}`;
					const traceId = `trace-legacy-066-seg2-${lang}`;
					plugin.diagnostics.restore({
						schemaVersion: 1,
						enabled: true,
						sessions: [
							{
								id: sessionId,
								chainId: `chain-legacy-066-${lang}`,
								kind: "transcription",
								status: "failed",
								startedAt: now - 40_000,
								updatedAt: now - 1_000,
								completedAt: now - 1_000,
								events: [
									{
										id: `evt-066-cfg-${lang}`,
										timestamp: now - 39_000,
										category: "configuration",
										name: "google-transcribe-configuration",
										data: {
											provider: "google-transcribe",
											model: "gemini-transcribe-1",
											language: "auto",
											durationSeconds: 1213.637
										}
									},
									{
										id: `evt-066-seg1-${lang}`,
										timestamp: now - 38_000,
										category: "progress",
										name: "google-transcribe-segment-started",
										data: {
											model: "gemini-transcribe-1",
											segmentIndex: 1,
											totalSegments: 4,
											startSeconds: 0,
											endSeconds: 292.9
										}
									},
									{
										id: `evt-066-fin1-${lang}`,
										timestamp: now - 17_600,
										category: "request",
										name: "google-transcribe-request-finished",
										data: {
											model: "gemini-transcribe-1",
											status: 200,
											traceId: `trace-legacy-066-seg1-${lang}`,
											durationMs: 20407
										}
									},
									{
										id: `evt-066-done1-${lang}`,
										timestamp: now - 17_500,
										category: "progress",
										name: "segment-completed",
										data: { segmentIndex: 1 }
									},
									{
										id: `evt-066-seg2-${lang}`,
										timestamp: now - 16_500,
										category: "progress",
										name: "google-transcribe-segment-started",
										data: {
											model: "gemini-transcribe-1",
											segmentIndex: 2,
											totalSegments: 4,
											startSeconds: 292.9,
											endSeconds: 601.2
										}
									},
									{
										id: `evt-066-fin2-${lang}`,
										timestamp: now - 1_500,
										category: "request",
										name: "google-transcribe-request-finished",
										data: {
											model: "gemini-transcribe-1",
											status: 200,
											traceId,
											durationMs: 15006
										}
									}
								]
							}
						]
					});
					task = {
						id: "transcription:google-transcribe-preview-test.wav:",
						kind: "transcription",
						title: "google-transcribe-preview-test.wav",
						status: "failed",
						stage: "转写失败",
						provider: "google-transcribe",
						model: "gemini-transcribe-1",
						targetPath: "google-transcribe-preview-test.wav",
						sourcePath: "google-transcribe-preview-test.md",
						bytes: 9_600_044,
						currentSegment: 2,
						totalSegments: 4,
						completedSegments: 1,
						totalSeconds: 1213.637,
						traceId,
						diagnosticSessionId: sessionId,
						recovery: baseRecovery,
						googleFailure: {
							failureKind: "invalid_response",
							model: "gemini-transcribe-1",
							audioDurationSeconds: 1213.637,
							segmentDurationSeconds: 308.3,
							segmentStartSeconds: 292.9,
							segmentEndSeconds: 601.2,
							segmentRangeText: "04:53-10:01",
							segmentIndex: 2,
							totalSegments: 4,
							completedSegments: 1,
							retryAttempts: 0,
							maxRetryAttempts: 2,
							retryConsentGranted: false,
							diagnosticSessionId: sessionId
						},
						error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
						createdAt: now - 40_000,
						updatedAt: now - 1_000,
						completedAt: now - 1_000
					};
				} else {
					task = {
						id: "transcription:google-transcribe-preview-test.wav:",
						kind: "transcription",
						title: "google-transcribe-preview-test.wav",
						status: "success",
						stage: "转写完成",
						provider: "google-transcribe",
						model: "gemini-transcribe-1",
						targetPath: "google-transcribe-preview-test.wav",
						sourcePath: "google-transcribe-preview-test.md",
						outputPath: "google-transcribe-preview-test/google-transcribe-preview-test.transcript.md",
						bytes: 9_600_044,
						currentSegment: 4,
						totalSegments: 4,
						completedSegments: 4,
						totalSeconds: 1213.637,
						googleQuality: {
							warnings: ["word_timestamps_degraded", "speaker_labels_missing"],
							affectedSegments: 1,
							totalSegments: 4,
							degradedTimestampCount: 3,
							unidentifiedSpeakerParts: 1
						},
						createdAt: now - 60_000,
						updatedAt: now - 1_000,
						completedAt: now - 1_000
					};
				}
				plugin.settings.taskCenterState = {
					schemaVersion: 2,
					tasks: [task]
				};
				plugin.restoreTaskCenter();
			}, { id: PLUGIN_ID, lang: langTag, mode: scenario });

			const tasksTab = taskCenter.getByRole("tab", { name: "任务列表", exact: true });
			if ((await tasksTab.getAttribute("aria-selected")) !== "true") {
				await tasksTab.click();
			}
			const card = taskCenter.locator(".echo-notes-task-card").first();
			await card.waitFor({ state: "visible" });
			await card.evaluate((cardEl) => {
				for (const detailsEl of cardEl.querySelectorAll(".echo-notes-task-error-details, .echo-notes-task-quality-details")) {
					detailsEl.open = true;
				}
			});

			const fixture = await page.addStyleTag({ content: `
				.workspace-split.mod-right-split:not(.is-sidedock-collapsed):has(.echo-notes-task-center) {
					width: 554px !important;
					min-width: 554px !important;
					max-width: 554px !important;
				}
			` });
			try {
				await clearHoverTooltips();
				await waitForNoticesToClear();
				const metrics = await card.evaluate((cardEl) => {
					const stageText = cardEl.querySelector(".echo-notes-task-stage")?.textContent?.trim() ?? "";
					const nextStepText = cardEl.querySelector(".echo-notes-task-next-step")?.textContent?.trim() ?? "";
					const errorBoxCount = cardEl.querySelectorAll(".echo-notes-task-error").length;
					const qualityBoxCount = cardEl.querySelectorAll(".echo-notes-task-quality").length;
					const causeText = cardEl.querySelector(".echo-notes-task-error-cause")?.textContent?.trim() ?? "";
					const guidanceText = cardEl.querySelector(".echo-notes-task-error-next")?.textContent?.trim() ?? "";
					const errorDetailsText = cardEl.querySelector(".echo-notes-task-error-details pre")?.textContent?.trim() ?? "";
					const qualityTitleText = cardEl.querySelector(".echo-notes-task-quality-title")?.textContent?.trim() ?? "";
					const qualitySummaryText = cardEl.querySelector(".echo-notes-task-quality-summary")?.textContent?.trim() ?? "";
					const qualityDetailsText = cardEl.querySelector(".echo-notes-task-quality-details pre")?.textContent?.trim() ?? "";
					const retryButton = cardEl.querySelector('button[aria-label="重试转写"]');
					const retryRect = retryButton?.getBoundingClientRect();
					const center = document.querySelector(".echo-notes-task-center");
					return {
						cardOverflow: cardEl.scrollWidth - cardEl.clientWidth,
						centerOverflow: center ? center.scrollWidth - center.clientWidth : Number.POSITIVE_INFINITY,
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
						activeToastCount: document.querySelectorAll(".notice").length,
						activeTooltipCount: document.querySelectorAll(".tooltip").length,
						errorBoxCount,
						qualityBoxCount,
						retryButtonVisible: Boolean(retryRect && retryRect.width > 0 && retryRect.height > 0),
						stageText,
						nextStepText,
						causeText,
						guidanceText,
						errorDetailsText,
						qualityTitleText,
						qualitySummaryText,
						qualityDetailsText
					};
				});
				assert(
					metrics.cardOverflow <= 1 &&
					metrics.centerOverflow <= 1 &&
					metrics.documentOverflow <= 1 &&
					metrics.activeToastCount === 0 &&
					metrics.activeTooltipCount === 0,
					`Google 0.6.7 任务状态卡溢出或被遮挡 ${scenario}/${langTag}：${JSON.stringify(metrics)}`
				);
				if (scenario === "truncated") {
					const combined = `${metrics.stageText}\n${metrics.nextStepText}\n${metrics.causeText}\n${metrics.guidanceText}\n${metrics.errorDetailsText}`;
					assert(metrics.errorBoxCount === 1 && metrics.qualityBoxCount === 0 && metrics.retryButtonVisible, `truncated 卡结构异常：${JSON.stringify(metrics)}`);
					assert(combined.includes("HTTP 200") && combined.includes("MAX_TOKENS") && combined.includes("response_truncated") && combined.includes("2/4") && combined.includes("04:53-10:01") && combined.includes("1/4"), `truncated 卡信息不全：${combined}`);
					if (langTag === "zh") {
						assert(metrics.causeText.includes("截断"), `中文 truncated 卡未区分截断：${metrics.causeText}`);
					} else {
						assert(/truncat/i.test(metrics.causeText) && !/[\u4e00-\u9fff]/.test(combined), `英文 truncated 卡文案或中文残留异常：${combined}`);
					}
				} else if (scenario === "legacy-invalid") {
					const combined = `${metrics.stageText}\n${metrics.nextStepText}\n${metrics.causeText}\n${metrics.guidanceText}\n${metrics.errorDetailsText}`;
					const persistedHttpStatus = await page.evaluate((id) => {
						const plugin = window.app.plugins.plugins[id];
						return plugin.settings.taskCenterState?.tasks?.[0]?.googleFailure?.httpStatus;
					}, PLUGIN_ID);
					assert(metrics.errorBoxCount === 1 && metrics.qualityBoxCount === 0 && metrics.retryButtonVisible, `legacy-invalid 卡结构异常：${JSON.stringify(metrics)}`);
					assert(persistedHttpStatus === undefined, `历史 invalid_response 只读补显绝不可写回持久化 httpStatus：${persistedHttpStatus}`);
					assert(!metrics.causeText.includes("invalid_response") && !metrics.guidanceText.includes("invalid_response"), `历史卡片正文不得暴露 invalid_response 技术词：${metrics.causeText} / ${metrics.guidanceText}`);
					assert(metrics.errorDetailsText.includes("invalid_response") && metrics.errorDetailsText.includes("HTTP 200") && metrics.causeText.includes("HTTP 200"), `精确绑定会话的历史 invalid_response 应只读补显确证 HTTP 200 且技术详情保留 invalid_response：${combined}`);
					assert(combined.includes("2/4") && combined.includes("04:53-10:01") && combined.includes("1/4"), `legacy-invalid 卡缺少分段或进度：${combined}`);
					if (langTag === "zh") {
						assert(metrics.causeText.includes("历史记录未保存具体原因"), `中文历史 invalid_response 应简明说明未保存具体原因：${metrics.causeText}`);
					} else {
						assert(/legacy|not recorded/i.test(metrics.causeText) && !/[\u4e00-\u9fff]/.test(combined), `英文历史 invalid_response 文案或中文残留异常：${combined}`);
					}
				} else {
					const combined = `${metrics.stageText}\n${metrics.nextStepText}\n${metrics.qualityTitleText}\n${metrics.qualitySummaryText}\n${metrics.qualityDetailsText}`;
					assert(metrics.errorBoxCount === 0, `Google 成功带质量提示绝不可渲染红色错误框：${JSON.stringify(metrics)}`);
					assert(metrics.qualityBoxCount === 1, `Google 成功带质量提示必须渲染受控质量提示区：${JSON.stringify(metrics)}`);
					assert(metrics.qualityDetailsText.includes("word_timestamps_degraded") && metrics.qualityDetailsText.includes("speaker_labels_missing"), `质量技术详情缺少受控枚举：${metrics.qualityDetailsText}`);
					if (langTag === "zh") {
						assert(metrics.stageText === "转写完成" && metrics.qualityTitleText.includes("正文") && metrics.qualitySummaryText.includes("时间戳"), `中文成功质量提示不全：${combined}`);
					} else {
						assert(metrics.stageText === "Transcription complete" && /transcript/i.test(metrics.qualityTitleText) && /timestamp/i.test(metrics.qualitySummaryText) && !/[\u4e00-\u9fff]/.test(combined), `英文成功质量提示文案或中文残留异常：${combined}`);
					}
				}

				const fileName = `google-transcribe-task-${scenario}-${langTag}-${viewport.name}-light.png`;
				const absPath = path.join(feedbackShotDir, fileName);
				await page.screenshot({ path: absPath, fullPage: false });
				screenshots.push({ kind: `task-${scenario}-${langTag}`, viewport: viewport.name, theme: "light", fileName, absPath });
				layouts.push({ lang: langTag, modelTag: `task-${scenario}`, viewport: viewport.name, theme: "light", fileName, metrics });
			} finally {
				await fixture.evaluate((element) => element.remove());
			}
		};

		for (const scenario of ["truncated", "legacy-invalid", "quality-success"]) {
			await captureGoogleFeedbackWindow(scenario, "zh");
			await captureGoogleFeedbackWindow(scenario, "en");
		}

		console.log("Google AI Studio 可查截图（绝对路径）：");
		for (const item of screenshots) {
			console.log(`  - [${item.kind} / ${item.viewport} / ${item.theme}] ${item.absPath}`);
		}
		return {
			providerDropdownOption: true,
			dualModelDropdownAndConciseCopyBilingual: true,
			dualModelPersistenceAndSwitchIsolation: true,
			regionalNoticeNonDuplicatedBilingual: true,
			regionalAndPrivacyNoticeBilingual: true,
			fixedReadOnlyEndpoint: true,
			languagePersistenceAndIsolation: true,
			nonPrefixedKeyAndClearIsolation: true,
			localDiagnosticsZeroNetwork: true,
			automationAndConfirmationRestoredOnSwitch: true,
			uploadPreviewVerifiedAndCancelledCleanly: true,
			uploadPreview503RetryCheckboxDefaultOffAndTransient: true,
			uploadPreviewNoToastOverlap: true,
			uploadPreviewBilingualAndBottomActionsVerified: true,
			taskCenter503CardBilingualAndZeroCompletedGuarded: true,
			taskCenterLegacy064CardFirstScreen503Verified: true,
			taskCenterLegacy064RealRetryClickCancelVerified: true,
			taskCenterGoogleFeedbackBilingualAndQualityNoRedErrorVerified: true,
			layouts,
			screenshots
		};
	} finally {
		await page.evaluate(async ({ id, secretIds, snapshot, tempPaths }) => {
			delete window.__echoGooglePreview;
			delete window.__echoGooglePreviewResult;
			for (const p of tempPaths) {
				const file = window.app.vault.getAbstractFileByPath(p);
				if (file) await window.app.vault.delete(file).catch(() => undefined);
			}
			for (const [index, secretId] of secretIds.entries()) {
				window.app.secretStorage.setSecret(secretId, snapshot.secrets[index] ?? "");
			}
			const plugin = window.app.plugins.plugins[id];
			await Promise.resolve(plugin.resetGoogleUploadReminder?.()).catch(() => undefined);
			plugin.diagnostics.restore(JSON.parse(snapshot.diagnostics));
			plugin.taskCenter.restoreTasks(JSON.parse(snapshot.tasks));
			plugin.settings = JSON.parse(snapshot.settings);
			await plugin.saveSettings();
			Object.assign(plugin.settingTab, snapshot.navigation);
			window.app.setting.close();
			window.app.setting.open();
			await window.app.setting.openTabById(id);
		}, { id: PLUGIN_ID, secretIds, snapshot, tempPaths });
		await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
		await setViewportMode(page, VIEWPORTS[0], "light");
	}
}

async function reopenSettings(page) {
	await page.evaluate(async (pluginId) => {
		window.app.setting.close();
		window.app.setting.open();
		await window.app.setting.openTabById(pluginId);
	}, PLUGIN_ID);
	await page.locator(".echo-notes-settings-intro").waitFor({ state: "visible" });
	assert((await page.locator(".echo-notes-settings-intro").count()) === 1, "重新打开设置后引导区不应重复");
	assert(
		(await page.locator('[data-settings-stage="analysis"]').getAttribute("aria-selected")) === "true",
		"同一设置页实例重新打开后应保留当前阶段"
	);
	assert(
		(await getActivePanel(page).getByRole("tab", { name: "模板管理", exact: true }).getAttribute("aria-selected")) === "true",
		"同一设置页实例重新打开后应保留当前 AI 分类"
	);
}

async function verifyMemoryInitialization(page) {
	await page.evaluate(async (commandId) => {
		await window.app.commands.executeCommandById(commandId);
	}, `${PLUGIN_ID}:initialize-echo-memory`);
	const modal = page.locator(".echo-notes-memory-initialization-modal");
	await modal.waitFor({ state: "visible" });
	await modal.locator(".setting-item").filter({ hasText: "称呼" }).locator("input").fill("测试用户");
	await modal.locator(".setting-item").filter({ hasText: "当前角色" }).locator("input").fill("产品经理");
	await modal.locator(".setting-item").filter({ hasText: "近期目标" }).locator("textarea").fill("验证 Echo Memory MVP");
	await modal.getByRole("button", { name: "初始化", exact: true }).click();
	await modal.waitFor({ state: "detached" });

	const result = await page.evaluate(async () => {
		const expectedPaths = [
			"Echo Memory/00 首页.md",
			"Echo Memory/04 User/SOUL.md",
			"Echo Memory/04 User/01 使命与目标.md",
			"Echo Memory/04 User/08 隐私与授权边界.md",
			"Echo Memory/07 转写增强/术语与上下文.md",
			"Echo Memory/07 转写增强/术语候选.md",
			"Echo Memory/99 系统/echo-memory.json"
		];
		const missingPaths = expectedPaths.filter((path) => !window.app.vault.getAbstractFileByPath(path));
		const manifestFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory.json");
		const manifest = manifestFile ? JSON.parse(await window.app.vault.read(manifestFile)) : null;
		return {
			missingPaths,
			manifest,
			peopleFolderExists: Boolean(window.app.vault.getAbstractFileByPath("Echo Memory/03 实体/人物")),
			organizationFolderExists: Boolean(window.app.vault.getAbstractFileByPath("Echo Memory/03 实体/组织")),
			projectFolderExists: Boolean(window.app.vault.getAbstractFileByPath("Echo Memory/03 实体/项目"))
		};
	});
	assert(result.missingPaths.length === 0, `Echo Memory 初始化缺少路径：${result.missingPaths.join(" | ")}`);
	assert(result.peopleFolderExists && result.organizationFolderExists && result.projectFolderExists, "实体目录初始化不完整");
	assert(result.manifest?.schemaVersion === 1, "Echo Memory 清单 Schema 版本不正确");
	assert(result.manifest?.user?.displayName === "测试用户", "Echo Memory 初始化用户未写入清单");
	assert(result.manifest?.paths?.candidatesDir === "Echo Memory/02 记忆候选", "Echo Memory 清单路径映射不正确");
}

async function verifyMemoryCheckpointResume(page, mock) {
	const result = await page.evaluate(async ({ pluginId, baseUrl }) => {
		window.app.setting.close();
		const plugin = window.app.plugins.plugins[pluginId];
		if (!plugin?.memoryService) {
			throw new Error("Echo Notes MemoryService 未初始化");
		}
		plugin.settings.memoryMode = "candidates-only";
		plugin.settings.memoryProvider = "ollama";
		plugin.settings.memoryBaseUrl = baseUrl;
		plugin.settings.memoryModel = "mock-memory";
		plugin.settings.memoryLongTextEnabled = true;
		plugin.settings.memoryChunkCharacters = 4_000;
		await plugin.saveSettings();

		const transcriptPath = "Echo Notes UI Memory Resume.transcript.md";
		const transcriptBody = Array.from(
			{ length: 120 },
			(_, index) =>
				`验证记录 ${String(index + 1).padStart(3, "0")}：Echo Notes 检查点必须保留已验证证据并从失败分块续跑。`
		).join("\n");
		const transcriptContent = `# 转写稿\n\n${transcriptBody}\n`;
		const existingTranscript = window.app.vault.getAbstractFileByPath(transcriptPath);
		const transcriptFile = existingTranscript ?? await window.app.vault.create(transcriptPath, transcriptContent);
		if (existingTranscript) {
			await window.app.vault.modify(existingTranscript, transcriptContent);
		}

		let firstError = "";
		try {
			await plugin.memoryService.extractFromTranscript(plugin.settings, transcriptFile, {
				apiKey: "",
				analysisTemplateIds: []
			});
		} catch (error) {
			firstError = error instanceof Error ? error.message : String(error);
		}
		if (!firstError) {
			throw new Error("Memory mock 首轮提取未按预期失败");
		}

		const checkpointPath = "Echo Memory/99 系统/echo-memory-checkpoints.json";
		const checkpointFile = window.app.vault.getAbstractFileByPath(checkpointPath);
		if (!checkpointFile) {
			throw new Error("首轮失败后未写入 Memory 检查点文件");
		}
		const checkpointContent = await window.app.vault.read(checkpointFile);
		const checkpointStore = JSON.parse(checkpointContent);
		const checkpoint = checkpointStore.checkpoints?.[transcriptPath];
		const candidatesAfterFailure = window.app.vault.getMarkdownFiles()
			.filter((file) =>
				file.path.startsWith("Echo Memory/02 记忆候选/") &&
				!file.path.toLocaleLowerCase().endsWith(".review.md")
			)
			.map((file) => file.path);

		const extraction = await plugin.memoryService.extractFromTranscript(plugin.settings, transcriptFile, {
			apiKey: "",
			analysisTemplateIds: []
		});
		const candidateFile = window.app.vault.getAbstractFileByPath(extraction.candidateFilePath);
		const reviewPath = extraction.candidateFilePath.replace(/\.md$/i, ".review.md");
		const reviewFile = window.app.vault.getAbstractFileByPath(reviewPath);
		const meetingFile = window.app.vault.getAbstractFileByPath(extraction.meetingFilePath);
		if (!candidateFile || !reviewFile || !meetingFile) {
			throw new Error("Memory 续跑成功后缺少候选包、审核文件或会议页");
		}
		const candidateContent = await window.app.vault.read(candidateFile);
		const candidateMatch = /<!-- echo-memory-data:start -->\s*```json\s*([\s\S]*?)\s*```\s*<!-- echo-memory-data:end -->/.exec(candidateContent);
		if (!candidateMatch) {
			throw new Error("Memory 候选包缺少结构化数据区块");
		}
		const candidate = JSON.parse(candidateMatch[1]);
		const manifestFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory.json");
		const manifest = JSON.parse(await window.app.vault.read(manifestFile));
		const completedCheckpointContent = await window.app.vault.read(checkpointFile);
		const completedCheckpointStore = JSON.parse(completedCheckpointContent);

		return {
			transcriptPath,
			firstError,
			checkpointPath,
			checkpointContent,
			checkpointCreatedAt: checkpoint?.createdAt ?? null,
			completedChunks: checkpoint?.completedChunks?.length ?? 0,
			checkpointChunkTotal: checkpoint?.completedChunks?.[0]?.total ?? null,
			candidatesAfterFailure,
			extraction,
			reviewPath,
			candidateCreatedAt: candidate.createdAt,
			candidateAssertionCount: candidate.assertions?.length ?? 0,
			candidateRejectedAssertionCount: candidate.rejectedAssertionCount ?? 0,
			manifestRun: manifest.runs?.[candidate.fingerprint] ?? null,
			checkpointFileStillExists: Boolean(window.app.vault.getAbstractFileByPath(checkpointPath)),
			checkpointRemoved: !completedCheckpointStore.checkpoints?.[transcriptPath]
		};
	}, { pluginId: PLUGIN_ID, baseUrl: mock.baseUrl });

	assert(result.firstError.includes("HTTP 500"), `Memory 首轮失败原因不正确：${result.firstError}`);
	assert(result.completedChunks === 1, `首轮失败后应保留 1 个分块，实际为 ${result.completedChunks}`);
	assert(result.checkpointChunkTotal === 2, `Memory 集成输入应拆为 2 块，实际为 ${result.checkpointChunkTotal ?? "未知"}`);
	assert(result.checkpointCreatedAt, "Memory 检查点缺少初次 createdAt");
	assert(result.candidatesAfterFailure.length === 0, "首轮失败时不应提前生成候选包");
	assert(
		!["apiKey", "Authorization", "rawResponse", "choices"].some((term) => result.checkpointContent.includes(term)),
		"Memory 检查点不应保存 API Key、认证头或 Provider 原始响应"
	);
	assert(
		JSON.stringify(mock.calls.map((call) => call.chunkIndex)) === JSON.stringify([1, 2, 2]),
		`Memory 续跑调用序列应为 1,2,2，实际为 ${mock.calls.map((call) => call.chunkIndex).join(",")}`
	);
	assert(mock.calls.every((call) => call.totalChunks === 2), "Memory mock 收到的总分块数不一致");
	assert(result.candidateCreatedAt === result.checkpointCreatedAt, "Memory 续跑后的候选 createdAt 未保持首次运行时间");
	assert(result.candidateAssertionCount === 2, `Memory 续跑候选应包含 2 条断言，实际为 ${result.candidateAssertionCount}`);
	assert(result.candidateRejectedAssertionCount === 1, "Memory 候选未记录被证据校验拒绝的断言数量");
	assert(result.extraction.rejectedAssertionCount === 1, "Memory 提取结果未返回证据校验拒绝数量");
	assert(result.manifestRun?.candidatePath === result.extraction.candidateFilePath, "Memory 清单未记录续跑生成的候选包");
	assert(result.manifestRun?.meetingPath === result.extraction.meetingFilePath, "Memory 清单未记录续跑生成的会议页");
	assert(result.reviewPath.endsWith(".review.md"), "Memory 续跑未生成审核 sidecar 路径");
	assert(result.checkpointFileStillExists, "Memory 成功清理不应删除共享检查点存储文件");
	assert(result.checkpointRemoved, "Memory 续跑成功后未清理当前转写稿检查点");
}

async function verifyTranscriptionEnhancementMarkdown(page) {
	const migration = await page.evaluate(async (pluginId) => {
		window.app.setting.close();
		const plugin = window.app.plugins.plugins[pluginId];
		const manualPath = "Echo Memory/07 转写增强/术语与上下文.md";
		const candidatePath = "Echo Memory/07 转写增强/术语候选.md";
		const backupPath = "Echo Memory/99 系统/transcription-enhancement-v1-backup.json";
		const at = "2026-08-13T08:00:00.000Z";
		const store = {
			schemaVersion: 1,
			updatedAt: at,
			terms: {
				manualApproved: { id: "manualApproved", text: "Echo Notes", weight: 3, scope: { type: "global" }, source: "manual", status: "approved", approvedAt: at, updatedAt: at, history: [] },
				projectManual: { id: "projectManual", text: "项目专词", weight: 5, scope: { type: "project", value: "Echo Notes" }, source: "manual", status: "approved", approvedAt: at, updatedAt: at, history: [] },
				manualDisabled: { id: "manualDisabled", text: "不应生效", weight: 50, scope: { type: "global" }, source: "manual", status: "disabled", updatedAt: at, history: [{ at, status: "disabled", note: "保留备份" }] },
				candidateA: { id: "candidateA", text: "EchoNote", weight: 3, scope: { type: "global" }, source: "memory", status: "pending", evidence: "依据 A", backlink: "Echo Memory/02 记忆候选/source-a.review.md", updatedAt: at, history: [{ at, status: "pending", note: "AI 生成" }] },
				candidateB: { id: "candidateB", text: "Dash Scope", weight: 4, scope: { type: "project", value: "Echo Notes" }, source: "memory", status: "pending", evidence: "依据 B", backlink: "Echo Memory/02 记忆候选/source-b.review.md", updatedAt: at, history: [{ at, status: "pending", note: "AI 生成" }] },
				candidateApproved: { id: "candidateApproved", text: "OpenAI", effectiveText: "OpenAI", weight: 3, scope: { type: "global" }, source: "memory", status: "approved", evidence: "依据 C", backlink: "Echo Memory/02 记忆候选/source-c.review.md", approvedAt: at, updatedAt: at, history: [{ at, status: "approved", note: "旧审核" }] }
			},
			prompts: {
				globalPrompt: { id: "globalPrompt", text: "保留产品名称。", scope: { type: "global" }, status: "approved", updatedAt: at, history: [] },
				projectPrompt: { id: "projectPrompt", text: "当前是 Echo Notes 项目。", scope: { type: "project", value: "Echo Notes" }, status: "approved", updatedAt: at, history: [] }
			}
		};
		const legacy = [
			"---", "echo_memory_type: transcription-enhancement", "---", "", "# 术语与上下文", "",
			"## 人工补充", "", "这段人工说明必须保留。", "",
			"<!-- echo-memory-transcription-enhancement:managed:start -->", "## 术语", "",
			"<!-- echo-memory-transcription-enhancement-data:start -->", "```json", JSON.stringify(store, null, 2), "```",
			"<!-- echo-memory-transcription-enhancement-data:end -->", "<!-- echo-memory-transcription-enhancement:managed:end -->", ""
		].join("\n");
		const manualFile = window.app.vault.getAbstractFileByPath(manualPath);
		await window.app.vault.modify(manualFile, legacy);
		const first = await plugin.memoryService.getTranscriptionEnhancementDocuments(plugin.settings);
		const firstManual = await window.app.vault.read(first.manualFile);
		const firstCandidates = await window.app.vault.read(first.candidateFile);
		const backupFile = window.app.vault.getAbstractFileByPath(backupPath);
		const backup = backupFile ? await window.app.vault.read(backupFile) : "";
		const second = await plugin.memoryService.getTranscriptionEnhancementDocuments(plugin.settings);
		return {
			manualPath,
			candidatePath,
			backupPath,
			firstManual,
			firstCandidates,
			backup,
			secondManual: await window.app.vault.read(second.manualFile),
			secondCandidates: await window.app.vault.read(second.candidateFile),
			stats: first.stats
		};
	}, PLUGIN_ID);

	assert(migration.firstManual.includes("## 全局") && migration.firstManual.includes("## 项目：Echo Notes"), "旧人工术语未迁移为作用域 Markdown");
	assert(migration.firstManual.includes("这段人工说明必须保留"), "迁移未保留人工正文");
	assert(!migration.firstManual.includes("不应生效"), "未启用的旧人工术语不应迁移为生效配置");
	assert(migration.firstCandidates.includes("candidateA") && migration.firstCandidates.includes("依据 A"), "AI 候选状态与依据未迁移");
	assert(migration.backup.includes("不应生效") && migration.backup.includes("manualDisabled"), "系统迁移备份未保留未启用记录");
	assert(migration.firstManual === migration.secondManual && migration.firstCandidates === migration.secondCandidates, "重复迁移不是零变化");
	assert(migration.stats.manualTermCount === 2 && migration.stats.manualPromptCount === 2 && migration.stats.pendingCandidateCount === 2, "迁移后统计不正确");

	const openedPaths = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		await plugin.openTranscriptionEnhancementManualFile();
		const manual = window.app.workspace.getActiveFile()?.path;
		await plugin.openTranscriptionEnhancementCandidateFile();
		return { manual, candidate: window.app.workspace.getActiveFile()?.path };
	}, PLUGIN_ID);
	assert(openedPaths.manual === migration.manualPath && openedPaths.candidate === migration.candidatePath, "双文件入口未打开约定路径");

	await page.evaluate((pluginId) => {
		document.querySelectorAll(".notice").forEach((notice) => notice.remove());
		window.app.plugins.plugins[pluginId].openTranscriptionEnhancementManager();
	}, PLUGIN_ID);
	const modal = page.locator(".echo-notes-transcription-candidate-review-modal");
	await modal.waitFor({ state: "visible" });
	assert((await modal.locator('.echo-notes-candidate-review-card').count()) === 2, "候选审核应默认只显示待审核项");
	assert((await modal.locator('[role="tablist"]').count()) === 1, "候选审核缺少可访问状态分类");

	const layouts = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			const metrics = await modal.evaluate((element, requireTouchTargets) => {
				const cards = [...element.querySelectorAll('.echo-notes-candidate-review-card')];
				const buttons = [...element.querySelectorAll('button')];
				return {
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					contentOverflow: element.scrollWidth - element.clientWidth,
					modalFits: element.getBoundingClientRect().width <= window.innerWidth + 1,
					cardsFit: cards.every((card) => card.scrollWidth <= card.clientWidth + 1),
					touchTargetsMeetMinimum: !requireTouchTargets || buttons.every((button) => button.getBoundingClientRect().height >= 44)
				};
			}, viewport.mobileShell);
			const context = `transcription-candidates/${viewport.name}/${theme}`;
			assert(metrics.documentOverflow <= 1 && metrics.contentOverflow <= 1, `${context} 出现水平溢出`);
			assert(metrics.modalFits && metrics.cardsFit, `${context} 候选弹窗或卡片超出 viewport`);
			assert(metrics.touchTargetsMeetMinimum, `${context} 移动操作区小于 44px`);
			const fileName = `transcription-candidates-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await modal.screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
			layouts.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}

	await setViewportMode(page, VIEWPORTS[0], "light");
	let card = modal.locator('.echo-notes-candidate-review-card').filter({ hasText: "EchoNote" });
	await card.locator('input[type="text"]').first().fill("Echo Notes AI");
	await card.getByRole("button", { name: "批准候选 EchoNote", exact: true }).click();
	card = modal.locator('.echo-notes-candidate-review-card').filter({ hasText: "Dash Scope" });
	await card.getByRole("button", { name: "拒绝候选 Dash Scope", exact: true }).click();
	assert((await modal.locator('.echo-notes-candidate-review-card').count()) === 0, "候选批准与拒绝后未移出待审核列表");
	await modal.getByRole("button", { name: "保存审核", exact: true }).click();
	await modal.waitFor({ state: "detached" });
	await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].openTranscriptionEnhancementManager(), PLUGIN_ID);
	const reopened = page.locator(".echo-notes-transcription-candidate-review-modal");
	await reopened.waitFor({ state: "visible" });
	await reopened.getByRole("tab", { name: /已批准/ }).click();
	const corrected = reopened.locator('.echo-notes-candidate-review-card').filter({ hasText: "EchoNote" });
	assert(await corrected.locator('input[type="text"]').first().inputValue() === "Echo Notes AI", "审核修正后的生效词未保存");
	await reopened.getByRole("tab", { name: /已拒绝/ }).click();
	assert((await reopened.getByText("Dash Scope", { exact: true }).count()) >= 1, "拒绝状态未持久化");
	if (await reopened.locator(".modal-close-button").count() === 0) {
		await page.keyboard.press("Escape");
	} else {
		await reopened.locator(".modal-close-button").click();
	}
	await reopened.waitFor({ state: "detached" });

	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.offlineTranscription.provider = "aliyun-bailian";
		plugin.settings.offlineTranscription.model = "qwen-audio-3.0-asr-flash-filetrans";
		plugin.settings.offlineTranscription.aliyunFiletrans = {
			...(plugin.settings.offlineTranscription.aliyunFiletrans ?? {}),
			diarizationEnabled: true,
			hotwordEnhancementEnabled: true,
			contextEnhancementEnabled: true,
			memoryEnhancementEnabled: true
		};
		await plugin.saveSettings();
		const path = "Echo Notes 术语作用域预览.md";
		const content = "---\necho_notes_memory_projects:\n  - Echo Notes\n---\n\n# 作用域预览\n";
		const existing = window.app.vault.getAbstractFileByPath(path);
		const file = existing ?? await window.app.vault.create(path, content);
		if (existing) await window.app.vault.modify(existing, content);
		await window.app.workspace.getLeaf(false).openFile(file);
		await new Promise((resolve) => window.setTimeout(resolve, 100));
		await plugin.openTranscriptionEnhancementPreview();
	}, PLUGIN_ID);
	const preview = page.locator(".echo-notes-transcription-enhancement-preview-modal");
	await preview.waitFor({ state: "visible" });
	assert((await preview.getByText("项目：Echo Notes", { exact: true }).count()) === 1, "预览未使用当前笔记的项目作用域");
	assert((await preview.getByText(/项目专词/).count()) >= 1, "预览未展示作用域匹配热词");
	assert((await preview.getByText(/当前是 Echo Notes 项目/).count()) >= 1, "预览未展示作用域匹配 Prompt");
	await preview.getByRole("button", { name: "关闭", exact: true }).click();

	await page.evaluate(async (pluginId) => {
		window.app.setting.open();
		await window.app.setting.openTabById(pluginId);
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settingTab.showDestination("memory-model");
	}, PLUGIN_ID);
	await getActivePanel(page).getByRole("tab", { name: "维护", exact: true }).click();
	const resetSettingItems = getActivePanel(page).locator(".setting-item").filter({ hasText: "教学示例" });
	const hasResetExample = await resetSettingItems.count() > 0;
	if (hasResetExample) {
		await resetSettingItems.first().getByRole("button", { name: "重置并生成示例", exact: true }).click();
	}
	if (!hasResetExample) {
		return [];
	}
	const confirmModal = page.locator(".modal").filter({ hasText: "重置转写增强示例" });
	await confirmModal.waitFor({ state: "visible" });
	assert(
		(await confirmModal.textContent())?.includes("将清空当前人工术语") &&
		(await confirmModal.textContent())?.includes("99 系统"),
		"重置确认未明确告知清空范围与备份位置"
	);
	const destructiveConfirm = confirmModal.getByRole("button", { name: "确认重置", exact: true });
	assert(await destructiveConfirm.evaluate((button) => button.classList.contains("mod-warning")), "重置确认按钮缺少危险操作语义");
	await destructiveConfirm.click();
	await confirmModal.waitFor({ state: "detached" });
	await page.waitForFunction(() => window.app.workspace.getActiveFile()?.path === "Echo Memory/07 转写增强/术语与上下文.md");
	const resetResult = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const documents = await plugin.memoryService.getTranscriptionEnhancementDocuments(plugin.settings);
		const manualContent = await window.app.vault.read(documents.manualFile);
		const candidateContent = await window.app.vault.read(documents.candidateFile);
		const backups = window.app.vault.getFiles()
			.filter((file) => file.path.startsWith("Echo Memory/99 系统/transcription-enhancement-reset-") && file.extension === "json")
			.sort((left, right) => right.stat.mtime - left.stat.mtime);
		const backupContent = backups[0] ? await window.app.vault.read(backups[0]) : "";
		const snapshot = await plugin.memoryService.buildTranscriptionEnhancement(plugin.settings, undefined, {
			enableHotwords: true,
			enableContext: true
		});
		return {
			stats: documents.stats,
			manualContent,
			candidateContent,
			backupPath: backups[0]?.path ?? "",
			backupContent,
			hotwordCount: snapshot.hotwords.length,
			contextText: snapshot.contextText ?? ""
		};
	}, PLUGIN_ID);
	assert(resetResult.stats.manualTermCount === 0 && resetResult.stats.manualPromptCount === 0 && resetResult.stats.pendingCandidateCount === 0, "重置后仍存在生效配置或待审核候选");
	assert(resetResult.hotwordCount === 0 && resetResult.contextText === "", "教学示例被错误纳入实际转写增强");
	assert(resetResult.manualContent.includes("配置示例（不会被读取）") && resetResult.manualContent.includes("> ## 项目：Echo Notes"), "重置未生成人工配置教学示例");
	assert(resetResult.candidateContent.includes("候选示例（不会被读取）"), "重置未生成候选审核教学示例");
	assert(resetResult.backupPath.endsWith(".json") && resetResult.backupContent.includes("Echo Notes AI") && resetResult.backupContent.includes("项目专词"), "重置备份未保留两份原始内容");
	return layouts;
}

async function verifyMemoryReview(page) {
	const candidatePath = "Echo Memory/02 记忆候选/2026-07-31 隔离审核 abc123.md";
	const reviewPath = "Echo Memory/02 记忆候选/2026-07-31 隔离审核 abc123.review.md";
	await page.evaluate(async ({ pluginId, candidatePath: nextCandidatePath }) => {
		window.app.setting.close();
		document.querySelectorAll(".notice").forEach((notice) => notice.remove());
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.memoryMode = "compile-profiles";
		await plugin.saveSettings();
		const manifestFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory.json");
		const legacyManifest = JSON.parse(await window.app.vault.read(manifestFile));
		delete legacyManifest.paths.aggregationsDir;
		delete legacyManifest.paths.projectAggregation;
		delete legacyManifest.paths.peopleAggregation;
		delete legacyManifest.paths.timelineAggregation;
		await window.app.vault.modify(manifestFile, `${JSON.stringify(legacyManifest, null, 2)}\n`);
		const candidate = {
			schemaVersion: 1,
			id: "memory-ui-review",
			fingerprint: "ui-review-fingerprint",
			createdAt: "2026-07-31T00:00:00.000Z",
			provider: "siliconflow",
			model: "Qwen/Qwen3.5-4B",
			traceIds: [],
			source: {
				transcriptPath: "Echo Notes UI Review.transcript.md",
				transcriptTitle: "隔离审核",
				analysisTemplateIds: ["work-minutes"]
			},
			assertions: [
				{
					id: "assertion-ui-user",
					subjectType: "user",
					subjectName: "测试用户",
					category: "mission-goal",
					predicate: "近期目标",
					value: "完成初版",
					confidence: 0.91,
					evidenceQuote: "近期目标是完成初版",
					observedAt: "2026-07-31T00:00:00.000Z",
					sourcePath: "Echo Notes UI Review.transcript.md",
					chunkIndex: 1
				},
				{
					id: "assertion-ui-project",
					subjectType: "project",
					subjectName: "Echo Notes",
					category: "status",
					predicate: "状态",
					value: "等待核验",
					confidence: 0.82,
					evidenceQuote: "Echo Notes 仍在等待核验",
					observedAt: "2026-07-31T00:00:00.000Z",
					sourcePath: "Echo Notes UI Review.transcript.md",
					chunkIndex: 1
				}
			]
		};
		const content = [
			"---",
			"echo_memory_type: candidate",
			"---",
			"",
			"# 记忆候选 · 隔离审核",
			"",
			"<!-- echo-memory-data:start -->",
			"```json",
			JSON.stringify(candidate, null, 2),
			"```",
			"<!-- echo-memory-data:end -->",
			""
		].join("\n");
		const existing = window.app.vault.getAbstractFileByPath(nextCandidatePath);
		const file = existing ?? await window.app.vault.create(nextCandidatePath, content);
		if (existing) {
			await window.app.vault.modify(existing, content);
		}
		await window.app.workspace.getLeaf(false).openFile(file);
		await window.app.commands.executeCommandById(`${pluginId}:review-current-memory-candidate`);
	}, { pluginId: PLUGIN_ID, candidatePath });

	const modal = page.locator(".echo-notes-memory-review-modal");
	await modal.waitFor({ state: "visible" });
	assert((await modal.locator(".echo-notes-memory-review-item").count()) === 2, "候选审核弹窗断言数量不正确");
	assert((await modal.locator(".echo-notes-memory-review-summary").textContent())?.includes("待审核 2"), "旧候选未迁移为待审核");

	const layouts = [];
	for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await modal.evaluate((element) => {
				element.scrollTop = 0;
			});
			const metrics = await page.evaluate((requireTouchTargets) => {
				const content = document.querySelector(".echo-notes-memory-review-modal");
				const shell = content?.closest(".modal");
				const items = [...(content?.querySelectorAll(".echo-notes-memory-review-item") ?? [])];
				const textareas = [...(content?.querySelectorAll("textarea") ?? [])];
				const buttons = [...(content?.querySelectorAll(".echo-notes-memory-review-bulk-actions button, .echo-notes-memory-review-actions button") ?? [])];
				const firstSetting = content?.querySelector(".echo-notes-memory-review-item .setting-item");
				const info = firstSetting?.querySelector(".setting-item-info");
				const control = firstSetting?.querySelector(".setting-item-control");
				return {
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
					shellFits: Boolean(shell) && shell.getBoundingClientRect().width <= window.innerWidth + 1,
					itemsFit: items.every((item) => item.scrollWidth <= item.clientWidth + 1),
					textareasFit: textareas.every((textarea) => textarea.getBoundingClientRect().right <= textarea.closest(".echo-notes-memory-review-item").getBoundingClientRect().right + 1),
					controlsStacked: Boolean(info && control && control.getBoundingClientRect().top >= info.getBoundingClientRect().bottom),
					touchTargetsMeetMinimum: !requireTouchTargets || buttons.every((button) => button.getBoundingClientRect().height >= 44)
				};
			}, viewport.mobileShell);
			const context = `memory-review/${viewport.name}/${theme}`;
			assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
			assert(metrics.contentOverflow <= 1, `${context} 审核内容出现横向溢出`);
			assert(metrics.shellFits, `${context} 审核弹窗超出 viewport`);
			assert(metrics.itemsFit && metrics.textareasFit, `${context} 审核卡片内容溢出`);
			assert(metrics.controlsStacked === viewport.mobileShell, `${context} 审核控件响应式布局不正确`);
			assert(metrics.touchTargetsMeetMinimum, `${context} 移动端审核按钮小于 44px`);
			const fileName = `memory-review-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.locator(".modal").filter({ has: modal }).screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
			layouts.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}

	await setViewportMode(page, VIEWPORTS[0], "light");
	await modal.locator("button").filter({ hasText: "全部批准" }).click();
	const userItem = modal.locator(".echo-notes-memory-review-item").filter({ hasText: "测试用户 · 近期目标" });
	const projectItem = modal.locator(".echo-notes-memory-review-item").filter({ hasText: "Echo Notes · 状态" });
	await userItem.locator(".echo-notes-memory-review-edit summary").click();
	await projectItem.locator(".echo-notes-memory-review-edit summary").click();
	await userItem.locator("textarea").nth(0).fill("完成可信审核闭环");
	await userItem.locator("textarea").nth(1).fill("隔离 UI 已核验");
	await projectItem.locator("select:not([aria-hidden=\"true\"])").first().selectOption("rejected");
	await projectItem.locator("textarea").nth(1).fill("状态仍需外部证据");
	await modal.locator("button").filter({ hasText: "保存审核" }).click();
	await modal.waitFor({ state: "detached" });

	const approvedState = await page.evaluate(async ({ reviewPath: nextReviewPath }) => {
		const reviewFile = window.app.vault.getAbstractFileByPath(nextReviewPath);
		const soulFile = window.app.vault.getAbstractFileByPath("Echo Memory/04 User/SOUL.md");
		const reviewContent = reviewFile ? await window.app.vault.read(reviewFile) : "";
		const soulContent = soulFile ? await window.app.vault.read(soulFile) : "";
		return { reviewContent, soulContent };
	}, { reviewPath });
	assert(approvedState.reviewContent.includes('"status": "approved"'), "批准状态未写入审核 sidecar");
	assert(approvedState.reviewContent.includes('"status": "rejected"'), "拒绝状态未写入审核 sidecar");
	assert(approvedState.soulContent.includes("完成可信审核闭环"), "批准后的修正值未进入 User 画像");
	assert(!approvedState.soulContent.includes("等待核验"), "拒绝断言不应进入画像");

	await page.evaluate(async ({ pluginId, reviewPath: nextReviewPath }) => {
		const reviewFile = window.app.vault.getAbstractFileByPath(nextReviewPath);
		const content = await window.app.vault.read(reviewFile);
		await window.app.vault.modify(
			reviewFile,
			content.replace("## 人工补充\n\n", "## 人工补充\n\n这段人工审核说明必须保留。\n\n")
		);
		await window.app.workspace.getLeaf(false).openFile(reviewFile);
		await window.app.commands.executeCommandById(`${pluginId}:review-current-memory-candidate`);
	}, { pluginId: PLUGIN_ID, reviewPath });
	await modal.waitFor({ state: "visible" });
	const reopenedUserItem = modal.locator(".echo-notes-memory-review-item").filter({ hasText: "测试用户 · 近期目标" });
	await reopenedUserItem.locator(".echo-notes-memory-review-edit summary").click();
	await reopenedUserItem.locator("select:not([aria-hidden=\"true\"])").first().selectOption("pending");
	await reopenedUserItem.locator("textarea").nth(1).fill("等待再次确认");
	await modal.locator("button").filter({ hasText: "保存审核" }).click();
	await modal.waitFor({ state: "detached" });

	const revertedState = await page.evaluate(async ({ reviewPath: nextReviewPath }) => {
		const reviewFile = window.app.vault.getAbstractFileByPath(nextReviewPath);
		const soulFile = window.app.vault.getAbstractFileByPath("Echo Memory/04 User/SOUL.md");
		return {
			reviewContent: await window.app.vault.read(reviewFile),
			soulContent: await window.app.vault.read(soulFile)
		};
	}, { reviewPath });
	assert(revertedState.reviewContent.includes("这段人工审核说明必须保留。"), "保存审核覆盖了人工正文");
	assert(revertedState.reviewContent.includes('"status": "pending"'), "重置待审核状态未写入 sidecar");
	assert(!revertedState.soulContent.includes("完成可信审核闭环"), "重置待审核后未从画像撤销派生内容");
	assert(revertedState.soulContent.includes("暂无已批准的候选记忆"), "撤销后画像空状态不正确");

	await page.evaluate((pluginId) => window.app.plugins.plugins[pluginId].openMemoryInbox(), PLUGIN_ID);
	const inboxCenter = page.locator(".echo-notes-memory-center-modal");
	await inboxCenter.waitFor({ state: "visible" });
	const inbox = inboxCenter.locator(".echo-notes-memory-inbox");
	await inbox.waitFor({ state: "visible" });
	assert(await inbox.locator(".echo-notes-memory-inbox-hero").count() === 1, "审核中心缺少待审核英雄条");
	assert(await inbox.locator(".echo-notes-memory-inbox-tier").count() >= 1, "审核中心缺少优先级徽标");
	assert(await inbox.locator(".echo-notes-memory-inbox-filter").count() === 4, "审核中心缺少优先级、类型、来源和排序筛选");
	const inboxCardCount = await inbox.locator(".echo-notes-memory-inbox-card").count();
	const inboxSelectCount = await inbox.locator(".echo-notes-memory-inbox-card-select").count();
	assert(await inbox.locator(".echo-notes-memory-inbox-card-select input").count() >= 1, `审核中心候选缺少选择控件：卡片 ${inboxCardCount}，选择容器 ${inboxSelectCount}`);
	assert(await inbox.locator(".echo-notes-memory-inbox-evidence-rail").count() === inboxCardCount, "审核中心候选缺少证据轨结构");
	assert(await inbox.locator(".echo-notes-memory-inbox-insight-details").count() === inboxCardCount, "审核中心次要判断依据未渐进披露");
	assert(await inbox.getByText("更多审核动作", { exact: true }).count() === inboxCardCount, "审核中心高级动作未收纳");
	assert(await inbox.getByText("批准已选", { exact: false }).count() === 1, "审核中心缺少选中批量批准入口");
	assert(await inbox.getByText("拒绝已选", { exact: false }).count() === 1, "审核中心缺少选中批量拒绝入口");
	await inbox.locator(".echo-notes-memory-inbox-card-select input").first().check();
	await inbox.getByRole("button", { name: /批准已选/ }).click();
	const inboxConfirm = page.locator(".echo-notes-memory-inbox-confirm-modal");
	await inboxConfirm.waitFor({ state: "visible" });
	assert(await inboxConfirm.getByText(/确认批准已选/).count() === 1, "批量批准缺少二次确认");
	await inboxConfirm.getByRole("button", { name: "取消", exact: true }).click();
	const inboxCardCountBeforeSort = await inbox.locator(".echo-notes-memory-inbox-card").count();
	await inbox.locator(".echo-notes-memory-inbox-filters > summary").click();
	await inbox.locator('select[aria-label="排序"]').selectOption("confidence");
	assert(await inbox.locator('.echo-notes-memory-inbox-card').count() === inboxCardCountBeforeSort, "审核中心排序后候选列表不正确");
	await page.evaluate(() => document.querySelectorAll(".notice").forEach((notice) => notice.remove()));
	for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			const inboxMetrics = await inbox.evaluate((element) => ({
				documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				contentOverflow: element.scrollWidth - element.clientWidth,
				shellFits: element.closest(".modal")?.getBoundingClientRect().width <= window.innerWidth + 1,
				touchTargetsMeetMinimum: [...element.querySelectorAll(".echo-notes-memory-inbox-actions button, .echo-notes-memory-inbox-bulk-button")].every((button) => button.getBoundingClientRect().height >= 44)
			}));
			assert(inboxMetrics.documentOverflow <= 1 && inboxMetrics.contentOverflow <= 1 && inboxMetrics.shellFits, `memory-inbox/${viewport.name}/${theme} 布局出现溢出`);
			if (viewport.mobileShell) assert(inboxMetrics.touchTargetsMeetMinimum, `memory-inbox/${viewport.name}/${theme} 操作目标不足 44px`);
			const fileName = `memory-inbox-current-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await inboxCenter.screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
		}
	}
	await setViewportMode(page, VIEWPORTS[0], "light");
	return layouts;
}

	async function verifyMemoryRelations(page) {
	const setup = await page.evaluate(async (pluginId) => {
		document.querySelectorAll(".notice").forEach((notice) => notice.remove());
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.memoryMode = "compile-profiles";
		await plugin.saveSettings();
		const definitions = [
			{
				candidatePath: "Echo Memory/02 记忆候选/2026-07-30 关系旧候选 old001.md",
				id: "memory-ui-relation-old",
				fingerprint: "ui-relation-old-fingerprint",
				createdAt: "2026-07-30T08:00:00.000Z",
				assertionId: "assertion-ui-relation-old",
				value: "完成候选审核",
				evidenceQuote: "近期目标是完成候选审核",
				transcriptPath: "Echo Notes UI Relation Old.transcript.md"
			},
			{
				candidatePath: "Echo Memory/02 记忆候选/2026-07-31 关系新候选 new001.md",
				id: "memory-ui-relation-new",
				fingerprint: "ui-relation-new-fingerprint",
				createdAt: "2026-07-31T08:00:00.000Z",
				assertionId: "assertion-ui-relation-new",
				value: "完成关系模型",
				evidenceQuote: "近期目标是完成关系模型",
				transcriptPath: "Echo Notes UI Relation New.transcript.md"
			}
		];
		const candidates = [];
		for (const definition of definitions) {
			const transcript = window.app.vault.getAbstractFileByPath(definition.transcriptPath) ??
				await window.app.vault.create(
					definition.transcriptPath,
					`# 转写稿\n\n${definition.evidenceQuote}。\n`
				);
			const candidate = {
				schemaVersion: 1,
				id: definition.id,
				fingerprint: definition.fingerprint,
				createdAt: definition.createdAt,
				provider: "ollama",
				model: "isolated-relation-model",
				traceIds: [],
				source: {
					transcriptPath: transcript.path,
					transcriptTitle: transcript.basename,
					analysisTemplateIds: []
				},
				assertions: [
					{
						id: definition.assertionId,
						subjectType: "user",
						subjectName: "测试用户",
						category: "mission-goal",
						predicate: "近期目标",
						value: definition.value,
						confidence: 0.95,
						evidenceQuote: definition.evidenceQuote,
						observedAt: definition.createdAt,
						sourcePath: transcript.path,
						chunkIndex: 1
					},
					{
						id: `${definition.assertionId}-project`,
						subjectType: "project",
						subjectName: "Echo Notes",
						category: "status",
						predicate: "阶段",
						value: definition.value,
						confidence: 0.93,
						evidenceQuote: definition.evidenceQuote,
						observedAt: definition.createdAt,
						sourcePath: transcript.path,
						chunkIndex: 1
					},
					{
						id: `${definition.assertionId}-person`,
						subjectType: "person",
						subjectName: "测试负责人",
						category: "responsibility",
						predicate: "负责事项",
						value: definition.value,
						confidence: 0.91,
						evidenceQuote: definition.evidenceQuote,
						observedAt: definition.createdAt,
						sourcePath: transcript.path,
						chunkIndex: 1
					}
				]
			};
			const content = [
				"---",
				"echo_memory_type: candidate",
				"---",
				"",
				`# 记忆候选 · ${transcript.basename}`,
				"",
				"<!-- echo-memory-data:start -->",
				"```json",
				JSON.stringify(candidate, null, 2),
				"```",
				"<!-- echo-memory-data:end -->",
				""
			].join("\n");
			const existing = window.app.vault.getAbstractFileByPath(definition.candidatePath);
			const candidateFile = existing ?? await window.app.vault.create(definition.candidatePath, content);
			if (existing) {
				await window.app.vault.modify(existing, content);
			}
			const context = await plugin.memoryService.getReviewContext(plugin.settings, candidateFile);
			await plugin.memoryService.saveMemoryReview(
				plugin.settings,
				definition.candidatePath,
				candidate.assertions.map((assertion) => ({
					assertionId: assertion.id,
					status: "approved",
					effectiveValue: assertion.value,
					note: "隔离关系与聚合验证"
				}))
			);
			candidates.push({
				path: definition.candidatePath,
				content: await window.app.vault.read(candidateFile),
				reviewPath: context.reviewPath,
				reviewContent: await window.app.vault.read(window.app.vault.getAbstractFileByPath(context.reviewPath))
			});
		}
		const aggregationPaths = {
			projects: "Echo Memory/05 聚合/项目.md",
			people: "Echo Memory/05 聚合/人物.md",
			timeline: "Echo Memory/05 聚合/时间线.md"
		};
		const projectAggregationFile = window.app.vault.getAbstractFileByPath(aggregationPaths.projects);
		const projectAggregationContent = await window.app.vault.read(projectAggregationFile);
		await window.app.vault.modify(
			projectAggregationFile,
			projectAggregationContent.replace("## 人工内容\n\n", "## 人工内容\n\n这段跨记录项目判断必须保留。\n\n")
		);
		await window.app.vault.create(
			"Vault 外部聚合噪声.md",
			"# 不应进入 Echo Memory\n\n外部噪声断言：不得扫描。\n"
		);
		const unreviewed = {
			...definitions[0],
			candidatePath: "Echo Memory/02 记忆候选/2026-07-29 关系未审核候选 pending001.md",
			id: "memory-ui-relation-pending",
			fingerprint: "ui-relation-pending-fingerprint",
			assertionId: "assertion-ui-relation-pending",
			value: "尚未审核的旧目标",
			createdAt: "2026-07-29T08:00:00.000Z"
		};
		const unreviewedCandidate = {
			schemaVersion: 1,
			id: unreviewed.id,
			fingerprint: unreviewed.fingerprint,
			createdAt: unreviewed.createdAt,
			provider: "ollama",
			model: "isolated-relation-model",
			traceIds: [],
			source: {
				transcriptPath: definitions[0].transcriptPath,
				transcriptTitle: "Relation pending",
				analysisTemplateIds: []
			},
			assertions: [{
				id: unreviewed.assertionId,
				subjectType: "user",
				subjectName: "测试用户",
				category: "mission-goal",
				predicate: "近期目标",
				value: unreviewed.value,
				confidence: 0.95,
				evidenceQuote: definitions[0].evidenceQuote,
				observedAt: unreviewed.createdAt,
				sourcePath: definitions[0].transcriptPath,
				chunkIndex: 1
			}]
		};
		await window.app.vault.create(unreviewed.candidatePath, [
			"---",
			"echo_memory_type: candidate",
			"---",
			"",
			"<!-- echo-memory-data:start -->",
			"```json",
			JSON.stringify(unreviewedCandidate, null, 2),
			"```",
			"<!-- echo-memory-data:end -->",
			""
		].join("\n"));
		const current = window.app.vault.getAbstractFileByPath(definitions[1].candidatePath);
		await window.app.workspace.getLeaf(false).openFile(current);
		await window.app.commands.executeCommandById(`${pluginId}:manage-current-memory-relations`);
		return {
			candidates,
			unreviewedReviewPath: unreviewed.candidatePath.replace(/\.md$/i, ".review.md"),
			aggregationPaths
		};
	}, PLUGIN_ID);

	const modal = page.locator(".echo-notes-memory-relation-modal");
	await modal.waitFor({ state: "visible" });
	assert((await modal.locator(".echo-notes-memory-relation-editor select:not(.is-measuring)").count()) === 3, "记忆关系编辑器控件不完整");
	assert((await modal.locator(".echo-notes-memory-relation-list .echo-notes-memory-relation-item").count()) === 0, "新候选不应已有关系");
	assert(await page.evaluate((reviewPath) => !window.app.vault.getAbstractFileByPath(reviewPath), setup.unreviewedReviewPath), "打开关系管理意外补建了未审核 sidecar");

	const layouts = [];
	for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await modal.evaluate((element) => {
				element.scrollTop = 0;
			});
			const metrics = await page.evaluate((requireTouchTargets) => {
				const content = document.querySelector(".echo-notes-memory-relation-modal");
				const shell = content?.closest(".modal");
				const controls = [...(content?.querySelectorAll("select, textarea, input") ?? [])];
				const buttons = [...(content?.querySelectorAll(".echo-notes-memory-relation-actions button, .echo-notes-memory-relation-item button") ?? [])];
				const firstSetting = content?.querySelector(".echo-notes-memory-relation-editor .setting-item");
				const info = firstSetting?.querySelector(".setting-item-info");
				const control = firstSetting?.querySelector(".setting-item-control");
				return {
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
					shellFits: Boolean(shell) && shell.getBoundingClientRect().width <= window.innerWidth + 1,
					controlsFit: controls.every((element) => element.getBoundingClientRect().right <= content.getBoundingClientRect().right + 1),
					controlsStacked: Boolean(info && control && control.getBoundingClientRect().top >= info.getBoundingClientRect().bottom),
					touchTargetsMeetMinimum: !requireTouchTargets || buttons.every((button) => button.getBoundingClientRect().height >= 44)
				};
			}, viewport.mobileShell);
			const context = `memory-relation/${viewport.name}/${theme}`;
			assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
			assert(metrics.contentOverflow <= 1, `${context} 关系内容出现横向溢出`);
			assert(metrics.shellFits && metrics.controlsFit, `${context} 关系弹窗或控件超出 viewport`);
			assert(metrics.controlsStacked === viewport.mobileShell, `${context} 关系控件响应式布局不正确`);
			assert(metrics.touchTargetsMeetMinimum, `${context} 移动端关系按钮小于 44px`);
			const fileName = `memory-relation-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.locator(".modal").filter({ has: modal }).screenshot({ path: screenshotPath });
			assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
			layouts.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}

	await setViewportMode(page, VIEWPORTS[0], "light");
	const relationTypeSetting = modal.locator(".setting-item").filter({ hasText: "它们是什么关系" });
	await relationTypeSetting.locator("select:not([aria-hidden=\"true\"])").selectOption("supersedes");
	await modal.locator(".setting-item").filter({ hasText: "关系备注" }).locator("textarea").fill("新目标替代旧目标");
	await modal.locator("button").filter({ hasText: "确认关系" }).click();
	await modal.locator(".echo-notes-memory-relation-item").filter({ hasText: "替代旧记忆 · 生效" }).waitFor({ state: "visible" });

	const activeState = await page.evaluate(async ({ candidates, aggregationPaths }) => {
		const relationFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory-relations.json");
		const soulFile = window.app.vault.getAbstractFileByPath("Echo Memory/04 User/SOUL.md");
		const manifestFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory.json");
		const homeFile = window.app.vault.getAbstractFileByPath("Echo Memory/00 首页.md");
		return {
			relationContent: await window.app.vault.read(relationFile),
			soulContent: await window.app.vault.read(soulFile),
			manifest: JSON.parse(await window.app.vault.read(manifestFile)),
			homeContent: await window.app.vault.read(homeFile),
			projectAggregation: await window.app.vault.read(window.app.vault.getAbstractFileByPath(aggregationPaths.projects)),
			peopleAggregation: await window.app.vault.read(window.app.vault.getAbstractFileByPath(aggregationPaths.people)),
			timelineAggregation: await window.app.vault.read(window.app.vault.getAbstractFileByPath(aggregationPaths.timeline)),
			candidateContents: await Promise.all(candidates.map(async (candidate) =>
				window.app.vault.read(window.app.vault.getAbstractFileByPath(candidate.path)))),
			reviewContents: await Promise.all(candidates.map(async (candidate) =>
				window.app.vault.read(window.app.vault.getAbstractFileByPath(candidate.reviewPath))))
		};
	}, setup);
	const activeStore = JSON.parse(activeState.relationContent);
	const activeRelation = Object.values(activeStore.relations)[0];
	assert(activeRelation.status === "active", "确认后的记忆关系未处于生效状态");
	assert(activeRelation.history.length === 1, "确认关系未写入首个历史事件");
	assert(!activeState.relationContent.includes("evidenceQuote"), "新关系 JSON 仍持久化了原文证据");
	assert(activeState.soulContent.includes("- **近期目标**：完成关系模型"), "替代关系的来源断言未进入画像");
	assert(!activeState.soulContent.includes("- **近期目标**：完成候选审核"), "替代关系的目标断言仍作为事实留在画像");
	assert(activeState.soulContent.includes(activeRelation.id), "画像未记录关系 ID");
	assert(activeState.soulContent.includes("关联：近期目标：完成候选审核"), "画像未保留被替代记忆的审计回链");
	assert(activeState.manifest.paths.aggregationsDir === "Echo Memory/05 聚合", "旧 Manifest 未补齐聚合目录路径");
	assert(activeState.manifest.paths.timelineAggregation === setup.aggregationPaths.timeline, "旧 Manifest 未补齐时间线路径");
	assert(activeState.homeContent.includes(`[[${setup.aggregationPaths.projects}|项目]]`), "Echo Memory 首页缺少项目聚合入口");
	assert(activeState.homeContent.includes(`[[${setup.aggregationPaths.people}|人物]]`), "Echo Memory 首页缺少人物聚合入口");
	assert(activeState.homeContent.includes(`[[${setup.aggregationPaths.timeline}|时间线]]`), "Echo Memory 首页缺少时间线入口");
	assert(activeState.projectAggregation.includes("这段跨记录项目判断必须保留。"), "聚合重建覆盖了项目页人工内容");
	assert(activeState.projectAggregation.includes("- 2026-07-30T08:00:00.000Z · **阶段**：完成候选审核"), "项目聚合缺少旧记录");
	assert(activeState.projectAggregation.includes("- 2026-07-31T08:00:00.000Z · **阶段**：完成关系模型"), "项目聚合缺少新记录");
	assert(activeState.projectAggregation.indexOf("完成候选审核") < activeState.projectAggregation.indexOf("完成关系模型"), "项目聚合时间排序不稳定");
	assert(activeState.projectAggregation.includes("Echo Notes UI Relation Old.transcript.md|transcript"), "项目聚合缺少 transcript 回链");
	assert(activeState.projectAggregation.includes(setup.candidates[0].reviewPath), "项目聚合缺少审核回链");
	assert(activeState.peopleAggregation.includes("**负责事项**：完成候选审核"), "人物聚合缺少旧记录");
	assert(activeState.peopleAggregation.includes("**负责事项**：完成关系模型"), "人物聚合缺少新记录");
	assert(activeState.timelineAggregation.includes("**测试用户 · 近期目标**：完成关系模型"), "时间线缺少当前用户目标");
	assert(!activeState.timelineAggregation.includes("**测试用户 · 近期目标**：完成候选审核"), "时间线未应用替代关系");
	assert(activeState.timelineAggregation.includes(activeRelation.id), "时间线缺少关系 ID");
	assert(!activeState.timelineAggregation.includes("尚未审核的旧目标"), "时间线纳入了未审核候选");
	assert(!activeState.timelineAggregation.includes("外部噪声断言"), "聚合扫描了 Echo Memory 候选目录之外的笔记");
	assert(JSON.stringify(activeState.candidateContents) === JSON.stringify(setup.candidates.map((candidate) => candidate.content)), "确认关系改写了原始候选包");
	assert(JSON.stringify(activeState.reviewContents) === JSON.stringify(setup.candidates.map((candidate) => candidate.reviewContent)), "确认关系改写了审核 sidecar");
	assert(await page.evaluate((reviewPath) => !window.app.vault.getAbstractFileByPath(reviewPath), setup.unreviewedReviewPath), "确认关系意外补建了未审核 sidecar");

	const legacyCleanupState = await page.evaluate(async ({ pluginId, candidatePath }) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const relationFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory-relations.json");
		const legacyStore = JSON.parse(await window.app.vault.read(relationFile));
		const relation = Object.values(legacyStore.relations)[0];
		relation.source.evidenceQuote = "旧关系来源原文证据";
		relation.target.evidenceQuote = "旧关系目标原文证据";
		for (const event of relation.history) {
			event.source.evidenceQuote = "旧历史来源原文证据";
			event.target.evidenceQuote = "旧历史目标原文证据";
		}
		await window.app.vault.modify(relationFile, `${JSON.stringify(legacyStore, null, 2)}\n`);
		const candidateFile = window.app.vault.getAbstractFileByPath(candidatePath);
		const context = await plugin.memoryService.getMemoryRelationContext(plugin.settings, candidateFile);
		const sanitizedContent = await window.app.vault.read(relationFile);
		return {
			sanitizedContent,
			schemaVersion: JSON.parse(sanitizedContent).schemaVersion,
			approvedEvidenceCount: context.approvedEndpoints.filter((endpoint) => endpoint.evidenceQuote).length
		};
	}, { pluginId: PLUGIN_ID, candidatePath: setup.candidates[1].path });
	assert(!legacyCleanupState.sanitizedContent.includes("evidenceQuote"), "读取旧关系文件后未惰性清理原文证据");
	assert(legacyCleanupState.schemaVersion === 1, "旧关系惰性清理意外升级了 schema version");
	assert(legacyCleanupState.approvedEvidenceCount > 0, "关系编辑上下文未继续从当前批准候选包读取原文证据");

	const relationItem = modal.locator(".echo-notes-memory-relation-item").filter({ hasText: activeRelation.id });
	await relationItem.locator('input[type="text"]').fill("旧目标重新生效");
	await relationItem.locator("button").filter({ hasText: "撤销关系" }).click();
	await modal.locator(".echo-notes-memory-relation-item").filter({ hasText: "替代旧记忆 · 已撤销" }).waitFor({ state: "visible" });

	const revokedState = await page.evaluate(async ({ candidates, aggregationPaths }) => {
		const relationFile = window.app.vault.getAbstractFileByPath("Echo Memory/99 系统/echo-memory-relations.json");
		const soulFile = window.app.vault.getAbstractFileByPath("Echo Memory/04 User/SOUL.md");
		return {
			relationContent: await window.app.vault.read(relationFile),
			soulContent: await window.app.vault.read(soulFile),
			projectAggregation: await window.app.vault.read(window.app.vault.getAbstractFileByPath(aggregationPaths.projects)),
			timelineAggregation: await window.app.vault.read(window.app.vault.getAbstractFileByPath(aggregationPaths.timeline)),
			candidateContents: await Promise.all(candidates.map(async (candidate) =>
				window.app.vault.read(window.app.vault.getAbstractFileByPath(candidate.path)))),
			reviewContents: await Promise.all(candidates.map(async (candidate) =>
				window.app.vault.read(window.app.vault.getAbstractFileByPath(candidate.reviewPath))))
		};
	}, setup);
	const revokedRelation = Object.values(JSON.parse(revokedState.relationContent).relations)[0];
	assert(revokedRelation.status === "revoked", "撤销后的记忆关系状态不正确");
	assert(revokedRelation.history.length === 2, "撤销关系未追加历史事件");
	assert(revokedRelation.history[1].note === "旧目标重新生效", "撤销关系备注未写入历史");
	assert(revokedState.soulContent.includes("- **近期目标**：完成关系模型"), "撤销关系后新目标意外消失");
	assert(revokedState.soulContent.includes("- **近期目标**：完成候选审核"), "撤销关系后旧目标未恢复到画像");
	assert(revokedState.timelineAggregation.includes("**测试用户 · 近期目标**：完成候选审核"), "撤销关系后旧目标未恢复到时间线");
	assert(revokedState.projectAggregation.includes("这段跨记录项目判断必须保留。"), "撤销关系时覆盖了聚合人工内容");
	assert(JSON.stringify(revokedState.candidateContents) === JSON.stringify(setup.candidates.map((candidate) => candidate.content)), "撤销关系改写了原始候选包");
	assert(JSON.stringify(revokedState.reviewContents) === JSON.stringify(setup.candidates.map((candidate) => candidate.reviewContent)), "撤销关系改写了审核 sidecar");
	assert(await page.evaluate((reviewPath) => !window.app.vault.getAbstractFileByPath(reviewPath), setup.unreviewedReviewPath), "撤销关系意外补建了未审核 sidecar");
	if (await page.locator(".modal-close-button").count() === 0) {
		await page.keyboard.press("Escape");
	} else {
		await page.locator(".modal-close-button").last().click();
	}
	await modal.waitFor({ state: "detached" });
	await page.evaluate(async (pluginId) => {
		await window.app.commands.executeCommandById(`${pluginId}:open-echo-memory-timeline`);
	}, PLUGIN_ID);
	await page.waitForFunction(
		(expectedPath) => window.app.workspace.getActiveFile()?.path === expectedPath,
		setup.aggregationPaths.timeline
	);
		return layouts;
	}

	async function verifyMemoryContextPackage(page, providerMock) {
		await page.evaluate(async (pluginId) => {
			await window.app.commands.executeCommandById(`${pluginId}:create-personal-agent-context-package`);
		}, PLUGIN_ID);
	const modal = page.locator(".echo-notes-memory-context-modal");
	await modal.waitFor({ state: "visible" });
	await page.evaluate(() => document.querySelectorAll(".notice").forEach((notice) => notice.remove()));
	assert((await modal.locator(".echo-notes-memory-context-editor select:not(.is-measuring)").count()) === 3, "上下文包项目、人物与用途筛选控件不完整");
		assert(
			(await modal.locator(".echo-notes-memory-context-editor input[type='date'], .echo-notes-memory-context-editor input[type='number']").count()) === 3,
			"上下文包日期和预算控件不完整"
		);
		assert(
			(await modal.locator(".echo-notes-memory-context-editor input[type='checkbox']").count()) === 11,
			"上下文包记忆类型、时效与“全部”筛选控件不完整"
		);
		const initialSummary = await modal.locator(".echo-notes-memory-context-summary").textContent();
		assert(initialSummary?.includes("匹配"), "上下文包缺少生成前预览摘要");

		const layouts = [];
		for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
			for (const theme of THEMES) {
				await setViewportMode(page, viewport, theme);
				await modal.evaluate((element) => {
					element.scrollTop = 0;
				});
				const metrics = await page.evaluate((requireTouchTargets) => {
					const content = document.querySelector(".echo-notes-memory-context-modal");
					const shell = content?.closest(".modal");
					const controls = [...(content?.querySelectorAll("select, input") ?? [])];
					const buttons = [...(content?.querySelectorAll(".echo-notes-memory-context-actions button") ?? [])];
					return {
						documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
						contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
						shellFits: Boolean(shell) && shell.getBoundingClientRect().width <= window.innerWidth + 1,
						controlsFit: controls.every((element) => element.getBoundingClientRect().right <= content.getBoundingClientRect().right + 1),
						touchTargetsMeetMinimum: !requireTouchTargets || buttons.every((button) => button.getBoundingClientRect().height >= 44)
					};
				}, viewport.mobileShell);
				const context = `memory-context/${viewport.name}/${theme}`;
				assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
				assert(metrics.contentOverflow <= 1, `${context} 上下文内容出现横向溢出`);
				assert(metrics.shellFits && metrics.controlsFit, `${context} 上下文弹窗或控件超出 viewport`);
				assert(metrics.touchTargetsMeetMinimum, `${context} 移动端上下文按钮小于 44px`);
				const fileName = `memory-context-${viewport.name}-${theme}.png`;
				const screenshotPath = path.join(OUTPUT_DIR, fileName);
				await page.locator(".modal").filter({ has: modal }).screenshot({ path: screenshotPath });
				assert((await stat(screenshotPath)).size > 8_000, `${fileName} 截图可能为空白`);
				layouts.push({ viewport: viewport.name, theme, fileName, metrics });
			}
		}

		await setViewportMode(page, VIEWPORTS[0], "light");
		await modal.locator(".setting-item").filter({ hasText: "项目" }).locator("select:not([aria-hidden=\"true\"])").selectOption({ label: "Echo Notes" });
		await modal.locator(".setting-item").filter({ hasText: "开始日期" }).locator("input").fill("2026-07-30");
		await modal.locator(".setting-item").filter({ hasText: "结束日期" }).locator("input").fill("2026-07-31");
		await modal.locator(".setting-item").filter({ hasText: "字符预算" }).locator("input").fill("4000");
		const filteredSummary = await modal.locator(".echo-notes-memory-context-summary").textContent();
		assert(filteredSummary?.includes("匹配 2"), `项目与日期筛选结果不正确：${filteredSummary}`);
		assert(filteredSummary?.includes("/4000 字符"), `字符预算未应用：${filteredSummary}`);
		const callsBeforeGeneration = providerMock.calls.length;
		await modal.locator("button").filter({ hasText: "生成上下文包" }).click();
		await modal.waitFor({ state: "detached" });
		const generatedPath = await page.evaluate(() => window.app.workspace.getActiveFile()?.path ?? "");
		assert(/^Echo Memory\/06 上下文包\/上下文 \d{4}-\d{2}-\d{2} [a-f0-9]+\.md$/.test(generatedPath), `上下文包路径不正确：${generatedPath}`);
		const firstContent = await page.evaluate(async (targetPath) => {
			const file = window.app.vault.getAbstractFileByPath(targetPath);
			return file ? window.app.vault.read(file) : "";
		}, generatedPath);
		assert(firstContent.length <= 4_000, "上下文包超过字符预算");
		assert(firstContent.includes("Echo Notes UI Relation Old.transcript.md|transcript"), "上下文包缺少 transcript 回链");
		assert(firstContent.includes("候选审核"), "上下文包缺少已批准旧记录");
		assert(firstContent.includes("关系模型"), "上下文包缺少已批准新记录");
		assert(!firstContent.includes("尚未审核的旧目标"), "上下文包纳入了未审核候选");
		assert(!firstContent.includes("外部噪声断言"), "上下文包扫描了候选目录之外的笔记");
		assert(providerMock.calls.length === callsBeforeGeneration, "生成上下文包新增了外部 HTTP 请求");

		await page.evaluate(async (targetPath) => {
			const file = window.app.vault.getAbstractFileByPath(targetPath);
			const content = await window.app.vault.read(file);
			await window.app.vault.modify(file, content.replace("## 人工内容\n\n", "## 人工内容\n\n这段上下文使用说明必须保留。\n\n"));
		}, generatedPath);
		await page.evaluate(async (pluginId) => {
			await window.app.commands.executeCommandById(`${pluginId}:create-personal-agent-context-package`);
		}, PLUGIN_ID);
		await modal.waitFor({ state: "visible" });
		await modal.locator(".setting-item").filter({ hasText: "项目" }).locator("select:not([aria-hidden=\"true\"])").selectOption({ label: "Echo Notes" });
		await modal.locator(".setting-item").filter({ hasText: "开始日期" }).locator("input").fill("2026-07-30");
		await modal.locator(".setting-item").filter({ hasText: "结束日期" }).locator("input").fill("2026-07-31");
		await modal.locator(".setting-item").filter({ hasText: "字符预算" }).locator("input").fill("4000");
		await modal.locator("button").filter({ hasText: "生成上下文包" }).click();
		await modal.waitFor({ state: "detached" });
		const regeneratedContent = await page.evaluate(async (targetPath) => {
			const file = window.app.vault.getAbstractFileByPath(targetPath);
			return file ? window.app.vault.read(file) : "";
		}, generatedPath);
		assert(regeneratedContent.includes("这段上下文使用说明必须保留。"), "重新生成上下文包覆盖了人工正文");
		assert(providerMock.calls.length === callsBeforeGeneration, "重复生成上下文包新增了外部 HTTP 请求");
		return layouts;
	}

async function setViewportMode(page, viewport, theme) {
	await page.setViewportSize({ width: viewport.width, height: viewport.height });
	await page.evaluate(
		({ mobileShellClass, mobileShell, nextTheme }) => {
			document.body.classList.remove("theme-light", "theme-dark", "is-mobile", mobileShellClass);
			document.body.classList.add(`theme-${nextTheme}`);
			if (mobileShell) {
				document.body.classList.add(mobileShellClass);
			}
			const content = document.querySelector(".vertical-tab-content");
			if (content) {
				content.scrollTop = 0;
			}
		},
		{ mobileShellClass: MOBILE_SHELL_CLASS, mobileShell: viewport.mobileShell, nextTheme: theme }
	);
}

async function inspectNamedSettingControls(page, settingNames) {
	return getActivePanel(page).evaluate((panel, expectedNames) => {
		const activeSection = panel.querySelector(".echo-notes-settings-section-panel:not([hidden])");
		const expectedFieldHeight = Number.parseFloat(
			getComputedStyle(activeSection ?? panel).getPropertyValue("--input-height")
		) || 30;
		return expectedNames.map((name) => {
			const settingItem = [...(activeSection?.querySelectorAll(".setting-item") ?? [])].find(
				(item) => item.querySelector(".setting-item-name")?.textContent?.trim() === name
			);
			const control = settingItem?.querySelector(":scope > .setting-item-control");
			const interactive = control?.querySelector(":scope > input, :scope > select, :scope > button, :scope > .checkbox-container");
			const field = control?.querySelector(
				':scope > input[type="text"], :scope > input[type="password"], ' +
				':scope > input[type="number"], :scope > input[type="url"], ' +
				':scope > input[type="search"], :scope > select'
			);
			const feedback = control?.querySelector(":scope > .echo-notes-inline-validation");
			const controlRect = control?.getBoundingClientRect();
			const interactiveRect = interactive?.getBoundingClientRect();
			const fieldRect = field?.getBoundingClientRect();
			const feedbackRect = feedback?.getBoundingClientRect();
			return {
				name,
				found: Boolean(settingItem && control && interactive),
				controlRight: controlRect?.right ?? 0,
				controlWidth: controlRect?.width ?? 0,
				interactiveRight: interactiveRect?.right ?? 0,
				interactiveWidth: interactiveRect?.width ?? 0,
				interactiveHeight: interactiveRect?.height ?? 0,
				interactiveTag: interactive?.tagName ?? "",
				isUniformField: Boolean(field),
				hasUniformFieldClass: field?.classList.contains("echo-notes-settings-field") ?? false,
				fieldWidth: fieldRect?.width ?? 0,
				fieldHeight: fieldRect?.height ?? 0,
				expectedFieldHeight,
				feedbackCount: control?.querySelectorAll(":scope > .echo-notes-inline-validation").length ?? 0,
				feedbackBelowControl: Boolean(
					interactiveRect && feedbackRect && feedbackRect.top >= interactiveRect.bottom - 1
				),
				feedbackTextAlign: feedback ? getComputedStyle(feedback).textAlign : null
			};
		});
	}, settingNames);
}

function assertAlignedControlGroup(metrics, context) {
	assert(metrics.every((metric) => metric.found), `${context} 缺少控件：${JSON.stringify(metrics)}`);
	const rightEdges = metrics.map((metric) => metric.controlRight);
	assert(
		Math.max(...rightEdges) - Math.min(...rightEdges) <= 1.5,
		`${context} 控制列右边界未对齐：${JSON.stringify(metrics)}`
	);
	for (const metric of metrics) {
		assert(
			Math.abs(metric.controlWidth - 320) <= 1.5,
			`${context}/${metric.name} 桌面控制列宽度不是 320px：${metric.controlWidth}`
		);
		assert(
			Math.abs(metric.interactiveRight - metric.controlRight) <= 1.5,
			`${context}/${metric.name} 控件未贴齐控制列右边界`
		);
		if (metric.isUniformField) {
			assert(metric.hasUniformFieldClass, `${context}/${metric.name} 缺少统一字段 class`);
			assert(
				Math.abs(metric.fieldWidth - metric.controlWidth) <= 1.5,
				`${context}/${metric.name} 单字段未占满控制列`
			);
			assert(
				Math.abs(metric.fieldHeight - metric.expectedFieldHeight) <= 1,
				`${context}/${metric.name} 字段高度不是 ${metric.expectedFieldHeight}px：${metric.fieldHeight}`
			);
		}
	}
}

async function verifyApiKeyFeedback(page, settingName, context) {
	const settingItem = await getActiveSetting(page, settingName);
	const inspect = () => settingItem.evaluate((item) => {
		const control = item.querySelector(":scope > .setting-item-control");
		const input = control?.querySelector(':scope > input[type="password"]');
		const feedback = control?.querySelector(":scope > .echo-notes-secret-save-status");
		const inputRect = input?.getBoundingClientRect();
		const feedbackRect = feedback?.getBoundingClientRect();
		return {
			statusCount: item.querySelectorAll(".echo-notes-secret-save-status").length,
			inlineFeedbackCount: item.querySelectorAll(".echo-notes-inline-validation").length,
			statusInDescription: Boolean(item.querySelector(".setting-item-description .echo-notes-secret-save-status")),
			statusInControl: Boolean(feedback && feedback.parentElement === control),
			statusAfterInput: Boolean(input && feedback && input.nextElementSibling === feedback),
			statusBelowInput: Boolean(inputRect && feedbackRect && feedbackRect.top >= inputRect.bottom - 1),
			role: feedback?.getAttribute("role") ?? null,
			ariaLive: feedback?.getAttribute("aria-live") ?? null,
			textAlign: feedback ? getComputedStyle(feedback).textAlign : null,
			inputWidth: inputRect?.width ?? 0,
			inputHeight: inputRect?.height ?? 0,
			controlWidth: control?.getBoundingClientRect().width ?? 0,
			hasUniformFieldClass: input?.classList.contains("echo-notes-settings-field") ?? false,
			statusText: feedback?.textContent?.trim() ?? ""
		};
	});
	const metrics = await inspect();
	assert(
		metrics.statusCount === 1 && metrics.inlineFeedbackCount === 1,
		`${context} API key 应只有一个反馈节点：${JSON.stringify(metrics)}`
	);
	assert(!metrics.statusInDescription && metrics.statusInControl, `${context} API key 反馈必须位于控制列`);
	assert(metrics.statusAfterInput && metrics.statusBelowInput, `${context} API key 反馈必须位于输入框下方`);
	assert(metrics.role === "status" && metrics.ariaLive === "polite", `${context} API key 反馈 ARIA 不完整`);
	assert(metrics.textAlign === "right", `${context} API key 桌面反馈应右对齐`);
	assert(metrics.hasUniformFieldClass, `${context} API key 输入框缺少统一字段 class`);

	const input = settingItem.locator('.setting-item-control > input[type="password"]');
	const feedback = settingItem.locator(".echo-notes-secret-save-status");
	await input.fill(`sk-echo-notes-ui-${context}`);
	await input.blur();
	await feedback.filter({ hasText: "已安全保存" }).waitFor({ state: "visible" });
	const savedMetrics = await inspect();
	assert(savedMetrics.statusText === "已安全保存", `${context} API key 未显示安全保存状态`);
	assert(
		Math.abs(savedMetrics.inputWidth - metrics.inputWidth) <= 1 &&
		Math.abs(savedMetrics.inputHeight - metrics.inputHeight) <= 1 &&
		Math.abs(savedMetrics.controlWidth - metrics.controlWidth) <= 1,
		`${context} API key 保存状态改变了字段尺寸：${JSON.stringify({ metrics, savedMetrics })}`
	);

	await input.fill("");
	await input.blur();
	await feedback.filter({ hasText: "已清除" }).waitFor({ state: "visible" });
	const clearedMetrics = await inspect();
	assert(clearedMetrics.statusText === "已清除", `${context} API key 测试值未清除`);
	assert(
		Math.abs(clearedMetrics.inputWidth - metrics.inputWidth) <= 1 &&
		Math.abs(clearedMetrics.inputHeight - metrics.inputHeight) <= 1,
		`${context} API key 清除状态改变了字段尺寸`
	);
	return { initial: metrics, saved: savedMetrics, cleared: clearedMetrics };
}

async function verifyApiKeyLink(page, settingName, context, expected = {
	label: "获取硅基流动 API Key",
	href: "https://cloud.siliconflow.cn/i/uTf2euFF"
}) {
	const settingItem = await getActiveSetting(page, settingName);
	const link = settingItem.locator(".echo-notes-settings-api-key-link");
	assert((await link.count()) === 1, `${context} 应显示一个 API key 获取入口`);
	// 先建立键盘导航上下文，再聚焦链接；仅 programmatic focus 不一定触发 :focus-visible。
	await page.keyboard.press("Tab");
	await link.focus();
	const metrics = await settingItem.evaluate((item) => {
		const description = item.querySelector(".setting-item-description");
		const row = description?.querySelector(":scope > .echo-notes-settings-api-key-link-row");
		const linkEl = row?.querySelector(":scope > .echo-notes-settings-api-key-link");
		const icon = linkEl?.querySelector(".echo-notes-settings-api-key-link-icon");
		const rowRect = row?.getBoundingClientRect();
		const linkRect = linkEl?.getBoundingClientRect();
		const linkStyle = linkEl ? getComputedStyle(linkEl) : null;
		return {
			label: linkEl?.textContent?.trim() ?? "",
			href: linkEl?.getAttribute("href") ?? "",
			target: linkEl?.getAttribute("target") ?? null,
			rel: linkEl?.getAttribute("rel") ?? "",
			rowDisplay: row ? getComputedStyle(row).display : null,
			linkDisplay: linkStyle?.display ?? null,
			whiteSpace: linkStyle?.whiteSpace ?? null,
			borderWidth: Number.parseFloat(linkStyle?.borderTopWidth ?? "0"),
			focusOutlineWidth: Number.parseFloat(linkStyle?.outlineWidth ?? "0"),
			focusOutlineStyle: linkStyle?.outlineStyle ?? null,
			focused: document.activeElement === linkEl,
			rowOnlyContainsLink: row?.children.length === 1 && row.firstElementChild === linkEl,
			rowContainsLink: Boolean(rowRect && linkRect && linkRect.left >= rowRect.left - 1 && linkRect.right <= rowRect.right + 1),
			linkOverflow: linkEl ? linkEl.scrollWidth - linkEl.clientWidth : Number.POSITIVE_INFINITY,
			iconAriaHidden: icon?.getAttribute("aria-hidden") ?? null,
			hasExternalLinkIcon: Boolean(icon?.querySelector("svg"))
		};
	});
	assert(metrics.label === expected.label, `${context} API Key 入口文案不正确`);
	assert(metrics.href === expected.href, `${context} API key 入口 URL 不正确`);
	assert(metrics.target === "_blank" && metrics.rel.split(/\s+/).includes("noopener") && metrics.rel.split(/\s+/).includes("noreferrer"), `${context} API key 外链安全属性不完整`);
	assert(metrics.rowDisplay === "block" && metrics.rowOnlyContainsLink, `${context} API key 入口未使用独立操作行`);
	assert(metrics.linkDisplay === "inline-flex" && metrics.whiteSpace === "nowrap", `${context} API key 入口样式不完整`);
	assert(metrics.borderWidth >= 1 && metrics.rowContainsLink && metrics.linkOverflow <= 1, `${context} API key 入口边框或尺寸异常`);
	assert(metrics.iconAriaHidden === "true" && metrics.hasExternalLinkIcon, `${context} API key 入口缺少可访问的外链图标`);
	assert(metrics.focused && metrics.focusOutlineStyle !== "none" && metrics.focusOutlineWidth >= 1, `${context} API key 入口焦点样式不可见`);
	return metrics;
}

async function verifySettingsControlAlignment(page) {
	await setViewportMode(page, VIEWPORTS[0], "light");
	const groupResults = [];
	const stageSpecs = [
		{
			stage: "transcription",
			section: "转写服务",
			providerName: "服务商",
			providerValue: "siliconflow",
			apiKeyName: "API Key",
			basicNames: ["服务商", "API Key", "转写模型", "转写配置自检"],
			advancedNames: ["Base URL", "默认转写语言", "自定义语言代码"]
		},
		{
			stage: "analysis",
			section: "模型配置",
			providerName: "分析服务商",
			providerValue: "siliconflow",
			apiKeyName: "分析 API Key",
			basicNames: ["分析服务商", "分析 API Key", "分析模型"],
			advancedNames: ["分析 Base URL", "分析配置自检"]
		},
		{
			stage: "memory",
			section: "模型配置",
			providerName: "记忆服务商",
			providerValue: "siliconflow",
			apiKeyName: "记忆 API Key",
			basicNames: ["记忆服务商", "记忆 API Key", "记忆模型"],
			advancedNames: ["记忆 Base URL", "记忆配置自检"]
		}
	];

	for (const spec of stageSpecs) {
		await page.locator(`[data-settings-stage="${spec.stage}"]`).click();
		if (spec.stage === "analysis") {
			await setSettingToggle(page, "启用 AI 纪要分析", true);
		}
		await getActivePanel(page).getByRole("tab", { name: spec.section, exact: true }).click();
		if (spec.stage === "memory") {
			await getActivePanel(page)
				.locator("details.echo-notes-settings-advanced")
				.filter({ hasText: "高级配置（Base URL 与自检）" })
				.first()
				.locator("summary")
				.evaluate((element) => element.click());
		}
		await selectSettingOption(page, spec.providerName, spec.providerValue);
		const basicMetrics = await inspectNamedSettingControls(page, spec.basicNames);
		assertAlignedControlGroup(basicMetrics, `${spec.stage}/基础配置`);
		const feedbackMetrics = await verifyApiKeyFeedback(page, spec.apiKeyName, spec.stage);
		const apiKeyLinkMetrics = await verifyApiKeyLink(page, spec.apiKeyName, spec.stage);

		const advanced = getActivePanel(page).locator(
			'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
		).first();
		if ((await advanced.getAttribute("open")) === null) {
			await advanced.locator("summary").click();
		}
		const advancedMetrics = await inspectNamedSettingControls(page, spec.advancedNames);
		assertAlignedControlGroup(advancedMetrics, `${spec.stage}/高级配置`);
		const allFieldMetrics = [...basicMetrics, ...advancedMetrics].filter((metric) => metric.isUniformField);
		assert(
			Math.max(...allFieldMetrics.map((metric) => metric.fieldWidth)) -
			Math.min(...allFieldMetrics.map((metric) => metric.fieldWidth)) <= 1,
			`${spec.stage} 基础配置与高级配置字段宽度不一致`
		);
		assert(
			Math.max(...allFieldMetrics.map((metric) => metric.fieldHeight)) -
			Math.min(...allFieldMetrics.map((metric) => metric.fieldHeight)) <= 1,
			`${spec.stage} 基础配置与高级配置字段高度不一致`
		);
		groupResults.push({
			stage: spec.stage,
			basicMetrics,
			advancedMetrics,
			feedbackMetrics,
			apiKeyLinkMetrics
		});
	}

	return groupResults;
}

async function inspectActiveSectionFields(page) {
	return getActivePanel(page).evaluate((panel) => {
		const activeSection = panel.querySelector(".echo-notes-settings-section-panel:not([hidden])");
		const eligibleFields = [...(activeSection?.querySelectorAll(
			'.setting-item-control > input[type="text"], ' +
			'.setting-item-control > input[type="password"], ' +
			'.setting-item-control > input[type="number"], ' +
			'.setting-item-control > input[type="url"], ' +
			'.setting-item-control > input[type="search"], ' +
			'.setting-item-control > select'
		) ?? [])].filter((field) => field.getBoundingClientRect().width > 0);
		const expectedFieldHeight = Number.parseFloat(
			getComputedStyle(activeSection ?? panel).getPropertyValue("--input-height")
		) || 30;
		return {
			panelWidth: panel.getBoundingClientRect().width,
			sectionOverflow: activeSection
				? activeSection.scrollWidth - activeSection.clientWidth
				: Number.POSITIVE_INFINITY,
			expectedFieldHeight,
			fields: eligibleFields.map((field) => {
				const control = field.parentElement;
				const fieldRect = field.getBoundingClientRect();
				const controlRect = control?.getBoundingClientRect();
				const settingItem = field.closest(".setting-item");
				return {
					name: settingItem?.querySelector(".setting-item-name")?.textContent?.trim() ?? "未命名字段",
					recordingTouchField: Boolean(settingItem?.classList.contains("echo-notes-recording-storage-setting")),
					localAsrField: Boolean(settingItem?.classList.contains("echo-notes-local-asr-field")),
					tag: field.tagName,
					type: field instanceof HTMLInputElement ? field.type : null,
					hasUniformFieldClass: field.classList.contains("echo-notes-settings-field"),
					fieldWidth: fieldRect.width,
					fieldHeight: fieldRect.height,
					controlWidth: controlRect?.width ?? 0,
					leftDelta: controlRect ? fieldRect.left - controlRect.left : Number.POSITIVE_INFINITY,
					rightDelta: controlRect ? controlRect.right - fieldRect.right : Number.POSITIVE_INFINITY
				};
			})
		};
	});
}

async function verifyAllCategorizedFields(page) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		await setViewportMode(page, viewport, "light");
		const viewportHeights = [];
		for (const stage of SCREENSHOT_STAGES) {
			await page.locator(`[data-settings-stage="${stage.id}"]`).click();
			const tabs = getActivePanel(page).locator('.echo-notes-settings-section-tabs [role="tab"]');
			const sectionNames = (await tabs.allTextContents()).map((name) => name.trim());
			for (const sectionName of sectionNames) {
				await getActivePanel(page).getByRole("tab", { name: sectionName, exact: true }).click();
				await getActivePanel(page).locator(
					'.echo-notes-settings-section-panel:not([hidden]) .echo-notes-settings-advanced'
				).evaluateAll((detailsElements) => {
					for (const details of detailsElements) {
						details.open = true;
					}
				});
				const metrics = await inspectActiveSectionFields(page);
				const context = `${stage.id}/${sectionName}/${viewport.name}`;
				assert(metrics.sectionOverflow <= 1, `${context} 分类面板出现横向溢出`);
				for (const field of metrics.fields) {
					assert(field.hasUniformFieldClass, `${context}/${field.name} 缺少统一字段 class`);
					const recordingTouchTarget = field.recordingTouchField && metrics.panelWidth <= 560;
					const expectedHeight = recordingTouchTarget || field.localAsrField ? Math.max(44, metrics.expectedFieldHeight) : metrics.expectedFieldHeight;
					assert(
						Math.abs(field.fieldHeight - expectedHeight) <= 1,
						`${context}/${field.name} 字段高度异常：${field.fieldHeight}`
					);
					assert(
						Math.abs(field.fieldWidth - field.controlWidth) <= 1.5 &&
						Math.abs(field.leftDelta) <= 1.5 && Math.abs(field.rightDelta) <= 1.5,
						`${context}/${field.name} 未占满控制区：${JSON.stringify(field)}`
					);
					if (metrics.panelWidth > 561 && !field.localAsrField) {
						assert(
							Math.abs(field.fieldWidth - 320) <= 1.5,
							`${context}/${field.name} 宽屏字段不是 320px：${field.fieldWidth}`
						);
					}
					// 新录音控件在窄屏具有明确的 44px 触控契约，其他字段继续检验统一原生高度。
					if (!recordingTouchTarget && !field.localAsrField) viewportHeights.push(field.fieldHeight);
				}
				results.push({ viewport: viewport.name, stage: stage.id, section: sectionName, ...metrics });
			}
		}
		assert(viewportHeights.length > 0, `${viewport.name} 未测量到任何配置字段`);
		assert(
			Math.max(...viewportHeights) - Math.min(...viewportHeights) <= 1,
			`${viewport.name} 分类面板字段高度不一致：${JSON.stringify(viewportHeights)}`
		);
	}
	return results;
}

async function inspectCompositeControl(page, settingName) {
	const settingItem = await getActiveSetting(page, settingName);
	return settingItem.evaluate((item) => {
		const control = item.querySelector(":scope > .setting-item-control");
		const panel = item.closest(".echo-notes-settings-panel");
		const controlRect = control?.getBoundingClientRect();
		const children = [...(control?.querySelectorAll(":scope > input, :scope > select:not(.is-measuring), :scope > button") ?? [])];
		const childRects = children.map((child) => child.getBoundingClientRect());
		const field = children.find((child) => child.matches("input, select"));
		const button = children.find((child) => child.matches("button"));
		const fieldRect = field?.getBoundingClientRect();
		const buttonRect = button?.getBoundingClientRect();
		const expectedFieldHeight = Number.parseFloat(
			getComputedStyle(item).getPropertyValue("--input-height")
		) || 30;
		return {
			markedComposite: control?.classList.contains("echo-notes-settings-control-composite") ?? false,
			childCount: children.length,
			compactLayout: (panel?.getBoundingClientRect().width ?? Number.POSITIVE_INFINITY) <= 560,
			fieldMarkedUniform: field?.classList.contains("echo-notes-settings-field") ?? false,
			fieldWidth: fieldRect?.width ?? 0,
			fieldHeight: fieldRect?.height ?? 0,
			expectedFieldHeight,
			controlWidth: controlRect?.width ?? 0,
			fieldFillsControl: Boolean(
				fieldRect && controlRect &&
				Math.abs(fieldRect.left - controlRect.left) <= 1 &&
				Math.abs(fieldRect.right - controlRect.right) <= 1
			),
			buttonBelowField: Boolean(fieldRect && buttonRect && buttonRect.top >= fieldRect.bottom - 1),
			buttonLeftDelta: buttonRect && controlRect ? buttonRect.left - controlRect.left : Number.POSITIVE_INFINITY,
			buttonRightDelta: buttonRect && controlRect ? controlRect.right - buttonRect.right : Number.POSITIVE_INFINITY,
			controlOverflow: control ? control.scrollWidth - control.clientWidth : Number.POSITIVE_INFINITY,
			childrenFit: childRects.every((rect) => Boolean(
				controlRect &&
				rect.left >= controlRect.left - 1 &&
				rect.right <= controlRect.right + 1 &&
				rect.top >= controlRect.top - 1 &&
				rect.bottom <= controlRect.bottom + 1
			)),
			childrenOverlap: childRects.some((rect, index) => childRects.slice(index + 1).some((candidate) => !(
				rect.right <= candidate.left + 1 ||
				candidate.right <= rect.left + 1 ||
				rect.bottom <= candidate.top + 1 ||
				candidate.bottom <= rect.top + 1
			)))
		};
	});
}

async function verifyCompositeControlLayouts(page) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		await setViewportMode(page, viewport, "light");
		await page.locator('[data-settings-stage="transcription"]').click();
		await selectSettingOption(page, "转写模式", "realtime");
		await getActivePanel(page).getByRole("tab", { name: "转写服务", exact: true }).click();
		const microphone = await inspectCompositeControl(page, "麦克风");
		assert(
			microphone.markedComposite && microphone.childCount === 2,
			`${viewport.name} 麦克风控件未使用复合控制列`
		);
		assert(
			microphone.controlOverflow <= 1 && microphone.childrenFit && !microphone.childrenOverlap,
			`${viewport.name} 麦克风控件溢出或重叠：${JSON.stringify(microphone)}`
		);
		assert(
			microphone.fieldMarkedUniform && microphone.fieldFillsControl && microphone.buttonBelowField &&
			Math.abs(microphone.fieldHeight - microphone.expectedFieldHeight) <= 1,
			`${viewport.name} 麦克风字段尺寸或按钮位置不正确：${JSON.stringify(microphone)}`
		);
		assert(
			microphone.compactLayout
				? Math.abs(microphone.buttonLeftDelta) <= 1.5
				: Math.abs(microphone.buttonRightDelta) <= 1.5,
			`${viewport.name} 麦克风辅助按钮对齐不正确：${JSON.stringify(microphone)}`
		);

		await selectSettingOption(page, "转写模式", "offline");
		await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
		const hotkey = await (await getActiveSetting(page, "开始录音")).evaluate((item) => {
			const control = item.querySelector(":scope > .setting-item-control");
			const capture = control?.querySelector(".echo-notes-quick-recording-hotkey-capture");
			const clear = control?.querySelector(".echo-notes-quick-recording-hotkey-clear");
			const controlRect = control?.getBoundingClientRect();
			const captureRect = capture?.getBoundingClientRect();
			const clearRect = clear?.getBoundingClientRect();
			return {
				controlOverflow: control ? control.scrollWidth - control.clientWidth : Number.POSITIVE_INFINITY,
				captureHeight: captureRect?.height ?? 0,
				clearHeight: clearRect?.height ?? 0,
				childrenFit: Boolean(controlRect && captureRect && clearRect &&
					captureRect.left >= controlRect.left - 1 && clearRect.right <= controlRect.right + 1),
				childrenOverlap: Boolean(captureRect && clearRect && captureRect.right > clearRect.left + 1)
			};
		});
		assert(
			hotkey.controlOverflow <= 1 && hotkey.childrenFit && !hotkey.childrenOverlap,
			`${viewport.name} 快捷键控件溢出或重叠：${JSON.stringify(hotkey)}`
		);
		assert(
			viewport.width > 375 || (hotkey.captureHeight >= 44 && hotkey.clearHeight >= 44),
			`${viewport.name} 快捷键移动操作区不足 44px：${JSON.stringify(hotkey)}`
		);
		results.push({ viewport: viewport.name, microphone, hotkey });
	}
	return results;
}

async function inspectLayout(page, providerSettingName) {
	return page.evaluate((expectedProviderSettingName) => {
		const content = document.querySelector(".vertical-tab-content");
		const panel = document.querySelector(".echo-notes-settings-panel:not([hidden])");
		const intro = document.querySelector(".echo-notes-settings-intro");
		const guide = document.querySelector(".echo-notes-settings-intro-guide");
		const workflow = document.querySelector(".echo-notes-settings-workflow");
		const providerItem = [...(panel?.querySelectorAll(".setting-item") ?? [])].find(
			(item) => item.querySelector(".setting-item-name")?.textContent === expectedProviderSettingName
		);
		const providerInfo = providerItem?.querySelector(".setting-item-info");
		const providerControl = providerItem?.querySelector(".setting-item-control");
		const stepFits = [...document.querySelectorAll(".echo-notes-settings-step")].every(
			(step) => step.scrollWidth <= step.clientWidth + 1
		);

		return {
			innerWidth: window.innerWidth,
			contentWidth: content?.getBoundingClientRect().width ?? 0,
			panelWidth: panel?.getBoundingClientRect().width ?? 0,
			contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
			panelOverflow: panel ? panel.scrollWidth - panel.clientWidth : Number.POSITIVE_INFINITY,
			documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			introBeforeWorkflow: Boolean(
				intro &&
				workflow &&
				(guide
					? intro.getBoundingClientRect().bottom <= guide.getBoundingClientRect().top &&
						guide.getBoundingClientRect().bottom <= workflow.getBoundingClientRect().top
					: intro.getBoundingClientRect().bottom <= workflow.getBoundingClientRect().top)
			),
			stepFits,
			providerFound: Boolean(providerItem),
			providerStacked: Boolean(
				providerInfo &&
				providerControl &&
				providerControl.getBoundingClientRect().top >= providerInfo.getBoundingClientRect().bottom
			)
		};
	}, providerSettingName);
}

async function captureViewports(page) {
	const results = [];
	// 回归场景固定到拥有最长服务商和模型标签的阿里百炼，确保度量的是
	// 实际渲染选项而不是仅存在于其他服务商配置中的字符串。
	await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		plugin.settings.transcriptionMode = "offline";
		plugin.settings.offlineTranscription.provider = "aliyun-bailian";
		plugin.settings.offlineTranscription.model = "qwen-audio-3.0-asr-flash-filetrans";
		await plugin.saveSettings();
		plugin.settingTab.display();
	}, PLUGIN_ID);

	async function inspectTranscriptionDropdownTextVisibility(viewport) {
		const metrics = await page.evaluate(() => {
			const canvas = document.createElement('canvas');
			const context = canvas.getContext('2d');
			const allSettings = [...document.querySelectorAll('.echo-notes-settings-panel:not([hidden]) .setting-item')];
			const findSetting = (name) => allSettings.find((s) => s.querySelector('.setting-item-name')?.textContent?.trim().includes(name));
			const targets = [
				{ key: "mode", name: "转写模式", longestOptionText: "实时转写" },
				{ key: "provider", name: "服务商", longestOptionText: "【推荐】阿里百炼（Alibaba Bailian）" },
				{ key: "model", name: "转写模型", longestOptionText: "Qwen-Audio 3.1 · 长录音（新装默认）" }
			];
			const result = {};
			for (const target of targets) {
				const settingEl = findSetting(target.name);
				const selectEl = settingEl?.querySelector('select.dropdown:not(.is-measuring)');
				if (!selectEl) {
					result[target.key] = { found: false };
					continue;
				}
				const controlEl = selectEl.parentElement;
				const style = getComputedStyle(selectEl);
				const rect = selectEl.getBoundingClientRect();
				context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
				const selectedText = selectEl.options[selectEl.selectedIndex]?.text ?? "";
				const textWidth = context.measureText(selectedText).width;
				const longestOptionText = target.longestOptionText;
				const longestOptionExists = [...selectEl.options].some((option) => option.text === longestOptionText);
				const longestOptionTextWidth = context.measureText(longestOptionText).width;
				const paddingStart = parseFloat(style.paddingInlineStart);
				const paddingEnd = parseFloat(style.paddingInlineEnd);
				const availableWidth = rect.width - paddingStart - paddingEnd;
				result[target.key] = {
					found: true,
					controlWidth: controlEl.getBoundingClientRect().width,
					nativeSelectWidth: rect.width,
					nativeSelectClientWidth: selectEl.clientWidth,
					nativeSelectScrollWidth: selectEl.scrollWidth,
					visibleDropdownWidth: rect.width,
					visibleDropdownScrollWidth: selectEl.scrollWidth,
					selectedText,
					textWidth,
					availableWidth,
					selectedTextFullyVisible: textWidth <= availableWidth + 1,
					longestOptionText,
					longestOptionExists,
					longestOptionTextWidth,
					longestOptionTextFullyVisible: longestOptionTextWidth <= availableWidth + 1,
					computedStyle: {
						width: style.width,
						maxWidth: style.maxWidth,
						paddingInlineStart: style.paddingInlineStart,
						paddingInlineEnd: style.paddingInlineEnd,
						overflow: style.overflow,
						textOverflow: style.textOverflow,
						whiteSpace: style.whiteSpace
					}
				};
			}
			return result;
		});
		for (const [key, metric] of Object.entries(metrics)) {
			const context = `dropdown-visibility/transcription/${viewport.name}/${key}`;
			assert(metric.found, `${context} 未找到下拉控件`);
			if (key === "mode" && !viewport.stackedSettings && !viewport.mobileShell) {
				assert(metric.visibleDropdownWidth >= 100 && metric.visibleDropdownWidth <= 130, `${context} 模式下拉框未收窄到短文案所需宽度（${metric.visibleDropdownWidth}）`);
			} else {
				assert(Math.abs(metric.visibleDropdownWidth - metric.controlWidth) <= 1, `${context} 可见下拉框宽度（${metric.visibleDropdownWidth}）未填满控制区（${metric.controlWidth}）`);
			}
			if (!viewport.stackedSettings && !viewport.mobileShell) {
				assert(
					metric.selectedTextFullyVisible,
					`${context} 选中文本（"${metric.selectedText}"，宽度 ${metric.textWidth.toFixed(1)}px）超出可用区域（${metric.availableWidth.toFixed(1)}px）`
				);
				assert(metric.longestOptionExists, `${context} 未找到最长回归选项：${metric.longestOptionText}`);
				assert(
					metric.longestOptionTextFullyVisible,
					`${context} 最长选项（"${metric.longestOptionText}"，宽度 ${metric.longestOptionTextWidth.toFixed(1)}px）超出可用区域（${metric.availableWidth.toFixed(1)}px）`
				);
			}
		}
		return metrics;
	}

	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			for (const stage of SCREENSHOT_STAGES) {
				await setViewportMode(page, viewport, theme);
				await page.locator(`[data-settings-stage="${stage.id}"]`).click();
				await getActivePanel(page).getByRole("tab", { name: stage.section, exact: true }).click();
				await page.evaluate(() => {
					const content = document.querySelector(".vertical-tab-content");
					if (content) {
						content.scrollTop = 0;
					}
				});
				await page.mouse.move(1, 1);

				const metrics = await inspectLayout(page, stage.providerSetting);
				const context = `${stage.id}/${viewport.name}/${theme}`;
				assert(metrics.innerWidth === viewport.width, `${context} 的 viewport 宽度不匹配`);
				assert(metrics.contentOverflow <= 1, `${context} 设置内容出现横向溢出`);
				assert(metrics.panelOverflow <= 1, `${context} 插件面板出现横向溢出`);
				assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
				assert(metrics.introBeforeWorkflow, `${context} 引导区与步骤轴发生重叠`);
				assert(metrics.stepFits, `${context} 步骤标签发生裁切`);
				assert(metrics.providerFound, `${context} 未找到 ${stage.providerSetting} 设置项`);
				assert(
					metrics.providerStacked === viewport.stackedSettings,
					`${context} 的服务商设置行响应式布局不符合预期`
				);

				const dropdownMetrics = stage.id === "transcription"
					? await inspectTranscriptionDropdownTextVisibility(viewport)
					: undefined;

				const fileName = `settings-${stage.id}-${viewport.name}-${theme}.png`;
				const screenshotPath = path.join(OUTPUT_DIR, fileName);
				await page.locator(".modal.mod-settings").screenshot({ path: screenshotPath });
				const screenshotStat = await stat(screenshotPath);
				assert(screenshotStat.size > 10_000, `${fileName} 截图可能为空白`);
				results.push({ stage: stage.id, viewport: viewport.name, theme, fileName, metrics, dropdownMetrics });
			}
		}
	}
	return results;
}

async function captureAdvancedCapabilityViewports(page) {
	const original = await page.evaluate(async (pluginId) => {
		const plugin = window.app.plugins.plugins[pluginId];
		const snapshot = {
			transcriptionMode: plugin.settings.transcriptionMode,
			memoryInitialized: plugin.settings.memoryInitialized,
			offlineTranscription: JSON.parse(JSON.stringify(plugin.settings.offlineTranscription)),
			dualModelProofreading: JSON.parse(JSON.stringify(plugin.settings.dualModelProofreading))
		};
		plugin.settings.transcriptionMode = "offline";
		plugin.settings.memoryInitialized = false;
		plugin.settings.offlineTranscription.provider = "siliconflow";
		plugin.settings.offlineTranscription.model = "Qwen/Qwen3-ASR-1.7B";
		plugin.settings.dualModelProofreading.auxiliaryModel = "XingChenAGI/XingChenASR-V3.2-Ultra";
		await plugin.saveSettings();
		plugin.settingTab.showDestination("transcription-recording");
		return snapshot;
	}, PLUGIN_ID);

	const capabilityIds = ["shortcuts", "fusion", "speaker", "hotwords", "context"];
	const expectedLabels = ["快捷键配置", "融合转写", "说话人分离", "术语增强", "上下文增强"];
	const results = [];
	try {
		for (const viewport of VIEWPORTS) {
			for (const theme of THEMES) {
				await setViewportMode(page, viewport, theme);
				await page.locator('[data-settings-stage="transcription"]').click();
				await getActivePanel(page).getByRole("tab", { name: "能力增强", exact: true }).click();
				for (const capabilityId of capabilityIds) {
					await getActivePanel(page).locator(`[data-capability-tab="${capabilityId}"]`).click();
					await page.evaluate(() => {
						const content = document.querySelector(".vertical-tab-content");
						if (content) content.scrollTop = 0;
					});
					await page.mouse.move(1, 1);
					const metrics = await page.evaluate(() => {
						const content = document.querySelector(".vertical-tab-content");
						const panel = document.querySelector(".echo-notes-settings-panel:not([hidden])");
						const section = panel?.querySelector(".echo-notes-settings-section-panel:not([hidden])");
						const summary = section?.querySelector(".echo-notes-transcription-context");
						const tabs = [...(section?.querySelectorAll(".echo-notes-settings-capability-tab") ?? [])];
						const visiblePanels = [...(section?.querySelectorAll(".echo-notes-settings-capability-panel:not([hidden])") ?? [])];
						const targets = [...(visiblePanels[0]?.querySelectorAll("button, input, select") ?? [])];
						const dropdowns = [...(visiblePanels[0]?.querySelectorAll(".setting-item-control > select:not(.is-measuring)") ?? [])];
						const sectionRect = section?.getBoundingClientRect();
						return {
							innerWidth: window.innerWidth,
							contentOverflow: content ? content.scrollWidth - content.clientWidth : Number.POSITIVE_INFINITY,
							panelOverflow: panel ? panel.scrollWidth - panel.clientWidth : Number.POSITIVE_INFINITY,
							documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
							summaryFits: Boolean(summary && summary.scrollWidth <= summary.clientWidth + 1),
							tabLabels: tabs.map((tab) => tab.querySelector(".echo-notes-settings-capability-tab-title > span:first-child")?.textContent?.trim()),
							selectedCount: tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length,
							visiblePanelCount: visiblePanels.length,
							tabsFit: tabs.every((tab) => {
								const rect = tab.getBoundingClientRect();
								return !sectionRect || (rect.left >= sectionRect.left - 1 && rect.right <= sectionRect.right + 1);
							}),
							targetsFit: targets.filter((target) => target.getBoundingClientRect().width > 0 && target.getBoundingClientRect().height > 0).every((target) => {
								const rect = target.getBoundingClientRect();
								return !sectionRect || (rect.left >= sectionRect.left - 1 && rect.right <= sectionRect.right + 1);
							}),
							dropdowns: dropdowns.map((dropdown) => {
								const dropdownRect = dropdown.getBoundingClientRect();
								const controlRect = dropdown.parentElement?.getBoundingClientRect();
								return {
									label: dropdown.closest(".setting-item")?.querySelector(".setting-item-name")?.textContent?.trim() ?? "",
									usesUniformFieldClass: dropdown.classList.contains("echo-notes-settings-field"),
									dropdownWidth: dropdownRect.width,
									controlWidth: controlRect?.width ?? 0
								};
							}),
							minimumButtonHeight: targets.filter((target) => target instanceof HTMLButtonElement).length
								? Math.min(...targets.filter((target) => target instanceof HTMLButtonElement).map((target) => target.getBoundingClientRect().height))
								: 0
						};
					});
					const context = `advanced-capabilities/${capabilityId}/${viewport.name}/${theme}`;
					assert(metrics.innerWidth === viewport.width, `${context} 的 viewport 宽度不匹配`);
					assert(metrics.contentOverflow <= 1 && metrics.panelOverflow <= 1 && metrics.documentOverflow <= 1, `${context} 出现横向溢出`);
					assert(metrics.summaryFits && metrics.tabsFit && metrics.targetsFit, `${context} 服务栏、能力卡或控件溢出：${JSON.stringify(metrics)}`);
					assert(JSON.stringify(metrics.tabLabels) === JSON.stringify(expectedLabels), `${context} 五卡顺序不正确`);
					assert(metrics.selectedCount === 1 && metrics.visiblePanelCount === 1, `${context} 活动能力或面板数量不正确`);
					if (capabilityId === "fusion") {
						assert(
							JSON.stringify(metrics.dropdowns.map((dropdown) => dropdown.label)) === JSON.stringify(["辅助模型", "校对策略"]),
							`${context} 未渲染两个融合转写下拉框：${JSON.stringify(metrics.dropdowns)}`
						);
						assert(
							metrics.dropdowns.every((dropdown) => dropdown.usesUniformFieldClass && dropdown.dropdownWidth > 0 && Math.abs(dropdown.dropdownWidth - dropdown.controlWidth) <= 1),
							`${context} 融合转写下拉框未填满统一字段宽度：${JSON.stringify(metrics.dropdowns)}`
						);
					}
					if (viewport.mobileShell && metrics.minimumButtonHeight > 0) {
						assert(metrics.minimumButtonHeight >= 44, `${context} 可见按钮小于 44px`);
					}
					const fileName = `settings-capabilities-${capabilityId}-${viewport.name}-${theme}.png`;
					if (theme === "light") {
						const screenshotPath = path.join(OUTPUT_DIR, fileName);
						await page.locator(".modal.mod-settings").screenshot({ path: screenshotPath });
						assert((await stat(screenshotPath)).size > 10_000, `${fileName} 截图可能为空白`);
					}
					results.push({ capabilityId, viewport: viewport.name, theme, fileName: theme === "light" ? fileName : null, metrics });
				}
			}
		}
	} finally {
		await page.evaluate(async ({ pluginId, snapshot }) => {
			const plugin = window.app.plugins.plugins[pluginId];
			plugin.settings.transcriptionMode = snapshot.transcriptionMode;
			plugin.settings.memoryInitialized = snapshot.memoryInitialized;
			plugin.settings.offlineTranscription = snapshot.offlineTranscription;
			plugin.settings.dualModelProofreading = snapshot.dualModelProofreading;
			await plugin.saveSettings();
			plugin.settingTab.showDestination("transcription-service");
		}, { pluginId: PLUGIN_ID, snapshot: original });
	}
	return results;
}

async function verifyTemplateResponsiveLayouts(page) {
	const results = [];
	for (const viewport of VIEWPORTS) {
		for (const theme of THEMES) {
			await setViewportMode(page, viewport, theme);
			await page.locator('[data-settings-stage="analysis"]').click();
			await getActivePanel(page).getByRole("tab", { name: "模板管理", exact: true }).click();
			await getActivePanel(page).locator('[data-template-category-tab="product-delivery"]').click();
			await page.evaluate(() => {
				const modalContent = document.querySelector(".modal-content");
				const verticalTabContent = document.querySelector(".vertical-tab-content");
				if (modalContent) {
					modalContent.scrollTop = 0;
				}
				if (verticalTabContent) {
					verticalTabContent.scrollTop = 0;
				}
			});
			await getActivePanel(page).locator(".echo-notes-template-category-tabs").evaluate((element) => {
				element.scrollIntoView({ block: "start" });
			});
			await page.evaluate(() => {
				const categoryTabs = document.querySelector(".echo-notes-template-category-tabs");
				const groupHeader = document.querySelector(".echo-notes-template-group:not([hidden]) .echo-notes-template-group-header");
				const categoryTabsRect = categoryTabs?.getBoundingClientRect();
				const groupHeaderRect = groupHeader?.getBoundingClientRect();
				const overlap = categoryTabsRect && groupHeaderRect
					? categoryTabsRect.bottom - groupHeaderRect.top + 1
					: 0;
				if (overlap <= 0) {
					return;
				}
				let scrollContainer = categoryTabs?.parentElement ?? null;
				while (scrollContainer && scrollContainer.scrollTop <= 0) {
					scrollContainer = scrollContainer.parentElement;
				}
				if (scrollContainer) {
					scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - overlap);
				}
			});
			const metrics = await page.evaluate((requireTouchTargets) => {
				const panel = document.querySelector(".echo-notes-settings-panel:not([hidden])");
				const categoryTabs = panel?.querySelector(".echo-notes-template-category-tabs");
				const categoryTabButtons = [...(categoryTabs?.querySelectorAll(".echo-notes-template-category-tab") ?? [])];
				const groups = [...(panel?.querySelectorAll(".echo-notes-template-group") ?? [])];
				const visibleGroups = groups.filter((group) => !group.hasAttribute("hidden"));
				const cards = [...(visibleGroups[0]?.querySelectorAll(".echo-notes-template-card") ?? [])];
				const targets = [...(visibleGroups[0]?.querySelectorAll(".echo-notes-template-card-actions button, .echo-notes-template-enable") ?? [])];
				const categoryTabsRect = categoryTabs?.getBoundingClientRect();
				const groupHeaderRect = visibleGroups[0]?.querySelector(".echo-notes-template-group-header")?.getBoundingClientRect();
				const groupHeadingRect = visibleGroups[0]?.querySelector(".echo-notes-template-group-heading")?.getBoundingClientRect();
				const groupCountRect = visibleGroups[0]?.querySelector(".echo-notes-template-group-count")?.getBoundingClientRect();
				return {
					panelOverflow: panel ? panel.scrollWidth - panel.clientWidth : Number.POSITIVE_INFINITY,
					documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					categoryTabCount: categoryTabButtons.length,
					categoryTabsFit: Boolean(categoryTabsRect) && categoryTabButtons.every((tab) => {
						const rect = tab.getBoundingClientRect();
						return rect.left >= categoryTabsRect.left - 1 && rect.right <= categoryTabsRect.right + 1;
					}),
					groupCount: groups.length,
					visibleGroupCount: visibleGroups.length,
					categoryTabsBottom: categoryTabsRect?.bottom ?? null,
					groupHeaderTop: groupHeaderRect?.top ?? null,
					groupHeadingVisible: Boolean(groupHeadingRect?.width && groupHeadingRect.height),
					groupCountVisible: Boolean(groupCountRect?.width && groupCountRect.height),
					cardCount: cards.length,
					cardsFit: cards.every((card) => card.scrollWidth <= card.clientWidth + 1),
					targetsFit: targets.every((target) => {
						const targetRect = target.getBoundingClientRect();
						const cardRect = target.closest(".echo-notes-template-card")?.getBoundingClientRect();
						return Boolean(cardRect && targetRect.left >= cardRect.left - 1 && targetRect.right <= cardRect.right + 1);
					}),
					touchTargetsMeetMinimum: !requireTouchTargets || targets.every((target) => target.getBoundingClientRect().height >= 44)
				};
			}, viewport.mobileShell);
			const context = `templates/${viewport.name}/${theme}`;
			assert(metrics.panelOverflow <= 1, `${context} 模板面板出现横向溢出`);
			assert(metrics.documentOverflow <= 1, `${context} 文档出现横向溢出`);
			assert(metrics.categoryTabCount === 6, `${context} 模板分类切换入口数量不正确`);
			assert(metrics.categoryTabsFit, `${context} 模板分类切换入口超出容器`);
			assert(metrics.groupCount === 6, `${context} 模板分类数量不正确`);
			assert(metrics.visibleGroupCount === 1, `${context} 应只显示当前模板分类`);
			assert(
				metrics.categoryTabsBottom !== null && metrics.groupHeaderTop !== null && metrics.groupHeaderTop >= metrics.categoryTabsBottom - 1,
				`${context} 模板标题被分类切换器遮挡：${JSON.stringify({ categoryTabsBottom: metrics.categoryTabsBottom, groupHeaderTop: metrics.groupHeaderTop })}`
			);
			assert(metrics.groupHeadingVisible, `${context} 模板标题不可见`);
			assert(metrics.groupCountVisible, `${context} 模板启用数量不可见`);
			assert(metrics.cardCount === 3, `${context} 产品与交付模板卡片数量不正确`);
			assert(metrics.cardsFit, `${context} 模板卡片内容溢出`);
			assert(metrics.targetsFit, `${context} 模板操作控件超出卡片边界`);
			assert(metrics.touchTargetsMeetMinimum, `${context} 移动端操作控件小于 44px`);
			await page.mouse.move(1, 1);
			const fileName = `settings-templates-${viewport.name}-${theme}.png`;
			const screenshotPath = path.join(OUTPUT_DIR, fileName);
			await page.locator(".modal.mod-settings").screenshot({ path: screenshotPath });
			const screenshotStat = await stat(screenshotPath);
			assert(screenshotStat.size > 10_000, `${fileName} 截图可能为空白`);
			await getActivePanel(page).locator(".echo-notes-template-group:not([hidden]) .echo-notes-template-card").last().scrollIntoViewIfNeeded();
			const stickyMetrics = await page.evaluate(() => {
				const categoryTabs = document.querySelector(".echo-notes-template-category-tabs");
				const activeGroup = document.querySelector(".echo-notes-template-group:not([hidden])");
				const tabsRect = categoryTabs?.getBoundingClientRect();
				const groupRect = activeGroup?.getBoundingClientRect();
				return {
					tabsVisible: Boolean(tabsRect && tabsRect.bottom > 0 && tabsRect.top < window.innerHeight),
					groupVisible: Boolean(groupRect && groupRect.bottom > 0 && groupRect.top < window.innerHeight),
					tabsRect: tabsRect ? { top: tabsRect.top, bottom: tabsRect.bottom } : null,
					groupRect: groupRect ? { top: groupRect.top, bottom: groupRect.bottom } : null
				};
			});
			assert(stickyMetrics.tabsVisible, `${context} 滚动模板卡片后分类切换器不可见：${JSON.stringify(stickyMetrics)}`);
			assert(stickyMetrics.groupVisible, `${context} 当前模板分类未滚入可视区域`);
			results.push({ viewport: viewport.name, theme, fileName, metrics });
		}
	}
	return results;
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
	const expectedPrefix = path.resolve(os.tmpdir(), "echo-notes-settings-ui-");
	const resolvedProfile = path.resolve(profileDir);
	assert(resolvedProfile.startsWith(expectedPrefix), `拒绝清理非预期目录：${resolvedProfile}`);
	await rm(resolvedProfile, { force: true, recursive: true });
}

let isolatedProfile;
let workspaceOfflineFixture = null;
let obsidianProcess;
let getObsidianOutput = () => "";
let browser;
let memoryProviderMock;
let siliconFlowTranscriptionMock;
const verificationStartedAt = Date.now();

try {
	const manifest = await validateWorkspace();
	const obsidianAsar = await findLatestObsidianAsar();
	assert(
		compareVersions(obsidianAsar.version, manifest.minAppVersion) >= 0,
		`Obsidian ${obsidianAsar.version} 低于插件最低要求 ${manifest.minAppVersion}`
	);

	await prepareOutputDirectory();
	memoryProviderMock = await startMemoryProviderMock();
	siliconFlowTranscriptionMock = await startSiliconFlowTranscriptionMock();
	const isolated = await createIsolatedProfile(obsidianAsar);
	isolatedProfile = isolated.profileDir;
	const port = await reservePort();
	const launched = launchObsidian(isolatedProfile, port);
	obsidianProcess = launched.child;
	getObsidianOutput = launched.getOutput;
	const endpoint = await waitForObsidianPage(port, obsidianProcess);

	browser = await chromium.connectOverCDP(endpoint);
	const pages = browser.contexts().flatMap((context) => context.pages());
	const page = pages.find((candidate) => candidate.url() === "app://obsidian.md/index.html");
	assert(page, "CDP 中未找到 Obsidian renderer 页面");
	page.setDefaultTimeout(10_000);
	await page.addStyleTag({ content: MOBILE_SHELL_CSS });
	const pageErrors = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await reloadPlugin(page);
	const runtimeState = await page.evaluate(async (pluginId) => {
		const AudioContextConstructor = window.AudioContext;
		const audioWorkletNodeAvailable = typeof window.AudioWorkletNode !== "undefined";
		let audioWorkletAvailable = false;
		if (AudioContextConstructor) {
			const audioContext = new AudioContextConstructor();
			try {
				audioWorkletAvailable = Boolean(audioContext.audioWorklet);
			} finally {
				await audioContext.close();
			}
		}
		return {
			pluginVersion: window.app.plugins.manifests[pluginId]?.version ?? null,
			pluginEnabled: window.app.plugins.enabledPlugins.has(pluginId),
			audioWorkletAvailable,
			audioWorkletNodeAvailable
		};
	}, PLUGIN_ID);
	assert(await page.evaluate((vaultPath) => window.app.vault.adapter.getBasePath() === vaultPath, isolated.validationVault), "隔离Vault路径与预期不一致");
	assert(runtimeState.pluginEnabled, `测试 vault 中 ${PLUGIN_ID} 未加载`);
	assert(runtimeState.pluginVersion === manifest.version, `宿主插件版本不匹配：${runtimeState.pluginVersion ?? "未找到"}`);
	assert(runtimeState.audioWorkletAvailable, "Obsidian 宿主的 AudioContext.audioWorklet 不可用");
	assert(runtimeState.audioWorkletNodeAvailable, "Obsidian 宿主的 AudioWorkletNode 不可用");
	const runMeetingSense = () => verifyMeetingSense(page, {
		pluginId: PLUGIN_ID, getActiveSetting, getActivePanel, selectSettingOption,
		setViewportMode, viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR
	});
	if (process.argv.includes("--meetingsense-only")) {
		await setViewportMode(page, VIEWPORTS[0], "light");
		await openSettings(page);
		const meetingSense = await runMeetingSense();
		assert(pageErrors.length === 0, "MeetingSense 验收出现运行时错误");
		await writeFile(path.join(OUTPUT_DIR, "meetingsense-summary.json"), JSON.stringify({
			validationScope: "meetingsense-only", pluginVersion: manifest.version, meetingSense, runtimeErrors: pageErrors
		}, null, "\t"));
		console.log("MeetingSense 隔离验证通过。交付仍须运行完整 package。");
	} else if (process.argv.includes("--google-transcribe-only")) {
		const trustButton = page.locator(".modal-container.mod-confirmation:visible")
			.getByRole("button", { name: "信任仓库作者并启用插件", exact: true });
		if (await trustButton.count()) {
			await trustButton.click();
			await page.waitForFunction((pluginId) => Boolean(window.app.plugins.plugins[pluginId]), PLUGIN_ID);
			await page.evaluate(() => window.app.setting.close());
		}
		await setViewportMode(page, VIEWPORTS[0], "light");
		await openSettings(page);
		const googleTranscribeSettings = await verifyGoogleTranscribeSettings(page);
		assert(pageErrors.length === 0, "Google AI Studio UI 验收出现运行时错误");
		await writeFile(path.join(OUTPUT_DIR, "google-transcribe-summary.json"), JSON.stringify({
			validationScope: "google-transcribe-only", pluginVersion: manifest.version, googleTranscribeSettings, runtimeErrors: pageErrors
		}, null, "\t"));
		console.log("Google AI Studio 隔离 UI 验证通过。交付仍须运行完整 package。");
	} else if (process.argv.includes("--local-asr-only")) {
		await setViewportMode(page, VIEWPORTS[0], "light");
		await openSettings(page);
		const localAsrLifecycle = await verifyLocalAsrLifecycle(page, {
			pluginId: PLUGIN_ID, getActiveSetting, getActivePanel, setViewportMode,
			viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR
		});
		assert(pageErrors.length === 0, "本地ASR配置验收出现运行时错误");
		await writeFile(path.join(OUTPUT_DIR, "local-asr-summary.json"), JSON.stringify({
			validationScope: "local-asr-only", pluginVersion: manifest.version, localAsrLifecycle, runtimeErrors: pageErrors
		}, null, "\t"));
		console.log("本地ASR配置定向验证通过；交付仍须运行完整package。");
	} else if (process.env.ECHO_NOTES_VERIFY_WORKSPACE_ONLY === "1") {
		const trustButton = page.locator(".modal-container.mod-confirmation:visible").getByRole("button", { name: "信任仓库作者并启用插件", exact: true });
		try { await trustButton.waitFor({ state: "visible", timeout: 2000 }); } catch { /* The isolated Vault may already be trusted. */ }
		if (await trustButton.isVisible()) await trustButton.click();
		await page.waitForFunction((id) => Boolean(window.app.plugins.plugins[id]), PLUGIN_ID);
		const meetingWorkspaceIntegration = await verifyMeetingWorkspace(page, { pluginId: PLUGIN_ID, outputDir: OUTPUT_DIR, validationVault: isolated.validationVault, setViewportMode });
		const agentWorkspaceIntegration = await verifyWorkspaceAgentUi(page, { pluginId: PLUGIN_ID, validationVault: isolated.validationVault, outputDir: OUTPUT_DIR });
		workspaceOfflineFixture = agentWorkspaceIntegration.offlineFixture;
		assert(pageErrors.length === 0, `会议工作区验收出现运行时错误：${pageErrors.join(" | ")}`);
		await writeFile(path.join(OUTPUT_DIR, "workspace-ui.json"), JSON.stringify({ pluginVersion: manifest.version, generatedAt: new Date().toISOString(), meetingWorkspaceIntegration, runtimeErrors: pageErrors }, null, 2));
		console.log("会议工作区定向验收通过，完整交付仍需运行 package。");
	} else if (process.env.ECHO_NOTES_VERIFY_RECORDING_ONLY === "1") {
		await setViewportMode(page, VIEWPORTS[0], "light");
		await openSettings(page);
		const recordingStorageLayouts = await verifyRecordingStorageSettings(page, {
			pluginId: PLUGIN_ID, getActiveSetting, selectSettingOption, getActivePanel,
			setViewportMode, viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR
		});
		const recordingStorageIntegration = await verifyCoreRecordingStorage(page, PLUGIN_ID);
	const recordingSummaryIntegration = await verifyRecordingSummary(page, PLUGIN_ID);
		assert(pageErrors.length === 0, `录音存储验收出现运行时错误：${pageErrors.join(" | ")}`);
		await writeFile(path.join(OUTPUT_DIR, "recording-summary.json"), JSON.stringify({
			pluginVersion: manifest.version, obsidianVersion: obsidianAsar.version,
			generatedAt: new Date().toISOString(), durationMs: Date.now() - verificationStartedAt,
			recordingStorageLayouts, recordingStorageIntegration, recordingSummaryIntegration, runtimeErrors: pageErrors
		}, null, "\t"));
		console.log("录音存储定向验收通过；完整设置页验收需运行不带筛选变量的命令。");
	} else {
	const realtimeStatusLayout = await verifyRealtimeStatusIndicator(page);
	const gettingStartedLayouts = await verifyGettingStarted(page);
	const taskCenterLayouts = await captureTaskCenterLayouts(page);
	await setViewportMode(page, VIEWPORTS[0], "light");
	await openSettings(page);
	await verifyDeclarativeSettingsCompatibility(page);
	await verifySettingsSurface(page);
	await verifyIntroduction(page);
	await verifyTabs(page);
	await reopenSettings(page);
	const openAIOfficialSettings = await verifyOpenAIOfficialSettings(page);
	const openCodeGoSettings = await verifyOpenCodeGoSettings(page);
	const googleTranscribeSettings = await verifyGoogleTranscribeSettings(page);
	const responsiveSettingsLayouts = await verifySettingsLayout(page, {
		pluginId: PLUGIN_ID, outputDir: OUTPUT_DIR, getActivePanel, setViewportMode, viewports: VIEWPORTS
	});
	const localAsrLifecycle = await verifyLocalAsrLifecycle(page, { pluginId: PLUGIN_ID, getActiveSetting, getActivePanel, setViewportMode, viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR });
	const localOpenAISettings = await verifyLocalOpenAISettings(page);
	const meetingSense = await runMeetingSense();
	await verifySiliconFlowUpgradeModal(page);
	const aliyunUpgrade = await verifyAliyunUpgrade(page, { pluginId: PLUGIN_ID, setViewportMode, viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR });
	const recordingStorageLayouts = await verifyRecordingStorageSettings(page, {
		pluginId: PLUGIN_ID, getActiveSetting, selectSettingOption, getActivePanel,
		setViewportMode, viewports: VIEWPORTS, themes: THEMES, outputDir: OUTPUT_DIR
	});
	await verifySettingsHotkeyConflicts(page);
	await reopenSettings(page);
	await page.locator('[data-settings-stage="transcription"]').click();
	const controlAlignmentLayouts = await verifySettingsControlAlignment(page);

	await verifySurfaceAcrossViewports(page);
	const categorizedFieldLayouts = await verifyAllCategorizedFields(page);
	const compositeControlLayouts = await verifyCompositeControlLayouts(page);
	const diagnosticPackageLayouts = await verifyDiagnosticPackageUi(page);
	const screenshots = await captureViewports(page);
	const advancedCapabilityLayouts = await captureAdvancedCapabilityViewports(page);
	const templateLayouts = await verifyTemplateResponsiveLayouts(page);
	await verifyMemoryInitialization(page);
	const transcriptionEnhancementLayouts = await verifyTranscriptionEnhancementMarkdown(page);
	await verifyMemoryCheckpointResume(page, memoryProviderMock);
	const memoryReviewLayouts = await verifyMemoryReview(page);
	const memoryRelationLayouts = await verifyMemoryRelations(page);
	const memoryContextLayouts = await verifyMemoryContextPackage(page, memoryProviderMock);
	const meetingWorkspaceIntegration = await verifyMeetingWorkspace(page, { pluginId: PLUGIN_ID, outputDir: OUTPUT_DIR, validationVault: isolated.validationVault, setViewportMode });
		const agentWorkspaceIntegration = await verifyWorkspaceAgentUi(page, { pluginId: PLUGIN_ID, validationVault: isolated.validationVault, outputDir: OUTPUT_DIR });
		workspaceOfflineFixture = agentWorkspaceIntegration.offlineFixture;
	const recordingStorageIntegration = await verifyCoreRecordingStorage(page, PLUGIN_ID);
	const recordingSummaryIntegration = await verifyRecordingSummary(page, PLUGIN_ID);
	await verifySiliconFlowSettingsSaveFailure(page);
	const siliconFlowMockChain = await verifySiliconFlowMockChain(page, siliconFlowTranscriptionMock);
	await verifySiliconFlowModelPersistence(page);
	await verifySiliconFlowUpgradeUnload(page);
	assert(pageErrors.length === 0, `设置页出现运行时错误：${pageErrors.join(" | ")}`);

	const summary = {
		pluginVersion: manifest.version,
		runtimePluginVersion: runtimeState.pluginVersion,
		obsidianVersion: obsidianAsar.version,
		sourceProjectRoot: PROJECT_ROOT,
		validationEnvironment: "isolated-temporary-vault",
		generatedAt: new Date().toISOString(),
		durationMs: Date.now() - verificationStartedAt,
		meetingWorkspaceIntegration,
		semanticChecks: {
			openCodeGoSettings: true,
			googleTranscribeSettings: true,
			localOpenAISettings: true,
			meetingSense: true,
			localAsrLifecycle: true,
			recordingStorageSettings: true,
			recordingStorageIntegration: true,
			audioWorkletSupport: true,
			declarativeSettingsCompatibility: true,
			introduction: true,
			keyboardNavigation: true,
			ariaRelationships: true,
			renderStatePersistence: true,
			settingsControlAlignment: true,
			settingsCategorizedFieldSizing: true,
			settingsFeedbackSemantics: true,
			settingsApiKeyLinks: true,
			settingsCompositeControls: true,
			advancedCapabilities: true,
			diagnosticPackageUi: true,
			templateGrouping: true,
			memoryInitialization: true,
			transcriptionEnhancementMarkdown: true,
			transcriptionEnhancementMigration: true,
			transcriptionCandidateReview: true,
			memoryCheckpointResume: true,
			memoryReview: true,
			memoryRelations: true,
			memoryAggregations: true,
			memoryContextPackages: true,
			gettingStartedSidebar: true,
			gettingStartedNoModal: true,
			gettingStartedSettingsSpotlight: true,
			gettingStartedDismissal: true,
			realtimeStatusIndicator: true,
			taskCenterSections: true,
			taskCenterStatusIndicators: true,
			taskCenterResponsiveLayout: true,
			runtimeErrors: pageErrors.length
		},
		gettingStartedInitialLayouts: gettingStartedLayouts.initialLayouts,
		responsiveSettingsLayouts,
		openAIOfficialSettings,
		openCodeGoSettings,
		googleTranscribeSettings,
		recordingStorageLayouts,
		recordingStorageIntegration,
		recordingSummaryIntegration,
		siliconFlowMockChain,
		localOpenAISettings,
		meetingSense,
		aliyunUpgrade,
		localAsrLifecycle,
		gettingStartedGuideLayouts: gettingStartedLayouts.guideLayouts,
		gettingStartedSpotlightLayouts: gettingStartedLayouts.spotlightLayouts,
		realtimeStatusLayout,
		taskCenterLayouts,
		controlAlignmentLayouts,
		categorizedFieldLayouts,
		compositeControlLayouts,
		diagnosticPackageLayouts,
		screenshots,
		advancedCapabilityLayouts,
		templateLayouts,
		transcriptionEnhancementLayouts,
		memoryReviewLayouts,
		memoryRelationLayouts,
		memoryContextLayouts
	};
	await writeFile(
		path.join(OUTPUT_DIR, "summary.json"),
		`${JSON.stringify(summary, null, "\t")}\n`,
		"utf8"
	);

	console.log(`Echo Notes 设置页验证通过：Obsidian ${obsidianAsar.version}`);
	console.log(`耗时：${summary.durationMs} ms；新人边栏初始截图：${gettingStartedLayouts.initialLayouts.length} 张；新人阶段截图：${gettingStartedLayouts.guideLayouts.length} 张；配置 Spotlight 截图：${gettingStartedLayouts.spotlightLayouts.length} 张；任务中心截图：${taskCenterLayouts.length} 张；标准截图：${screenshots.length} 张；高级能力截图：${advancedCapabilityLayouts.length} 张；模板管理截图：${templateLayouts.length} 张；术语候选截图：${transcriptionEnhancementLayouts.length} 张；记忆候选审核截图：${memoryReviewLayouts.length} 张；记忆关系截图：${memoryRelationLayouts.length} 张；上下文包截图：${memoryContextLayouts.length} 张`);
	console.log(`截图与指标：${OUTPUT_DIR}`);
	}
} catch (error) {
	console.error(error instanceof Error ? error.stack : error);
	const failedPage = browser?.contexts().flatMap((context) => context.pages())
		.find((candidate) => candidate.url() === "app://obsidian.md/index.html");
	if (failedPage) {
		const failureState = await failedPage.evaluate(() => ({
			modals: [...document.querySelectorAll(".modal")].map((modal) => modal.innerText.slice(0, 1800)),
			settingsVisible: Boolean(document.querySelector(".modal.mod-settings")),
			settingsHeadings: [...document.querySelectorAll(".vertical-tab-header-group-title")].map((element) => element.textContent),
			pluginRootCount: document.querySelectorAll(".echo-notes-settings-intro").length,
			notices: [...document.querySelectorAll(".notice")].map((element) => element.textContent)
		})).catch(() => undefined);
		console.error(`隔离 UI 失败状态：${JSON.stringify(failureState)}`);
	}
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
	if (workspaceOfflineFixture) {
		try {
			await verifyWorkspaceOfflineReader(workspaceOfflineFixture, OUTPUT_DIR);
			console.log("隔离 Obsidian 完全退出后，独立读取器与策略撤销验证通过。");
		} catch (error) { console.error(error instanceof Error ? error.stack : error); process.exitCode = 1; }
	}
	await memoryProviderMock?.close().catch(() => undefined);
	await siliconFlowTranscriptionMock?.close().catch(() => undefined);
	await removeIsolatedProfile(isolatedProfile);
}
