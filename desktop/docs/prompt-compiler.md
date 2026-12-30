# 提示词编译、缓存布局与审计说明

本文档说明《龙娘代写》的核心技术优势之一：**独立纯函数提示词编译引擎**、**缓存优先的消息布局（v3 + 上下文策略 v4）**、**多协议流式用量采集**与**全透明 11 区块提示词审计机制**。

## 1. 独立纯编译边界与确定性保障

提示词编译由 [packages/prompt-compiler](../packages/prompt-compiler/index.mjs) 独立承担，并通过 AST 静态边界校验与桌面、Android 共享同一套实现：

- **显式冻结合同**：通过 `compilePrompt` / `compilePromptRequest`（`contractVersion: 'prompt-compile-v1'`）接收完整冻结快照、预设修订、模型配置与显式传入的 `environment`（固定 ISO 时间与整数 `randomSeed`），确保相同输入在任何平台、任何时间都产出完全一致的提示词。
- **严格入口校验**：[contract.mjs](../packages/prompt-compiler/contract.mjs) 自动拦截未知选项键、循环引用、超大快照以及宿主敏感字段（`root`、`sessionId`、`apiKey`、`api_key`），从接口层杜绝凭据进入提示词。
- **集中式任务合同注册表**：全部生成任务（`preparation-v1`、`prose-v1`、`prose-outline-v1`、`prose-validation-v1`、`review-v1`、`unit-memory-v1`、`character-form-v1`、`portrait-prompt-v1`、`character-inherit-v1` 与书名构思）的输出格式和约束集中注册在 [task-contract-registry.js](../packages/prompt-compiler/src/host/task-contract-registry.js)，保证格式可控、可审计。
- **版本指纹护航**：构建时计算编译包与入口的 SHA-256 生成 `COMPILER_REVISION`，纳入预览指纹，防止过期或变更后的预览被误发；同时通过 [compiler-compatibility.js](../packages/novel-domain/overrides/src/host/compiler-compatibility.js) 精准兼容已核实的既有编译基线。

## 2. 十一区块逻辑结构

所有任务均先由 [unified-context-assembler.js](../packages/prompt-compiler/src/host/unified-context-assembler.js) 组装为 11 个职责清晰、可逐项审计的逻辑区块：

| 序号 | 区块 ID | 名称 | 稳定性与内容说明 |
| --- | --- | --- | --- |
| ① | `preset` | 预设 | 经静态证明为不变的预设消息 |
| ② | `general-rules` | 通用规则和技能 | 全局通用创作规则与启用技能 |
| ③ | `global-settings` | 全书设定卡 | 创作起点、P0 方向卡、P1 主线卡、正式角色卡等 |
| ④ | `work-world` | 作品世界条目 | 作品级世界设定卡（自动去重避免与外部世界书重复注入） |
| ⑤ | `fixed-external-worldbook` | 固定外部世界书参考 | 无条件、无动态宏的常驻外部世界书条目 |
| ⑥ | `current-volume` | 当前卷资料 | 本卷卷纲、单元规划与当前单元章节设定 |
| ⑦ | `completed-unit-memories` | 之前单元的有效记忆 | 仅包含严格早于目标单元且来源有效的单元记忆（已被正文窗口覆盖时自动切换为导读） |
| ⑧ | `previous-two-unit-prose` | 前两个单元完整正文 | 最多前两个完整单元的已采纳正文 |
| ⑨ | `current-unit-prose` | 当前单元已有正文 | 当前单元目标章之前的已采纳正文（⑧+⑨ 最多 44 章，原文不截断） |
| ⑩ | `dynamic-content` | 本次动态内容 | 动态预设消息、触发式或含动态宏的外部世界书条目 |
| ⑪ | `task` | 当前生成任务 | 已注册的任务合同 + 本轮作者要求/校验目标等请求级载荷 |

## 3. 为 Prompt Caching 深度优化的 v3 布局与 v4 策略

新建任务在 [workflow-v2-model.js](../packages/novel-domain/overrides/src/host/workflow-v2-model.js) 中默认启用：

- `promptLayoutVersion: 3`（`instruction-reference-v3`）
- `dynamicSystemPlacement: 'tail'`（缓存优先 · 动态消息后置）
- `contextStrategyVersion: 4`

### 3.1 v3 语义分离（[reference-message-layout.js](../packages/prompt-compiler/src/host/reference-message-layout.js)）

