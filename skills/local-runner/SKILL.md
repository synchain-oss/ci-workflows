---
name: local-runner
description: 本机 Docker 里的 GitHub Actions 自托管 runner，给私有仓库跑 AI review（DeepSeek / Haiku pr-agent、Opus claude-review）。在私有仓库里开 PR（gh pr create）、把 draft 标成 ready、或往已开的 PR 推提交之前使用：先确认 Docker 和 runner 在线，Docker 没开就自动启动 Docker Desktop；否则这次 DeepSeek review 会被跳过，Haiku / Opus 退回 GitHub 的付费 runner。也用于查看、修复、更新、卸载这些 runner，给 runner 加一个仓库，私有仓库改成 public 之前撤下它的 runner，以及用户问「runner 在不在线」「DeepSeek 为什么没审」时。
---

# local-runner：本机 Docker runner（私有仓库的 AI review）

私有仓库调用中央 workflow（`Synchain-oss/ci-workflows` 的 `pr-agent.yml`、`claude-review.yml`、`deepseek-review.yml`）时写了
`runner: auto`，每次 PR 事件先跑一个几秒钟的 `route` job：GitHub 上能看到本机 runner 在线，review 就交给本机跑
（不花 Actions 分钟）；看不到时 Haiku / Opus 改用 GitHub 的 runner（花钱），DeepSeek（`fallback: skip`）直接不跑。
route 查不了 runner 状态时（`RUNNER_STATUS_TOKEN` 没设、过期，或 GitHub API 出错），三个 review 都在 GitHub 的 runner 上跑（花钱），
运行页面有一条红色 error 注释。所以开 PR 前让 runner 在线、token 有效，是这个 skill 的日常用途。

下文 `<skill>` 指本 skill 所在目录（加载时给出的 base directory）。脚本是 `<skill>/local-runner.mjs`（Node 18+）。

## 开 PR 或推送到 PR 之前（每次都做）

用 10 分钟的超时运行（Bash 工具的 timeout 给 600000），或者放到后台跑并等它结束：

```bash
node <skill>/local-runner.mjs ensure
```

它会依次：Docker 引擎没运行就启动 Docker Desktop 并等它起来（最多 3 分钟）→ 镜像不存在就构建（第一次、或
`docker/` 里的文件改过之后，要几分钟）→ 按 `~/.synchain-runner/runners.json` 启动或注册每个容器 → 检查
`RUNNER_STATUS_TOKEN` → 等到 GitHub 显示每个仓库都有本机的在线 runner（最多 2 分钟）。
顺带修复：GitHub 上注册没了的容器会重建，超出 `count` 或旧命名的容器会删掉。

- 每一行 `!!!` 和 `warnings:` 下的每一条，都原样转告用户，退出码是 0 也要转告（例如 token 快过期、某仓库缺 secret、
  某仓库变成了 public、容器用的是旧镜像（要 `rebuild`）、有不在配置里的仓库的容器（要 `prune`））。
- 退出码 0，最后一行是 `all repositories have an online local runner.`：照常开 PR / 推送。
- 退出码不是 0（1 或 2；有时最后列出 `problems:`，有时只有一行 `local-runner: ...` 的错误）：**照样开 PR / 推送**，
  然后把输出告诉用户（有 problems 列表就附上）：没有在线本机 runner 的仓库，这次 DeepSeek 不跑，Haiku 和 Opus 用
  GitHub runner。修好以后重跑那次 workflow 补上：
  `gh run rerun <run-id> -R <owner/repo>`（不加 `--failed`，等于页面上的「Re-run all jobs」，route 会重新判断）。
- 命令超时被杀了：先跑 `status` 看实际状态再下结论。Docker Desktop 会继续启动，容器会跟着自己起来。
- 只是看看状态用 `status`（只读，随时可跑）。
- public 仓库（Synchain-oss 下的）不用这个 skill：它们永远跑 GitHub runner，分钟免费。

## 其它命令

