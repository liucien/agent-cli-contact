import { describe, expect, it } from "vitest";
import type { Blueprint } from "@acc/contracts";
import { WorkflowRun, type Executor } from "./index.js";

const node = (id: string) => ({
  id,
  skillName: id,
  label: id,
  position: { x: 0, y: 0 },
  agent: { adapter: "pi" },
  confirmBeforeRun: false,
  bindings: [],
});

const blueprint: Blueprint = {
  id: "bp-sample",
  name: "完整需求",
  version: 1,
  nodes: [node("analyze"), node("code"), node("review"), node("test"), node("submit")],
  edges: [
    { id: "e1", source: "analyze", target: "code", kind: "flow" },
    { id: "e2", source: "code", target: "review", kind: "flow" },
    { id: "e3", source: "code", target: "test", kind: "flow" },
    { id: "e4", source: "review", target: "submit", kind: "flow" },
    { id: "e5", source: "test", target: "submit", kind: "flow" },
    { id: "e6", source: "review", target: "code", kind: "loop" },
    { id: "e7", source: "test", target: "code", kind: "loop" },
  ],
};

describe("图执行器", () => {
  it("Review 不通过沿回边重跑，第 2 轮通过后提交", async () => {
    let reviewRounds = 0;
    const executor: Executor = async ({ node: n }) => {
      if (n.id === "review") {
        reviewRounds += 1;
        return reviewRounds === 1
          ? {
              output: "发现问题",
              verdict: {
                pass: false,
                summary: "有阻塞问题",
                findings: [{ id: "f1", title: "空指针", detail: "", severity: "blocker", waived: false }],
              },
            }
          : { output: "通过", verdict: { pass: true, summary: "", findings: [] } };
      }
      if (n.id === "test") return { output: "通过", verdict: { pass: true, summary: "", findings: [] } };
      return { output: `${n.id} done` };
    };
    const run = new WorkflowRun(blueprint, "/tmp/wt", executor);
    const result = await run.start();
    expect(result.status).toBe("completed");
    expect(run.instances.filter((i) => i.nodeId === "code")).toHaveLength(2);
    expect(run.instances.filter((i) => i.nodeId === "review")).toHaveLength(2);
    expect(run.instances.filter((i) => i.nodeId === "submit")).toHaveLength(1);
    const codeRound2 = run.instances.find((i) => i.nodeId === "code" && i.round === 2);
    expect(codeRound2?.feedback).toContain("空指针");
  });

  it("豁免全部阻塞发现后判定视为通过", async () => {
    const executor: Executor = async ({ node: n }) => {
      if (n.id === "review" || n.id === "test") {
        return {
          output: "看似 bug",
          verdict: {
            pass: false,
            summary: "",
            findings: [
              { id: "f1", title: "业务允许的 case", detail: "", severity: "major", waived: true, waiveReason: "业务逻辑允许" },
            ],
          },
        };
      }
      return { output: "ok" };
    };
    const run = new WorkflowRun(blueprint, "/tmp/wt", executor);
    expect((await run.start()).status).toBe("completed");
    expect(run.instances.filter((i) => i.nodeId === "code")).toHaveLength(1);
  });

  it("循环超安全阀升级为 waiting_human", async () => {
    const executor: Executor = async ({ node: n }) => {
      if (n.id === "review") {
        return {
          output: "一直不过",
          verdict: {
            pass: false,
            summary: "",
            findings: [{ id: "f1", title: "问题", detail: "", severity: "blocker", waived: false }],
          },
        };
      }
      if (n.id === "test") return { output: "ok", verdict: { pass: true, summary: "", findings: [] } };
      return { output: "ok" };
    };
    const run = new WorkflowRun(blueprint, "/tmp/wt", executor, { maxRounds: 2 });
    expect((await run.start()).status).toBe("waiting_human");
  });
});
