# 共享规则

桌面端的 `packages/prompt-compiler`、契约、错误文案、卡片表示和领域规则是上游。Android 在 `vendor/shared` 保存经过选择的快照，由 `vendor/shared-manifest.json` 锁定。安卓宿主负责本地数据库、文件选择、网络、后台服务和凭据，QuickJS 执行共享规则。

日常检查只需在仓库根目录运行 `node shared/verify.mjs`。更新共享源码后在根目录依次执行以下命令。

```sh
npm --prefix desktop run prepare:engine
node android/tools/sync-shared.mjs --source desktop
node shared/verify.mjs --built
npm --prefix android run build
```

提交前检查同步清单，尤其是上游删除的文件。Android 独立构建要求快照的 3 份编译产物随 Git 保存。不要重新格式化共享快照或转换行尾。

作品通过 ZIP 显式交换。绑定记录按用途保存跟随或锁定版本，导出只带绑定的预设版本。恢复遇到同标识、不同修订时保留独立副本。模型密钥和本机偏好单独配置。跨端操作前请备份，两个设备的后续编辑不会自动合并。
