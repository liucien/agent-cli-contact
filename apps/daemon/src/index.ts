import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { WebSocketServer, WebSocket } from "ws";
import {
  BlueprintSchema,
  parseSkillMd,
  VerdictSchema,
  type Blueprint,
  type Skill,
  type WorktreeInfo,
} from "@acc/contracts";
import { WorkflowRun, type Executor } from "@acc/engine";
import { Store } from "./store.js";
import { TerminalManager, stripAnsiTail } from "./terminal.js";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.ACC_PORT ?? 4317);
const ROOT = resolve(process.cwd(), "../..");
const SKILLS_DIR = process.env.ACC_SKILLS_DIR ?? join(ROOT, "skills");
const REPO_DIR = process.env.ACC_REPO_DIR ?? ROOT;

const store = new Store(process.env.ACC_DB ?? join(ROOT, "data", "acc.db"));
const activeRuns = new Map<string, WorkflowRun>();

function loadSkills(): Map<string, Skill> {
  const skills = new Map<string, Skill>();
  if (!existsSync(SKILLS_DIR)) return skills;
  for (const entry of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    const file = entry.isDirectory() ? join(SKILLS_DIR, entry.name, "SKILL.md") : join(SKILLS_DIR, entry.name);
    if (!file.endsWith("SKILL.md") && !entry.name.endsWith(".md")) continue;
    if (!existsSync(file)) continue;
    try {
      const skill = parseSkillMd(readFileSync(file, "utf8"), file);
      skills.set(skill.frontmatter.name, skill);
    } catch (err) {
      console.error(`[skills] 跳过 ${file}:`, err instanceof Error ? err.message : err);
    }
  }
  return skills;
}

const clients = new Set<WebSocket>();
function broadcast(message: unknown) {
  const text = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(text);
  }
}

const terminals = new TerminalManager();
terminals.onMessage((msg) => broadcast(msg));

/** adapter → 终端启动命令；ACC_AGENT_CMD 可整体覆盖（自定义/测试用假 agent） */
function agentCommand(adapter: string, provider?: string, model?: string): string {
  if (process.env.ACC_AGENT_CMD) return process.env.ACC_AGENT_CMD;
  if (adapter === "claude") return model ? `claude --model ${model}` : "claude";
  if (adapter === "codex") return model ? `codex --model ${model}` : "codex";
  if (adapter === "copilot") return model ? `copilot --model ${model}` : "copilot";
  const args = ["pi"];
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  return args.join(" ");
}

/**
 * 节点执行器（PTY 终端接管为主，判定走约定标记）：
 * 在 PTY 里启动 agent CLI 并注入 Skill prompt，界面可实时看/接管；
 * agent 完成后把 verdict JSON 写到 ACC_VERDICT_FILE，引擎读文件判定推进。
 */
