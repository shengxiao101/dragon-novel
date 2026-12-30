# 架构与开发说明

本文档说明《龙娘代写》桌面端的进程隔离模型、模块化分包边界、SQLite WAL 数据布局、流式传输容错链路以及构建与静态边界校验体系。

## 1. 技术栈与工程特性

- **桌面宿主**：Electron 40 + Node.js 内置 `node:sqlite`
- **前端界面**：React 19 + TypeScript 5.9 + Vite 7（主页面及重型弹窗采用 `React.lazy` 按需拆包）
- **核心引擎**：纯 ESM JavaScript（`packages/*`），独立提示词编译器由 `esbuild` 打包为确定性单文件产物并附带 SHA-256 清单
- **质量保障**：Node 内置 `node --test` 全量单元/集成回归 + Playwright 打包态端到端冒烟 + TypeScript AST 静态边界检查

## 2. 进程模型与安全隔离

```text
apps/renderer (React + TS, sandbox: true, contextIsolation: true)
       │  apps/desktop/preload.cjs（受控 IPC 桥）
       ▼
apps/desktop/main.mjs (Electron 主进程)
  ├── 窗口与托盘、单实例锁、原生文件/目录弹窗与三语界面同步
  ├── 系统级凭据加密（Windows DPAPI / Linux 密钥环 → secrets.enc.json）
  ├── 应用内自动更新编排（SHA-256 校验 + 平台安全替换）
  ├── 关闭与无响应兜底（shutdown.mjs + 有界活性诊断）
  └── utilityProcess.fork("龙娘代写创作引擎")
           │
           ▼
apps/desktop/worker.mjs (独立创作引擎进程)
  ├── 通过 electron.net.fetch 复用 Chromium 网络栈（自动跟随系统代理）
  ├── 心跳保活；凭据读写经主进程隔离代理，密钥绝不落作品目录或渲染进程
  └── packages/workflow-runtime/service.mjs (createDesktopService)
```

关键安全与稳定性设计：

- 渲染进程关闭 `nodeIntegration`、启用 `sandbox` 与 `contextIsolation`，禁止外部页面导航与弹窗；所有 IPC 请求校验 `sender === window.webContents` 且 `senderFrame === mainFrame`，禁止渲染进程调用内部 `system.*` 方法。
- 模型请求统一使用 `redirect: 'error'` 与 `credentials: 'omit'`，杜绝密钥随 HTTP 重定向泄露。
- 窗口关闭由 `apps/desktop/shutdown.mjs` 统一编排：存在进行中任务时提供继续后台运行、等待安全落盘后退出或返回选项，杜绝静默中断与数据损坏。

## 3. 目录与分包职责

```text
apps/
  desktop/               Electron 主进程、preload、创作引擎 worker、凭据存储、自动更新与关闭控制
  renderer/              React + TypeScript 界面与样式

packages/
  prompt-compiler/       独立纯提示词编译包（零宿主、网络、文件系统或隐式时间/随机源依赖）
  novel-contracts/       跨端共享的数据契约、布局策略、用量归一化与文本规则
  novel-domain/
    legacy/              领域核心运行时模块
    overrides/           桌面端领域增强与覆写层（构建期同步并做哈希一致性校验）
  provider-gateway/      HTTP/SSE 传输、流式行解码、模型目录探测与自动退避重连
  workflow-runtime/      桌面应用服务、幂等命令回执、全局预设库、提示词审计、工作区索引与流式备份
  project-store/         作品文件与 SQLite WAL 运行库封装
  error-core/            纯错误分类、取消判定与精简诊断映射（零宿主依赖）
  app-errors/            跨进程错误归一化与敏感信息脱敏
  app-utils/             有界字节/条目 LRU 缓存等共享工具
  card-presentation/     角色卡面可读摘要投影

tools/                   引擎构建、AST 边界校验、图标核验、开发服务与打包冒烟脚本
tests/                   自动化单元与集成回归测试套件
packaging/               应用图标资源
public/                  前端静态视觉资源
docs/                    架构、提示词编译与功能文档
```

## 4. 数据布局与持久化

默认资料库位于 Electron 用户数据目录下的 `library`（支持环境变量 `DRAGON_DATA_HOME` 隔离），通过 `.instance.lock` 防止多实例并发写入同一库：

1. **应用级数据库（`library/desktop.sqlite`，WAL 模式）**
   - `commands` / `events`：幂等命令回执与单调递增事件日志。
   - `editor_buffers`：本机未保存正文编辑缓冲（带版本校验，防过期覆盖）。
   - `prose_deletion_intents` / `prose_deletion_versions` / `deleted_chapters`：删章意图恢复与版本代次隔离。
   - `prompt_audit`：提示词与请求轻量审计索引（按需索引编译引用、参数摘要、用量与上游诊断）。
   - `global_presets` / `preset_versions` / `project_preset_links`：应用级全局预设库、不可变修订历史及按作品/用途的绑定关系。
