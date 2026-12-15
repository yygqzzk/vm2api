# Fork 构建、上线与回滚

标准发布从 `yygqzzk/vm2api:main` 的 [ci](REPO.md#ci) 取得已验收的 Linux amd64 镜像，按 digest 切换控制面。作者的 `install.sh` 和面板官方升级会覆盖 fork 镜像。

## 确认发布对象

1. 记录合入后的远端 `main` 完整 SHA。以下命令在 fork 仓库根目录执行。核对构建的仓库、分支、事件和 `headSha`。
2. 查看 `fork-images-amd64` 的实际步骤。控制面要求镜像内回归、隔离面板与内核启动、推送 GHCR 全部成功。仅有 PR 验证或跳过构建的成功记录不能上线。
3. 从任务摘要或推送日志取 `ghcr.io/yygqzzk/vm2api@sha256:…`。若只有文档改动，通常沿用现网镜像。确需构建时在 `main` 手动触发 `ci`。
4. 需要更新槽位浏览器时，另核对同一提交的浏览器验收和 `ghcr.io/yygqzzk/vm2api-slot-browser@sha256:…`，在预演和切换命令都传入 `--browser-image`。省略时沿用现网浏览器。

```sh
REPO=yygqzzk/vm2api
REV=$(gh api "repos/$REPO/git/ref/heads/main" --jq .object.sha)
gh run list --repo "$REPO" --workflow test.yml --branch main --commit "$REV"
gh run view "$RUN_ID" --repo "$REPO" --json event,headSha,conclusion,jobs
```

`RUN_ID` 取自上一步列表。`VERSION` 用于核对作者基线，`fork-<完整 SHA>` 用于定位镜像。记录 registry digest、平台及 OCI revision，容器本地 image ID 单独记录。

## 生产切换

1. 用运维入口查目标节点，预演前将 `IMAGE` 设为完整的控制面 digest 引用。核对现网提交、回滚镜像、Compose 项目、覆盖文件、挂载和环境来源。输出仅留脱敏摘要。
2. 比较现网和目标提交的数据库迁移、[载荷清单](../../deploy/payload.json) 和 [cutover.py](../../deploy/fork/cutover.py)。验证旧程序能读取升级后的数据。核对部署工具版本、备份空间、浏览器空闲状态和所有槽位健康，安排排空窗口。
3. 预演只展示现场与命令。正式调用先执行 `preflight`，拉取并核验 revision、平台和 Compose 差异，再执行 `deploy`。切换前确认备份对应当前容器。本次需新快照时，先在目标机执行 `vm2api-cutover backup --image "$IMAGE" --revision "$REV"`，传入同一组镜像参数。
4. 工具校验备份、暂停调度、等待在途和排队请求归零，仅替换 `vm2api`。随后预热运行中的内核，恢复调度并逐槽比对。保留现场 `.env`、路由、账号、数据库、持久卷和已有槽容器。

```sh
OPS="$HOME/Code/dasixda-ops/scripts/ops.sh"
NODE=$("$OPS" service vm2api)
"$OPS" deploy-vm2api --node "$NODE" --digest "$IMAGE" --revision "$REV" --dry-run
```

完成预演和授权核对后执行切换。

```sh
"$OPS" deploy-vm2api --node "$NODE" --digest "$IMAGE" --revision "$REV"
```

## 验收与回滚

- 核对 `deployment.json` 的 `deployed`、`passed`、`revision` 和 `backup_dir`。确认 `healthy_required_kernels == required_kernels`，逐槽身份、调度配置、指纹、出口、挂载与受保护数据一致。区分停用槽、额度变化和新增故障。
- 复查 `/health`、`/cc`、调度恢复、业务错误及本次变更。用运行容器的 Compose 标签核对覆盖链，保留生效的 `compose.candidate.yml`，确认重建仍选中对应 digest。跨版本另核对迁移和载荷结果。
- 替换后验收失败时工具会尝试回滚。检查 `rolled-back.json`、原镜像身份、调度与健康。手工回滚使用**本次备份目录**里的 `rollback.sh`，随后复核内核预热和调度。脚本还原程序与受保护载荷，保留业务数据。数据库恢复需要独立方案及授权。
- PostgreSQL 备份为经 `pg_restore` 读取验证的 `postgres.dump`，另校验 SHA-256。旧 SQLite 部署使用在线 backup API。工具默认在成功切换后保留最近三套备份。备份含敏感配置，仅在目标机受限目录保存。

## 本机隔离验证

从待验证提交构建本机镜像。先准备 Docker 和 `postgres:18-alpine`，再用[冒烟脚本](../../test/deploy/smoke_control_image.mjs) 创建内部网络和临时 PostgreSQL，检查健康、面板登录、空槽列表和随包 Codex 内核启动。脚本退出时清理临时资源。此项不消耗线上账号额度。

```sh
REV=$(git rev-parse HEAD)
docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$REV" -t "local/vm2api:fork-$REV" .
docker pull postgres:18-alpine
VM2API_TEST_CONTROL_IMAGE="local/vm2api:fork-$REV" node test/deploy/smoke_control_image.mjs
python3 -m unittest discover -s test/deploy -p test_cutover_backup.py
```

Codex 历史回放、流式提交与重试按 [Codex 调度说明](CODEX-SCHEDULING.md) 验证。离线交付在 `ci` 选择 `export_archive`，下载 `fork-images-linux-amd64`，两端核对 SHA-256，导入后复查 revision 与平台。

## 首次安装与单槽维护

- 首次部署时将已核验的 `cutover.py` 放在目标安装目录以外执行 `python3 /path/to/cutover.py install --root /opt/vm2api`，并配置只读 GHCR 拉取权限。安装器会复制脚本到目标目录。
- 单槽重载在 `POST /api/panel/vms/schedule/hold` 传入 `reason` 与非空 `ids`。确认 `paused: 1`、`drained: true` 后执行 `fleet-update`，在 `finally` 中用相同范围调用 `schedule/resume`。省略 `ids` 表示整组维护。
