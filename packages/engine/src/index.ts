import type {
  Blueprint,
  BlueprintNode,
  Finding,
  NodeInstance,
  Run,
  RunEvent,
  Verdict,
} from "@acc/contracts";

/**
 * 图执行器（2026-12-31 定版语义）：
 * - 蓝图是图不是 DAG：flow 边正向推进，loop 边在判定不通过时回目标节点重跑；
 * - 每轮是一个新节点实例，历史不覆盖；
 * - 默认 agent 判定、自动循环；用户可豁免单个发现，或中途放行（直接提交 PR）；
 * - 循环上限只是可配置安全阀，超限升级为 waiting_human，不写死流程语义。
 */

export interface ExecContext {
  instanceId: string;
  run: Run;
  node: BlueprintNode;
  round: number;
  /** 上游 flow 节点的最新产出 */
  inputs: Record<string, string>;
  /** loop 回边带回的反馈（上一轮判定意见） */
  feedback?: string;
}

export interface ExecResult {
  output: string;
  verdict?: Verdict;
}

export type Executor = (ctx: ExecContext) => Promise<ExecResult>;

export interface EngineOptions {
  /** 安全阀：同一节点最大轮数，超限等用户介入（可配置，默认 5） */
  maxRounds?: number;
  onEvent?: (event: RunEvent) => void;
  onInstance?: (instance: NodeInstance) => void;
}

