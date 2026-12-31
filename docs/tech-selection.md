# Agent 工作流蓝图平台 — 技术选型（2026-12-31 定版）

> 已拍板（2026-12-31）：形态为 **daemon + Web UI 先行，Tauri 桌面壳后加**。
> 流程语义修正（2026-12-31，用户反馈）：汇合语义三选一太死板。真实工作流里 Review 与测试可以**反复走**：蓝图不是严格 DAG，必须支持回路边、节点重复执行（每轮是一个新实例，带上一轮反馈），退出循环由节点产出的判定（通过/不通过/需人看）决定；循环上限是可配置的安全阀，不是流程语义本身。
> 判定与放行（2026-12-31，用户拍板）：**默认 agent 判定、自动循环**；但用户可中途改判、直接提交 PR——业务逻辑里有些看似 bug 的 case 是允许存在的。引擎须支持：单个发现（finding）可标记为「允许存在/豁免」并记录理由与范围，豁免后不再阻塞循环、后续轮次不重复报；中途提交 PR 时，未通过项与豁免理由随 PR 描述一并带出，留审计记录。门禁是软的，人随时可放行。

> 依据已拍板设计：Skill 为核心、蓝图拖拽连线、左 worktree 右蓝图、多 worktree 并行、平级分叉汇合、中间插入、一键整理、节点详情弹窗、整步/选段移交到某节点的 agent、连接器是可自动运行的固定插件且一个节点可绑多个、自动化不打断。仓库：`liucien/agent-cli-contact`，直接在 `main` 开发，旧代码在 `v1`。

## 先说结论：推荐架构

**本地 daemon（引擎）与 UI 分离，TypeScript 全栈，pnpm monorepo。**

```
┌─────────────────────────────┐
│ UI（React + React Flow）     │  左 worktree / 右蓝图 / 节点弹窗 / 审批队列
└──────────────┬──────────────┘
               │ HTTP + WebSocket（localhost / Unix socket）
┌──────────────▼──────────────┐
│ Daemon（Node.js + TypeScript）│  常驻：工作流引擎、worktree 管理、
│                              │  agent 适配器、插件宿主、事件路由、审计
└──┬────────┬────────┬────────┘
   │        │        │
 SQLite   git CLI   插件子进程 / agent 子进程（Claude Code、Codex、Pi、通用 CLI）
（运行状态） （worktree） （JSON-RPC over stdio）
```

为什么 daemon 与 UI 必须分离：

1. **插件要自动运行、流程要自动化不打断**——UI 关掉后，PR comment 触发、轮询、长流程都得继续跑。引擎不能活在窗口里。
2. **与 Mac 本地 bot 中间件同一条线**——daemon 本身就是中间件：Muse、Codex、Pi、其他 PA 都只是它的客户端，权限与审计按客户端分开。UI 也只是其中一个客户端。
3. **壳可以后换**——先 Web UI，后加 Tauri 桌面壳，引擎一行不动。

## 分层选型

| 层 | 推荐 | 备选 | 理由 |
|---|---|---|---|
| 语言/仓库 | TypeScript + pnpm workspace monorepo | — | 旧 v1 就是 pnpm 多包（apps/web、apps/gateway、packages/contracts），延续这个结构；插件规范也是 JS/TS 优先 |
| UI 框架 | React + Vite | Svelte | 蓝图画布生态在 React 侧最成熟 |
| 蓝图画布 | React Flow（`@xyflow/react`） | 自研 Canvas / tldraw | 拖拽、端口连线、缩放平移、自定义节点/边、连接校验开箱即用；它只负责画与交互，不执行流程、不自动排版——执行与排版正是我们自己的核心 |
| 一键整理（自动排版） | ELK（`elkjs`，layered 算法，放 Web Worker） | dagre | 我们有平级分叉汇合、多端口、未来可能有分组节点，ELK 对复杂分支与端口支持明显强于 dagre；代价是体积大、异步 API，用 Worker 隔离即可 |
| UI 状态 | Zustand | Redux | 蓝图编辑是高频局部状态，Zustand 轻量且与 React Flow 配合常见 |
| 工作流引擎 | **自研图执行器**（支持回路与节点重复执行，事件溯源，状态落 SQLite） | Temporal / n8n 内嵌 | 分叉汇合、Review/测试反复循环、移交、审批节点、插件绑定都是自有语义；现成引擎要么太重（Temporal 需服务集群），要么语义对不上。引擎本质是状态机：节点实例（每轮一个）+ 事件日志，可暂停、可恢复、可重放；蓝图是图不是 DAG，回边是一等公民 |
| 存储 | SQLite（better-sqlite3）存运行/事件/审计/审批；文件存 Skill/蓝图模板 | 纯文件 / Postgres | 本地单机产品，SQLite 零运维、事务可靠；Skill 与模板用文件（Markdown/YAML）方便用户自己改、进 git、分享 |
| Skill 格式 | `SKILL.md`（YAML frontmatter 元数据 + Markdown 正文）+ 同目录可选脚本 | 纯 JSON/YAML | 与现有 Agent Skills 生态兼容，用户已有技能可直接导入；frontmatter 放结构化字段（输入/输出、权限、失败处理），正文放自然语言步骤 |
| 蓝图/模板格式 | JSON（节点、边、位置、绑定）+ schema 版本号 | YAML | 画布状态天然是 JSON；带版本号做迁移。分享时剥离凭据 |
| 校验 | Zod（内部）+ JSON Schema（插件 manifest 对外） | — | manifest 是对外规范，用 JSON Schema 让插件作者与生成 agent 都能校验 |
| Agent 适配 | 适配器接口 + 每 agent 一个实现：Claude Code（Agent SDK / CLI）、Codex（SDK / CLI）、Pi、通用 CLI | 只接一家 | 节点绑的是「某节点的 agent」，移交也按节点走，引擎只认统一接口：启动会话、发消息、流式事件、取消、恢复。SDK 不稳定处用 CLI 兜底，适配器隔离变化 |
| 插件运行时 | 每插件独立 Node 子进程，JSON-RPC over stdio，host 注入凭据 | 进程内加载 / MCP only | 崩溃隔离、自动重启、权限按 manifest 声明拦截；MCP 型与 CLI 包装型插件也统一成子进程协议。注意：Node 子进程不是真沙箱，权限靠 host 代理网络/文件/命令访问 + 审计，不能假装隔离 |
| Git/worktree | 直接调 git CLI（execa） | simple-git / libgit2 | worktree 增删、分支、状态、diff 都是 plumbing 命令，CLI 最全最稳；libgit2 对 worktree 支持不完整 |
| 终端（节点内看 agent 输出/交互） | xterm.js + node-pty（daemon 侧） | 只看日志流 | agent 偶尔需要人接管终端；MVP 可先只做流式日志，终端后加 |
| 凭据 | macOS Keychain（daemon 侧访问） | 明文配置文件 | 插件凭据不进蓝图文件、不落明文；UI 关掉后 daemon 仍需取凭据，所以不能只靠桌面壳的 safeStorage |
| 桌面壳 | **后加**：Tauri 2（轻量） | Electron | 先 Web UI 跑通引擎与蓝图；壳只负责窗口、托盘、通知、自启。Tauri 用系统 WebView，体积与内存明显小于 Electron，但要接受 WKWebView 差异与 Rust 侧少量代码；Electron 的好处是 Node 生态与渲染一致，代价是常驻内存——与「轻量」取向冲突 |

