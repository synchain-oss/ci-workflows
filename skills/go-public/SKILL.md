---
name: go-public
description: 把 GitHub 私有仓库改成 public（或转到组织 synchain-oss 名下再公开）之前和之后按清单走一遍：扫 git 历史里的密钥，撤掉本机 self-hosted runner 和 RUNNER_STATUS_TOKEN，清理 AI review 调用方的 runner 参数，收紧 Actions 设置，同步文档，再用只读脚本 check-public.mjs 确认没有漏项。用户说「开源」「公开这个仓库」「改成 public」「转到 synchain-oss」时使用。反方向（public 改回 private）也用它：重新挂本机 runner、设 RUNNER_STATUS_TOKEN、调用方加回 runner: auto。
---

# go-public：私有仓库改公开

私有仓库的 Actions 分钟要花钱，所以私有仓库的 CI 做了三件省钱的事：AI review 跑在本机的 self-hosted runner 上
（local-runner skill），CI job 放在 ubuntu-slim 上，一些 job 关掉或改成手动。公开以后 GitHub 的标准 runner 免费，
本机 runner 反而成了漏洞：任何人从 fork 开 PR，都可能让 workflow 在这台电脑上跑代码。这个 skill 按顺序撤掉这些安排，
并检查公开仓库特有的风险。

下文 `<skill>` 指本 skill 所在目录，`<local-runner>` 指 local-runner skill 的目录（同一个 ci-workflows 检出里的
`skills/local-runner`）。`<o>/<r>` 是要公开的仓库，`<account>` 是对它有 admin 的 gh 账号。

## 规矩

- 改可见性、转移仓库、改写 git 历史，这三件事只在用户明确说「现在做」之后做。改写历史由用户决定，agent 不替用户拿主意。
- 不打印、不提交任何 token 或密钥。gitleaks 一律带 `--redact`，结果只报数目和位置。
- 顺序不能乱：**先撤本机 runner，再把仓库改成 public**。public 仓库上一刻也不能挂着本机 runner。
- gh 有多个账号时，`gh auth status` 看当前账号，`gh auth switch --user <account>` 切到有 admin 的那个。

## 检查脚本

```bash
node <skill>/check-public.mjs <o>/<r> [--account <account>] [--clone <本地克隆目录>] [--scan-history]
```

- 脚本只读，不改任何东西，也不打印 token。每项一行 `PASS` / `INFO` / `WARN` / `FAIL`，最后是汇总；有 FAIL 时退出码是 1。
- 在私有仓库上跑出来的 FAIL，就是下面「转之前」要做的事。
- `--account` 默认是 owner 名。owner 是组织、gh 里没有同名账号时，脚本改用 gh 的当前账号，并在第一行说明。
- 不给 `--clone` 时脚本读 GitHub 上默认分支的 workflow。PR 事件用的是 PR 合并结果里的 workflow 文件，大体就是
  base 分支的版本，所以 `dev`、`main` 这类收 PR 的长期分支要分别检查：切到那个分支的克隆，用 `--clone` 再跑一次。
- `--scan-history` 把仓库 mirror clone 到临时目录，用 gitleaks 扫全部历史，查敏感文件名，结束后删掉临时目录。
  要几分钟，需要 Docker。

## 转之前（必须）

### 1. 扫历史里的密钥

公开以后整个 git 历史都能看到：所有分支、tag、已经删掉的文件，还有 PR 的 `refs/pull/*`。只在最新提交里删文件没用。

```bash
node <skill>/check-public.mjs <o>/<r> --scan-history
```

它报告 gitleaks 的发现数、规则名和位置（文件、行号、提交），并列出历史里出现过的 `.env*`、`*.pem`、`*.key`、
`id_rsa` 一类文件。要自己看详情，手动跑一遍（Git Bash 里 `-v` 的路径写成 `C:/...`，命令前加 `MSYS_NO_PATHCONV=1`）：

