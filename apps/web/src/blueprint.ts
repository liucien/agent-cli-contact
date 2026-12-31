import type { Blueprint } from "@acc/contracts";

const node = (id: string, skillName: string, label: string, x: number, y: number) => ({
  id,
  skillName,
  label,
  position: { x, y },
  agent: { adapter: "pi" },
  confirmBeforeRun: false,
  bindings: [],
});

/** 样本蓝图：完整需求（Review/测试可反复循环回写代码） */
export const sampleBlueprint: Blueprint = {
  id: "bp-full-requirement",
  name: "完整需求",
  version: 1,
  nodes: [
    node("analyze", "analyze-requirement", "分析需求", 0, 160),
    node("code", "write-code", "写代码", 260, 160),
    node("review", "code-review", "Review", 520, 40),
    node("test", "run-tests", "测试", 520, 280),
    node("submit", "submit-pr", "提交 PR", 780, 160),
  ],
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
