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
- 删 workflow 运行记录、删 Actions 缓存之前，先把清单列给用户，用户确认后再删。删掉的找不回来。
- 不打印、不提交任何 token 或密钥。gitleaks 一律带 `--redact`，结果只报数目和位置。
- 顺序不能乱：**先撤本机 runner，再把仓库改成 public**。public 仓库上一刻也不能挂着本机 runner。
- gh 有多个账号时，`gh auth status` 看当前账号，`gh auth switch --user <account>` 切到有 admin 的那个。

## 检查脚本

```bash
node <skill>/check-public.mjs <o>/<r> [--account <account>] [--clone <本地克隆目录>] [--scan-history]
```

- 脚本只读，不改任何东西，也不打印 token。每项一行 `PASS` / `INFO` / `WARN` / `FAIL`，最后是汇总。
- 退出码 0 表示没有 FAIL，1 表示有 FAIL，2 表示用法错。
- 关键项查不了也算 FAIL，消息写着「查不了」：gh 里没有可用的账号、读不到仓库、列不了仓库的 runner。
  这种 FAIL 不能认可，换有 admin 的账号（`--account`）或修好环境再跑。
- 在私有仓库上跑出来的 FAIL，就是下面「转之前」要做的事。
- `--account` 默认是 owner 名。owner 是组织、gh 里没有同名账号时，脚本改用 gh 的当前账号，并在第一行说明。
- 不给 `--clone` 时脚本读 GitHub 上默认分支的 workflow。PR 事件用的是 PR 合并结果里的 workflow 文件，大体就是
  base 分支的版本，所以 `dev`、`main` 这类收 PR 的长期分支要分别检查：切到那个分支的克隆，用 `--clone` 再跑一次。
- `pull_request_target` 跑的是 base 分支上的文件，fork 的 PR 又可以选任何分支当 base。所以脚本经 API 把
  `pull_request_target` 的规则在 GitHub 上的每个分支都查一遍，PASS 那行写着查了几个分支。
- `--clone` 读的是工作区里的文件。`.github/workflows` 有没提交的改动、HEAD 不是 GitHub 上同名分支的提交、
  origin 不是这个仓库时，脚本给 WARN。这时结果不代表 GitHub 上的文件，提交、推送以后再跑。
- `--scan-history` 把仓库 mirror clone 到临时目录，再从 activity 找回 force push 前的旧提交和删掉的分支上的提交，
  用 gitleaks 扫全部，查敏感文件名，结束后删掉临时目录。要几分钟，需要 Docker。

## 转之前（必须）

### 1. 扫历史里的密钥

公开以后整个 git 历史都能看到：所有分支、tag、已经删掉的文件，还有 PR 的 `refs/pull/*`。只在最新提交里删文件没用。

被 force push 覆盖的提交和删掉的分支上的提交也一样。GitHub 一直保留它们，按 SHA 就能打开。公开以后，任何人都能在
仓库的 Activity 页面（或 `GET /repos/<o>/<r>/activity`）看到这些 SHA。mirror clone 拿不到它们，所以要单独取回来再扫。

```bash
node <skill>/check-public.mjs <o>/<r> --scan-history
```

它报告 gitleaks 的发现数、规则名和位置（文件、行号、提交），并列出历史里出现过的 `.env*`、`*.pem`、`*.key`、
`id_rsa` 一类文件。force push 前的旧提交和删掉的分支上的提交，它从 activity 找出来一起扫，取不回的单独列出。
activity 不一定记到建仓之初。

要自己看详情，手动跑一遍（Git Bash 里 `-v` 的路径写成 `C:/...`，命令前加 `MSYS_NO_PATHCONV=1`）：

```bash
gh repo clone <o>/<r> <克隆目录> -- --mirror
# force push 前的旧提交和删掉的分支上的提交
gh api --paginate "repos/<o>/<r>/activity?per_page=100" --jq '.[] | select(.activity_type=="force_push" or .activity_type=="branch_deletion") | [.timestamp, .ref, .before] | @tsv'
# 每个 before SHA 取进一个具名 ref。gitleaks 扫的是 git log --all，只进 FETCH_HEAD 的扫不到
git -C <克隆目录> fetch origin <40位sha>:refs/scan/<40位sha>
docker run --rm --network none -v <克隆目录>:/repo:ro zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f detect --source /repo --no-banner --redact
git -C <克隆目录> log --all --name-only --format= | sort -u | grep -Ei '(^|/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ecdsa|ed25519))$'
```

`--network none` 和 `:ro` 让 gitleaks 容器既联不了网，也改不了克隆。<克隆目录> 含私有仓库的全部历史，
第 7 步看完提交作者以后删掉它。

查到的东西这样处理：

- 真密钥一律**先轮换**：到发放方作废旧值、换新值，再更新用到它的地方。轮换以后，旧值公开也没有危害。
- 推上去过一次的密钥就算已经泄漏，后来被 force push 覆盖的也一样，必须轮换。
- 改写历史（`git filter-repo` 之类）是第二步，由用户决定。改写要 force push 所有分支，每个克隆都得重来；
  GitHub 上的旧提交仍能通过 `refs/pull/*` 和提交 SHA 打开。不在任何 ref 上的旧提交只有 GitHub Support 能清掉，
  要清就在改 public 之前清。所以真正的修复是轮换。
