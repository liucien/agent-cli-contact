---
name: run-tests
description: 跑测试并验证功能，给出判定
inputs: [diff-summary]
outputs: [verdict]
verdict: true
permissions:
  actions: write
agent:
  adapter: pi
---

运行相关测试并做必要的手动验证。失败记为 finding（附失败输出摘要）；全部通过则 pass。