| 命令 | 做什么 |
|---|---|
| `status` | Docker 是否运行；每个仓库本地容器几个在跑；GitHub 上几个在线、几个忙、几个离线；警告（见下） |
| `up` | 同 `ensure`，但不查 token，也不等 GitHub 显示在线 |
| `down` | 停掉所有 runner 容器（注册保留，GitHub 显示离线：Haiku / Opus 改用 GitHub runner（花钱），DeepSeek 不跑） |
| `rebuild` | `docker/` 里的文件改过（包括 `git pull` 更新 skill 带来的改动；`ensure` / `status` 会警告容器用的是旧镜像）或要升级 runner 时用。旧镜像上的容器用不上新的修复（包括安全修复），直到 `rebuild` 重建它们。先检查配置里每个仓库（能读到可见性、是私有、能列出 runner），有一个不过就什么都不改；都过了才重建镜像、重建这些仓库的容器（同名注册被替换）。不在配置里的仓库的容器不动，留给 `prune` |
| `remove` | 卸载：删除全部 runner 容器（包括已不在配置里的仓库的），并在 GitHub 上删掉本机的注册。见「卸载」 |
| `prune` | 删掉已经不在配置里的仓库的容器和注册，见「仓库要改成 public 之前」 |
| `set-status-token <account>` | 把 route job 用的 fine-grained token（只接受 `github_pat_`）存进配置里该账号的仓库的 `RUNNER_STATUS_TOKEN` secret，并把它的过期时间和通过检查、写进了 secret 的仓库记到 `~/.synchain-runner/status-token.json`（不含 token 本身）。有仓库没通过检查或 secret 没写进去时，退出码 1 |

`up`、`ensure`、`prune`、`remove` 遇到单个仓库或容器的问题不会中途退出，做完能做的，最后列出 `problems:` 并以退出码 1
结束；没有问题才打印成功的最后一行。警告不影响退出码。Docker 起不来、`docker ps` 失败、镜像构建失败时直接退出
（退出码 1，只有一行 `local-runner: ...`）；配置文件有错时退出码 2。

`status` 和 `ensure` 的警告（`up` 只给前两条）：容器用的是旧镜像（跑 `rebuild`）；有不在配置里的仓库的容器，它们还能接那些仓库的
job（跑 `prune`）；token 已经过期；14 天内过期；配置里的私有仓库不在 token 检查过并写进了 secret 的仓库里；仓库缺
`RUNNER_STATUS_TOKEN` secret（查不了时说查不了）；没有记录（过期时间未知：下次换 token 时跑一次 `set-status-token`）。

`docker logs <容器名>` 看单个 runner 的日志；容器名是 `slr-<owner>--<repo>-<序号>`，本机 runner 名形如 `<主机名>-slr-<owner>--<repo>-<序号>`。

排错：日志里出现 "registration has been deleted" 或 "no longer exists" 时跑 `ensure`（它会重新注册）。

## 第一次安装（用户做一次，agent 不要替用户建 token）

1. **配置**：照 `<skill>/runners.example.json` 写 `~/.synchain-runner/runners.json`，只列**私有**仓库；
   `count` 是这个仓库的 runner 数，一次 push 会同时来 3 个 review（自动跑 deepseek-review 的仓库是 4 个），忙的仓库给 3–4 个。
   这个文件含私有仓库名，**不要提交到任何仓库**。
2. **route 用的 token**：每个账号一个 fine-grained personal access token：Resource owner 选该账号，
   Repository access 只选配置里的私有仓库，Permissions 只给 Repository → **Administration: Read-only**。
   Expiration 可以选 No expiration；选了日期也行，`status` / `ensure` 会在过期前 14 天开始提醒。
   复制 token 后运行 `node <skill>/local-runner.mjs set-status-token <account>`（路径用正斜杠；从剪贴板读取，管道输入加 `--stdin`，先用 token
   试读每个仓库的 runner 列表，再写进 secret，不打印 token；有仓库没写进去时退出码 1，照输出修好再跑一次）。token 过期或没设时 route 查不了 runner 状态：
   三个 review 都在 GitHub runner 上跑（花钱），运行页面有红色 error 注释。换新 token 再跑一次这条命令即可。
