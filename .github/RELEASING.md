# Releasing OutcomeGo

本地原生检查、GitHub 原生架构验证、Computer 预构建基础镜像、跨版本 digest 复用和旧 CLI 附件退出策略见 [20261116-发布镜像构建优化](20261116-发布镜像构建优化.md)。常规预检不再导出完整多架构 OCI archive。

Release 只上传 `outcomego-*` CLI 资产，不再生成 `aiteamos-*` 兼容别名；安装器和本地命令入口统一使用 `outcomego`。

Releases are built by `.github/workflows/release.yml`. Pushing a tag builds every artifact and
publishes one GitHub Release. The workflow file must keep its name: the CLI only trusts
signatures whose certificate identity is `.github/workflows/release.yml@refs/tags/v<version>`.

## Versions

This fork has its own version line, starting at `0.1.0-beta.1`. The root `package.json` is the
single source of truth.

```sh
bun scripts/release/version.ts set 0.1.0-beta.2   # root, all workspaces, bun.lock, iOS release.json
python3 apps/ios/scripts/generate-project.py      # regenerate the Xcode project
bun scripts/release/version.ts check              # CI runs this on every push
```

- Android reads the version from the root `package.json`. `versionCode` is derived from it
  (`0.1.0-beta.1` is `10001`, `0.1.0` is `10099`) and can be overridden with
  `-PoutcomegoVersionCode`.
- iOS marketing versions cannot carry a prerelease suffix, so `0.1.0-beta.1` ships as `0.1.0`.
  The build number is the workflow run number.
- The tag must be `v<version>` exactly. A mismatch fails the first job.

## Cutting a release

1. Set the version and commit it on the configured fork source branch `OutcomeGo`.
2. `git tag v0.1.0-beta.1 && git push origin v0.1.0-beta.1`.
3. Watch the run. Running the workflow manually from a branch is a dry run: it builds
   everything, pushes and signs nothing, and publishes nothing.

The release is deliberately not marked as a pre-release. The server installer, the CLI updater
and the desktop updater all read `/releases/latest`, which GitHub only answers for
non-pre-release releases.

## 发版检查与失败处理

- 静态检查、构建与四组工作区测试并行执行。各组使用独立的 PostgreSQL 容器，组内串行运行。新工作区默认进入 `remaining` 组，CI 用 Turbo 执行计划核对所有测试任务恰好运行一次。
- 标签首次运行时，`ci / source` 只查找本仓库 `OutcomeGo` 分支同一提交的首次推送检查。检查进行中时最多轮询 60 次，每次间隔 15 秒。只有静态检查、四组测试、汇总和独立数据库检查全部通过才复用。查询异常、结果不完整或等待超限时，发版流程自行验证。复用范围不含安装包、镜像、签名和发布操作。
- `monitor` 每 15 秒查询当前运行尝试。发现任务失败或超时后，先记录失败任务链接，再请求取消尚未完成的任务。GitHub 可能显示 `cancelled`，请查看首个失败任务和 `monitor` 日志。连续三次无法查询时，监控退出并给出警告，矩阵内快速失败和发布前置检查继续生效。
- 写入正式镜像版本标签前，必须通过 CI 和已启用的各端打包及引擎构建。iOS 上传还需等待签名和匿名拉取检查。取消不会撤销已完成的外部操作，重试前核对镜像标签、App Store Connect 构建和 GitHub Release 状态。

## What each job produces

| Job | Output |
|---|---|
| `images` / `merge-images` | `ghcr.io/<owner>/outcomego-{server,worker,migrate,computer}:<version>` for linux/amd64 and linux/arm64 |
| `verify-images` | Anonymous `docker pull` of every image by digest |
| `cli-build` / `sign` | Five CLI binaries (raw and `.gz`), digest-pinned `outcomego-compose.yaml`, `install.sh`, `install.ps1`, and a `.sigstore.json` for the Compose file and each raw binary |
| `desktop` | Linux AppImage and Windows installer, with `latest*.yml` |
| `macos` | Signed and notarized DMG and ZIP (needs `RELEASE_MACOS=true`) |
| `android` | Signed `OutcomeGo-<version>-android.apk` (needs `RELEASE_ANDROID=true`) |
| `ios` | 上传构建至 App Store Connect（需设置 `RELEASE_IOS=true`） |
| `publish` | GitHub Release with `SHA256SUMS` and `DESKTOP_SHA256SUMS` |

## First-release checklist

1. **GHCR visibility.** New packages are private. After the first push, set each of the four
   `outcomego-*` packages to public (Package settings, Danger Zone). `verify-images` fails with
   the link until you do; re-run the failed jobs afterwards.
2. **Signing.** The CLI signs keylessly with the workflow's GitHub OIDC identity and verifies
   against `DEFAULT_REPOSITORY` in `apps/cli/src/constants.ts`. No private key exists. The
   historical local P-256 key is still accepted by the verifier for old releases.
3. **Optional platforms.** Set repository variables and secrets, then add the variable:

