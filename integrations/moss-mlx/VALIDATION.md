# MOSS jobs validation

Use Apple Silicon macOS and the verified environment described in [README.md](README.md). Run from the repository root. Use a fresh, private directory outside Obsidian for every clean-room test. Do not copy the runtime directory, tokens or user recordings. Never bind a port in use.

## 开发回归

```sh
set -eu
umask 077
python_bin="$HOME/.local/share/echo-notes-local-asr/test-install/moss-mlx/.venv/bin/python"
source_dir=integrations/moss-mlx
run_dir="$(mktemp -d)"
(cd "$source_dir" && "$python_bin" -B -m unittest discover -s tests -v)
(cd integrations/local-mlx-asr && "$python_bin" -B -m unittest discover -s tests -v)
"$python_bin" -IB "$source_dir/package_service.py" "$run_dir/moss-jobs-1.0.0.zip"
unzip -q "$run_dir/moss-jobs-1.0.0.zip" -d "$run_dir/service"
(cd "$run_dir/service" && ./start.sh && ./status.sh && ./stop.sh)
"$python_bin" -IB "$source_dir/tests/socket_validation.py" "$run_dir/service"
```

控制脚本的启动、就绪和关闭记录应指向同一 instance_id。socket_validation.py 从解压后的代码创建真实 18083 回环 HTTP 和一次性鉴权，调用 TypeScript Provider、文件适配器、上传、ffmpeg 和 Markdown 模板。第 4 段注入失败后，再次创建服务和客户端，验证服务实例及作业句柄均已轮换、此前 3 段不重复推理、第一场返回一份完整稿件、另 5 场 M4A 连续成功及收到保存确认后服务端清理。协议报告位于 $run_dir/protocol-report.json。此测试替换了模型推理，不评估自然语音识别率、真实多人归属或模型实际加载次数。

插件端能力响应、断点字段、暂停、恢复、旧句柄拒绝、时间轴、缺段与时长预检已纳入 tests/local-mlx-jobs-tests.ts。插件交付继续走完整 npm run package。

## 可选的真实模型检查

仅在资源允许且共享推理锁未占用时执行。不得通过降低资源门槛替代真实准入。

```sh
"$python_bin" -IB integrations/local-mlx-asr/validation/resource_guard.py \
  --report "$run_dir/real-admission.json" -- \
  "$python_bin" -IB "$source_dir/tests/real_model.py" "$run_dir/service"
```

拒绝准入时记录报告和原因，不将其计为识别通过。通过准入后，以 5 个合成短句分别验证调用和模型加载一次，不打印正文。只有经过授权及单独验证的长语音才能用于真实双小时会议和说话人质量验收。