3. **启动**：`node <skill>/local-runner.mjs ensure`。
4. **装 skill**：`New-Item -ItemType Junction -Path "$HOME\.claude\skills\local-runner" -Target "<ci-workflows 检出目录>\skills\local-runner"`。
   之后 `git pull` 那个检出目录就能更新 skill。`git pull` 带来了 `docker/` 里的改动时，跑一次 `rebuild`
   （`ensure` 会警告容器用的是旧镜像），否则已有的容器还用旧镜像。
5. **建议**：Docker Desktop → Settings → General 勾上「Start Docker Desktop when you sign in」。容器带
   `--restart unless-stopped`，Docker 一起来 runner 就自动上线；这个 skill 是第二道保险。

## 以后加一个仓库

1. 查协作者：`gh api repos/<owner>/<repo>/collaborators --jq '.[].login'`。有写权限的人都要是你信任的人（见「规矩」），否则不要加。
2. 把仓库加进 `~/.synchain-runner/runners.json`（只能是私有仓库）。
3. **用户自己做，agent 不要替用户编辑或 Regenerate token**：在 GitHub 上编辑这个账号的 fine-grained token
   （Settings → Developer settings → Fine-grained tokens），Repository access 里加上这个仓库。token 的值只在创建或
   Regenerate 时显示一次；手上没有就 Regenerate。Regenerate 会让旧值立刻失效，所以紧接着做第 4 步，
   新值会写进这个账号所有仓库的 secret。
4. 用户复制 token 后，运行 `node <skill>/local-runner.mjs set-status-token <account>`；退出码 1 时照输出修好再跑一次。
5. 运行 `node <skill>/local-runner.mjs ensure`，确认没有 problems 和 warnings。
6. 改这个仓库的调用方 workflow：pr-agent 和 claude-review 的调用加上 `runner: auto` 和
   `runner_status_token: ${{ secrets.RUNNER_STATUS_TOKEN }}`（在 `secrets:` 下）；DeepSeek 的 pr-agent 调用再加
   `fallback: skip`（Haiku / Opus 不加）。写法见 ci-workflows README 的 "Local runner (private repos)"。

## 仓库要改成 public 之前

public 仓库的 fork PR 可以指定这台电脑的 runner，所以按顺序做完下面四步，最后才改可见性：

1. 从 `~/.synchain-runner/runners.json` 删掉这个仓库（它是最后一个时，留下 `"repos": []`；`prune`、`status`、`remove` 都能用）。
2. 在 Docker 运行时跑 `node <skill>/local-runner.mjs prune`：它先停掉并删除这个仓库的容器，再删掉本机在 GitHub 上的注册。
   删不掉注册时它会说，照提示到仓库的 Settings → Actions → Runners 手动删。
3. 确认：`status` 不再列出它的容器，仓库的 Settings → Actions → Runners 里没有 `synchain-local` 标签的 runner。
4. 然后才把仓库改成 public。

`up` / `ensure` 发现配置里的仓库已经是 public 时也会撤下它的容器和注册，runner 的 job-started hook 也会拒绝
public 仓库和 fork PR 的 job（见「规矩」）。这些只是兜底，不是流程：改 public 之前一定按上面四步做。

## 卸载

1. `node <skill>/local-runner.mjs remove`：删除全部 runner 容器（包括已不在配置里的仓库的）和本机在 GitHub 上的注册。
2. 把各仓库的调用方 workflow 改回去：删掉 `runner`、`fallback` 和 `runner_status_token`（回到默认的 GitHub runner）。
   不改的话每个 PR 仍多跑一个 route job；第 3 步删掉 secret 以后 route 查不了 runner 状态，三个 review（包括
   DeepSeek）都在 GitHub runner 上跑（花钱），并带红色 error 注释。