## MVP 切法（先跑通一条竖线）

1. Daemon + SQLite + 自研图引擎最小版：节点实例状态机、分叉汇合与回路重跑、判定/豁免/中途放行、审批节点、事件日志。
2. Web UI：左 worktree 列表、右 React Flow 蓝图、节点弹窗、一键整理（ELK）。
3. 一个 agent 适配器先行：**Pi（2026-12-31 已拍板）**，用 RPC 子进程模式接入（每会话一进程，隔离崩溃与 worktree；SDK 进程内嵌作为备选），跑通「分析→写代码→Review/测试反复循环→提交 PR」样本流程，真实 worktree 真实执行。Pi 可自由切换 LLM 供应商，与本地 bot 中间件同一条线。
4. Skill 格式 v0：SKILL.md + frontmatter，先支持用户手写导入。
5. 整步/选段移交。
6. 插件后置（2026-12-31 已拍板）：先不做插件宿主与连接器，核心循环跑通再说；但蓝图数据模型预留节点插件绑定字段（bindings），避免后加时返工。首个样本届时再定（候选 GitHub PR comment 链）。
7. 最后套 Tauri 壳：托盘、通知、自启、打包签名。

## 拍板记录（2026-12-31 全部定版）

1. ~~**形态**~~：已拍板 daemon + Web UI 先行、Tauri 后加（2026-12-31）。
2. ~~**流程语义**~~：已拍板（2026-12-31）。不做汇合三选一；分叉后可汇合，也可沿回边反复走 Review/测试，每轮生成新节点实例并携带反馈。默认 agent 判定自动循环，用户可中途改判/豁免单个发现/直接提交 PR（业务上允许存在的看似 bug 的 case 不阻塞，豁免理由随 PR 带出）。循环安全阀默认轮数待定，可配置。
3. ~~**首个 agent 适配器**~~：已拍板先接 **Pi**（2026-12-31），RPC 子进程模式；Claude Code / Codex 适配器后加，接口先定死。
4. ~~**Skill 最小格式**~~：已拍板 `SKILL.md` + 最小 frontmatter（2026-12-31）：`name`/`description`、`inputs`/`outputs`、`verdict`（判定+发现列表，自动循环与豁免的前提）、`permissions`、可选 `agent` 偏好；正文为用户自写的自然语言步骤。
5. ~~**首个插件样本**~~：已拍板先不做插件（2026-12-31），核心循环跑通再说；数据模型预留 bindings 字段，首个样本届时再定。

## 风险与诚实边界

- **插件沙箱**：Node 子进程 + host 代理只能做到「声明式权限 + 审计」，不是操作系统级隔离；第三方插件仍需用户批准权限后才装。
- **Agent SDK 变动**：各家 SDK/CLI 接口都在快速变，适配器层必须薄、带契约测试，CLI 兜底。
- **登录态**：OAuth/验证码必须人来过，插件生成流程里这一步不自动化。
- **worktree 清理**：并行任务的 worktree/分支回收策略要早定（合并后自动删、未合并保留并提示），否则磁盘与分支会堆积。
- **事件去重与幂等**：插件轮询/webhook 事件必须有稳定 ID 去重，动作执行要可重入，否则自动运行会重复发评论、重复触发流程。
