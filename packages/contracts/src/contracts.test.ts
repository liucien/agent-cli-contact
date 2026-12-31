import { describe, expect, it } from "vitest";
import { parseSkillMd } from "./index.js";

describe("SKILL.md 解析", () => {
  it("解析最小 frontmatter 与正文", () => {
    const skill = parseSkillMd(`---
name: code-review
description: 审查代码变更
inputs: [diff]
outputs: [verdict]
verdict: true
permissions:
  actions: read
agent:
  adapter: pi
---

按清单审查，输出判定。`);
    expect(skill.frontmatter.name).toBe("code-review");
    expect(skill.frontmatter.verdict).toBe(true);
    expect(skill.frontmatter.permissions.actions).toBe("read");
    expect(skill.body).toContain("按清单审查");
  });
});
