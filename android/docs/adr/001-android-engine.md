# ADR 001：Android 双层引擎架构设计

## 架构决策

Android 端采用 **React / Capacitor 界面层 + Kotlin 原生协调引擎 + QuickJS 同源规则内核** 的分层架构：

- **QuickJS 规则内核（`CompilerRuntime.kt`）**：直接运行与桌面端 SHA-256 锁定的纯函数模块，负责提示词编译（v3 布局 + v4 上下文策略）、上下文收集、准备阶段门禁、候选解析、质量报告与正文拒答/格式检查。
- **Kotlin 原生引擎（`Engine.kt` 及各原生 Service）**：负责单线程命令调度、SQLite WAL 持久化、幂等命令回执、OkHttp 流式传输与退避重连、Android 前台任务服务与通知、Keystore 硬件级凭据加密、流式 ZIP 归档与 PNG 角色卡解码。

## 为什么采用双层设计

1. **零重复维护，规则跨端绝对一致**：所有核心创作逻辑、提示词编译与校验契约只维护一份纯 ESM 源码，桌面端与 Android 端通过哈希清单严格锁死同一版本，杜绝“双端行为漂移”。
2. **原生级性能与稳定性**：数据库事务、大文件流式 ZIP、HTTP/SSE 网络重连、系统文件选择器（SAF）和后台保活均运行在原生 Kotlin/JVM 线程中，无需臃肿的 Node 仿真层。
3. **严格资源隔离**：QuickJS 实例显式约束 128 MiB 堆上限、1 MiB 栈上限与 15 秒单次执行超时；网络与大文件 I/O 在 `Dispatchers.IO` 执行，状态提交统一回到单引擎调度线程，保证并发安全。

## 纯模块适配边界

移动编译器构建脚本（`android/tools/build-engine.mjs`）以显式白名单方式完成无 Node 依赖封装：

- `node:crypto` 的 SHA-256 映射到 `@noble/hashes` 锁定版本；UUID 由 Kotlin 宿主通过受控绑定注入。
- `Buffer.byteLength` 映射到严格 UTF-8 编码实现，正确处理 Unicode 代理对。
- 构建产物 `manifest.json` 独立记录来源哈希、移动适配哈希与拒答规则哈希，任何未知宿主依赖在构建期直接报错拦截。

## 数据与跨端互通设计

- **SQLite WAL 分表视图**：分离作品核心视图、章节摘要视图、流式输出缓冲、内容寻址消息块与命令回执表；大字段自动分块读取避免 `CursorWindow` 溢出，写入采用事务内 `UPDATE/INSERT` 保护外键与级联完整性。
- **确定性 ZIP 双向互通**：导出包同时包含标准作品目录结构、全量 SHA-256 校验清单、绑定预设快照与世界书修订，可在 Windows / Linux 桌面端与 Android 端之间无损双向导入导出。
