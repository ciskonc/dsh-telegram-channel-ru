# 构建、检查与发布

项目自成一体：`npm install` 之后即可构建、检查与打包，无需外部机器，也无需
手工复制代码。

## 各文件职责

| 路径 | 职责 |
|---|---|
| `src/*.ts` | **唯一事实来源**，只在这里修改 |
| `lib/*.js`、`lib/*.d.ts` | `npm run build`（tsc）的产物；DSH 加载 `main: lib/index.js` |
| `client/client.js` | 设置页面的**浏览器端一半**：面向 `window.__ModuleLoader__` 的传统脚本，不经构建——直接修改并按原样提交 |
| `tests/` | 针对 `src/` 源码的 `node:test`；另有 `tests/lib/` 负责检查构建新鲜度 |
| `tests/browser/` | 在 headless Chrome 中人工检查页面（`npm run test:browser`），不在 `npm run check` 之内 |
| `tsconfig.json` | `target ES2022`、`module NodeNext`、`strict`、`rootDir src`、`outDir lib` |

`lib/` 是有意提交进 git 的：DSH 以 `link:` 依赖方式接入插件并直接执行仓库里
的文件，因此克隆后不做构建也必须能运行。规则很简单：**改了 `src/`，就在同一
次提交里重建 `lib/`。**

## 环境要求

- Node.js ≥ 22（仓库中在 26.x 上验证过：测试经 `tsx` 运行）。
- npm（或 pnpm）用于安装开发依赖。
- 仅在 `npm install` 时需要访问 `registry.npmjs.org`。

## 安装依赖

```bash
npm install          # 安装 tsc、tsx、@types/node 以及用于类型的 DSH peer 包
```

`@deepseek-ai/dsh-*` 同时出现在 `peerDependencies`（由 DSH 运行时提供）与
`devDependencies`（与宿主实际运行版本一致的精确版本，`0.2.1-alpha.2`）中。
这样 `tsc` 校验代码时面对的是真实类型，而不是占位声明。

## 构建

```bash
npm run build        # tsc：src/ → lib/（js + .d.ts）
npm run clean        # 删除 lib/（干净发布前）
npm run typecheck    # 仅类型检查，不写文件
```

## 检查

```bash
npm test             # 针对 src/ 的测试（tsx + node:test）
npm run test:lib     # lib/ 由当前 src/ 构建（导出与文案一致性）
npm run check        # typecheck → build → test → test:lib（提交前跑的就是它）
npm run test:browser # headless Chrome 中的设置页面检查：真实 React
```

当前基线（main @ `edbf436`）：`npm test` **330 个测试 = 329 通过 + 1 跳过**
（zstd 原生模块不可用时的回退用例）；`npm run test:browser` **38 项**。
`npm run typecheck` 串接 `tsconfig.json` 与 `tsconfig.test.json`——tests 也
纳入 strict 校验（P2）。原「H4 nonce replayed from another chat」flaky 已
消除根因（P2-4：固定 sleep 改为 sink 静默轮询）；如仍偶发时序失败，先重跑
再判断。

`test:browser` 用真实 React（devDependencies，`node_modules/react/umd` 的
UMD 构建）在 `google-chrome --headless` 中渲染 `client/client.js`，并像人一样
走完页面：状态、按 `@username` 添加、取消勾选、保存（直接校验 ops 本身——
只写入变化字段、且旧的 `allowedUserIds` 被移除）、删除、「允许所有人」警告。
没有 Chrome 或没有 `node_modules/react/umd` 时，脚本以退出码 0 结束并输出
「skipped」，因此它不在 `npm run check` 之内。`CHROME_PATH` 可显式指定浏览器。

无 Chrome 时的浏览器端检查：`tests/client-bundle.test.ts` 通过假的
`window.__ModuleLoader__` 加载 `client/client.js`，验证 bundle 以包名注册、
表单放入 `plugins.bundle.config` 槽位（键为 `dsh-telegram-channel-zh`）、
设置取自 `ctx.configForms.get('dsh-telegram-channel-zh')`。

测试既不需要机器人也不需要网络：Telegram 客户端是 mock 的，目录通过
`DSH_HOME`（否则宿主的真实会话会泄入测试）与 `DSH_TELEGRAM_BINDINGS_FILE`
隔离。

## 打包

```bash
npm pack             # 构建 tarball，不发布即检查内容
npm pack --dry-run   # 只列文件清单
```