const executor: Executor = async ({ instanceId, run, node, round, inputs, feedback }) => {
  const skills = loadSkills();
  const skill = skills.get(node.skillName);
  if (!skill) throw new Error(`找不到 Skill：${node.skillName}（检查 skills/ 目录）`);
  const verdictDir = join(run.worktreePath, ".acc");
  mkdirSync(verdictDir, { recursive: true });
  const verdictFile = join(verdictDir, `verdict-${instanceId}.json`);
  const parts = [skill.body];
  const inputText = Object.entries(inputs)
    .map(([k, v]) => `## 上游节点 ${k} 的产出\n${v}`)
    .join("\n\n");
  if (inputText) parts.push(inputText);
  if (feedback) parts.push(`## 上一轮判定反馈（第 ${round} 轮，请针对性修复）\n${feedback}`);
  parts.push(
    [
      "## 完成标记（必须执行）",
      `全部完成后，把判定结果以 JSON 写入文件 ${verdictFile}（也可用环境变量 $ACC_VERDICT_FILE），格式严格如下：`,
      '{"pass": true, "summary": "一句话结论与产出摘要", "findings": [{"id": "f1", "title": "问题", "detail": "细节", "severity": "blocker|major|minor"}]}',
      skill.frontmatter.verdict
        ? "pass 表示本步骤判定是否通过；不通过时 findings 列出阻塞问题。"
        : "本步骤无判定门禁，pass 填 true，summary 写产出摘要，findings 填 []。",
      "写完该文件即视为本步骤完成，不要再等待确认。",
    ].join("\n"),
  );
  const adapter = node.agent.adapter ?? skill.frontmatter.agent?.adapter ?? "pi";
  terminals.start({
    id: instanceId,
    runId: run.id,
    nodeId: node.id,
    round,
    command: agentCommand(
      adapter,
      node.agent.provider ?? skill.frontmatter.agent?.provider,
      node.agent.model ?? skill.frontmatter.agent?.model,
    ),
    cwd: run.worktreePath,
    env: { ACC_INSTANCE_ID: instanceId, ACC_VERDICT_FILE: verdictFile },
  });
  broadcast({ kind: "terminal-started", terminal: terminals.get(instanceId) });
  await terminals.injectPrompt(instanceId, parts.join("\n\n"));

  const timeoutMs = Number(process.env.ACC_NODE_TIMEOUT_MS ?? 0);
  const started = Date.now();
  for (;;) {
    if (existsSync(verdictFile)) {
      try {
        const verdict = VerdictSchema.parse(JSON.parse(readFileSync(verdictFile, "utf8")));
        const tail = stripAnsiTail(terminals.buffer(instanceId), 2000);
        return { output: verdict.summary || tail, verdict };
      } catch {
        // 文件写了一半，等下一轮再读
      }
    }
    const info = terminals.get(instanceId);
    if (info?.status === "exited") {
      throw new Error(
        `agent 终端已退出（code=${info.exitCode}）且未写判定文件。终端尾部输出：\n${stripAnsiTail(terminals.buffer(instanceId))}`,
      );
    }
    if (timeoutMs > 0 && Date.now() - started > timeoutMs) {
      throw new Error(`节点执行超时（${timeoutMs}ms），终端保留可接管：${instanceId}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
};

async function listWorktrees(): Promise<WorktreeInfo[]> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", REPO_DIR, "worktree", "list", "--porcelain"]);
    const result: WorktreeInfo[] = [];
    let current: Partial<WorktreeInfo> = {};
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) current = { path: line.slice(9) };
      else if (line.startsWith("HEAD ")) current.head = line.slice(5, 12);
      else if (line.startsWith("branch ")) current.branch = line.slice(7).replace("refs/heads/", "");
      else if (line === "" && current.path) {
        result.push({ path: current.path, branch: current.branch ?? "(detached)", head: current.head ?? "" });
        current = {};
      }
    }
    if (current.path)
      result.push({ path: current.path, branch: current.branch ?? "(detached)", head: current.head ?? "" });
    return result;
  } catch {
    return [{ path: REPO_DIR, branch: "main", head: "" }];
  }
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

const server = createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.end();
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  try {
    if (path === "/health") return json(res, 200, { ok: true, service: "acc-daemon" });
    if (path === "/skills") {
      return json(res, 200, [...loadSkills().values()].map((s) => s.frontmatter));
    }
    if (path === "/worktrees") return json(res, 200, await listWorktrees());
    if (path === "/blueprints" && req.method === "GET") return json(res, 200, store.listBlueprints());
    if (path === "/blueprints" && req.method === "POST") {
      const bp = BlueprintSchema.parse(await readBody(req)) as Blueprint;
      store.saveBlueprint(bp);
      return json(res, 200, bp);
    }
    if (path === "/runs" && req.method === "GET") return json(res, 200, store.listRuns());
    if (path === "/runs" && req.method === "POST") {
      const body = await readBody(req);
      const bp = BlueprintSchema.parse(body.blueprint) as Blueprint;
      store.saveBlueprint(bp);
      const worktreePath = (body.worktreePath as string) ?? REPO_DIR;
      const workflow = new WorkflowRun(bp, worktreePath, executor, {
        maxRounds: (body.maxRounds as number | undefined) ?? 5,
        onEvent: (event) => {
          store.saveEvent(event);
          broadcast({ kind: "event", event });
        },
        onInstance: (instance) => {
          store.saveInstance(instance);
          broadcast({ kind: "instance", instance });
        },
      });
      activeRuns.set(workflow.run.id, workflow);
      store.saveRun(workflow.run);
      void workflow.start().then((run) => {
        store.saveRun(run);
        broadcast({ kind: "run", run });
      });
      return json(res, 201, workflow.run);
    }
    if (path === "/terminals" && req.method === "GET") return json(res, 200, terminals.list());
    const bufferMatch = path.match(/^\/terminals\/([^/]+)\/buffer$/);
    if (bufferMatch && req.method === "GET") {
      const info = terminals.get(bufferMatch[1]);
      if (!info) return json(res, 404, { error: "terminal 不存在" });
      return json(res, 200, { terminal: info, buffer: stripAnsiTail(terminals.buffer(bufferMatch[1]), 8000) });
    }
    const termMatch = path.match(/^\/terminals\/([^/]+)\/(input|resize|kill)$/);
    if (termMatch && req.method === "POST") {
      const [, termId, action] = termMatch;
      const body = await readBody(req);
      const ok =
        action === "input"
          ? terminals.write(termId, String(body.data ?? ""))
          : action === "resize"
            ? terminals.resize(termId, Number(body.cols ?? 120), Number(body.rows ?? 32))
            : terminals.kill(termId);
      return json(res, ok ? 200 : 404, { ok });
    }
    const runMatch = path.match(/^\/runs\/([^/]+)(\/(waive|release))?$/);
    if (runMatch) {
      const [, runId, , action] = runMatch;
      if (req.method === "GET") {
        const run = store.getRun(runId);
        if (!run) return json(res, 404, { error: "run 不存在" });
        return json(res, 200, { run, instances: store.listInstances(runId), events: store.listEvents(runId) });
      }
      if (req.method === "POST" && action === "waive") {
        const body = await readBody(req);
        const workflow = activeRuns.get(runId);
        const ok = workflow?.waiveFinding(
          body.instanceId as string,
          body.findingId as string,
          (body.reason as string) ?? "",
        );
        return json(res, ok ? 200 : 404, { ok: Boolean(ok) });
      }
      if (req.method === "POST" && action === "release") {
        const body = await readBody(req);
        const workflow = activeRuns.get(runId);
        if (!workflow) return json(res, 404, { error: "run 不在运行中" });
        workflow.release((body.note as string) ?? "");
        store.saveRun(workflow.run);
        return json(res, 200, workflow.run);
      }
    }
    return json(res, 404, { error: "not found" });
  } catch (err) {
    return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

const wss = new WebSocketServer({ server });
wss.on("connection", (socket) => {
  clients.add(socket);
  socket.on("close", () => clients.delete(socket));
  socket.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as {
        kind?: string;
        terminalId?: string;
        data?: string;
        cols?: number;
        rows?: number;
      };
      if (!msg.terminalId) return;
      if (msg.kind === "terminal-input") terminals.write(msg.terminalId, msg.data ?? "");
      else if (msg.kind === "terminal-resize") terminals.resize(msg.terminalId, msg.cols ?? 120, msg.rows ?? 32);
      else if (msg.kind === "terminal-attach") {
        socket.send(
          JSON.stringify({ kind: "terminal", terminalId: msg.terminalId, data: terminals.buffer(msg.terminalId) }),
        );
      }
    } catch {
      // 忽略非法消息
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[acc-daemon] http://127.0.0.1:${PORT}  skills=${SKILLS_DIR} repo=${REPO_DIR}`);
});
