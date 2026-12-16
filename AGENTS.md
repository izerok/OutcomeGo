# Project Rules

## OutcomeGo 与 Hub 双仓协作

- 涉及企业接入、跨实例协作、资源管理、接口或发布兼容性时，先阅读并遵守[双仓协作规范](docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)。每个机器人只有一位所有者，可共享角色模板、委派工作，不可共享机器人。员工离职后，其企业机器人可直接交接给指定用户，交接后由新所有者独占使用。个人空间连接独立 OutcomeGo Server，地址页勾选“连接到企业”后连接 OutcomeGo Hub。企业空间只用 Hub 统一提供的模型，禁止添加或使用自定义模型，员工端隐藏全部模型设置，仅展示本人在当前企业的只读 Token 用量。Hub 独立维护，当前仓库的构建、测试、打包和提交不得包含其私有内容。

## 文档语言

- 所有技术文档和规格文档内容必须使用中文，包括设计方案、架构说明、任务计划和实现规格。
- 代码标识符、代码注释、文档字符串和提交消息继续使用英文，除非项目其他规则明确要求使用不同语言。
- 说明性 Markdown 文档使用带日期的中文文件名，例如 `20251119-文档标题.md`。

## Spec 文档位置和模板

- 所有 Spec 文档必须保存到当前工作树的 `specs/` 目录下，不得新建到 `docs/development/specs` 或其他目录。
- 新建 Spec 必须以 `specs/000-Spec规范/Spec模板` 为模板，复制其目录结构和 `README.md`、`requirements.md`、`design.md`、`tasks.md` 文件。
- Spec 目录使用 `<编号>-<功能名称>` 命名；子规格使用带小数的编号，例如 `specs/002.1-群聊实时语音对话`。
- `requirements.md`、`design.md` 和 `tasks.md` 必须相互引用，需求、设计章节、任务和验证方式必须可以逐项追踪。
- Spec 文档内容必须使用中文；代码标识符、路径、协议字段和命令可以保留原文。

## Git Commit Messages

- Write Git commit messages in Chinese.
- Use one of these formats: `前端：xxxxx`, `修复：xxxxxx`, or `IOS：xxxxx：`.

## Android Debug Packaging

- Package the current working tree with `bash scripts/android/package-debug.sh`.
- On macOS, double-click `scripts/android/package-debug.command` for the same build.
- The script must use a compatible JDK 17–24 and run `:mobile:androidApp:assembleDebug`.
- SDK lookup order: `ANDROID_HOME`/`ANDROID_SDK_ROOT`, then `local.properties`, then `~/Library/Android/sdk`. Do not write `local.properties` into the repo just to build.
- Do not run `./gradlew` directly or experiment with JDKs (Android Studio's bundled JDK 25 is unsupported by AGP 8.11.1); always use the script.
- The generated APK is `apps/android/app/build/outputs/apk/debug/androidApp-debug.apk`.
- Report the absolute APK path and SHA-256 after every successful package.
- Preserve uncommitted source changes; the packaging command must not reset, clean, delete, or commit files.
- Packaging must not start development servers, backend services, frontend servers, or rendering scripts.
- Installing and launching on the Xiaomi device is a separate action handled by `bash scripts/android/run-xiaomi.sh`.

## 数据库测试

- 需要数据库的测试一律用 `bash scripts/test-db.sh <测试路径>` 运行。脚本启动一次性 PostgreSQL 容器、建表、运行测试，结束后删除容器；不带路径时运行全部工作区测试。需要本机 Docker。
- 禁止把任何 `*_TEST_DATABASE_URL` 指向调试库（根目录 `.env` 的 `DATABASE_URL`）或任何需要保留数据的库。部分测试会 `TRUNCATE` 整张表。
- `scripts/check/test-preload.ts` 在 `bun test` 启动时拒绝非本机的测试库，并从测试进程中移除非本机的 `DATABASE_URL`。本机上需要保留数据的库不在它的保护范围内。
- 拦截通过各目录的 `bunfig.toml` 生效，Bun 只读取运行目录下的配置。请在仓库根目录或包目录运行 `bun test`，不要进入更深的子目录运行；新增包含数据库测试的包时同步添加 `bunfig.toml`。

## Remote Debug Computer

The `computer` runtime (the pi agent loop, tool execution, voice narration and streamed speech) does not run on this Mac. `scripts/dev/debug.sh up` starts only the server and worker locally. The computer runs as a Docker container on a remote host, so a change under `apps/computer`, `packages/contracts`, `packages/shell-jobs`, `packages/plugin-sdk` or `packages/plugins` takes effect only after the remote copy is synced and the container is rebuilt.

- Host: `ubuntu@10.255.0.45` (Unraid, Docker). SSH works non-interactively with the default key; use `ssh -o BatchMode=yes ubuntu@10.255.0.45`.
- Debug project: `~/openteam-debug` (compose project `openteam-debug`, files `docker-compose.yml` and `docker-compose.override.yml`). It is a plain copy of the sources, not a git checkout. Its `.env` holds the secrets; never print or copy it.
- Never touch the `openteam-dev` project (`~/openteam`) on the same host, or the bind-mounted `~/openteam-debug/data` (`workspace`, `agent-data`).
- Inspect (read-only): `docker ps --filter name=openteam-debug`, `docker logs --tail 200 openteam-debug-computer-1`, `docker compose ls`.
- Sync, from the repo root, only what the computer image copies. Dry-run first by adding `-n` and compare checksums with `-c`:
  `rsync -rlc --itemize-changes --exclude node_modules --exclude dist --exclude .git --exclude .turbo --exclude _generated --exclude test --exclude '*.log' package.json turbo.json tsconfig.base.json patches vendor docker apps/computer packages/contracts packages/shell-jobs packages/plugin-sdk packages/plugins --relative ubuntu@10.255.0.45:openteam-debug/`
- Before overwriting, back up the files that differ into `~/openteam-debug-backups/` on the host with `tar czf`.
- Rebuild and restart only the computer, in the debug project:
  `ssh -o BatchMode=yes ubuntu@10.255.0.45 'cd ~/openteam-debug && set -a && . ./.env && set +a && docker compose -p openteam-debug -f docker-compose.yml -f docker-compose.override.yml up -d --build computer'`
- Always recreate `computer-memory-init` together with `computer` (`up -d --build computer computer-memory-init`, or add `--force-recreate` if the helper was left in `Exited (137)`). The computer waits for that helper at start; with the helper down it restarts in a loop logging `memory-init helper did not become ready`.
- Rebuilding interrupts any bot task running on that computer. Ask the user before doing it unless they already asked for the rebuild, and verify with `docker ps` (status `healthy`) afterwards.
- `scripts/dev/debug.sh check` verifies the share mount, database and computer health; run it after a rebuild.
