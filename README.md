# Agent 工作流蓝图平台

以 **Skill 为核心**的工作步骤积木平台：步骤由用户自己定义、自由组合，连接器只是附带功能。

> 自 2026-12-31 起直接在 `main` 分支开发该平台；旧代码保存在 `v1` 分支。后续该平台的内容都放在本仓库。

## 核心定位（已拍板）

- 界面类似虚幻引擎蓝图：拖拽节点连线；左 worktree、右蓝图两列布局，蓝图为主视图（导图因无法拖拽连接被否决）
- 多个 worktree 并行跑多个任务；同级分叉并行、汇合；中间插入；一键整理；节点详情弹窗（Modal）
- 小需求一步直达、不走全流程；事件可触发步骤（如 GitHub 被 comment 直接触发 review）
- 需求来源不限 Jira，代码托管不限 GitHub（GitLab/SVN 等）
- 移交分整步与选段两种，目标都是蓝图里某个节点的 agent
- 连接器是与 Mac 本地 bot 中间件解耦的固定插件，装好自动运行，一个节点可绑多个插件
- 平台原则：自动化运行，不一直被打断；确认只放在用户预设的节点上

## 文档

- [设计稿](docs/agent-workflow-blueprint-design.md)
- [讨论记录](docs/agent-workflow-blocks-idea.md)
- [待定项建议稿](docs/blueprint-decisions-2026-12-30.md)
- [技术选型（2026-12-31 定版）](docs/tech-selection.md)：daemon + Web UI 先行、Tauri 后加；React Flow 蓝图 + ELK 一键整理；自研图引擎（Review/测试可反复循环，默认 agent 判定自动循环，用户可豁免发现/中途提交 PR）；首个 agent 适配器 Pi；Skill 为 `SKILL.md` + 最小 frontmatter；插件后置，核心循环先行

## 开发（骨架已搭，2026-12-31）

```bash
pnpm install
pnpm dev          # daemon :4317 + Web UI :4318 并行启动
pnpm typecheck && pnpm test && pnpm build
```

- `apps/daemon`：本地常驻引擎服务（HTTP + WebSocket，SQLite 存运行/事件/审计，Pi RPC 子进程适配器）
- `apps/web`：左 worktree、右蓝图（React Flow + ELK 一键整理），节点详情、运行状态、豁免/中途提交入口
- `packages/contracts`：蓝图/Skill/判定等共享类型与 `SKILL.md` 解析
- `packages/engine`：自研图执行器（flow/loop 边、每轮新实例、判定自动循环、豁免、中途放行、安全阀）
- `skills/`：样本 Skill（分析需求/写代码/Review/测试/提交 PR），`SKILL.md` + 最小 frontmatter

## 待拍板

1. 整步移交接管方式（建议：先确认一句再动手，选段移交直接答）
2. 与 Mac 本地 bot 中间件是否合并
3. 循环安全阀默认轮数（可配置）

## 同类开源（2026-12-30 调研）

最接近的是 Fusion（多 agent、每任务独立 worktree、可视化工作流、人工审批门）与 Archon（YAML DAG、同层并发、独立 worktree，无蓝图拖拽）；另有 agent-workflow、Iterion、n8n/Dify/Langflow。

本设计的差异点——Skill 由用户自定义、一个节点绑多个插件、整步/选段两种移交、一键整理——尚未被现成产品覆盖。
