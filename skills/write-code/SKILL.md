---
name: write-code
description: 按确认范围写代码
inputs: [scope]
outputs: [diff-summary]
verdict: false
permissions:
  actions: write
agent:
  adapter: pi
---

按范围清单实现。收到上一轮 Review/测试反馈时，针对性修复并说明改了什么。完成后总结变更文件与关键决策。
