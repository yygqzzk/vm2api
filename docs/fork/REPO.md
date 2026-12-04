# Fork 仓库

本文件是 `yygqzzk/vm2api` 的仓库地图。构建和上线步骤在 [DEPLOY.md](DEPLOY.md)。历史版本验收快照已归档至 [archive/VALIDATION.md](archive/VALIDATION.md)（历史记录不替代当前提交验证）。代理配置契约、生产基线与恢复检查见 [PROXIES.md](PROXIES.md)。

## 身份

- 本仓库是 fork。作者上游是 `dofastted/vm2api`，以远程 URL 为准。
- `VERSION` 是上游兼容基线。fork 的发布身份是镜像标签和 OCI revision。
- Codex 的 HTTP Responses 缓冲 lifecycle 到首个输出或正常终态，原生 WebSocket 提前交付真实 response ID 以支持中断和续接。受理判定在 `src/lib/transport/codex-stream-policy.mjs`。上游接入点是 `src/lib/protocol/handle-codex.mjs`、`src/lib/transport/codex-kernel-client.mjs`、`src/lib/transport/go-worker-client.mjs`。
- 远程 tag `v1.3.226` 留在作者提交上。fork 发布用镜像标签和 revision。

## 改动

1. 从当前 fork `main` 建 `fork/<topic>`，放在 `~/Code/.worktrees/vm2api/<topic>`。
2. 与原文件强相关的小/中改动可直接改原文件；独立功能或大段策略再拆分到职责明确的模块。
3. 用 PR 合回本仓库 `main`，让 `ci` 在进入 `main` 之前跑。紧急修复可以直接推 `main`。

完成条件：改动在 `fork/<topic>` 上，或在说明过的 `main` 提交上，并且该提交的 `ci` 已排队或已有结果。

## CI

页面上的开关为准。workflow 文件留在仓库里，这样同步上游时不用解决整文件冲突；Actions 里关掉的 workflow 不会因为合并上游而重新执行。

| workflow | 文件 | 本 fork |
| --- | --- | --- |
| `ci` | `.github/workflows/test.yml` | 开。推 `main`、任意 PR、手动。这是门禁；`main` 合并后其中的 `ghcr-push` job 把通过 amd64 验收的镜像推到 `ghcr.io/yygqzzk`（commit tag）。 |
| `pr-rerun` | `.github/workflows/pr-rerun.yml` | 开。`main` 的 `ci` 从失败恢复后，重跑因此失败的 PR。 |
| `release` | `.github/workflows/release.yml` | 关。fork 发布身份由 CI 的 GHCR 推送或 [DEPLOY.md](DEPLOY.md) 的离线包承担。 |
| `guest-images` | `.github/workflows/guest-images.yml` | 关。 |
| `oneshot-*-226` | `.github/workflows/oneshot-*.yml` | 关。目标是作者仓库。 |

完成条件：需要门禁的改动，走会触发 `ci` 的 PR 或 `main` 推送。

## 本地文件

- 仓库根的 `docker-compose.override.yml` 被忽略，Compose 仍会自动加载，macOS 开发环境不维护 WSL 覆盖文件。
- `/AGENTS.md`、`.agents/` 与 `.local/` 被 `.gitignore` 忽略；`vm2api` 的 `AGENTS.md` 与 `.agents/skills/vm2api-fork-*` 在私有仓 `dasixda-ops/project-skills/vm2api/` 中维护并软链至此。要提交的 fork 文档写在本目录。

## 同步上游

fetch 作者远程，把作者 `main` 合并进 fork `main`。保留上面的策略模块和三个接入点，保留作者 tag。合完按 [DEPLOY.md](DEPLOY.md) 跑受影响的回归。生产切换通过全局 `dasixda-ops`（`ops.sh deploy-vm2api` → `deploy/fork/cutover.py`）执行，流程见 [DEPLOY.md](DEPLOY.md)。

完成条件：合并结果包含当时的作者 `main`，接入点还在，相关检查有本次结果。
