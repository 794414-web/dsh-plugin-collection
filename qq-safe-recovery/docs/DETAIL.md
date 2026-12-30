# QQ 安全恢复助手

这个插件针对以下一类故障提供恢复入口：

> This session was stopped because it may contain a real secret or prohibited sensitive content.

## 做什么

- 在 Composer 下方提供 **安全检查**。
- 只在本机对当前草稿做常见凭据格式扫描：私钥、Bearer token、常见 API key、GitHub token、JWT 和带名字的凭据赋值。
- 可把匹配到的内容替换为 `[已脱敏]` 占位符。
- 可打开一个新会话，并把脱敏后的草稿带入；插件不会自动提交。
- 也可以直接清空当前草稿。
- 为 Agent 提供 `qq_safe_scan_text` 本地工具，返回脱敏副本，不向网络发送原文。

## 重要限制

这不是安全策略绕过插件。服务端仍可能因为内容本身违反平台政策而拒绝请求；插件无法也不应当把这类内容“伪装”成安全内容。对于没有识别出的密钥或敏感描述，请手动删除、抽象化或改写后再发送。

建议流程：**安全检查 → 脱敏草稿 → 新建安全会话 → 人工复核 → 手动发送**。