- **资料按来源独立分条**：全书设定、世界条目、卷/单元规划、单元记忆和每章正文各自独立成条发送，新增一章正文不会改写首条 `system` 消息或前面已稳定章节的消息前缀。
- **固定前导系统快照**：程序参考规则、② 通用规则与 ① 静态预设中的 `system` 指令合并为高度稳定的首条 `system` 消息；预设中的 `user`/`assistant` 条目保留原角色。
- **动态消息后置**：⑩ 动态预设与触发式世界书统一放到稳定前文之后、⑪ 当前任务之前；对声明 `replace-in-history` 语义的接口在尾部补齐完整有效系统快照，兼顾兼容性与高缓存命中。

### 3.2 上下文策略演进（v1 → v4）

| 策略版本 | 主要能力 |
| --- | --- |
| v1 | 基础上下文兼容模式 |
| v2 | 长期资料与规划分层、单条目常量宏静态证明、正文覆盖记忆转导读 |
| v3 | 单元规划保持在正文之前（位于 ⑥ 卷资料内），新增章节不破坏规划前缀 |
| **v4（默认）** | 开启 `trackLocalMacros` 与 `prioritizePrefix`：**跨条目局部变量静态证明** + **易变宏延迟排序** |

### 3.3 v4 跨条目宏依赖追踪与前缀保护

针对复杂预设中常见的 `{{setvar}}` / `{{getvar}}` 变量组装与 `{{random}}` / `{{time}}` 动态宏，v4 在 [local-macro-dependencies.js](../packages/prompt-compiler/src/compat/local-macro-dependencies.js)、[preset-compile.js](../packages/prompt-compiler/src/compat/preset-compile.js) 和 [unified-preset-layout.js](../packages/prompt-compiler/src/host/unified-preset-layout.js) 中实现了两层前缀保护：

1. **顺序求值与跨条目静态证明**：`expandOrderedMacros` 严格按由内而外、从左到右求值并跳过注释副作用；`createLocalDependencies` 追踪本次编译中仅由常量写入的局部变量。只引用已证明常量局部变量的未命名 `system` 条目会自动归入 ① 静态前缀。
2. **易变宏延后**：`orderPresetMessages` 自动将不含变量依赖、无角色/注入屏障的易变 `system` 宏（`random`/`pick`/`roll`/`time`/`date`）延后排列，防止随机值插在稳定指令前部击穿上游缓存。
3. **保守安全边界**：涉及外部变量、全局动态宏、可变累加宏或动态角色宏的条目均保守放入 ⑩ 动态区，确保语义零偏差。

## 4. 一次结算预算与“所见即所发”

- **精准一次预算结算**：[unified-request-compiler.js](../packages/prompt-compiler/src/host/unified-request-compiler.js) 对最终 wire（含文本补全模板、参数别名/上下限与结构化输出合同）一次性测量输入 token，避免世界书或正文重复扣减，并在长章节场景下采用有界余量（`min(8192, 8%)`）避免误拦截。
- **冻结预览即实际发送**：编译结果按内容哈希落盘至 `compiled-requests/` 与 `compiled-blocks/`（v3 按消息去重）；发送前重建并核验哈希与预算，确保发送内容与预览完全一致。

## 5. 多协议流式用量采集与透明审计

- **流式用量自动采集与兼容降级**：对 `chat-completion` 流式请求默认开启 `stream_options.include_usage: true`；若遇接口明确拒绝该参数，首帧前自动去掉参数重发并记录 `streamUsageFallback`，无需手动排查。
- **主流协议全覆盖**：统一归一化 OpenAI、DeepSeek、Anthropic（含 `cache_read` / `cache_creation` 分离桶）、Responses 与 Gemini 的用量及缓存命中字段，同时保留有界原始 `providerUsage` 供排查。未知用量始终明确标为未知（`null`），绝不误显示为 `0`。
- **11 区块全透明审计（[prompt-audit.mjs](../packages/workflow-runtime/prompt-audit.mjs) & [PromptAudit.tsx](../apps/renderer/PromptAudit.tsx)）**：
  - 支持按任务、章节、阶段分页查阅 11 区块原文、来源到消息映射、最终 wire 参数、上游诊断及模型原始返回。
  - 提供请求间**前缀对比**（首条系统是否变化、完全相同的前导消息数、首次变化消息内共同前缀字符数与变化来源）以及按模型路线/阶段聚合的**加权缓存命中率统计**，让每一笔长篇 API 成本清清楚楚。