let seq = 0;
const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(++seq).toString(36)}`;
const now = () => new Date().toISOString();

export class WorkflowRun {
  readonly run: Run;
  readonly instances: NodeInstance[] = [];
  private readonly blueprint: Blueprint;
  private readonly executor: Executor;
  private readonly opts: Required<Pick<EngineOptions, "maxRounds">> & EngineOptions;
  private released = false;
  private readonly startedDownstream = new Set<string>();
  private resolveDone!: (run: Run) => void;
  readonly done: Promise<Run>;

  constructor(blueprint: Blueprint, worktreePath: string, executor: Executor, opts: EngineOptions = {}) {
    this.blueprint = blueprint;
    this.executor = executor;
    this.opts = { maxRounds: opts.maxRounds ?? 5, ...opts };
    this.run = {
      id: uid("run"),
      blueprintId: blueprint.id,
      worktreePath,
      status: "running",
      createdAt: now(),
    };
    this.done = new Promise((resolve) => (this.resolveDone = resolve));
  }

  private emit(type: string, payload: Record<string, unknown>) {
    this.opts.onEvent?.({ id: uid("evt"), runId: this.run.id, type, payload, createdAt: now() });
  }

  private latest(nodeId: string): NodeInstance | undefined {
    return [...this.instances].reverse().find((i) => i.nodeId === nodeId);
  }

  private flowPreds(nodeId: string): string[] {
    return this.blueprint.edges.filter((e) => e.kind === "flow" && e.target === nodeId).map((e) => e.source);
  }

  private loopTargets(nodeId: string): string[] {
    return this.blueprint.edges.filter((e) => e.kind === "loop" && e.source === nodeId).map((e) => e.target);
  }

  /** 豁免单个发现：业务上允许存在的看似 bug 的 case，不再阻塞循环 */
  waiveFinding(instanceId: string, findingId: string, reason: string): boolean {
    const inst = this.instances.find((i) => i.id === instanceId);
    const finding = inst?.verdict?.findings.find((f) => f.id === findingId);
    if (!inst || !finding) return false;
    finding.waived = true;
    finding.waiveReason = reason;
    this.emit("finding.waived", { instanceId, findingId, reason });
    return true;
  }

  /** 中途放行：不等所有轮次通过，直接提交 PR；未通过项与豁免理由随行 */
  release(note = ""): void {
    this.released = true;
    const open = this.instances
      .filter((i) => i.status === "failed" || i.status === "waiting_human")
      .flatMap((i) => i.verdict?.findings ?? []);
    const waived = this.instances.flatMap((i) => i.verdict?.findings.filter((f) => f.waived) ?? []);
    this.run.releaseNote = [
      note,
      ...open.filter((f) => !f.waived).map((f) => `未通过：${f.title}`),
      ...waived.map((f) => `已豁免：${f.title}（${f.waiveReason ?? ""}）`),
    ]
      .filter(Boolean)
      .join("\n");
    this.emit("run.released", { releaseNote: this.run.releaseNote });
  }

  private verdictPasses(verdict?: Verdict): boolean {
    if (!verdict) return true;
    if (verdict.pass) return true;
    const blocking = verdict.findings.filter((f) => !f.waived && f.severity !== "minor");
    return blocking.length === 0;
  }

  async start(): Promise<Run> {
    this.emit("run.started", { blueprintId: this.blueprint.id, worktreePath: this.run.worktreePath });
    const starts = this.blueprint.nodes.filter((n) => this.flowPreds(n.id).length === 0);
    await Promise.all(starts.map((n) => this.runNode(n, 1)));
    if (this.run.status === "running") {
      this.run.status = this.released ? "released" : "completed";
    }
    this.emit("run.finished", { status: this.run.status });
    this.resolveDone(this.run);
    return this.run;
  }

  private async runNode(node: BlueprintNode, round: number, feedback?: string): Promise<void> {
    if (round > this.opts.maxRounds && !this.released) {
      this.run.status = "waiting_human";
      this.emit("run.safety_valve", { nodeId: node.id, round, maxRounds: this.opts.maxRounds });
      return;
    }
    const instance: NodeInstance = {
      id: uid("inst"),
      runId: this.run.id,
      nodeId: node.id,
      round,
      status: "running",
      feedback,
      terminalId: undefined,
      startedAt: now(),
    };
    instance.terminalId = instance.id;
    this.instances.push(instance);
    this.opts.onInstance?.(instance);
    this.emit("node.started", { nodeId: node.id, instanceId: instance.id, round });

    const inputs: Record<string, string> = {};
    for (const pred of this.flowPreds(node.id)) {
      const latest = this.latest(pred);
      if (latest?.output) inputs[pred] = latest.output;
    }

    let result: ExecResult;
    try {
      result = await this.executor({ instanceId: instance.id, run: this.run, node, round, inputs, feedback });
    } catch (err) {
      instance.status = "failed";
      instance.output = err instanceof Error ? err.message : String(err);
      instance.finishedAt = now();
      this.opts.onInstance?.(instance);
      this.emit("node.error", { nodeId: node.id, instanceId: instance.id, error: instance.output });
      this.run.status = "failed";
      return;
    }

    instance.output = result.output;
    instance.verdict = result.verdict;
    instance.finishedAt = now();

    const passes = this.released || this.verdictPasses(result.verdict);
    instance.status = passes ? "passed" : "failed";
    this.opts.onInstance?.(instance);
    this.emit(passes ? "node.passed" : "node.failed", {
      nodeId: node.id,
      instanceId: instance.id,
      round,
      verdict: result.verdict ?? null,
    });

    if (!passes) {
      const targets = this.loopTargets(node.id);
      if (targets.length === 0) {
        this.run.status = "waiting_human";
        this.emit("run.waiting_human", { nodeId: node.id, reason: "判定不通过且无回边" });
        return;
      }
      const fb = formatFeedback(result.verdict);
      // 回边目标重跑（新一轮），其下游 flow 链随之重新推进
      await Promise.all(
        targets.map((tid) => {
          const target = this.blueprint.nodes.find((n) => n.id === tid)!;
          const nextRound = (this.latest(tid)?.round ?? 0) + 1;
          return this.runNode(target, nextRound, fb);
        }),
      );
      return;
    }

    // flow 下游：所有前置都通过（AND 汇合）才启动，避免重复启动
    const downstream = this.blueprint.edges
      .filter((e) => e.kind === "flow" && e.source === node.id)
      .map((e) => e.target);
    await Promise.all(
      downstream.map(async (tid) => {
        const preds = this.flowPreds(tid);
        const allPassed = preds.every((p) => this.latest(p)?.status === "passed");
        if (!allPassed) return;
        const key = `${tid}@${preds.map((p) => this.latest(p)?.round ?? 0).join(",")}`;
        if (this.startedDownstream.has(key)) return;
        this.startedDownstream.add(key);
        const target = this.blueprint.nodes.find((n) => n.id === tid)!;
        const nextRound = (this.latest(tid)?.round ?? 0) + 1;
        await this.runNode(target, nextRound);
      }),
    );
  }
}

function formatFeedback(verdict?: Verdict): string {
  if (!verdict) return "";
  const lines = verdict.findings
    .filter((f: Finding) => !f.waived)
    .map((f) => `- [${f.severity}] ${f.title}${f.detail ? `：${f.detail}` : ""}`);
  return [verdict.summary, ...lines].filter(Boolean).join("\n");
}