进入包内的有 `lib/`、`client/`、`src/`、`scripts/`、`cordis.patch.yml`、
`README.md`、`UPSTREAM.md`、`BUILD.md`、`LICENSE`（`files` 字段）。
`prepublishOnly` 会执行 `clean → build → test → test:lib`，所以未构建的包
无法发布。

## 在 DSH 中安装插件

从仓库安装（开发）：

```bash
dsh plugin --profile web add link:/home/alexey/projects/tg-bot-dsh
systemctl restart dsh          # 插件仅在启动时挂载
```

从 npm 安装：

```bash
dsh plugin --profile web add dsh-telegram-channel-zh
```

配置是 `~/.dsh/profiles/web/cordis.patch.yml` 中按 `id` 定位的覆写行（令牌、
白名单）；细节见 `README.md`。该行的 `id` 等于包名，因此包改名时 `id` 也要
跟着改——旧的配置行需要迁移（见 `README.md` 中的迁移章节）。

## 版本与兼容性

DSH 会把 peer 依赖 `@deepseek-ai/dsh*` 与运行时版本比对。自 0.8.0 起，版本
范围以 0.2.x 运行时为准（`^0.2.1-alpha.2`）；**自 0.15.0 起**放宽为
`^0.2.1-alpha.2 || ^0.3.0-rc.1`，因此 0.2.x 宿主**不需要**
`allow-version` 豁免，`0.3.0-rc.1` 亦满足（`@deepseek-ai/dsh-agent` /
`dsh-llm` / `dsh-session` 三项均放宽；cordis 与 schemastery 两版宿主本就
满足，范围不变）。

**0.3 运行时冒烟尚未做**：peer 范围已放宽，但把插件实际装进 0.3 宿主验证
加载仍待部署（101 或隔离实例）时执行。**旧版本 0.14.x 加载到 0.3 宿主
仍需豁免**（其 peer 上限 `<0.3.0` 不匹配预发布版，DSH 将**拒绝加载**）：

```bash
dsh plugin --profile web allow-version dsh-telegram-channel-zh@<version> \
  --dsh-version <dsh version> --accept-risk
```

豁免累积存放在 `~/.dsh/profiles/web/compatibility.json`。

> 插件代码本身与 0.3 兼容（设置路由始终传 `auth: 'required'`，0.2 忽略该
> 未知字段、0.3 读取并做宿主鉴权）；此前的唯一阻塞点是 peer 版本范围，
> 自 0.15.0 起已放宽（运行时冒烟待部署时验证）。

## 发布

> **当前状态（2026-12-21）**：发版准备版本号已定为 **0.15.0**
> （`package.json` / `package-lock.json` / CHANGELOG 已同步，门禁全绿）。
> **tag 与 npm 首包发布暂缓**：npm 账号待解封，且首次发布必须手动
> `npm publish --provenance --access public`（Trusted Publisher 只能为
> 「已存在」的包配置）；待账号解封后按下方流程手动首包，再打 tag。

```bash
npm version minor --no-git-tag-version   # 或 major/patch——提升版本号（用户授权后）
npm run check                            # 全绿
git commit -am "release: vX.Y.Z"
git tag vX.Y.Z
./PUBLISH.sh                             # GitHub：push main + 标签（令牌取自 DSH 凭据库）
```

`./PUBLISH.sh` 的令牌读入脚本变量 `DSH_PUSH_TOKEN`（提取 / askpass 读取 /
git 命令环境导出三处同名），执行前临时关闭 xtrace 防令牌回显；令牌经
`GIT_ASKPASS` 传递，不落在命令行、shell 历史或 `.git/config`。

推送标签 `vX.Y.Z` 会触发 GitHub Actions 并**发布到 npm**（见下文）。

GitHub Release 针对**大型**改动发布：标题是版本号，描述取自
`CHANGELOG.md`。小改动走普通提交。

### npm：从 GitHub Actions 发布（主要路径）

包为 `dsh-telegram-channel-zh`（所有者 `lex1133`）。发布由
[`.github/workflows/publish.yml`](.github/workflows/publish.yml) 以
**Trusted Publishing**（OIDC）完成：`package.json` 里没有令牌，仓库设置里
没有密钥——npm 因对该仓库特定 workflow 的信任而发放短效令牌（`npm trust
github`，即网站上的 Trusted Publisher）。Provenance（`--provenance`）自动
附加，npm 上的版本会拿到出处证明：可见它由哪个提交、哪个 workflow 构建。

```bash
git tag v0.9.0 && git push origin v0.9.0   # → Actions：npm ci、npm run check、npm publish
```

