import { z } from "zod";
import { parse as parseYaml } from "yaml";

/** Skill 积木：SKILL.md + 最小 frontmatter（2026-12-31 定版） */
export const SkillFrontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  /** 判定产出格式：是否要求 agent 给出 verdict（通过/不通过 + 发现列表） */
  verdict: z.boolean().default(false),
  permissions: z
    .object({
      files: z.array(z.string()).default([]),
      commands: z.array(z.string()).default([]),
      /** 插件动作级别上限：read / write / delete */
      actions: z.enum(["read", "write", "delete"]).default("read"),
    })
    .default({}),
  /** 可选 agent 偏好，如 { adapter: "pi", provider: "anthropic", model: "..." } */
  agent: z
    .object({
      adapter: z.string().optional(),
      provider: z.string().optional(),
      model: z.string().optional(),
    })
    .optional(),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface Skill {
  frontmatter: SkillFrontmatter;
  body: string;
  /** 来源路径（文件导入时） */
  source?: string;
}

export function parseSkillMd(text: string, source?: string): Skill {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) throw new Error("SKILL.md 缺少 frontmatter（--- ... ---）");
  const raw = parseYaml(match[1]) ?? {};
  const frontmatter = SkillFrontmatterSchema.parse(raw);
  return { frontmatter, body: match[2].trim(), source };
}

/** 单个发现（finding）：可被用户豁免「业务上允许存在」 */
export const FindingSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string().default(""),
  severity: z.enum(["blocker", "major", "minor"]).default("major"),
  waived: z.boolean().default(false),
  waiveReason: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const VerdictSchema = z.object({
  pass: z.boolean(),
  summary: z.string().default(""),
  findings: z.array(FindingSchema).default([]),
});
export type Verdict = z.infer<typeof VerdictSchema>;

/** 节点插件绑定（插件后置，数据模型先预留，避免返工） */
export const PluginBindingSchema = z.object({
  pluginId: z.string(),
  kind: z.enum(["trigger", "action"]),
  capability: z.string(),
  autorun: z.boolean().default(true),
  confirmBeforeRun: z.boolean().default(false),
});
export type PluginBinding = z.infer<typeof PluginBindingSchema>;

export const BlueprintNodeSchema = z.object({
  id: z.string(),
  skillName: z.string(),
  label: z.string(),
  position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
  agent: z
    .object({
      adapter: z.string().default("pi"),
      provider: z.string().optional(),
      model: z.string().optional(),
    })
    .default({ adapter: "pi" }),
  /** 执行前是否需要用户确认（确认只放在用户预设的节点上） */
  confirmBeforeRun: z.boolean().default(false),
  bindings: z.array(PluginBindingSchema).default([]),
});
export type BlueprintNode = z.infer<typeof BlueprintNodeSchema>;

export const BlueprintEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  /**
   * flow：正向推进（判定通过才放行下游）
   * loop：回边（判定不通过时回到目标节点重跑，带反馈）
   */
  kind: z.enum(["flow", "loop"]).default("flow"),
});
export type BlueprintEdge = z.infer<typeof BlueprintEdgeSchema>;

export const BlueprintSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number().default(1),
  nodes: z.array(BlueprintNodeSchema),
  edges: z.array(BlueprintEdgeSchema),
});
export type Blueprint = z.infer<typeof BlueprintSchema>;

export type NodeInstanceStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "waiting_human"
  | "skipped";

export interface NodeInstance {
  id: string;
  runId: string;
  nodeId: string;
  round: number;
  status: NodeInstanceStatus;
  output?: string;
  verdict?: Verdict;
  feedback?: string;
  /** PTY 终端会话 id（= instance id），界面据此接管终端 */
  terminalId?: string;
  startedAt?: string;
  finishedAt?: string;
}

export type RunStatus = "running" | "completed" | "waiting_human" | "failed" | "released";

export interface Run {
  id: string;
  blueprintId: string;
  worktreePath: string;
  status: RunStatus;
  createdAt: string;
  /** 中途放行（直接提交 PR）时记录未通过项与豁免理由 */
  releaseNote?: string;
}

export interface RunEvent {
  id: string;
  runId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  head: string;
}