| Platform | Variable | Secrets |
|---|---|---|
| Android | `RELEASE_ANDROID=true`, `ANDROID_APP_LINK_HOST` | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `ANDROID_UPDATE_SIGNING_PRIVATE_KEY_BASE64` |
| Windows | Desktop release is built on `windows-latest`, with Authenticode verification | `WINDOWS_CERTIFICATE_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD`, `WINDOWS_SIGNING_SUBJECT` repository variable |
| macOS | `RELEASE_MACOS=true`, `MACOS_SIGNING_IDENTITY` (the certificate name without the `Developer ID Application:` prefix, for example `Your Name (TEAMID)`) | `MACOS_CERTIFICATE_BASE64`, `MACOS_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
| iOS | `RELEASE_IOS=true`, optional `IOS_RUNNER`, `IOS_XCODE` | `IOS_DISTRIBUTION_P12_BASE64`, `IOS_DISTRIBUTION_P12_PASSWORD`, `IOS_APP_PROFILE_BASE64`, `IOS_EXTENSION_PROFILE_BASE64`, `IOS_SHARE_PROFILE_BASE64`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_PRIVATE_KEY` |

Keep these in an Environment with required reviewers if you want a manual approval before
signing. Never put signing material in the repository or in logs.

When `RELEASE_MACOS=true`, the workflow also builds signed Lima runtime and Ubuntu Jammy disk
assets for Apple Silicon and Intel on native macOS runners. The existing Developer ID
certificate signs the runtime binaries, and the existing release signing job adds Sigstore
bundles to every engine asset. The desktop app continues to use the existing Developer ID and
notarization path.

## Android

`bash scripts/android/package-release.sh` builds and verifies the signed APK locally when the
four `ANDROID_KEYSTORE_*`/`ANDROID_KEY_*` variables are set. Without them the release build is
unsigned and the script refuses to report it. Create the keystore once and keep it:

```sh
keytool -genkeypair -v -keystore teamos-release.jks -alias teamos -keyalg RSA -keysize 4096 -validity 10000
base64 < teamos-release.jks | pbcopy   # paste as ANDROID_KEYSTORE_BASE64
```

Losing the keystore means existing installs can no longer be updated. The manifest still
enables cleartext traffic for development, which `scripts/android/release-gate.sh` reports as
pending. Decide before a public release.

Android GitHub sideload releases also publish `android-update.json`. The app verifies the
manifest signature, APK checksum, APK signing certificate digest, package ID, version code and
HTTPS download URL before it opens the system `PackageInstaller`. Keep the private manifest
signing key only in `ANDROID_UPDATE_SIGNING_PRIVATE_KEY_BASE64`; its matching public key is
compiled into the app. A key rotation requires an app update that trusts the new public key
before releases signed by it can be installed.

## iOS

1. 在 `apps/ios/release.json` 所配置的 Apple 团队下确认 `dev.outcomego.mobile` 的 App Store Connect
   应用记录，并登记主应用以及 `.notifications`、`.share` 两个扩展的显式 App ID。主应用需启用
   Push Notifications 和 Communication Notifications，共享扩展的描述文件须支持访问主应用的 Keychain。
2. 准备包含私钥的 Apple Distribution `.p12` 和密码、与该证书匹配且未过期的三个 App Store Connect
   描述文件，以及有上传权限的 App Store Connect 团队 API 密钥（Key ID、Issuer ID、`.p8` 原文）。
   将这些材料填入上表中的 GitHub Actions Secrets。
3. 在 App Store Connect 核对已上传的构建号，将可用的递增数字填入 `release.json`，再执行
   `python3 apps/ios/scripts/generate-project.py`。工作流直接使用提交中的构建号。若 Apple 已接受某次上传，
   后续候选构建须使用新构建号。
4. 启用 `RELEASE_IOS=true` 后在发布标签上运行。默认使用 GitHub 托管的 `xcode-27` runner 和
   `Xcode_27.2.app`。可通过 `IOS_RUNNER` 和 `IOS_XCODE` 选择其他兼容环境。普通分支的手动运行不会上传 Apple。
5. Apple 处理完成后，在 App Store Connect 的分发页面打开目标 iOS 版本，选择构建并保存。填写商店资料、
   隐私信息及审核联系信息，提供能访问测试服务器的审核账号和登录说明。选择发布方式后，依次点击
   **Add for Review** 和 **Submit for Review**。如需验证推送，为测试服务器配置相同 bundle ID 的生产 APNs 凭据。

## Desktop notes

The desktop app is `OutcomeGo` (bundle and app id `dev.outcomego.desktop`, executable `outcomego`, files named
`OutcomeGo-<version>-<os>-<arch>.<ext>`). Icons come from `packages/design-tokens/assets/outcomego.icon`.
The local server data folder is `.outcomego`; Desktop user data is pinned to its own `OutcomeGo` directory.

Windows installers are unsigned until a code-signing certificate is added, so SmartScreen will
warn. Published Windows releases now require `WINDOWS_CERTIFICATE_BASE64`,
`WINDOWS_CERTIFICATE_PASSWORD`, and the expected `WINDOWS_SIGNING_SUBJECT`; the workflow
verifies the generated installer with `Get-AuthenticodeSignature` before uploading it.
Linux builds are not signed. Siri and APNs
behaviour needs a physical device and stays a manual check.