首次运行是 `v0.8.2`（2026-10-22），`conclusion: success`，日志中有
`publish Signed provenance statement with source and build information from
GitHub Actions`；版本约一分半钟后公开
（`Your package is being processed and may take a few minutes to become
available`——这是正常现象，不要重复发布）。

信任绑定在「仓库 + workflow 文件」这对组合上——
`ciskonc/dsh-telegram-channel-ru` + `publish.yml`。**重命名仓库或 workflow
文件会破坏发布：** OIDC 声明不再与已配置的信任匹配。此时执行
`npm trust revoke` 后重新 `npm trust github`（或在包页面上修改）。把包迁入
组织时同理。

workflow 是幂等的：若 `package.json` 中的版本已在注册表中，发布步骤会被
跳过；标签与版本不一致时构建会失败。

查看信任状态（需要 2FA 会话；可绕过 2FA 的 granular 令牌对这两个请求都得到
403，所以脚本里的 `trust list` 经常读不到）：

```bash
npm trust list dsh-telegram-channel-zh       # 查看当前配置
npm trust revoke dsh-telegram-channel-zh --id=<id>
```

另一个令牌相关的坑：**向 `.github/workflows/*` 推送改动要求 `workflow`
scope**（fine-grained：`Workflows: Read and write`；classic：`workflow`）。
缺少它时 `git push` 会回答 `refusing to allow a Personal Access Token to create
or update workflow .github/workflows/publish.yml without workflow scope`——
文件本身已在提交里，扩展 scope 后重跑 `./PUBLISH.sh` 即可。

修改信任需要 2FA 和 npm 会话（可绕过 2FA 的 granular 令牌不能用于
`npm trust`）——这一步由账号所有者在
<https://www.npmjs.com/package/dsh-telegram-channel-zh/access> 上完成。

### npm：本地发布（备用路径）

```bash
./PUBLISH-npm.sh            # npm publish，令牌 NPM_TOKEN 取自 DSH 凭据库
./PUBLISH-npm.sh --dry-run  # 只列包内容
```

脚本从 `~/.dsh/.credentials.yaml` 读取令牌，放入临时 `npmrc`（0600，退出时
删除）后调用 `npm publish`；令牌不会进入 `~/.npmrc`、`.git/config` 或
shell 历史。本地发布**不带 provenance**——对备用路径来说正常，主通道仍是
CI。

发布行为异常时值得知道的几件事：

- **账号开启了 staged publishing + 2FA。** 手动 `npm publish` 可能不是失败，
  而是在注册表里创建占位版本 `0.0.0-stage`（「Temporary Holding
  Version」），真实版本则保留到 2FA 确认。此时 `npm stage list` 可能显示为
  空——更可靠的是查看已授权的 packument：
  `curl -H "Authorization: Bearer $NPM_TOKEN" https://registry.npmjs.org/dsh-telegram-channel-zh`
  ——其中既能看到占位版本，也能看到等待中的版本（`dist-tags.latest`）。
- **重复提交同一版本。** `npm publish` 不会发送已存在的版本：
  `You cannot publish over the previously published versions: X.Y.Z`——
  说明版本已被接受，去注册表确认即可。
- **占位版本 `0.0.0-stage`** 若真实版本是二次送达的，它会留在版本列表里。
  只有所有者能在 npm 网站上删除它（或用可绕过 2FA 的令牌）：granular 令牌
  下的 `npm unpublish` 会回答 `403 Granular access tokens that bypass
  two-factor authentication may not perform this action`。它不影响安装——
  `dist-tags.latest` 指向真实版本。

发布后的检查：

```bash
curl -s https://registry.npmjs.org/dsh-telegram-channel-zh | python3 -c \
  "import json,sys;d=json.load(sys.stdin);print(d['dist-tags'],list(d['versions']))"
cd /tmp && npm i dsh-telegram-channel-zh@<version> && node -p \
  "require('/tmp/node_modules/dsh-telegram-channel-zh/package.json').version"
```

## English (short)

`src/` is the source of truth; `lib/` is its build output and is committed
because DSH runs the package from the checkout. `npm install && npm run check`
(or `npm run build`) is the whole toolchain; `npm run test:lib` fails when
`lib/` is stale. Publishing runs `clean → build → test → test:lib` via
`prepublishOnly`. Releases are published to npm from GitHub Actions on a `v*` tag
using npm Trusted Publishing (OIDC, no tokens in the repo).
