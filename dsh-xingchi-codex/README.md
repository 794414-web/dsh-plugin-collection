# 星驰 Codex 来源标识 1.2.0

在 **插件 → 星驰 Codex 来源标识** 中可启用或停用适配、勾选现有模型接入。保存仅更新本插件配置，重载后对整个配置中的新请求生效。未勾选的接入保持原始行为。已移除的接入会保留选择并标为不可用，直至手动取消。

对选中的接入（默认 `xingchiap`、`aaa`），且最终 URL 精确为 `https://api.xingchiapi.com/v1/responses` 或 `/v1/chat/completions` 的 POST 请求进行来源标识适配。不会实现客户端匿名或保证服务端无法识别。

## 实际处理

- 最终 fetch 边界设置 `originator: codex_cli_rs` 与 `User-Agent: codex_cli_rs/0.177.4`，包含 DSH/SDK 后加入的标识。
- 删除 `x-stainless-*`、`x-dsh-*`、`x-deepseek-harness-*` 请求头。
- 仅当明确来源字段值含 DSH/DeepSeek Harness/pi-ai/Stainless 时，移除 `http-referer`、`x-title`、`x-client-name/version`、`x-sdk-name/version`。
- 对规范 JSON 字符串中顶层 `metadata` 的 client/client_name/client_version/sdk/sdk_name/sdk_version/framework/framework_name，仅删除包含上述产品标识的字符串值。不清理未知字段。非规范 JSON、不能无损往返的数据、流式或 Request 自带请求体跳过此项。

## 保留与限制

保留 Authorization、会话/追踪/缓存关联、提示词、用户内容、工具定义和结果、模型参数、取消信号。TLS、HTTP 协议栈、请求顺序、重试和并发策略保持原行为。提示词及工具组合仍可能暴露 DSH 特征。

使用 AsyncLocalStorage 将处理范围限定到选定接入的异步推理流；安装一个可卸载的 fetch 包装器。其他接入、模型发现和其他 URL 不处理。若未来适配器提前捕获独立 fetch、改走 WebSocket 或其他传输，则不保证覆盖，需重新运行集成测试。User-Agent 版本固定，未验证它等于当前官方 Codex 的版本。

## 验证

`node --test index.test.js` 验证精确 URL、头清理、元数据保护、并发隔离、禁用、卸载和消费者停止。

`installed.integration.mjs` 必须用安装版 Electron 的 `ELECTRON_RUN_AS_NODE=1` 执行，并设置 `DSH_INSTALL_DIR`。测试使用安装版 Cordis/DSH/pi-ai/OpenAI SDK，通过测试专用重定向向本地 HTTP 服务器发送假凭据请求；不读取真实 API Key、不访问真实提供商。覆盖原始/处理后实际 HTTP 对比、两条选定路线、并发未选路线、会话接力组合、500 单次发送、取消和卸载。当前验证环境 DSH 0.3.0-rc.1。完整适配器测试覆盖 Responses；Chat Completions 的清理边界有单元验证，尚未单独做适配器端到端测试。
