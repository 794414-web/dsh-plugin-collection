# DeepSeek Harness 桌面插件合集

本仓库同步本地插件源码及第三方插件安装清单（2026-12-30）。不包含账号、密钥、个人配置、会话记录、缓存或 `node_modules`。

[下载当前仓库 ZIP](https://github.com/794414-web/dsh-plugin-collection/archive/refs/heads/main.zip) · [历史发布包](https://github.com/794414-web/dsh-plugin-collection/releases)

> 当前 main 是本地开发快照，不等于历史 Release，也不表示所有插件已经通过 DSH 安装验收。第三方清单的 enabled 表示采集时配置状态，不是推荐开启顺序。

## 本地插件

| 插件 | 版本 | 说明 |
|---|---|---|
| [会话接力](dsh-session-relay/) | 0.5.0 | 历史维护、任务记忆、分组策略与同会话目标续跑；自动续跑可能产生额外费用。 |
| [断流自动重试](dsh-stream-recovery/) | 1.4.0 | 有界重试、可取消的续跑及设置面板；不是无限重试。 |
| [星驰来源标识适配](dsh-xingchi-codex/) | 1.2.0 | 仅处理选定接入及精确 URL；不保证隐藏客户端身份。 |
| [QQ 安全恢复助手](qq-safe-recovery/) | 0.1.0 | 本地常见凭据脱敏与新会话准备，不绕过服务端安全策略。 |
| [Pirten WebSocket](pirten-ws/) | 1.0.0 | 旧版 DSH 0.3.0-rc.4 专用传输源码；本机安装链接已失效，未在当前 DSH 0.4 验证，不建议直接启用。 |

版本、兼容范围和采集状态见 [本地插件清单](local-plugins.json)。重复备份与旧版暂存目录不重复收录，以主工作目录为准。DSH 自带基础组件、Web、Desktop Host 和 Computer Use 随 DSH 获取，不重新分发安装目录。

## 安装与下载

1. 解压到长期保留的目录，阅读各插件说明，再通过 DSH 插件管理器按本地子目录安装。会话接力依赖 Node.js ≥22.19，可在其目录运行 `pnpm install --frozen-lockfile --ignore-scripts`。不要复制本机配置文件。
2. 第三方插件按 [plugins.json](plugins.json) 中的完整包名及精确版本从 npm 安装。部分插件还需额外程序或服务；本仓库不自动安装、启用或配置它们。
3. 仓库附带 9 个含顶层许可证、许可允许再分发的 npm 原包，保留原包内容；其余仅保留上游链接。运行 `python download.py` 可下载全部清单中的 npm 原包并检查 SHA-256，不会安装或执行插件。
4. [SHA256SUMS.txt](SHA256SUMS.txt) 覆盖当前仓库文件（不含自身和 Git 元数据）。在仓库根目录运行 `sha256sum -c SHA256SUMS.txt` 核对。

## 验证边界

本次同步执行会话接力、断流恢复和星驰的现有本地测试，QQ 做脱敏冒烟检查，Pirten 只做语法检查；结果详见 [同步验证说明](SYNC-20261230.md)。离线通过不等于真实模型网关、浏览器交互、付费请求或长期无人值守运行验收。

第三方当前安装版本的 npm 原包已按本机锁文件 SHA-512 校验，并记录 SHA-256。MemSearch 为历史清单项，当前未安装，保留原版本及原有校验值。第三方作品归各作者所有，适用各自许可证；未声明许可或缺少顶层许可文件的包不随仓库再分发。未对全部第三方代码进行安全审计。
