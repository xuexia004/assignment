<div align="center">

# Paper Agent

**A local research workspace for evidence-grounded literature reviews**

从研究问题到可追溯的论文笔记与综合报告。

<code>v1.0.0</code> · Electron · React · TypeScript · Python · MCP

[快速开始](#quick-start) · [系统架构](#architecture) · [实验记录](#validation) · [完整文档](#documentation)

</div>

Paper Agent 是基于 MCP 的多源论文研究桌面应用。它将论文检索、候选排序、全文处理、Agent 分析与综合报告串联起来，并在本地工作区保留论文、执行事件、原文证据及研究历史，方便进一步阅读、复核和讨论。

## Features

| 能力 | 说明 |
| --- | --- |
| **Retrieve & rank** | arXiv、OpenAlex、Crossref 多源检索，去重、语义排序和 Agent Top-k 精选。 |
| **Read & analyze** | PDF 转 Markdown、全文分析、篇内证据检索及引用回查；不同策略支持独立对照。 |
| **Synthesize** | 生成单篇笔记和综合报告，保留来源、引用校验与部分失败状态。 |
| **Research workspace** | 阅读 PDF、Markdown 和研究报告，查看真实工具事件、阶段耗时及历史会话。 |
| **Configure & compare** | 可配置模型、来源、Top-k、并发、超时和研究方法；支持 Demo 与 Live 模式。 |

## Architecture

```mermaid
flowchart TD
    UI["Electron + React workspace"] -->|Preload / IPC| Main["Electron main"]
    Main -->|Loopback API| Service["Python local service"]
    Service --> Agent["MainAgent"]
    Agent --> Client["MCP Client"]
    Client --> Server["MCP Server"]
    Server --> Search["Search / rank / select papers"]
    Search --> Fulltext["PDF / Markdown preparation"]
    Fulltext --> Analyze["Research Analyst"]
    Analyze --> Report["Notes / research report"]
```

Renderer 通过受控的 preload API 与主进程通信，不直接持有本机服务 token。Python 服务运行在回环地址，通过官方 MCP Client/Server 执行研究任务。[架构与接口说明](docs/架构与接口.md)记录了进程边界、调用路径及安全设计。

## Quick start

### Windows 源码运行

需要 Python 3.11+、Node.js 22+ 和 npm。使用 PowerShell：

```powershell
git clone https://github.com/xuexia004/assignment.git
cd assignment
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\dev-desktop.ps1
```

配置、启动与打包细节见 [运行与验收](docs/运行与验收.md)；Windows 安装包及 macOS 当前验证状态见 [完整指南](USER_GUIDE.md#快速开始)。

### 先用 Demo，再使用 Live

```powershell
.\.venv-v2\Scripts\python.exe -X utf8 -m paper_agent.cli --mode demo --k 5
```

| Mode | Data & cost |
| --- | --- |
| Demo | 使用明确标记的合成资料和响应，不调用真实模型；仅验收工具链与业务流程。 |
| Live | 请求真实论文来源与模型，可能产生 API 用量；需配置 DeepSeek key，OpenAlex key 可选。 |

在应用设置中配置自己的模型密钥，不要提交 `.env`、`config.json` 或真实密钥。[密钥管理与服务说明](USER_GUIDE.md#本地保存-deepseek-与-openalex-key)。

## Validation

项目保留真实实验、控制组和负结果，区分工程通过与研究效果。以下为仓库记录中的历史测量，不代表本次 README 更新重新运行了实验。

| Evaluation | Recorded result | Evidence boundary |
| --- | --- | --- |
| 顺序 vs. 并行研究 | 257.77 s → 141.08 s（单次配对耗时下降 45.27%） | 相同三篇精选与 PDF；两次均为 preliminary notes，质量门槛未全部通过。 |
| 级联 vs. 原混合证据检索 | 98 篇新留出证据覆盖率 89.11%；独立检索计时减少 52.8% | 不是端到端研究提速；12 题纠正后 F1 为 57.81% vs. 60.72%。 |
| v1.0.0 工程验收 | Python 423 passed / 3 skipped；前端 17/17；Electron 18/18 | 历史交付记录；未重新生成 Windows 安装包或验证 macOS。 |

来源：[v1.0.0 交付说明](docs/v1.0.0-交付说明.md) · [并行实验记录](docs/并行优化真实实验_20261102.md) · [级联证据检索实测](docs/级联证据检索与版本缓存实测_20261107.md)。

### Development checks

```powershell
.\.venv-v2\Scripts\python.exe -X utf8 -m pytest -q
.\.venv-v2\Scripts\python.exe -m ruff check src tests scripts
npm run typecheck
npm run test:frontend
npm run test:electron
npm run build
```

桌面 E2E、真实研究与压力测试分别验收，详见 [检查与验收](USER_GUIDE.md#检查与验收)。

## Documentation

| Guide | Purpose |
| --- | --- |
| [完整使用与实验指南](USER_GUIDE.md) | 保留原 README 的配置细节、测试命令、历史结果与限制 |
| [架构与接口](docs/架构与接口.md) · [开发契约](docs/开发契约.md) | MCP、桌面服务与共享接口 |
| [运行与验收](docs/运行与验收.md) | 安装、运行、发布和验证 |
| [方法对照指南](docs/基线与新方法对照指南_20261107.md) | 基线、方法开关、输入指纹与复现实验 |
| [CHANGELOG](CHANGELOG.md) · [开发日志](docs/开发日志.md) | 版本历史与实验记录 |
| [分工计划](docs/分工计划.md) | 课程项目协作与模块职责 |

**复现提示：** 模型质量、真实论文相关性、原文覆盖率与端到端延迟必须单独测量。原始本机实验、模型缓存和用户历史不随 Git 提交；复现实验需要相应输入，无法获取的结果应保留为部分成功或失败。