3. 删掉各仓库的 `RUNNER_STATUS_TOKEN` secret（`gh secret delete RUNNER_STATUS_TOKEN -R <owner/repo>`），
   再在 GitHub 上删掉那个 fine-grained token。

## 规矩

- 只给**私有**仓库注册。仓库要改成 public，先按「仓库要改成 public 之前」撤下 runner：public 仓库的 fork PR 能在这台电脑上跑代码。
- 每个 job 开始前，runner 先跑 job-started hook（`docker/job-started.sh`）：job 不是来自这个 runner 注册的那个私有仓库，
  或者是 fork 来的 PR，hook 就让 job 失败，并杀掉跑这个 job 的 worker 进程（`Runner.Worker`）。只让 hook 失败不够：
  runner 照样会跑 `if: always()` 的步骤和 action 的 `pre:` 步骤。这只是兜底，改 public 之前一定先撤下 runner。
  被拒的 job 在 GitHub 上只显示失败，没有日志也没有说明（worker 来不及上传）；原因记在容器里的文件
  （`docker exec <容器名> cat /var/log/synchain-runner/refused.log`），`status` / `ensure` 会把最近 7 天被拒的 job 列进 warnings，照原样转告用户。
- 只给**有写权限的人都是你信任的人**的私有仓库注册 runner（最好只有你自己）。有不完全信任的协作者有写权限的仓库
  （例如同学共用的仓库）不要放进 `runners.json`，因为有写权限的人改 workflow 就能在这台电脑上跑命令。
  新加协作者之前也先想清楚这一点。
  查协作者：`gh api repos/<owner>/<repo>/collaborators --jq '.[].login'`。
- 私有仓库的 Actions 设置里不要开「Run workflows from fork pull requests」。
- 不打印、不提交任何 token。registration token 不进容器的配置（`docker inspect` 看不到）：脚本在容器启动后用
  `docker exec` 从 stdin 把它写进容器里只有 root 能读的文件，entrypoint 注册时读出并立刻删掉，经环境变量
  （`ACTIONS_RUNNER_INPUT_TOKEN`）交给 `config.sh`，不放在命令行上（`docker top` 看不到）。
- 镜像布局（runner 装在 `/home/runner/actions-runner`，工作目录 `/home/runner/work`，用户 `runner`）照搬 GitHub
  的 ubuntu-latest：claude-review 的读取禁区按这个布局写的，不要改。
- runner 容器能用本机 Docker（pr-agent 要 `docker` 跑它的镜像），等于对 Docker Desktop 的虚拟机有 root 权限。
  所以只服务自己的私有仓库；有写权限的人改 PR 里的 workflow 就能在这台机器上跑命令，这和 GitHub runner 不同。
  entrypoint 不改 docker socket 本身（它是所有容器共用的），只让容器里 runner 用户的 docker 组用上 socket 的 gid。

## 怎么看一次 review 跑在哪

每个 review workflow 的运行里多了 `route` job，它的 summary 写着 `runner: local -> ...`、`runner: fallback -> ...`
或 `runner: github (runner status unknown) -> ...`；最后一种是 token 没设、失效，或 GitHub 的 runners API 出错，
那里有红色 error 注释，写着原因。
review job 本身的「Set up job」里能看到 runner 名（名字里有 `-slr-` 的是本机 runner，形如 `<主机名>-slr-<owner>--<repo>-<序号>`）。

route 只在开始时判断一次：

- 判给本机 runner 的 review 会一直等本机 runner。电脑睡眠或关机就一直等（最多 24 小时），醒来后接着跑；
  同一个 PR 有新的 push 会取消它。
- 本机 runner 上的 review 失败后要重跑，用「Re-run all jobs」（或 `gh run rerun <run-id>`，不加 `--failed`），
  不要用「Re-run failed jobs」：它沿用上次 route 的结果，又排回本机 runner。