- 测试用的假 key、本来就公开的 key 属于误报。列给用户确认，确认后不用处理。

### 2. 撤掉本机 runner

public 仓库绝不能挂本机 runner。runner 容器能用本机 Docker，有人从 fork 开 PR，就可能让 workflow 在这台电脑上跑命令。
中央 workflow 对 public 仓库一律派到 GitHub 的 runner，但只要注册还挂在仓库上，仓库里任何一个写了
`runs-on: self-hosted` 的 workflow 都能用到它，所以必须删掉。

1. 从 `~/.synchain-runner/runners.json`（或 `$SYNCHAIN_RUNNER_CONFIG` 指的文件）的 `repos` 里删掉这个仓库那一项。
   它是最后一个仓库时留下 `"repos": []`，`prune` 照样能用。不要删 runners.json，否则 `status` / `ensure` 报 `no config`。
2. 删掉它的容器和 GitHub 上的注册：

   ```bash
   node <local-runner>/local-runner.mjs prune
   ```

   Docker 没开时，`prune` 自己启动 Docker Desktop，最多等 3 分钟，起不来就以退出码 1 结束。
   `prune` 找出配置里已经没有的仓库的容器，先 `docker stop -t 60`（让 runner 关掉 GitHub 上的会话），再删容器，
   然后删掉本机在这个仓库上的全部注册。删注册用容器上记的 gh 账号（label `synchain-runner.account`）；
   没有记录时用配置里同 owner 仓库的账号，再不然用 owner 名。

   输出是每个容器一行 `<容器名>: removed`，每个注册一行 `<o>/<r>: registration <主机名>-slr-... deleted`，
   最后一行 `pruned N container(s) and their registrations.`。退出码 0 表示全部做完；是 1 时看 `problems:`。

   那个账号列不了 runner 时（比如容器是旧版建的、没记账号，owner 又是组织），`prune` 打印
   `<o>/<r>: cannot list its runners as <account> (...)`，以退出码 1 结束。这时容器已经删了，
   剩下的注册用第 3 步的命令、换有 admin 的账号删。
3. 确认仓库上一个 self-hosted runner 都不剩，下面这条应输出 `0`：

   ```bash
   gh api repos/<o>/<r>/actions/runners --jq .total_count
   ```

   不是 `0` 时，剩下的是别的机器或别的名字的注册，到仓库 Settings → Actions → Runners 删掉，或者：

   ```bash
   gh api repos/<o>/<r>/actions/runners --jq '.runners[] | [.id, .name, .status] | @tsv'
   gh api -X DELETE repos/<o>/<r>/actions/runners/<id>
   ```

`prune` 启动不了 Docker 时（Linux 上，或找不到 Docker Desktop），自己启动 Docker 再跑 `prune`。只删注册不够：
容器带 `--restart unless-stopped`，Docker 一起来它们就回来。Docker 起来以后 `prune` 还是删不掉容器，就手动删，
再用第 3 步的命令删注册：

```bash
docker ps -a --filter label=synchain-runner.repo=<o>/<r> --format '{{.Names}}'
docker stop -t 60 <容器名...>
docker rm -f <容器名...>
```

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
删掉它们，workflow 更整洁，`route` job 也不再运行（显示为 skipped）。调用方钉在 v2 发布前的 local-runner 试点提交
（11bc55f 之前，即 50ce985…4e7e733）时，public 仓库会走 fallback，`fallback: skip` 让 DeepSeek 一直不跑。
钉在 v2 及以后的只是多余，照样删。

```bash
grep -rnE 'runner: *(auto|local)|fallback:|runner_status_token' .github/workflows
```

PR 事件用的是 PR 合并结果里的 workflow 文件，所以每个收 PR 的长期分支（`dev`、`main` 等）都要改。

改动合并以后删掉 secret：

```bash
gh secret delete RUNNER_STATUS_TOKEN -R <o>/<r>
```

先合并再删。合并之前本机 runner 已经撤了、secret 还在：route 看到没有本机 runner 在线，DeepSeek（`fallback: skip`）
不跑，Haiku / Opus 用 GitHub 的 runner。反过来先删 secret 的话，到合并为止（仓库仍是私有）route 查不了 runner 状态，
三个 review（含 DeepSeek）都在 GitHub 的 runner 上跑（花钱），运行页面有红色 error 注释。合并后调用方不再跑 route，
删 secret 没有影响。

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
  内部数据或整份环境变量（`env`、`printenv`、`set -x`）。打印过敏感内容的旧运行要删：先把它们列给用户（run id、
  workflow、日期、打印了什么），用户确认后再 `gh run delete <run-id> -R <o>/<r>`。运行删了，日志和 artifact 也一起没了。
- Actions 缓存也会被外人读到：fork 来的 PR 能恢复 base 分支上存的缓存，私有时期存下的也一样。

  ```bash
  gh cache list -R <o>/<r>
  ```

  缓存里可能有凭据或私有的构建产物时，列给用户，用户确认后 `gh cache delete --all -R <o>/<r>`。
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

