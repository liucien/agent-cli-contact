import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
import { PiSession } from "./pi.js";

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

function parseVerdict(text: string) {
  const match = text.match(/```verdict\s*\n([\s\S]*?)```/);
  if (!match) return undefined;
  try {
    return VerdictSchema.parse(JSON.parse(match[1]));
  } catch {
    return undefined;
  }
}

/** 节点执行器：按 Skill 组装 prompt，交给 Pi RPC 会话执行 */
const executor: Executor = async ({ run, node, round, inputs, feedback }) => {
  const skills = loadSkills();
  const skill = skills.get(node.skillName);
  if (!skill) throw new Error(`找不到 Skill：${node.skillName}（检查 skills/ 目录）`);
  const parts = [skill.body];
  const inputText = Object.entries(inputs)
    .map(([k, v]) => `## 上游节点 ${k} 的产出\n${v}`)
    .join("\n\n");
  if (inputText) parts.push(inputText);
  if (feedback) parts.push(`## 上一轮判定反馈（第 ${round} 轮，请针对性修复）\n${feedback}`);
  if (skill.frontmatter.verdict) {
    parts.push(
      '完成后在回复末尾输出判定块，格式严格如下：\n```verdict\n{"pass": true, "summary": "一句话结论", "findings": [{"id": "f1", "title": "问题", "detail": "细节", "severity": "blocker|major|minor"}]}\n```',
    );
  }
  const session = new PiSession({
    cwd: run.worktreePath,
    provider: node.agent.provider ?? skill.frontmatter.agent?.provider,
    model: node.agent.model ?? skill.frontmatter.agent?.model,
  });
  try {
    const output = await session.prompt(parts.join("\n\n"));
    return { output, verdict: skill.frontmatter.verdict ? parseVerdict(output) : undefined };
  } finally {
    session.dispose();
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

const clients = new Set<WebSocket>();
function broadcast(message: unknown) {
  const text = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(text);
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
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[acc-daemon] http://127.0.0.1:${PORT}  skills=${SKILLS_DIR} repo=${REPO_DIR}`);
});
