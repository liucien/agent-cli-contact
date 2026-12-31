import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { spawn, type IPty } from "node-pty";

/**
 * node-pty 在 macOS 上靠 spawn-helper 拉起 PTY，pnpm 安装后该文件常丢执行位，
 * 直接 spawn 会报 posix_spawnp failed。启动前自愈：找到 helper 并补上 +x。
 */
function ensureSpawnHelperExecutable(): void {
  if (process.platform !== "darwin") return;
  try {
    const require = createRequire(import.meta.url);
    const pkgDir = dirname(require.resolve("node-pty/package.json"));
    const candidates = [
      join(pkgDir, "prebuilds", `darwin-${process.arch}`, "spawn-helper"),
      join(pkgDir, "build", "Release", "spawn-helper"),
    ];
    for (const file of candidates) {
      if (existsSync(file)) chmodSync(file, 0o755);
    }
  } catch {
    // 找不到就让 spawn 自己报错，错误会带到节点实例上
  }
}
ensureSpawnHelperExecutable();

/**
 * PTY 终端会话层（2026-12-31 定版：PTY 终端接管为主，判定走约定标记）。
 * 节点执行 = 在 PTY 里启动 agent CLI（Pi / Claude Code / Codex 都是终端程序），
 * 平台接管终端：界面可见、可打字接管；判定不靠读屏，agent 把 verdict JSON
 * 写到约定文件（环境变量 ACC_VERDICT_FILE），引擎监听文件推进流程。
 */

export interface TerminalInfo {
  id: string;
  runId: string;
  nodeId: string;
  round: number;
  command: string;
  cwd: string;
  status: "running" | "exited";
  exitCode?: number;
  startedAt: string;
}

interface Session extends TerminalInfo {
  pty: IPty;
  buffer: string;
  exitWaiters: Array<(code: number) => void>;
}

const BUFFER_CAP = 300_000;
type Listener = (msg: Record<string, unknown>) => void;

export class TerminalManager {
  private sessions = new Map<string, Session>();
  private listeners = new Set<Listener>();

  onMessage(listener: Listener): void {
    this.listeners.add(listener);
  }

  private emit(msg: Record<string, unknown>): void {
    for (const l of this.listeners) l(msg);
  }

  start(opts: {
    id: string;
    runId: string;
    nodeId: string;
    round: number;
    command: string;
    cwd: string;
    env?: Record<string, string>;
    cols?: number;
    rows?: number;
  }): TerminalInfo {
    const shell = process.env.SHELL ?? "/bin/zsh";
    const pty = spawn(shell, ["-lc", opts.command], {
      name: "xterm-256color",
      cols: opts.cols ?? 120,
      rows: opts.rows ?? 32,
      cwd: opts.cwd,
      env: { ...process.env, TERM: "xterm-256color", ...opts.env } as Record<string, string>,
    });
    const session: Session = {
      id: opts.id,
      runId: opts.runId,
      nodeId: opts.nodeId,
      round: opts.round,
      command: opts.command,
      cwd: opts.cwd,
      status: "running",
      startedAt: new Date().toISOString(),
      pty,
      buffer: "",
      exitWaiters: [],
    };
    pty.onData((data) => {
      session.buffer = (session.buffer + data).slice(-BUFFER_CAP);
      this.emit({ kind: "terminal", terminalId: session.id, data });
    });
    pty.onExit(({ exitCode }) => {
      session.status = "exited";
      session.exitCode = exitCode;
      this.emit({ kind: "terminal-exit", terminalId: session.id, exitCode });
      for (const w of session.exitWaiters) w(exitCode);
      session.exitWaiters = [];
    });
    this.sessions.set(session.id, session);
    this.emit({ kind: "terminal-started", terminal: this.info(session) });
    return this.info(session);
  }

  private info(s: Session): TerminalInfo {
    const { pty: _pty, buffer: _buffer, exitWaiters: _w, ...info } = s;
    return info;
  }

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((s) => this.info(s));
  }

  get(id: string): TerminalInfo | undefined {
    const s = this.sessions.get(id);
    return s ? this.info(s) : undefined;
  }

  buffer(id: string): string {
    return this.sessions.get(id)?.buffer ?? "";
  }

  write(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== "running") return false;
    s.pty.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== "running") return false;
    s.pty.resize(Math.max(20, cols), Math.max(5, rows));
    return true;
  }

  kill(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== "running") return false;
    s.pty.kill();
    return true;
  }

  /** 注入 prompt：等 TUI 就绪后用 bracketed paste 写入并回车 */
  async injectPrompt(id: string, prompt: string, delayMs = 1500): Promise<void> {
    await new Promise((r) => setTimeout(r, delayMs));
    this.write(id, `\x1b[200~${prompt}\x1b[201~`);
    await new Promise((r) => setTimeout(r, 300));
    this.write(id, "\r");
  }

  waitExit(id: string): Promise<number> {
    const s = this.sessions.get(id);
    if (!s) return Promise.resolve(-1);
    if (s.status === "exited") return Promise.resolve(s.exitCode ?? 0);
    return new Promise((resolve) => s.exitWaiters.push(resolve));
  }
}

/** 去掉 ANSI 转义，取终端输出尾部作产出摘要 */
export function stripAnsiTail(text: string, cap = 4000): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  return clean.slice(-cap).trim();
}
