---
description: 生成最近的改动小结（后面可以写天数，比如 /digest 14）
---
请给当前项目写一份最近改动的小结。

- 时间范围：最近 $ARGUMENTS 天（如果前面是空的，就按 7 天）。
- 先用 git_changes 工具拿到改动数据，repo 参数传当前项目文件夹的完整路径。
- 按 change-summary 技能里的格式写。