```bash
gh repo clone <o>/<r> <克隆目录> -- --mirror
docker run --rm -v <克隆目录>:/repo zricethezav/gitleaks:latest detect --source /repo --no-banner --redact
git -C <克隆目录> log --all --name-only --format= | sort -u | grep -Ei '(^|/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ecdsa|ed25519))$'
```

查到的东西这样处理：

- 真密钥一律**先轮换**：到发放方作废旧值、换新值，再更新用到它的地方。轮换以后，旧值公开也没有危害。
- 改写历史（`git filter-repo` 之类）是第二步，由用户决定。改写要 force push 所有分支，每个克隆都得重来；
  GitHub 上的旧提交仍能通过 `refs/pull/*` 和提交 SHA 打开，要找 GitHub Support 才能清掉。所以真正的修复是轮换。
- 测试用的假 key、本来就公开的 key 属于误报。列给用户确认，确认后不用处理。

### 2. 撤掉本机 runner

public 仓库绝不能挂本机 runner。runner 容器能用本机 Docker，有人从 fork 开 PR，就可能让 workflow 在这台电脑上跑命令。
中央 workflow 对 public 仓库一律派到 GitHub 的 runner，但只要注册还挂在仓库上，仓库里任何一个写了
`runs-on: self-hosted` 的 workflow 都能用到它，所以必须删掉。

1. 确认 Docker 在运行（`docker version`）。Docker 没开时 `prune` 看不到容器，只会说 `nothing to prune`。
2. 从 `~/.synchain-runner/runners.json`（或 `$SYNCHAIN_RUNNER_CONFIG` 指的文件）的 `repos` 里删掉这个仓库那一项。
3. 删掉它的容器和 GitHub 上的注册：

   ```bash
   node <local-runner>/local-runner.mjs prune
   ```

   `prune` 找出配置里已经没有的仓库的容器，先 `docker stop -t 60`（让 runner 关掉 GitHub 上的会话），再删容器，
   然后用 owner 名对应的 gh 账号删掉 GitHub 上名为 `<主机名>-<容器名>` 的注册。每个容器打印一行
   `slr-<owner>--<repo>-<n>: removed; registration deleted`；GitHub 上找不到对应注册时只打印 `removed`。
4. 确认仓库上一个 self-hosted runner 都不剩，下面这条应输出 `0`：

   ```bash
   gh api repos/<o>/<r>/actions/runners --jq .total_count
   ```

   不是 `0` 时，剩下的是别的机器或别的名字的注册，到仓库 Settings → Actions → Runners 删掉，或者：

   ```bash
   gh api repos/<o>/<r>/actions/runners --jq '.runners[] | [.id, .name, .status] | @tsv'
   gh api -X DELETE repos/<o>/<r>/actions/runners/<id>
   ```

两种情况 `prune` 用不了：

- **这个仓库是 runners.json 里唯一的仓库。** 删掉它以后配置里没有仓库，`prune` 会报 `config has no repos` 退出。
  这时先不改配置，跑 `node <local-runner>/local-runner.mjs remove`（删掉全部容器和本机在 GitHub 上的注册），再删掉 runners.json。
- **owner 是组织，gh 里没有同名账号。** `prune` 会报 `gh has no token for account <owner>` 退出，容器也没删。
  手动做同样的事：

  ```bash
  docker ps -a --filter label=synchain-runner.repo=<o>/<r> --format '{{.Names}}'
  docker stop -t 60 <容器名...>
  docker rm -f <容器名...>
  ```

  再用上面第 4 步的命令列出并删掉注册。

配置里的仓库已经变成 public 时，`up` / `ensure` 也会撤下它的容器和注册并打印警告。这是事后补救，不能代替上面的步骤。

仓库在组织下时，再看组织的 runner group 有没有允许 public 仓库使用的（需要组织 admin，gh 的 token 要带 `admin:org`）：

