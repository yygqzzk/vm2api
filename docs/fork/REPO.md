# Fork 仓库

本页适用于 `yygqzzk/vm2api`。构建、切换与回滚见 [DEPLOY.md](DEPLOY.md)，代理配置见 [PROXIES.md](PROXIES.md)，历史验收记录见 [archive/VALIDATION.md](archive/VALIDATION.md)。

## 分支与 PR

本 fork 只保留 `main` 作为长期集成和发布分支，日常流程为 **`origin/main` → `fork/<topic>` → PR 到 `yygqzzk/vm2api:main`**。无需创建或同步长期 `dev` 分支。各任务使用独立工作树，发布版本由通过检查的 `main` 提交标识。

下表假定 `origin` 指向 fork，`upstream` 指向作者仓库。先用 `git remote -v` 核对，再按实际别名操作。

| 目标 | 基线 | PR 或同步方向 |
| --- | --- | --- |
| fork 开发、修复 | `origin/main` 或本次确认的 fork 提交 | `fork/<topic>` → `yygqzzk/vm2api:main` |
| 同步作者正式版 | fork 任务分支 | 合入 `upstream/main`，验证后向 fork 的 `main` 提 PR |
| 排查作者尚未发布的修复 | `upstream/dev` | 只读比较。向作者贡献时按[上游开发流程](../DEVELOPMENT.md)选择目标分支 |

1. 核对基线、现有工作树与未提交改动。从最新的 `origin/main` 或已确认的基线创建独立工作树。Codex 工作树位于 `~/.codex/worktrees/<topic>/vm2api`，已有的 `~/Code/.worktrees/vm2api/<topic>` 也可按任务复用。原工作区的配置和未提交改动留在原处。
2. 与原文件强相关的小改动可直接修改。独立功能或大段策略放在职责明确的模块中。
3. 提 PR 时同时核对目标仓库和分支。使用 GitHub CLI 时显式指定 `--repo yygqzzk/vm2api --base main`。查看本次实际运行的检查和结果。
4. 逐项核对本次授权范围，已有授权的步骤直接执行。合并前核对 PR 的 head SHA 与检查结果。合并后记录远端 `main` 的新 SHA，用它定位镜像构建。

上游的 [wt-gc.mjs](../../scripts/wt-gc.mjs) 用 `origin/dev` 判断无 PR 的提交是否已合入。清理 fork 工作树时，先更新 `origin/main`，再用 `git merge-base --is-ancestor <任务提交> origin/main` 核对历史。若使用过 squash，还需查 PR 的合入记录。另查未提交改动、未推送提交和仍在使用的工作树。

## 同步上游

作者仓库 `dofastted/vm2api` 的默认分支是 `dev`，正式版在 `main`。同步时显式指定 `main`，避免远程默认分支或本地缓存的 `upstream/HEAD` 指向不同版本。

```sh
git remote -v
git ls-remote --symref upstream HEAD refs/heads/main refs/heads/dev
git fetch --no-tags origin main
git fetch --no-tags upstream main
git rev-parse origin/main upstream/main
git log --oneline origin/main..upstream/main
```

记录两端提交，确认合并范围后在任务分支集成。保留作者 tag、fork 的 CI、`src/config/routing.json` 和专有回归。核对依赖、迁移、`deploy/payload.json` 及受影响的协议路径。合并提交完成后，用 `git merge-base --is-ancestor <记录的上游提交> HEAD` 验证包含关系。

`VERSION` 记录上游兼容基线。fork 发布以镜像标签和 OCI revision 标识，已有作者 tag（含 `v1.3.226`）保持原指向。

## CI

本 fork 只启用 [ci](../../.github/workflows/test.yml)，在 PR、推送到 `main` 和手动运行时触发。同步时保留作者的 `pr-rerun`、`release` 和 `guest-images` 文件，维持其在 fork 的停用状态。三者分别服务于作者的 `dev` 恢复后重跑、官方发版和客体系统镜像。上游新增工作流时，检查其触发条件和写权限。

```sh
gh workflow list --repo yygqzzk/vm2api --all
gh run list --repo yygqzzk/vm2api --workflow test.yml --commit "$(git rev-parse HEAD)"
```

| 任务 | 运行条件与结果 |
| --- | --- |
| `changes` | 根据文件变化选择控制面、槽位浏览器和数据库测试。仅改 README、`docs/` 或 PR 模板时通常只运行这一步。 |
| `pg-redis-integration` | 命中数据库及相关路径，或手动选择 `full` 时运行 PostgreSQL 18 和 Redis 8 集成测试。PR 中该任务会先合入当前目标分支。 |
| `fork-images-amd64` | 构建并验证选中的镜像。PR 验证源分支提交。只有推送到 `main` 或在 `main` 手动运行时才向 GHCR 发布已验收的镜像。 |
| `ci`（同名任务） | 手动选择 `full` 时执行全量后端、Go、Rust、前端及格式检查。 |
| `arm64-native-cli` | 手动选择 `arm64` 时运行，独立于 `full`。 |

手动运行会构建控制面，`browser` 或 `full` 可加建槽位浏览器。勾选 `export_archive` 可导出离线包，保留 7 天。

排查失败时先看失败步骤。网络等临时故障可手动重跑。目标分支有变化时，先把最新 `main` 集成到任务分支再验证，重跑旧的镜像任务仍会检出原 PR 提交。

## Codex 接入点

历史回放、`invalid_id_prefix`、首包与重试见 [Codex 调度说明](CODEX-SCHEDULING.md)。提交条件见 [codex-stream-policy.mjs](../../src/lib/transport/codex-stream-policy.mjs)。同步时核对 [handle-codex.mjs](../../src/lib/protocol/handle-codex.mjs)、[codex-kernel-client.mjs](../../src/lib/transport/codex-kernel-client.mjs) 和 [go-worker-client.mjs](../../src/lib/transport/go-worker-client.mjs)。

## 本地文件

- 根目录的 `docker-compose.override.yml` 被 Git 忽略，Compose 仍会自动加载。macOS 开发环境不维护 WSL 覆盖文件。
- `/AGENTS.md`、`.agents/` 与 `.local/` 被 Git 忽略。项目指引和 `vm2api-fork-*` 技能由私有仓 `dasixda-ops/project-skills/vm2api/` 维护并软链到主工作区。供 fork 共享的文档写在 `docs/fork/`。