全部历史里提交的作者和提交者（名字和邮箱）也会公开。rebase、amend、cherry-pick 以后两者可能不同，所以两个都列。在第 1 步的 <克隆目录> 里列出来给用户看，看完删掉 <克隆目录>。第 1 步只跑了脚本、没有 <克隆目录> 时，先做一个镜像克隆（`gh repo clone <o>/<r> <克隆目录> -- --mirror`），列完同样删掉：

```bash
git -C <克隆目录> log --all --format='%an <%ae>%n%cn <%ce>' | sort -u
```

里面有用户不想公开的真实邮箱时，只能改写历史，由用户决定。

这个仓库的私有 fork 不会跟着公开，它们会和它分开，各自成为独立的私有仓库。

## 转的那一步

先跑检查：

```bash
node <skill>/check-public.mjs <o>/<r> --scan-history
```

退出码必须是 0。唯一的例外是 gitleaks 的 FAIL，而且全是用户看过并认可的误报。「查不了」的 FAIL 不能认可。
仓库已经在组织里时，「组织 runner group」也要查得了，做法见下面转移的第 2 步。

问用户「现在做吗」之前，先提醒一句：公开以后任何人马上就能 clone、fork，这一步收不回来。
用户说「现在做」以后再改可见性：

```bash
gh repo edit <o>/<r> --visibility public --accept-visibility-change-consequences
```

要转到组织再公开时，先转移（仓库仍是私有），在新名字下再查一遍，最后才改可见性。从转移起，`<o>` 指 synchain-oss。

1. 转移。旧地址会重定向到新地址：

   ```bash
   gh api -X POST repos/<旧 owner>/<r>/transfer -f new_owner=synchain-oss
   ```

2. 在新名字下再跑检查。组织的 runner group 只有组织 admin 查得了，它的 gh token 还要带 `admin:org`。加 scope 要在浏览器里授权，而且会改用户存的登录，所以请用户自己运行这两条，查完再请用户去掉它：

   ```bash
   gh auth switch --user <组织 admin 账号>
   gh auth refresh -h github.com -s admin:org
   ```

   然后跑检查：

   ```bash
   node <skill>/check-public.mjs synchain-oss/<r> --account <组织 admin 账号>
   ```

   退出码要是 0（例外同上）。查不了组织 runner group 时那一项是 FAIL，不能认可。查完请用户运行
   `gh auth refresh -h github.com -r admin:org` 去掉这个 scope。
3. 看组织的 Actions 政策。政策是「selected actions」时，要放行 `Synchain-oss/ci-workflows/.github/workflows/*@*`
   和 `anthropics/claude-code-action@*`。再用 `gh secret list -R synchain-oss/<r>` 确认 review 要用的 secret 都还在。
4. 提醒用户公开收不回来，用户说「现在做」以后改可见性：

   ```bash
   gh repo edit synchain-oss/<r> --visibility public --accept-visibility-change-consequences
   ```

## 转之后

1. 设置 fork PR 的批准策略，让所有外部贡献者的 workflow 都要维护者批准才跑：

   ```bash
   gh api -X PUT repos/<o>/<r>/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors
   gh api repos/<o>/<r>/actions/permissions/fork-pr-contributor-approval
   ```

2. 再跑一遍检查，退出码应是 0（例外同「转的那一步」）：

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
   labels 是 `ubuntu-latest` 或 `ubuntu-slim`，runner 名里没有 `-slr-`。调用方删干净了，`<调用方 job> / route`
   显示为 skipped（没有运行）。还留着 `runner: auto` 时 route 会运行，它的 summary 写着 `runner: github (public repository)`。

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
4. **用户自己做，agent 不要替用户编辑、建或 Regenerate token**：按 local-runner SKILL.md「以后加一个仓库」第 3–4 步做。
   token 已经删了，就按「第一次安装」第 2 步建一个，Repository access 选这个账号配置里的全部私有仓库。
   token 的值只在创建或 Regenerate 时显示；Regenerate 会让旧值立刻失效，所以紧接着跑
   `node <local-runner>/local-runner.mjs set-status-token <account>`。它把新值写进这个账号配置里所有仓库的 secret。
5. 调用方加回 `runner: auto` 和 `runner_status_token: ${{ secrets.RUNNER_STATUS_TOKEN }}`，DeepSeek 那一路再加
   `fallback: skip`。写法见 README 的 "Local runner (private repos)"。
6. 私有仓库的 Actions 设置里关掉「Run workflows from fork pull requests」。
7. 想省钱的 job 考虑改到 ubuntu-slim 或改成 `workflow_dispatch`，由用户决定。
8. 文档改回私有仓库的版本。免费账号的私有仓库用不了分支保护和 rulesets，secret scanning 和 CodeQL 在私有仓库要付费，
   改回后这些可能失效。

## 安装

`New-Item -ItemType Junction -Path "$HOME\.claude\skills\go-public" -Target "<ci-workflows 检出目录>\skills\go-public"`。
用 `<local-runner>` 的步骤需要 local-runner skill 也装好。
