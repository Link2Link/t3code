# 个人 fork 约定（Link2Link/t3code）

这是 pingdotgg/t3code 的个人 fork。日常分支是 `personal`，**只在上游发布新的正式 Release 版本（不带 `-nightly`/`-preview` 后缀的 `vX.Y.Z` tag，例如 `v0.1.18`、`v0.1.19`）时同步合并上游**，不再日常跟进 `upstream/main`；本地 `main` 只做上游镜像，不在上面提交。本文件优先于 [AGENTS.md](AGENTS.md) 中与之冲突的内容（例如"每个改动都要覆盖手机端"）。

## 手机 App 跟随上游：服务端接口必须保持兼容

手机 App（`apps/mobile`、`apps/mobile-nitro`）始终用上游从应用商店发布的版本，不从本 fork 构建。它必须一直能连上本 fork 发布的服务端，因此本 fork 自己的改动遵守：

- **不改 `apps/mobile`、`apps/mobile-nitro`。** 这些改动不会发布到手机上，只会制造合并冲突。
- **`packages/contracts` 只加不改。** 可以新增字段、schema、导出和 RPC 方法；不修改、不删除、不重命名已有的导出、字段、类型、字面量、默认值和 RPC 方法名。
- **新增字段一律可选**（`Schema.optional` / `Schema.optionalKey`）。上游 App 不会发送它，也不会读取它；缺少该字段时服务端必须照常工作。
- **不往已有的 union 或字面量集合里加成员**（新事件类型、新状态值等）。上游 App 不认识的成员可能导致解码失败。新能力用新的可选字段或新的 RPC 方法承载。
- **不提高任何协议版本号。** `ORCHESTRATION_PROTOCOL_VERSION` / `ORCHESTRATION_PROTOCOL_VERSION_TEXT` 要求客户端与服务端完全相等（见 [compatibility.ts](packages/client-runtime/src/connection/compatibility.ts)），一改上游 App 就会拒绝连接；`USAGE_CONTRACT_VERSION` 等 contracts 中的其他版本常量，以及服务端的 `SERVICE_LAUNCHER_PROTOCOL`，同样只随上游变化。

上游自己对 contracts 的修改（包括提高版本号）照常合并，上游会同步更新它的手机 App。

[fork-check-compat.sh](scripts/fork-check-compat.sh) 检查本 fork 相对上游的改动：`packages/contracts`（不含测试）不能有被修改或删除的行，`apps/mobile*` 不能有改动。[fork-release.sh](scripts/fork-release.sh) 发版前会自动运行它。"新增字段必须可选"和"不加 union 成员"它检查不出来，改 contracts 时要自己把关。

## 同步与发版

- **上游跟踪策略（仅正式 Release）**：只跟踪上游最新的正式 release tag（匹配 `^v[0-9]+\.[0-9]+\.[0-9]+$`，忽略 `-nightly` / `-preview` tag 与未发版的 `upstream/main` 提交）。检查上游更新时，先通过 `git fetch upstream --tags` 检查是否有比当前已合并基线更新的正式 tag；没有新正式版时不合并上游。
- 同步上游：`git sync-upstream`（自动检出最新正式 release tag 并合入 `personal`），然后 `vp i && vp run check:changed`。
- 发版：`./scripts/fork-release.sh`（兼容性检查 → 推送 `personal` → 禁用上游 workflow → 触发 [fork-release.yml](.github/workflows/fork-release.yml)）。同一个 Release 里有 linux-x64 的 `t3` CLI 和桌面端（Linux x64 AppImage/deb、Windows x64 安装包，均未签名）。完成后本机 `t3 update`，桌面端在应用内检查更新。
- 桌面端的更新源在构建时由 `GITHUB_REPOSITORY` 写进安装包。从上游安装包换过来时，先从本 fork 的 Releases 手动装一次，之后才会从这里更新。
- [cliRelease.ts](packages/shared/src/cliRelease.ts) 的 `CLI_RELEASE_REPOSITORY` 指向本 fork，`t3 update` 和服务端自更新都从这里的 Releases 取包，不要改回上游。
- 上游 workflow 在本 fork 上全部禁用，只保留 `fork-release.yml` 和它调用的 `release-desktop.yml`。
