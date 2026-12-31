import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * Pi 适配器：RPC 子进程模式（每会话一进程，2026-12-31 定版）。
 * 协议：stdin 发送 JSON 命令行，stdout 流式返回 JSON 事件行（严格 LF 分隔）。
 */
export interface PiSessionOptions {
  cwd: string;
  provider?: string;
  model?: string;
  /** pi 可执行文件，默认从 PATH 找 */
  command?: string;
  timeoutMs?: number;
}

export class PiSession {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private textParts: string[] = [];
  private waiters: Array<{ resolve: (text: string) => void; reject: (err: Error) => void }> = [];
  private exited = false;

  constructor(opts: PiSessionOptions) {
    const args = ["--mode", "rpc"];
    if (opts.provider) args.push("--provider", opts.provider);
    if (opts.model) args.push("--model", opts.model);
    this.proc = spawn(opts.command ?? "pi", args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.proc.on("error", (err) => this.failAll(err));
    this.proc.on("exit", (code) => {
      this.exited = true;
      if (this.waiters.length > 0) {
        this.failAll(new Error(`pi 进程退出（code=${code ?? "?"}），未收到完整回复`));
      }
    });
    this.timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  }

  private timeoutMs: number;

  private onData(chunk: string) {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      this.onEvent(event);
    }
  }

  private onEvent(event: Record<string, unknown>) {
    const type = event.type as string | undefined;
    // 兼容不同版本事件形状：文本增量 / 完整 assistant 消息
    const delta =
      (event.delta as string | undefined) ??
      ((event.assistantMessageEvent as Record<string, unknown> | undefined)?.delta as string | undefined);
    if (typeof delta === "string") this.textParts.push(delta);
    if (type === "message_end" || type === "agent_end" || type === "turn_end") {
      const message = event.message as Record<string, unknown> | undefined;
      const content = message?.content;
      if (Array.isArray(content)) {
        const text = content
          .filter((c) => (c as Record<string, unknown>).type === "text")
          .map((c) => (c as Record<string, unknown>).text as string)
          .join("");
        if (text) this.textParts = [text];
      }
    }
    if (type === "agent_end") {
      const text = this.textParts.join("");
      this.textParts = [];
      this.waiters.splice(0).forEach((w) => w.resolve(text));
    }
  }

  private failAll(err: Error) {
    this.waiters.splice(0).forEach((w) => w.reject(err));
  }

  private send(command: Record<string, unknown>) {
    if (this.exited) throw new Error("pi 会话已结束");
    this.proc.stdin.write(JSON.stringify(command) + "\n");
  }

  async prompt(message: string): Promise<string> {
    const result = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pi 响应超时")), this.timeoutMs);
      this.waiters.push({
        resolve: (t) => {
          clearTimeout(timer);
          resolve(t);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
    this.send({ type: "prompt", message });
    return result;
  }

  abort() {
    try {
      this.send({ type: "abort" });
    } catch {
      /* 已退出 */
    }
  }

  dispose() {
    this.abort();
    this.proc.kill();
  }
}