```bash
gh api orgs/<org>/actions/runner-groups --jq '.runner_groups[] | [.name, .visibility, .allows_public_repositories] | @tsv'
```

### 3. 清理调用方，删掉 RUNNER_STATUS_TOKEN

调用中央 `pr-agent.yml`、`claude-review.yml` 的 workflow 里删掉这三项：

```yaml
    with:
      runner: auto            # 删
      fallback: skip          # 删（DeepSeek 那一路才有）
    secrets:
      runner_status_token: ${{ secrets.RUNNER_STATUS_TOKEN }}   # 删
```

中央 workflow 对 public 仓库一律跑 GitHub 的 runner，不看 `runner` 和 `fallback`，所以这三项公开后已经没有作用。
删掉它们，workflow 更整洁，也不再多跑一个 `route` job。调用方钉在这个改动之前的版本（`@<sha> # v1.N.M`）时，
`fallback: skip` 会让 DeepSeek 在公开后一直不跑，这种情况必须删。

```bash
grep -rnE 'runner: *(auto|local)|fallback:|runner_status_token' .github/workflows
```

PR 事件用的是 PR 合并结果里的 workflow 文件，所以每个收 PR 的长期分支（`dev`、`main` 等）都要改。

改动合并以后删掉 secret：

```bash
gh secret delete RUNNER_STATUS_TOKEN -R <o>/<r>
```

先合并再删。反过来做的话，中间这段时间仓库还是私有，route 拿不到 token，DeepSeek 会被跳过。

最后请用户自己处理那个 fine-grained token（agent 改不了）：GitHub → Settings → Developer settings →
Fine-grained tokens，打开 route 用的 token，从 Repository access 里移出这个仓库。它只剩这一个仓库时直接删掉 token。

### 4. 收紧 Actions 设置

公开以后任何人都能 fork 并开 PR。

默认的 `GITHUB_TOKEN` 设成只读，并且不许 Actions 批准 PR。改之前看一眼没写 `permissions:` 的 workflow，
它们以前可能靠默认的写权限：

```bash
gh api repos/<o>/<r>/actions/permissions/workflow
gh api -X PUT repos/<o>/<r>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
```

找出用 `pull_request_target` 的 workflow：

```bash
grep -rln pull_request_target .github/workflows
```

`pull_request_target` 以 base 仓库的身份运行，带着 secret 和可写的 token。这样的 workflow 再 checkout PR 的代码
（`ref: ${{ github.event.pull_request.head.sha }}`、`refs/pull/...`、`gh pr checkout`）并构建或运行，fork 的作者就能
拿走 secret、改仓库。公开仓库里要么改成 `pull_request`，要么只读 PR 的元数据、不碰 PR 的代码。同一类风险还有两种：
`workflow_run` 下载 PR 构建出来的产物再执行；`issue_comment` 或 `issues` 触发、却不检查 `author_association` 的
workflow，公开后任何人都能触发。

AI review 只对同仓库的 PR 跑。中央 workflow 的每个 job 都要求 `github.event_name == 'pull_request'` 且
`github.event.pull_request.head.repo.full_name == github.repository`，fork 来的 PR 不会触发 review，也碰不到 review 用的 key。
调用方要保持这一点：用 `on: pull_request` 调中央 workflow，不改成 `pull_request_target`，也不绕过中央 workflow 直接调
`anthropics/claude-code-action` 或 pr-agent。

fork PR 的批准策略在私有仓库上设不了（API 返回 422），放到「转之后」第一步。

### 5. workflow 里的其它私有假设

- 公开仓库的 Actions 日志任何人都能看，**已有的运行记录和 artifact 也一起公开**。查 `run:` 里有没有打印内部地址、
  内部数据或整份环境变量（`env`、`printenv`、`set -x`）。打印过敏感内容的旧运行用 `gh run delete <run-id> -R <o>/<r>` 删掉。
