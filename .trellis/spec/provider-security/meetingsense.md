# MeetingSense 同步转写契约

## 1. 适用范围

`offlineTranscription.provider === "meetingsense"` 使用独立的桌面 HTTPS 流式适配器。仅允许本地文件系统 Vault。常规请求仍按 Provider 合约处理。本机 OpenAI 兼容路径仍只允许回环。Obsidian 的普通请求接口不能同时满足流式请求体、禁跳转、可中断和严格限制上传目标的要求，所以 HTTPS 仅在该适配器内按需加载。

设置页只列六个离线服务商。选择「本地模型（OpenAI 兼容）」后，内网 SenseVoice 预设使用 `meetingsense` 身份。本机自定义模型即使 ID 相同也保持回环。旧版内网配置直接回显。切换时先完成上个配置的延迟保存，凭据和地址继续按运行时服务商隔离。重新进入本地模型时，只有上次明确选择内网且有对应配置时才恢复内网选项。上传预览始终说明录音将离开本机。

## 2. 调用入口

```ts
const baseUrl = getMeetingSenseBaseUrl(config.baseUrl);
if (!baseUrl) throw new Error("设备尚未获准使用该地址");
const credential = readMeetingSenseCredential(app.secretStorage, baseUrl);
if (!credential) throw new Error("缺少当前地址的个人密钥");
```

- `captureMeetingSenseRequest()` 在确认前冻结源文件、地址、模型、语言与随机凭据版本。确认、模型检查、上传、保存都检查同一任务和来源。密钥本身不参与指纹。
- `MeetingSenseProvider.transcribe(input)` 在用户确认后先请求 `GET /v1/models`，仅当 `data[].id` 包含 `sensevoice-meeting` 时才执行一次 `POST /v1/audio/transcriptions`。
- `publishMeetingSenseTranscript()` 使用 `TranscriptService.prepareMeetingSenseSave()` 封存候选与原稿基准。「仅重试保存」只能调用保存函数。新操作、归档匹配候选和插件卸载会使旧回调失效。

## 3. 配置、请求与返回值

- Obsidian 进程的 `ECHO_NOTES_MEETINGSENSE_ORIGINS` 为英文逗号分隔的精确 HTTPS 来源，不含路径和认证信息。缺省拒绝。设置接受来源或其 `/v1` 路径。TLS 要求有效证书，禁止 30x 跳转、禁用证书校验、隐式凭证和任意路径。
- SecretStorage 的 `echo-notes-transcription-api-key-meetingsense` 原子保存 `{baseUrl,apiKey,revision}`。更换地址清除原绑定。无归属的旧凭据不得补位。当前为本机或内网时，旧版明文与全局值不同时仅存入 `echo-notes-unbound-transcription-history`，该槽从不用于鉴权。Vault 中的偏好不能授予目标访问权限。
- 准入后使用个人 Bearer。表单仅含 `file`、`model=sensevoice-meeting`、`language=zh|auto`、`response_format=json`。文件名 `audio.<扩展名>`。总长度按头部、源文件和尾部字节数相加。上限 512 MiB，已知时长 0.3 至 7,200 秒，响应最多 16 MiB。
- `segments[].{start,end,speaker,text}` 映射为 `utterances`。时间单位为秒，保留毫秒、0 秒、重叠和长停顿。匿名标签按会议映射，缺失时不猜人。损坏或缺少发言段时保留可用全文和质量提示。每次只渲染一种结果。
- 任务中心持久化 `meetingSensePhase` 的 `checking`、`submitting`、`saving`，不持久化重试闭包或原始响应。检查来源的隐私字段、链接和录音身份。稿件标识为 `provider: meetingsense`，切换服务商后仍限制自动上传、纪要、双模型、记忆与诊断正文。`AgentExportPublisher` 排除受限会议，独立读取器在读取时再检查正文来源。

## 4. 错误与恢复

| 条件 | 行为 |
| --- | --- |
| 目标未批准、独立密钥缺失、非本地文件系统、私密或来源变化 | 不发送音频。自检没有网络请求 |
| 401/403、400、413、422、429 | 分别提示权限、参数、上限、解码或忙碌。没有自动重试、切分或替代服务 |
| 连接超过 10 秒、模型检查响应超过 30 秒 | 发送前失败 |
| 上传停滞 60 秒、提交后断开或 30 分钟等待超时 | `result_unknown`，先核对服务端。停止本地等待不表示远端取消 |
| 空响应、错误模型、无有效文本 | 失败并保留原稿。原始响应不进入日志 |
| 磁盘失败、手动修改、回链失败 | 区分本地保存、版本冲突和回链。已有稿件不得静默覆盖 |

## 5. 对照用例

- 正常输入为包含六人和重叠的一小时录音。模型检查一次、音频上传一次，保留末句。
- 最小输入为服务仅返回有效 `text`。稿件保留正文并明确指出结构化信息缺失。
- 异常输入包括伪装域名、未绑定的旧密钥、空白稿。对这些情况分别拒绝目标、拒绝凭据或拒绝写稿。

## 6. 验证入口

`npm test` 覆盖 `tests/meetingsense-*-tests.ts`、任务生命周期、转写保护和补齐。双身份模拟要让 B 先于 A 返回，再撤销 A，断言结果和授权互不串用。

`node scripts/verify-settings-ui.mjs --meetingsense-only` 在构建后从临时 Vault 验证六种界面组合、自检零请求、隐私重检、整场 TLS 上传、写盘故障、本地保存重试、回链及禁止外发。测试网关只在回环监听，临时证书仅被该测试连接信任。完整交付必须执行 `npm run package`。真实网段、账户隔离与会议质量须单列实测。

## 7. 易错实现

把 `segments` 当作文件切片会丢失跨段身份。按整场识别结果转换每个发言段，跨段复用同一编号映射。将通用时间格式直接用于发言会抹去小数秒。应在 MeetingSense 分支使用 `preciseTimestamp`，例如保留重叠边界 `00:01.5`。
