# 发布与维护笔记

> 本文件记录**本仓库**的发布链路与维护现状。
> 历史沿革见 [UPSTREAM.md](../UPSTREAM.md)；开发规则见 [AGENTS.md](../AGENTS.md)。

---

## 一、身份

| 项 | 值 |
|----|-----|
| npm 包 / 插件 id | `dsh-telegram-channel-zh` |
| 版本 | **0.15.0**（发版准备完成；tag 与 npm 首包发布暂缓） |
| GitHub 仓库 | <https://github.com/ciskonc/dsh-telegram-channel-ru> |
| npm 包页面 | <https://www.npmjs.com/package/dsh-telegram-channel-zh> |
| 许可证 | MIT（上游版权声明保留在 [LICENSE](../LICENSE) 末尾） |
| 上游 | [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)（MIT） |
| 融合来源 | [danilinao/dsh-telegram-channel-ru](https://github.com/danilinao/dsh-telegram-channel-ru)（俄语分支，MIT） |

> **仓库名带 `-ru`、包名带 `-zh`**，这是历史遗留：仓库是俄语分支 fork 时的名字，为避免与上游包混淆改用 `-zh` 作包名。**仓库地址用 `-ru`，npm 包名用 `-zh`**，两者不可混用。

---

## 二、本地开发环境

- 代码副本：本仓库的 git 工作副本，`src/` 为事实来源，`lib/` 为构建产物
- 依赖：`npm install`（peer 依赖 `@deepseek-ai/dsh-*` 为 alpha 系列，与 DSH 0.2.x 兼容，**实测通过**）
- 门禁：`npm run check`（typecheck → build → test → test:lib）
- 浏览器测试：`npm run test:browser`，**Windows 上必须先设 `CHROME_PATH`** 指向 chromium 可执行文件，否则会静默跳过

---

## 二点五、DSH 0.2 / 0.3 兼容与部署前置

- **peer 范围（0.15.0 起）**：`@deepseek-ai/dsh-agent|llm|session` 放宽为 `^0.2.1-alpha.2 || ^0.3.0-rc.1`。0.2.x 宿主仍满足（当前部署基线）；0.3.0-rc.1 亦满足（**运行时冒烟待部署到 0.3 宿主时验证**）。cordis / schemastery 两版均满足，范围不变。旧版本 0.14.x 加载到 0.3 仍需 `allow-version` 豁免。
- **设置路由鉴权**：两路由始终传 `auth: 'required'`——0.3 读取并做会话/Peer 鉴权；0.2 忽略该字段，仅靠插件门禁（Host 白名单 + origin + 自定义头 + 限速 + 投影）。
- **0.2 部署硬约束**：仅回环绑定（127.0.0.1/::1）+ 禁反代/隧道 + 主机防火墙。插件门禁不防伪造头直连客户端；端口可达或配置 `DSH_TELEGRAM_SETTINGS_HOSTS` 时的残余风险在插件层无解。详见 README「安全模型与部署」。
- **发布/部署前置**：推送、打 tag、npm 发布、部署 101 一律先取得用户同意；部署 101 前核对上线检查单（回环绑定、防火墙、无代理暴露）。

---

## 三、发布链路

### 3.1 GitHub

```bash
./PUBLISH.sh --dry-run     # 先看要推什么
./PUBLISH.sh               # 推送当前分支 + 标签到 origin
```

令牌取自 `~/.dsh/.credentials.yaml` 的 `refs.GITHUB_TOKEN`，经 `GIT_ASKPASS` 传递，不落在命令行、shell 历史与 `.git/config`。需要对该仓库有写权限：fine-grained 令牌需 Contents: read/write，经典令牌需 repo scope。

### 3.2 npm（主通道：CI + Trusted Publishing）

推标签 `v*` 即触发 `.github/workflows/publish.yml`：

```
checkout → setup-node → npm ci → npm run check → 版本/注册表检查 → tag 与 package.json 版本一致性校验 → npm publish --provenance --access public
```

- 无需任何长期令牌：npm 信任本仓库的这个 workflow，通过 OIDC 换取短时效令牌
- 已发布过的版本会跳过 publish（幂等）
- 带 `--provenance`，证明可回溯到本仓库的这次构建

> ⚠️ **Trusted Publisher 只能为「已存在」的包配置。** 首次发布 `dsh-telegram-channel-zh` 必须先手动发一次：
>
> ```bash
> npm publish --provenance --access public
> ```
>
> 之后到 <https://www.npmjs.com/package/dsh-telegram-channel-zh/access> 配置 trusted publisher（仓库 `ciskonc/dsh-telegram-channel-ru` + workflow 文件名 `publish.yml`），此后推标签即可自动发布。
>
> 若 npm 账号对 granular token 的权限返回 403，可用 `npm trust github` 或在包页面配置。

### 3.3 npm（备用通道：本地令牌）

```bash
./PUBLISH-npm.sh --dry-run   # 只看发布成分
./PUBLISH-npm.sh             # 实际发布
```

令牌取自 `~/.dsh/.credentials.yaml` 的 `refs.NPM_TOKEN`，写入临时 npmrc（0600，退出时清理）。

### 3.4 版本与发版纪律

- **只对重大变更发版**：新功能、模型行为变化、大型重构。小改动直接提交到 `main`。
- 顺序：`npm run check` → `npm version <major|minor|patch> --no-git-tag-version` → 写 `CHANGELOG.md` → 提交 → `git tag vX.Y.Z` → `git push origin main --tags` → GitHub Release（描述取自 CHANGELOG）

---

## 四、插件市场清单

`docs/market/ciskonc__dsh-telegram-channel-zh.yml` 是向社区目录提 PR 用的 YAML 草稿，需放到对方仓库的 `data/plugins/<owner>__<repo>.yml` 位置。

- **不是** DSH 内置 plugin-market 的清单格式
- `name` 字段必须等于 **npm 包名** `dsh-telegram-channel-zh`
- `url` 指向 GitHub 仓库 `ciskonc/dsh-telegram-channel-ru`
- 描述的 `en` / `zh` 两个语种都要填

---

## 五、当前维护状态

### 已完成（0.14.0）

- 全部界面文案译为简体中文（Telegram 侧 344 行 + 客户端 `zh` 字典 54 键），保留 ru / en 作为回退
- 全部 Markdown 文档中文化；README 去掉俄英双份重复（540 → 357 行）并补目录
- 121 处测试断言同步为中文
- 包名 / 插件 id / 路由统一为 `dsh-telegram-channel-zh`
- 修复安装脚本默认源指向错误插件的问题
- 修复 Windows 上的行尾断言失败（`\n` → `\r?\n`）

### 已完成（0.14.0 之后 → 0.15.0 发版准备；main @ `a10bb63`）

推送链路修复与体验（pushMode 轮次）：

- 修复 Windows 上 `npm run clean`（改为跨平台 `node:fs.rmSync`）
- 新增 `baseUrl` 配置（Cloudflare 反代）
- 长轮询毒丸（一条失败更新卡死后续消息）+ 网络重试
- 子代理识别改用 `delegationDepth`（重复推送根因）
- 历史页 markdown 渲染、表格支持、完成通知去抖
- 磁盘目录加载不再被 `agents.get` 拖垮（125s → <1s）
- 活动卡改造 → **pushMode 三模式**（`result` / `edit` / `stream`，默认 `edit`；`cardStyle` 已删除）
- `markdownToHtml` 补标题与列表渲染

对抗审查安全修复（方案 v2，Track A/B）：

- **H3** 设置页路由门禁：Host 白名单 + 完整 origin 比较 + 自定义头 + resolve 限速 + 响应投影（去 `bindings`、`people` 裁 `at`）；两路由始终传 `auth: 'required'`
- **M11** `resolve` 上游错误 200 → 502、body 错误 400；错误先脱敏再截断
- **H4** 通知归属：`notifyScope` 默认 `bound`、不透明 nonce 按钮（`nt:act:`）、问答/审批广播收敛为仅绑定聊天
- **H5** 仅应答私聊（群聊静默丢弃）
- **M10** `allowAllUsers` 匿名消息仍拒绝 + 设置页二次确认/红色警示
- **M1/M2** 热重载 stopped 守卫 + 调用/下载超时、下载上限与并发
- **M5** 绑定文件原子写 + .bak 恢复 + POSIX 0600 + people TTL/上限
- **M6** 选择器回调全面 token 化（legacy `me:`/`bind:` 失效）
- **M7** HTML 先渲染后分块
- **M3** `/newproject` 路径语法与目录预检（宿主仍最终把关）
- 发布门槛源码项：configSignature 去明文 token、spoilerBlock 转义、无界 Map 加上限
- **P2 终审**：resolve 限速桶表有界化（`boundedSet` 按 `CACHE_LIMIT` 裁剪，抽公开纯函数 `createResolveRateLimiter`）；群聊丢弃改一次性去重 warn 日志（H5 静默行为不变）

测试与维护（Track C/E/F）：

- status/models/catalog 磁盘路径单测补齐；版本一致性测试；package-lock 版本同步（Track E 时为 0.14.0，0.15.0 发版准备再同步）
- 发布/部署脚本加固：PUBLISH.sh 令牌变量统一、CI action SHA 固定、安装脚本凭据不落盘明文、私有运行目录、Invoke-Stop 限定 profile

架构（Track R）：

- `bridge.ts` 三阶段拆分：4319 → **1100 行**（其中非空行 980），拆出 18 个职责模块（行为不变、导出键集合不变）

终审小修（P2，merge `edbf436`）：

- tests 纳入 strict typecheck（新增 `tsconfig.test.json`，`npm run typecheck` 串接双 tsconfig）；H4 测试固定 sleep 改 sink 静默轮询（消除 flaky 根因）；approvals GUI 失败分支补 abort 监听器 detach；README `/notify` 措辞与实际过滤行为对齐
- 测试基线：**330 = 329 通过 + 1 跳过**；新增公开纯函数 `createResolveRateLimiter` 后入口导出共 **50 键**（Track R 拆分本身键集不变）

### 0.15.0 发版准备（2026-12-21）

- 版本号 0.14.0 → **0.15.0**：`package.json` 与 `package-lock.json` 同步，`tests/version-sync.test.ts` 守护一致性
- DSH 0.3 peer 兼容：`dsh-agent|llm|session` peer 范围放宽为 `^0.2.1-alpha.2 || ^0.3.0-rc.1`（`tests/version-sync.test.ts` 静态断言；仓库无 semver 包；0.3 运行时冒烟待部署验证）
- CHANGELOG 定稿「0.15.0」+ 兼容/发布说明节；README/BUILD/UPSTREAM/AGENTS/HANDOFF/PROJECT-NOTES 同步
- 测试基线 330 → **331 = 330 通过 + 1 跳过**（新增 peer 范围断言）；`npm run check` 与 test:browser 38/38 全绿
- **tag 与 npm 首包发布暂缓**：npm 账号待解封，首包需手动 `npm publish --provenance --access public`（见 §3.2）；101 部署 / hosts / pushMode 实测待用户

### 待办

代码侧已完成审查报告的高危项与 0.15.0 发版准备；剩余为发版执行与用户决策项：

- [ ] **tag 与 npm 首包发布**：npm 账号解封后手动首包 `npm publish --provenance --access public` → 绑定 Trusted Publisher → 打 tag `v0.15.0` → CI 验证（均需用户授权；见 §3.2）
- [ ] **DSH 0.3 运行时冒烟**：把插件装进 0.3 宿主验证加载（peer 范围已放宽；待部署到 101 或隔离实例时执行）
- [ ] **部署 101（0.15.0）**：插件 remove/add + 重启 dsh-web.service（需用户授权）
- [ ] 用户实测 pushMode 三档反馈
- [ ] 101 hosts 绑定去留（合规风险，需用户决策）
- [ ] 仓库加 `.gitattributes`（可选；**已评估本轮不加**，理由见 HANDOFF §三）
- [ ] CI 增加 `pull_request` 触发（可选；**已评估本轮不加**，理由见 HANDOFF §三）

完整的缺陷清单与严重级别见项目审查报告。