- 删掉调试日志开关，它们会把更多内容写进日志：

  ```bash
  gh secret list -R <o>/<r>
  gh variable list -R <o>/<r>
  gh secret delete ACTIONS_STEP_DEBUG -R <o>/<r>
  gh variable delete ACTIONS_STEP_DEBUG -R <o>/<r>
  ```

  `ACTIONS_RUNNER_DEBUG` 同样处理，workflow 里也不要写死这两个变量。
- 找出写死的私有地址：内网 URL、`git clone` 私有仓库、`uses:` 引用私有仓库。公开仓库调不了私有仓库的 action 和 reusable workflow。

  ```bash
  grep -rnE 'uses:|https?://|git clone' .github/workflows
  ```

### 6. 文档

仓库的 `CLAUDE.md`、`AGENTS.md`、`docs/` 里按私有仓库写的 CI 规矩，改成公开仓库的版本：

- runner 表去掉本机 runner、`runner: auto`、`synchain-local`，写成 GitHub 的 runner；
- secrets 清单去掉 `RUNNER_STATUS_TOKEN`；
- 「本地 gate 省线上算力」「省 Actions 分钟」这类规矩的理由公开后不成立了。问用户是删掉，还是为了别的理由（比如反馈快）保留。

```bash
grep -rniE 'runner: *auto|RUNNER_STATUS_TOKEN|local-runner|synchain-local|self-hosted|ubuntu-slim|分钟|算力|本地 gate' CLAUDE.md AGENTS.md README.md docs .claude 2>/dev/null
```

### 7. CI 以外的事

和用户过一遍：LICENSE 选好了没有；README 适不适合外人看；仓库里有没有不该公开的数据、内部文档、个人信息。
issue、PR 讨论、wiki、release 也会一起公开。

## 转的那一步

先确认检查里除了用户已经认可的项以外没有 FAIL：

```bash
node <skill>/check-public.mjs <o>/<r> --scan-history
```

用户确认后再改可见性：

```bash
gh repo edit <o>/<r> --visibility public --accept-visibility-change-consequences
```

要转到组织再公开时，先转移（仓库仍是私有），再在新名字下改可见性：

```bash
gh api -X POST repos/<o>/<r>/transfer -f new_owner=synchain-oss
gh repo edit synchain-oss/<r> --visibility public --accept-visibility-change-consequences
```

转移后旧地址会重定向到新地址。组织的 Actions 政策是「selected actions」时，要放行
`Synchain-oss/ci-workflows/.github/workflows/*@*` 和 `anthropics/claude-code-action@*`。
用 `gh secret list -R synchain-oss/<r>` 确认 review 要用的 secret 都还在。

## 转之后

1. 设置 fork PR 的批准策略，让所有外部贡献者的 workflow 都要维护者批准才跑：

   ```bash
   gh api -X PUT repos/<o>/<r>/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors
   gh api repos/<o>/<r>/actions/permissions/fork-pr-contributor-approval
   ```

2. 再跑一遍检查，应该没有 FAIL：

   ```bash
   node <skill>/check-public.mjs <o>/<r>
   ```

3. 开一个小 PR 验证 review。PR 不能是 draft，base 选 DeepSeek 那一路的 `base_branches`（默认 `dev`）：

   ```bash
   gh pr checks <pr> -R <o>/<r> --watch
   gh run list -R <o>/<r> --branch <分支> --limit 5
   gh api repos/<o>/<r>/actions/runs/<run-id>/jobs --jq '.jobs[] | [.name, .conclusion, .runner_name, (.labels | join(","))] | @tsv'
   ```

   三路 review（DeepSeek、Haiku 的 pr-agent，Opus 的 claude-review）都应是 `success`，DeepSeek 不能是 `skipped`。
   labels 是 `ubuntu-latest` 或 `ubuntu-slim`，runner 名里没有 `-slr-`。调用方删干净了就没有 `route` job；
   还留着 `runner: auto` 时会多一个 `route`，它的 summary 写着 `runner: github (public repository)`。

