---
name: local-runner
description: 本机 Docker 里的 GitHub Actions 自托管 runner，给私有仓库跑 AI review（DeepSeek / Haiku pr-agent、Opus claude-review）。在私有仓库里开 PR（gh pr create）、把 draft 标成 ready、或往已开的 PR 推提交之前使用：先确认 Docker 和 runner 在线，Docker 没开就自动启动 Docker Desktop；否则这次 DeepSeek review 会被跳过，Haiku / Opus 退回 GitHub 的付费 runner。也用于查看、修复、更新、卸载这些 runner，以及用户问「runner 在不在线」「DeepSeek 为什么没审」时。
---

# local-runner：本机 Docker runner（私有仓库的 AI review）

私有仓库调用中央 workflow（`Synchain-oss/ci-workflows` 的 `pr-agent.yml`、`claude-review.yml`）时写了
`runner: auto`，每次 PR 事件先跑一个几秒钟的 `route` job：GitHub 上能看到本机 runner 在线，review 就交给本机跑
（不花 Actions 分钟）；看不到时 Haiku / Opus 改用 GitHub 的 runner（花钱），DeepSeek（`fallback: skip`）直接不跑。
所以开 PR 前让 runner 在线，是这个 skill 唯一的日常用途。

下文 `<skill>` 指本 skill 所在目录（加载时给出的 base directory）。脚本是 `<skill>/local-runner.mjs`（Node 18+）。

## 开 PR 或推送到 PR 之前（每次都做）

```bash
node <skill>/local-runner.mjs ensure
```

它会依次：Docker 引擎没运行就启动 Docker Desktop 并等它起来（最多 3 分钟）→ 镜像不存在就构建 →
按 `~/.synchain-runner/runners.json` 启动或注册每个容器 → 等到 GitHub 显示每个仓库都有在线 runner（最多 2 分钟）。
顺带修复：GitHub 上注册没了的容器会重建，超出 `count` 或旧命名的容器会删掉。

- 成功（最后一行 `all repositories have an online local runner.`）：照常开 PR / 推送。
- 失败：**不要因此不开 PR**。照常开，然后告诉用户：runner 没起来（附上输出最后几行），这次 DeepSeek 跳过、
  Haiku 和 Opus 用了 GitHub runner。修好以后可以重跑那次 workflow 补上 DeepSeek：
  `gh run rerun <run-id> -R <owner/repo>`（重跑会重新判断 runner）。
- 只是看看状态用 `status`（只读，随时可跑）。
- public 仓库（Synchain-oss 下的）不用这个 skill：它们永远跑 GitHub runner，分钟免费。

## 其它命令

| 命令 | 做什么 |
|---|---|
| `status` | Docker 是否运行；每个仓库本地容器几个在跑；GitHub 上几个在线、几个忙、几个离线 |
| `up` | 同 `ensure`，但不等 GitHub 显示在线 |
| `down` | 停掉所有 runner 容器（注册保留，GitHub 显示离线，review 自动退回 GitHub） |
| `rebuild` | 改过 `docker/` 里的文件或要升级 runner 时：重建镜像、重建全部容器（同名注册会被替换） |
| `remove` | 删除全部容器，并在 GitHub 上删掉本机的注册（卸载用） |
| `prune` | 删掉已经不在配置里的仓库的容器和注册（仓库要转 public 时用，见 `skills/go-public`） |
| `set-status-token <account>` | 把 route job 用的 fine-grained token（只接受 `github_pat_`）存进配置里该账号的仓库的 `RUNNER_STATUS_TOKEN` secret |

`docker logs <容器名>` 看单个 runner 的日志；容器名是 `slr-<owner>--<repo>-<序号>`，本机 runner 名形如 `<主机名>-slr-<owner>--<repo>-<序号>`。

排错：日志里出现 "registration has been deleted" 或 "no longer exists" 时跑 `ensure`（它会重新注册）。

## 第一次安装（用户做一次，agent 不要替用户建 token）

1. **配置**：照 `<skill>/runners.example.json` 写 `~/.synchain-runner/runners.json`，只列**私有**仓库；
   `count` 是这个仓库的 runner 数，一次 push 会同时来 3 个 review，忙的仓库给 3–4 个。
   这个文件含私有仓库名，**不要提交到任何仓库**。
2. **route 用的 token**：每个账号一个 fine-grained personal access token：Resource owner 选该账号，
   Repository access 只选配置里的私有仓库，Permissions 只给 Repository → **Administration: Read-only**。
   复制 token 后运行 `node <skill>/local-runner.mjs set-status-token <account>`（路径用正斜杠；从剪贴板读取，管道输入加 `--stdin`，先用 token
   试读每个仓库的 runner 列表，再写进 secret，不打印 token）。token 过期后 route 会在运行页面给黄色 warning，
   review 全部退回 GitHub，换新 token 再跑一次这条命令即可。
3. **启动**：`node <skill>/local-runner.mjs ensure`。
4. **装 skill**：`New-Item -ItemType Junction -Path "$HOME\.claude\skills\local-runner" -Target "<ci-workflows 检出目录>\skills\local-runner"`。
   之后 `git pull` 那个检出目录就能更新 skill。
5. **建议**：Docker Desktop → Settings → General 勾上「Start Docker Desktop when you sign in」。容器带
   `--restart unless-stopped`，Docker 一起来 runner 就自动上线；这个 skill 是第二道保险。

## 规矩

- 只给**私有**仓库注册。配置里的仓库变成 public 后，`up` / `ensure` 会撤下它的容器和注册并提醒你：public 仓库的 fork PR 能在这台电脑上跑代码。
- 只给**有写权限的人都是你信任的人**的私有仓库注册 runner（最好只有你自己）。有不完全信任的协作者有写权限的仓库
  （例如同学共用的仓库）不要放进 `runners.json`，因为有写权限的人改 workflow 就能在这台电脑上跑命令。
  新加协作者之前也先想清楚这一点。
  查协作者：`gh api repos/<owner>/<repo>/collaborators --jq '.[].login'`。
- 私有仓库的 Actions 设置里不要开「Run workflows from fork pull requests」。
- 不打印、不提交任何 token；registration token 只经环境变量交给 docker。
- 镜像布局（runner 装在 `/home/runner/actions-runner`，工作目录 `/home/runner/work`，用户 `runner`）照搬 GitHub
  的 ubuntu-latest：claude-review 的读取禁区按这个布局写的，不要改。
- runner 容器能用本机 Docker（pr-agent 要 `docker` 跑它的镜像），等于对 Docker Desktop 的虚拟机有 root 权限。
  所以只服务自己的私有仓库；有写权限的人改 PR 里的 workflow 就能在这台机器上跑命令，这和 GitHub runner 不同。

## 怎么看一次 review 跑在哪

每个 review workflow 的运行里多了 `route` job，它的 summary 写着 `runner: local -> ...` 或 `runner: fallback -> ...`；
token 没设或失效时那里有黄色 warning。review job 本身的「Set up job」里能看到 runner 名（名字里有 `-slr-` 的是本机 runner，形如 `<主机名>-slr-<owner>--<repo>-<序号>`）。
