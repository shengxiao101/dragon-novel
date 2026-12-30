## 改动概述 / Summary

<!-- 请用自己的话简述本次 PR 解决的问题、核心改动及涉及的平台。 -->

- 关联 Issue（如有）：Closes #

## 改动范围 / Scope

- [ ] 桌面端（`desktop/`）
- [ ] 安卓端（`android/`）
- [ ] 共享词表 / 更新 / 校验（`shared/`）
- [ ] 文档 / CI 工作流（`docs/`、`.github/`）

## 验证方式 / Verification

<!-- 请说明你在本地实际执行过的测试命令和验证结果。 -->

- [ ] `node shared/verify.mjs`（修改共享规则后运行 `node shared/verify.mjs --built`）
- [ ] `node --test shared/language.test.mjs shared/updates.test.mjs`
- [ ] 桌面端：`cd desktop && npm run check && npm test`
- [ ] 安卓端：`cd android && npm run check && npm test`（如改 Kotlin/Gradle 已运行 `:app:testDebugUnitTest`）
- [ ] 新增界面文案已补齐 `shared/messages.json` 的繁中与英文翻译
- [ ] 未手动编辑 `android/vendor/shared/**` 或 `desktop/packages/novel-domain/legacy/**`
- [ ] 已自查未包含密钥、私人数据或临时产物
