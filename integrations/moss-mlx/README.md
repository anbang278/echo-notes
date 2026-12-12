# Echo Notes MOSS jobs 1.0.0

This optional Apple Silicon service adds resumable, local speaker-labelled transcription on an isolated port. It requires the already verified MOSS runtime and model. It never replaces the synchronous service and does not ship weights, credentials or a Python environment.

## 测试安装

在 Apple Silicon macOS 上将 ZIP 解压到独立普通目录（不要覆盖 18082 实例）。仅复用本机 `~/.local/share/echo-notes-local-asr/test-install/moss-mlx/` 的只读 Python 3.12 环境、模型和运行清单。依赖 MLX 0.32.5、mlx-audio 0.6.10、NumPy 2.5.5、FastAPI 0.168.0、uvicorn 0.56.0 以及 /opt/homebrew/bin/ffmpeg 7.1.1。启动验算模型修订 10304d926740cf5a5cee05a268086e3265197910 及 13 个文件，推理进程在禁网沙箱内独占共享推理锁。内存不足或其他服务正占用模型时保留已有分段，再次继续。

## 启动

```sh
/bin/sh ./start.sh
```

- 首次启动在此目录创建权限为 0700 的 .runtime。运行 `/bin/sh ./copy-key.sh` 将本实例密钥复制到剪贴板，粘贴到测试库 Echo Notes 的本地模型 API Key 后清空剪贴板。请先确保原服务的密钥可以恢复。不要发送或记录密钥。
- 选择「本地模型（OpenAI 兼容）」，地址 `http://127.0.0.1:18083/v1`，模型 `OpenMOSS-Team/MOSS-Transcribe-Diarize`，关闭热词和背景增强。仅支持回环协议 1 作业，拒绝缺失身份信息和旧实例请求，不支持直接 multipart 请求。
- 若启用自动启停，工作目录填本包解压位置，命令分别为 `/bin/sh ./start.sh`、`/bin/sh ./stop.sh`，就绪地址 `http://127.0.0.1:18083/health`。先停止手动启动的实例再测试自动启动。查询用 `/bin/sh ./status.sh`。
- 停止用 `/bin/sh ./stop.sh`，只停止本目录启动且当前空闲、实例和进程均可核验的服务。回退时恢复之前的地址、模型、独立密钥和启停配置。不要删除未保存的结果。

## 处理范围与本地存储

音频经本机 HTTP 按块上传。整场上限 1 GiB、8 小时，单窗不超过 30 分钟，较长录音按约 20 分钟低能量分段，两侧各最多 2 秒上下文。超过输入限制直接失败。时长上限是保护限制，实际可用长度受设备和模型资源影响。跨段只合并有共同语音证据的匿名编号，低置信度、疑似漏转和异常重复仅供核对。

未传完的音频保留 30 分钟，终态、暂停和服务重启后的未完成作业移除已传完整音频及 PCM。恢复时可能再次传给本机服务，先核对音频摘要，继续首个未完成段。作业和已完成分段含敏感正文，以明文保存在 .runtime/jobs，保存确认后删除，未确认的结果、断点和失败作业最长保留 7 天（启动和运行时清理）。损坏、无法验证的目录不自动恢复或删除，请自行离线检查。停止服务会释放模型，但不会清空断点。只在本机私有、未同步目录使用。作业接口不自动调用任何云端服务。纪要和 AI 分析另行遵循插件设置。