4. 打开公开仓库免费的安全功能（建议，问过用户再开）：

   ```bash
   # secret scanning 和 push protection
   gh api -X PATCH repos/<o>/<r> -f 'security_and_analysis[secret_scanning][status]=enabled' -f 'security_and_analysis[secret_scanning_push_protection][status]=enabled'
   # Dependabot alerts 和安全更新
   gh api -X PUT repos/<o>/<r>/vulnerability-alerts
   gh api -X PUT repos/<o>/<r>/automated-security-fixes
   # CodeQL default setup（跑在 GitHub runner 上，公开仓库免费）
   gh api -X PATCH repos/<o>/<r>/code-scanning/default-setup -f state=configured
   # 让外人私下报告漏洞
   gh api -X PUT repos/<o>/<r>/private-vulnerability-reporting
   ```

   免费账号的私有仓库用不了分支保护和 rulesets，公开后可以用。在 Settings → Rules → Rulesets 给默认分支和 `dev`
   加上：禁止 force push 和删除，必须走 PR，必须通过 CI。

## 可选（由用户决定，agent 不自动改）

- **ubuntu-slim 改回 ubuntu-latest。** public 仓库的 ubuntu-latest 免费，而且是 4 核 16 GB；ubuntu-slim 只有 1 核，
  每个 job 硬上限 15 分钟。慢的或者撞上限的 job 可以改回。中央 claude-review 用的 slim 由中央决定，调用方改不了。

  ```bash
  grep -rn ubuntu-slim .github/workflows
  ```

- **恢复为省钱关掉的 job。** 比如 lighthouse、e2e、子 PR 的完整 CI、改成 `workflow_dispatch` 的 mac / Windows 构建。
  公开后这些 runner 都免费，可以改回自动触发。对照文档里「省分钟」的记录找：

  ```bash
  grep -rnE 'workflow_dispatch|if: *false|macos|windows' .github/workflows
  ```

## 反方向：public 改回 private

改回 private 会永久清掉 stars 和 watchers，已有的公开 fork 留在外面，内容收不回来。先和用户确认。

1. 改可见性：`gh repo edit <o>/<r> --visibility private --accept-visibility-change-consequences`。
2. 确认只有用户自己对仓库有写权限（有写权限的人改 workflow 就能在本机跑命令）：
   `gh api repos/<o>/<r>/collaborators --jq '.[].login'`。有别人时不要挂本机 runner，到这里为止。
3. 把仓库加回 `~/.synchain-runner/runners.json`，然后跑 `node <local-runner>/local-runner.mjs ensure`。
   `ensure` 会撤下 public 仓库的 runner，所以一定在改完可见性之后跑。
4. 用户在 route 用的 fine-grained token 的 Repository access 里加回这个仓库，复制 token，再跑
   `node <local-runner>/local-runner.mjs set-status-token <account>`（从剪贴板读取，见 local-runner 的 SKILL.md）。
5. 调用方加回 `runner: auto` 和 `runner_status_token: ${{ secrets.RUNNER_STATUS_TOKEN }}`，DeepSeek 那一路再加
   `fallback: skip`。写法见 README 的 "Local runner (private repos)"。
6. 私有仓库的 Actions 设置里关掉「Run workflows from fork pull requests」。
7. 想省钱的 job 考虑改到 ubuntu-slim 或改成 `workflow_dispatch`，由用户决定。
8. 文档改回私有仓库的版本。免费账号的私有仓库用不了分支保护和 rulesets，secret scanning 和 CodeQL 在私有仓库要付费，
   改回后这些可能失效。

## 安装

`New-Item -ItemType Junction -Path "$HOME\.claude\skills\go-public" -Target "<ci-workflows 检出目录>\skills\go-public"`。
用 `<local-runner>` 的步骤需要 local-runner skill 也装好。
