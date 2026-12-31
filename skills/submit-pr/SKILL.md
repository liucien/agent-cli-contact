---
name: submit-pr
description: 提交 PR，附判定与豁免说明
inputs: [verdict]
outputs: [pr-url]
verdict: false
permissions:
  actions: write
agent:
  adapter: pi
---

整理提交信息并创建 PR。PR 描述包含：变更摘要、Review/测试结论、未通过项与豁免理由（如有）。
