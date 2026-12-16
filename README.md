# DeepSeek Harness 桌面插件合集

[下载合集 ZIP](https://github.com/794414-web/dsh-plugin-collection/releases/download/v1.1.0/DSH-plugins-v1.1.0.zip) · [发布页](https://github.com/794414-web/dsh-plugin-collection/releases/tag/v1.1.0)

本次收录 DSH 0.3.0-rc.1 桌面环境的 16 个外装插件包（15 个启用；MemSearch 保留安装但未启用）。客户端自带的基础组件、Web 界面、Desktop Host 和 Computer Use 随 DSH 获取。未附个人配置、账号或会话数据。

## 先选需要的插件

- [断流自动重试 1.1.0](dsh-stream-recovery/) 支持分段等待和失败后续跑。重试可能增加模型费用。
- [会话接力 0.1.5](dsh-session-relay/) 默认管理 xingchiap 接入。**原生压缩与 billion-context 0.1.219 存在冲突**，需要接力压缩时请选择原生压缩并用 `/relay status` 检查。

- [星驰 Codex 来源标识 1.1.0](dsh-xingchi-codex/) 清理选定星驰推理请求的显式客户端和 SDK 标识；不保证隐藏客户端。保留提示词、工具、会话关联与原有传输行为。

## 本次更新

新增完整星驰插件源码及验证测试。9 项单元测试和 7 项安装版本地 HTTP 集成测试通过；未对星驰服务端进行身份识别测试。三个本地插件按当前磁盘文件同步，第三方版本与上一版一致。

## 如何安装

1. 解压到准备长期保留的目录。自制插件可请 DSH 按本地目录安装，提供上面对应子目录的绝对路径。会话接力需要 Node.js ≥22.19 和依赖，可先在其目录运行 `pnpm install --frozen-lockfile --ignore-scripts`。
2. 第三方插件可复制下表完整包名和版本，请 DSH 从 npm 按指定版本安装。先阅读上游说明，按需逐个启用。部分插件还需要下载依赖、外部程序或自行配置服务。
3. ZIP 随附 9 个保留许可证的 npm 原包。若想下载全部 13 个第三方原包，在解压目录运行 `python download.py`。脚本从 npm 补齐缺失文件，逐一核对 [SHA-256](plugins.json)，不安装或执行插件。GitHub 的 Source code 压缩包不含第三方原包，也可用同一脚本下载。

## 第三方插件

| npm 安装规格 | 许可证声明 | 原包 | 合集 ZIP |
|---|---|---|---|
| `billion-context@0.1.219` | MIT | [下载](https://registry.npmjs.org/billion-context/-/billion-context-0.1.219.tgz) | 内含 |
| `brooks-lint@2.1.1` | MIT | [下载](https://registry.npmjs.org/brooks-lint/-/brooks-lint-2.1.1.tgz) | 内含 |
| `@wxg-prc-cpg/browser-skill-dsh-plugin@0.6.0` | MIT | [下载](https://registry.npmjs.org/@wxg-prc-cpg/browser-skill-dsh-plugin/-/browser-skill-dsh-plugin-0.6.0.tgz) | 内含 |
| `@nanmicoder/dsh-agent-teams@0.1.34` | MIT | [下载](https://registry.npmjs.org/@nanmicoder/dsh-agent-teams/-/dsh-agent-teams-0.1.34.tgz) | 内含 |
| `dsh-blender-plugin@3.0.6` | BSD-3-Clause | [下载](https://registry.npmjs.org/dsh-blender-plugin/-/dsh-blender-plugin-3.0.6.tgz) | 内含 |
| `dsh-context@0.94.1` | Apache-2.0 | [下载](https://registry.npmjs.org/dsh-context/-/dsh-context-0.94.1.tgz) | 内含 |
| `@meiyukichan/dsh-magica-imp-lark@0.2.1-alpha.4` | MIT | [下载](https://registry.npmjs.org/@meiyukichan/dsh-magica-imp-lark/-/dsh-magica-imp-lark-0.2.1-alpha.4.tgz) | 从 npm 获取 |
| `dsh-mobile@0.9.16` | Apache-2.0 | [下载](https://registry.npmjs.org/dsh-mobile/-/dsh-mobile-0.9.16.tgz) | 内含 |
| `@linxin666/dsh-web-all@0.4.26` | Apache-2.0 | [下载](https://registry.npmjs.org/@linxin666/dsh-web-all/-/dsh-web-all-0.4.26.tgz) | 内含 |
| `@wxg-prc-cpg/dsh-weknora@0.1.0` | MIT | [下载](https://registry.npmjs.org/@wxg-prc-cpg/dsh-weknora/-/dsh-weknora-0.1.0.tgz) | 从 npm 获取 |
| `dshmarket@1.88.1` | MIT | [下载](https://registry.npmjs.org/dshmarket/-/dshmarket-1.88.1.tgz) | 内含 |
| `@vectorize-io/hindsight-coding-agents@0.9.1` | 未声明 | [下载](https://registry.npmjs.org/@vectorize-io/hindsight-coding-agents/-/hindsight-coding-agents-0.9.1.tgz) | 从 npm 获取 |
| `@zilliz/memsearch-dsh@0.1.13` | MIT | [下载](https://registry.npmjs.org/@zilliz/memsearch-dsh/-/memsearch-dsh-0.1.13.tgz) | 从 npm 获取 |

第三方作品归各作者所有，适用各自的授权条款。未声明许可或缺少顶层许可文件的包仅链接至上游。安装包经 npm SHA-512 校验，未对所有第三方代码做安全审计。