2. **应用级凭据与活性诊断**
   - `library/secrets.enc.json`：仅保存经系统安全服务加密后的 API Key。
   - `library/desktop-liveness.jsonl`：单份有界活性指标日志（末尾约 48 KB），仅含进程指标，不含作品文本与密钥。
3. **作品目录（`library/works/<projectId>/`）**
   - `.novel-workshop/workflow-v2/state.sqlite`：单作品结构化运行库（WAL + `synchronous=FULL` + `foreign_keys=ON`），分表管理正式正文、草稿、事实、任务与检查点。
   - `.novel-workshop/workflow-v2/compiled-requests/` 与 `compiled-blocks/`：按 SHA-256 内容寻址去重的冻结编译产物与消息块。
   - `packages/workflow-runtime/workspace-index.mjs` 对高频刷新的列表视图剥离大字段，确保数百章长篇下界面依然丝滑。

## 5. 模型传输、流式调度与容错链路

```text
workflow-v2-model.js（冻结编译 + 预算与参数复核）
       │
       ▼
OpenAICompatibleAdapter.stream()（openai-compatible-adapter.js）
  ├── 支持 chat-completion 与 text-completion，统一参数别名与上下限约束
  ├── 默认附加 stream_options.include_usage，遇严格接口拒绝时首帧前自动降级重发
  ├── 兼容单包 JSON 响应、单帧 message.content 与 SSE data.error 精准分类
  ├── 识别 reasoning_content / reasoning 与多种思考标签包装，抑制空帧落盘风暴
  ├── 兼容 OpenAI / DeepSeek / Anthropic / Responses / Gemini 多协议用量与缓存字段
  └── stop 后尾包断流自动容错；中途坏帧精准归类为可重连传输异常
       │
       ▼
withReconnect()（packages/provider-gateway/reconnect.mjs）
  ├── 首次请求 + 最多 4 次指数退避重连（1/2/4/8 秒，尊重 Retry-After 上限 60 秒）
  ├── 认证、权限、参数、配额、拒答与首帧协议错立即终止，不浪费重试
  ├── 重连前触发 requestReset，并保留此前已产出的可用未完成片段 interruptedFragment
  └── 跨重连合并已知 usage，严守未知尝试不伪造为零的原则
       │
       ▼
scheduledModelStream()（model-stream-scheduling.js）
  ├── 合并高频累计增量，按 1s / 64KiB 节流持久化，正文生成走轻量增量更新
  └── 同步驱动内存级 prose-progress（约 200ms 合并推送）与 prompt-audit 记录
```

## 6. 构建、静态边界校验与测试

常用命令（在 `desktop/` 执行）：

| 命令 | 作用 |
| --- | --- |
| `npm run prepare:engine` | 同步领域覆写层，使用 `esbuild` 打包 `packages/prompt-compiler/dist/index.mjs` 及 `manifest.json`，并运行 AST 边界校验 |
| `npm run check` | 运行 `tsc --noEmit` 与 `node tools/check-boundaries.mjs` |
| `npm test` | 运行 `node --test tests/*.test.mjs` 全部单元与集成回归测试 |
| `npm run dev` | 启动本地开发模式（Electron + Vite） |
| `npm run dev:web` | 启动浏览器界面预览（`http://127.0.0.1:5178`，密钥仅存内存） |
| `npm run build` | 执行 `prepare:engine` + `vite build` |
| `npm run pack` | 构建并生成未打包目录 `artifacts/win-unpacked` + 图标校验 |
| `npm run dist` | 构建并生成 Windows NSIS 安装版与 Portable 便携版 + 图标校验 |
| `npm run dist:linux` | 在 Linux x64 下构建并生成 AppImage 与 tar.gz 便携包 |

### 强制 AST 静态边界规则（`tools/check-boundaries.mjs`）

每次构建与 `npm run check` 都会执行静态依赖图校验：

1. `packages/prompt-compiler`（69 个独立源码模块、5 个公共入口）仅允许引用自身、`packages/novel-contracts` 内的相对路径以及非随机 `node:crypto` API。
2. 禁止出现 `fetch`、`require`、`eval`、`Function`、`setTimeout`、`setInterval`、`process`、`Date.now`、`Math.random`、`performance.now` 与无参 `new Date()`，从源头确保桌面端与 Android QuickJS 编译结果逐字节一致。
3. 禁止应用层或其他包绕过公共合同入口深层导入编译器内部模块。
4. `packages/error-core` 同样通过纯模块检查，确保错误分类零宿主依赖。
