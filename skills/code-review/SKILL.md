---
name: code-review
description: 审查代码变更，给出判定
inputs: [diff-summary]
outputs: [verdict]
verdict: true
permissions:
  actions: read
agent:
  adapter: pi
---

审查当前 worktree 的变更：正确性、边界 case、与需求范围是否一致。每个问题记为一个 finding 并标 severity；无阻塞问题则 pass。
