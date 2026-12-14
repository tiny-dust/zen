---
name: commit-helper
description: 用户要求起草提交说明或明确要求提交指定改动时使用。仅要求说明时保持只读。
triggers:
  - 提交代码
  - commit
  - commit message
---

# Commit Helper

根据工作区状态、暂存和未暂存差异确定本次范围，参考仓库提交风格。默认用一至两句英文说明变更原因和结果。仅在用户明确要求时执行对应的暂存或提交，保留无关改动。提交不包含推送授权。
