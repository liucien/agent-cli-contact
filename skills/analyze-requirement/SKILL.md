---
name: analyze-requirement
description: 分析需求，产出范围清单
inputs: [requirement]
outputs: [scope]
verdict: false
permissions:
  actions: read
agent:
  adapter: pi
---

读需求与相关代码，产出范围清单：要改什么、不改什么、验收标准、风险点。只分析，不写代码。
