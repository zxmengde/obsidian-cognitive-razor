# 运行数据备份与恢复

## 保护范围

在插件设置的「维护与备份」中点击「备份并重置」并确认。[主入口](../main.ts) 关闭工作台视图，停止运行时，再调用[备份与清理逻辑](../src/storage/maintenance.ts)。备份内容、排除项和私密文件约束见[备份保护范围](REQUIREMENTS.md#备份保护范围)。

## 快照布局

快照目录为插件目录下的 `data/backups/YYYYMMDD-HHmmss-SSS/`，时间使用 UTC，精确到毫秒。

| 快照内路径 | 内容 |
| --- | --- |
| `settings.json` | 从内存中的当前设置生成，可能含 API Key，须在本地私密保存 |
| `runtime/` | 按原相对路径复制 `data/` 下除 `backups/` 外的普通文件。没有运行文件时可缺少此目录 |
| `manifest.json` | `version` 为数字 `1`，`timestamp` 为目录时间戳，`files` 列出相对于 `data/` 的运行文件路径 |

维护代码逐项回读比对设置、运行文件和清单，全部通过后才清理以下目标。

- 文件为 `data/` 下的 `vectors.bin`、`vectors-meta.json`、`duplicate-pairs.json`、`queue-state.json`、`duplicate-merge-operations.json`。
- 目录为 `data/` 下的 `merge-drafts/` 以及可能残留的 `workflows/`、`cards/` 和 `vectors/`。

日志等其他文件既有快照副本，也保留在原位置。清理完成后，[运行时重置函数](../src/runtime.ts) 调用 `SettingsStore.resetToDefaults()` 保存默认设置。主入口在操作结束后尝试重新启动运行时。

## 中断恢复

复制或回读校验失败时，清理尚未开始，快照目录可能只有部分文件。清理期间中断则可能只剩部分活动文件，需要从完整快照人工恢复。插件不会在重启时自动回滚重置。当前重置函数没有检查保存默认设置返回的错误结果，完成提示出现后仍需核对设置是否已重置。

## 人工恢复

1. 禁用插件，另存当前插件目录的 `data.json` 和 `data/`，保留 `data/backups/`。
2. 选定一次完整快照，核对清单时间戳、`settings.json` 及 `files` 列出的每个副本。清单只记录路径，向量文件 `vectors.bin` 和 `vectors-meta.json` 需成对取自同一快照。
3. 将当前活动文件移到已另存的位置，把该快照的 `runtime/` 内容按清单路径还原到 `data/`，避免混入其他批次。将同批 `settings.json` 复制为插件根目录的 `data.json`。
4. **启用插件前**检查恢复后的 `data/queue-state.json`（如有）。未暂停的 `pending` 任务可能自动执行。需要先检查时，将根级 `paused` 设为 `true`。
5. 启用插件，核对设置、任务状态、向量和合并恢复记录。对照当前笔记与卡片正文检查路径和提交结果，再决定是否恢复队列或继续合并。
