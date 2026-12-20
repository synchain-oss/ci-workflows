# Issue 与 PR 标签 / Issue and PR labels

[`standard.json`](standard.json) 是组织标准的唯一真源。各仓的 `.github/labels.json` 记录该仓启用的完整词表。用颜色区分维度，标签名不加 emoji。

[`standard.json`](standard.json) is the source of truth for the organization standard. Each repository's `.github/labels.json` lists its full enabled vocabulary. Colors distinguish dimensions, and label names omit emoji.

[`labels-check.yml`](../.github/workflows/labels-check.yml) 仅用于本仓自检，不提供可复用的工作流入口。

[`labels-check.yml`](../.github/workflows/labels-check.yml) runs checks only in this repository and does not support calls from other workflows.

## 打标流程 / Labeling workflow

- **互斥 / Exclusivity**  
  `type/`、`prio/`、`status/` 每组最多一个。GitHub 不会自动替换状态，换状态用同一条命令加新摘旧，例如 `gh issue edit NUMBER --add-label status/in-progress --remove-label status/needs-info`。其余组允许多个，按实际情况使用。  
  Use at most one label from each of `type/`, `prio/`, and `status/`. Add the new status and remove the old one in the same command, such as the example above. Other groups allow multiple labels where applicable.
- **待分拣 / Triage**  
  只用 `status/needs-triage` 标识待分拣。每个 issue 模板自动打该标签，类型明确时也自动打 `type/`。宿主实测表单打 `source/host-report` 和待分拣，报告发现问题时在分拣中打 `type/bug`，一切正常就更新兼容表后关闭。分拣结束时摘掉待分拣并补类型和优先级。如果缺信息或要等维护者决定，换为对应状态。  
  Use `status/needs-triage` as the sole triage marker. Every issue form adds it and adds a type when the form establishes one. Host reports get `source/host-report` and the triage status. If the report finds a problem, assign `type/bug` during triage. If everything works, update the compatibility table and close the report. Remove the triage status once the item has its type and priority, or switch to the appropriate waiting status.
- **必填与例外 / Required labels and exceptions**  
  Open issue 和 PR 都要求恰好一个已登记的 `type/` 和一个已登记的 `prio/`。名称可来自标准词表或 `check-items --labels` 指定的本仓词表。带 `type/question`、`status/needs-info` 或 `status/needs-decision` 的项，以及带 `status/needs-triage` 的 issue，可以暂缺优先级。未定类型的宿主报告会出现在 `check-items` 的缺类型清单中。  
  Every open issue and PR requires exactly one registered `type/` and one registered `prio/`. Names may come from the standard or the repository vocabulary supplied with `check-items --labels`. Items labeled `type/question`, `status/needs-info`, or `status/needs-decision` may omit priority, as may issues labeled `status/needs-triage`. Host reports with a type still to be assigned appear in the missing-type list from `check-items`.
- **Agent 开 issue / Agent-created issues**  
  Agent 开 issue 时直接打 `type/` 和 `prio/`，跳过模板待分拣标签。评审遗留另加 `source/review`。把要求写进各仓的 `CLAUDE.md` 和 `CONTRIBUTING.md`。  
  Agents set `type/` and `prio/` at issue creation and skip the template's triage label. Add `source/review` for deferred review findings. Record these requirements in each repository's `CLAUDE.md` and `CONTRIBUTING.md`.
- **PR / Pull requests**  
  通常沿用关联 issue 的类型和优先级。Dependabot 从配置自动打 `type/deps` 和 `prio/P3`。外部贡献、等维护者决定、CI 开关按实际情况加。触及冻结契约的 PR 必须打 `flag/frozen-contract`，各仓可由 branch gate 检查。  
  Copy the type and priority from the linked issue when applicable. Dependabot gets `type/deps` and `prio/P3` from configuration. Apply external-source, awaiting-decision, and CI labels when relevant. PRs that touch a frozen contract require `flag/frozen-contract`, which repository branch gates can check.
- **开工及交接 / Starting and handing off work**  
  加 `status/in-progress` 时留一条评论，说明哪台机器、哪个会话在做。用可共享的机器和会话标识即可。停做时摘掉该标签。  
  When adding `status/in-progress`, leave a comment with shareable identifiers for the machine and session doing the work. Remove the label if work stops.
- **发版检查 / Release checks**  
  发版前在目标仓分别搜索 `is:issue is:open label:flag/release-blocker` 和 `is:issue is:open label:prio/P0`。任一搜索有结果就暂停发版。上线前必做项一直拦到关闭。  
  Before releasing, run both searches above in the target repository. Hold the release if either returns results. A release blocker keeps blocking until it is closed.
- **关闭 / Closing**  
  重复项用 `status/duplicate` 并在正文链接原 issue。未实施就关闭的其他项用 `status/wontfix` 并在正文说明理由。对这种关闭，在 GitHub 选择 **Not planned**。做完的项清掉正在进行等过程状态，按完成关闭。  
  Use `status/duplicate` for duplicates and link the original issue in the body. For other items closed without implementation, use `status/wontfix` and explain the reason in the body. Select **Not planned** for these issue closures. Clear workflow statuses such as in-progress when closing completed work.

## 边界判据 / Choosing labels

| 类型 / Type | 判据 / When to use it |
| --- | --- |
| `type/bug` | 实际显示或行为有错，包括漏译和读屏读不出按钮名。<br>Incorrect display or behavior, including missing translations or unlabeled buttons for screen readers. |
| `type/feature` | 增加现有产品没有的能力。<br>Adds a capability the product lacks. |
| `type/ux` | 现有行为正确，改善易用性、表达或视觉。<br>Makes working behavior easier to use, understand, or see. |
| `type/docs` | README、指南或网站说明页有缺失、错误或过时内容。<br>Missing, incorrect, or stale README, guide, or website documentation. |
| `type/perf` | 主要问题是延迟、卡顿、内存或 CPU。<br>Latency, stutter, memory use, or CPU use is the primary issue. |
| `type/security` | 漏洞或安全加固。漏洞先走私密报告。<br>Vulnerability or hardening. Use private reporting for vulnerabilities first. |
| `type/test` | 补测试缺口、修不稳定测试。<br>Test gaps or flaky tests. |
| `type/chore` | 重构、清理、构建或 CI 等内部工作。<br>Internal work such as refactoring, cleanup, builds, or CI. |
| `type/deps` | 依赖版本更新。<br>Dependency updates. |
| `type/question` | 提问或讨论，尚无具体执行项。<br>Questions or discussions without a concrete action yet. |
| `type/spike` | 先调研或试验，再决定是否做、怎么做。<br>Research or experimentation to decide whether or how to proceed. |

| 优先级 / Priority | 判据 / When to use it |
| --- | --- |
| `prio/P0` | 立即处理。崩溃、丢数据、静默出错、可利用的漏洞或线上网站中断。<br>Drop everything for crashes, data loss, silent errors, exploitable vulnerabilities, or a production outage. |
| `prio/P1` | 本周处理。核心流程走不通，或本轮已排定的功能。<br>Address this week. A core flow is blocked or the feature is scheduled for this iteration. |
| `prio/P2` | 下一轮处理。有绕过办法的缺陷、明显的体验问题或计划内的功能和文档。<br>Address next iteration. A bug has a workaround, a UX problem is substantial, or a feature or docs task is planned. |
| `prio/P3` | 有空再做。小瑕疵、小建议、确认要做但暂不排期的事。<br>Address when time allows. Minor defects or suggestions, or agreed work without a schedule. |

| 状态 / Status | 判据 / When to use it |
| --- | --- |
| `status/needs-triage` | 模板收件后待分拣。<br>Awaiting triage after form submission. |
| `status/needs-info` | 缺信息或无法复现，在正文写明所缺内容。<br>Missing information or lack of reproduction. State what's needed in the body. |
| `status/needs-decision` | 等维护者决定。<br>Waiting for a maintainer decision. |
| `status/blocked` | 有明确前置依赖，在正文链接卡住的 issue 或写明外部条件。<br>A prerequisite is blocking progress. Link the issue or describe the external dependency in the body. |
| `status/in-progress` | 有人正在做。<br>Someone is actively working on it. |
| `status/duplicate` | 同一件事已有记录，关闭时使用。<br>The same work already has an issue. Use when closing. |
| `status/wontfix` | 无效报告、决定不修或不加，关闭时使用。<br>Invalid report or a decision to decline a fix or feature. Use when closing. |

| 其他维度 / Other dimensions | 判据 / When to use it |
| --- | --- |
| `source/` | `review` 表示评审挂账，`external` 表示外部报告，`preview` 表示预览版反馈，`host-report` 表示 DAW 实测。外部宿主报告可同时打两个来源。<br>`review` for deferred review findings, `external` for outside contributors, `preview` for preview feedback, and `host-report` for DAW testing. An external host report can have both sources. |
| `flag/` | `release-blocker` 表示下一次发版前必须关闭，优先级另判。`regression` 表示以前能用现在坏了，`breaking` 表示接口、存档或命令用法有不兼容变更，`frozen-contract` 表示触及冻结契约。`good first issue`、`help wanted` 保留 GitHub 的固定名字。<br>`release-blocker` means close before the next release and can go with any priority. `regression` marks previously working behavior. `breaking` marks an incompatible API, saved-state, or CLI change. `frozen-contract` marks work affecting a frozen contract. Use GitHub's fixed names for `good first issue` and `help wanted`. |
| `area/` | 涉及的模块，如界面、多语言、CI、构建、音频、协议。各仓可在公共词表外加模块。<br>Affected modules such as UI, localization, CI, build, audio, or protocols. Repositories may extend the shared vocabulary. |
| `platform/` | 用于限定操作系统，如 Windows、macOS、Linux。<br>Scope to affected operating systems such as Windows, macOS, or Linux. |
| `ci/` | 仅 PR 使用。工作流按名字识别 `ci/full` 和 `ci/mac-full`。<br>PR-only switches. Workflows recognize the exact names `ci/full` and `ci/mac-full`. |
| `format/` | 只有问题局限于特定插件格式时才打，如 VST3、AU（含 auval）、AAX（含签名）、CLAP。<br>Use when limited to specific plug-in formats such as VST3, AU (including auval), AAX (including signing), or CLAP. |

## 常见情况 / Common cases

| 情况 / Case | 打法 / Labels |
| --- | --- |
| 评审建议挂账 / Deferred review finding | 按内容选类型，加 `source/review`。小建议常见 P3，真缺陷常见 P2，按定义定级。<br>Pick the type and add `source/review`. Small suggestions are often P3 and actual bugs often P2. Use the priority criteria. |
| 文档缺失或出错 / Missing or incorrect docs | `type/docs`，常见 P2/P3。错误安装步骤等会把人引错路的问题用 P1。<br>`type/docs`, often P2/P3. Use P1 for misleading instructions such as incorrect installation steps. |
| 崩溃、丢数据、静默出错 / Crash, data loss, or silent error | `type/bug` + `prio/P0`。有回归再加 `flag/regression`。<br>`type/bug` + `prio/P0`, with `flag/regression` if applicable. |
| 体验提升 / UX improvement | `type/ux`，常见 P2/P3。按钮被截断或键盘无法操作导致核心流程受阻时用 P1，类型按行为是否出错判定。<br>`type/ux`, often P2/P3. Use P1 when clipping or keyboard access blocks a core flow, and choose the type based on whether behavior is incorrect. |
| 新功能请求 / Feature request | `type/feature` + `status/needs-decision`。维护者批准后换成适当优先级，拒绝则打 `status/wontfix` 并关闭。<br>`type/feature` + `status/needs-decision`. Remove the status and set priority after approval, or close with `status/wontfix` if declined. |
| 需要先试 / Needs research | `type/spike`，先定调研优先级，试完再开具体的 issue。<br>`type/spike` with a research priority. File concrete follow-up issues after the spike. |
| 这次发版必须完成 / Required for this release | 按内容选类型，加 `flag/release-blocker`，按紧急程度选优先级。<br>Pick the type, add `flag/release-blocker`, and prioritize by urgency. |
| 安全 / Security | `type/security`。漏洞先私密报告，可利用的漏洞为 P0。加固常见 P2/P3。<br>`type/security`. Report vulnerabilities privately first. Exploitable vulnerabilities are P0 and hardening is often P2/P3. |
| 外部 bug / External bug report | 模板打 `type/bug` + `status/needs-triage`。分拣时加 `source/external` 和优先级。<br>The form sets `type/bug` + `status/needs-triage`. Add `source/external` and priority during triage. |
| 测试时好时坏 / Flaky test | `type/test`，优先级按影响判。<br>`type/test`, prioritized by impact. |
| 界面漏译或读屏读不出 / Missing translation or screen-reader label | `type/bug` + `area/i18n` 或 `area/ui`。<br>`type/bug` + `area/i18n` or `area/ui`. |
| 只在 macOS 的 AU 出错 / AU-only bug on macOS | `type/bug` + `format/au`。AU 已限定 macOS。<br>`type/bug` + `format/au`. AU already implies macOS. |
| 只在 Windows 的 VST3 出错 / VST3-only bug on Windows | `type/bug` + `format/vst3` + `platform/windows`。 |
| 依赖更新 / Dependency update | Dependabot 自动打 `type/deps` + `prio/P3`。<br>Dependabot sets `type/deps` + `prio/P3`. |

## 仓库配置 / Repository profiles

| 配置 / Profile | 启用标签 / Enabled labels |
| --- | --- |
| 核心 / Core | 30 个。全部 `type/`、`prio/`、`status/`，另加 `source/review`、`source/external`、`flag/release-blocker`、`flag/regression`、`flag/breaking`、`good first issue`、`help wanted`、`area/ci`。<br>30 labels. All labels in the three exclusive groups, plus the eight names listed here. |
| 插件 / Plugin | 核心 + `source/preview`、`source/host-report`、`area/ui`、`area/i18n`、`area/build`、`area/audio`、`area/protocol`、`platform/windows`、`platform/macos`、`format/vst3`、`format/au`、`flag/frozen-contract`。<br>Core plus the listed plug-in labels. Add AAX, CLAP, Linux and CI switches as applicable. |
| 网站 / Website | 核心 + `source/preview`、`area/ui`、`area/i18n`，另选本仓模块，如 `area/auth`、`area/calendar`、`area/files`。<br>Core plus preview, UI, localization, and relevant local modules. |
| 工具 / Tool | 核心。平台、`area/build`、`area/protocol` 和 `flag/frozen-contract` 按需追加。<br>Core, with relevant platforms, build, protocol, and frozen-contract labels as needed. |

出 AAX、CLAP 的仓可加对应 `format/`。Linux 与 CI 开关按实际支持启用。标准可选标签保留标准颜色和说明，本仓模块使用小写 `area/` 名。

Enable the corresponding `format/` labels when shipping AAX or CLAP. Enable Linux and CI switches where supported. Keep the standard colors and descriptions for optional standard labels and use lowercase `area/` names for local modules.

## 迁移 / Migration

迁移前先运行 `check-items --repo OWNER/REPO --labels .github/labels.json`，手动修正已有互斥冲突。`plan` 会单独列出已有冲突（含已关闭项），这些冲突不阻塞执行。脚本只自动处理迁移引入的冲突。

Before migration, run `check-items --repo OWNER/REPO --labels .github/labels.json` and fix existing exclusivity conflicts manually. `plan` lists them separately, including conflicts on closed items. They do not block execution. Automatic resolution applies only to collisions introduced by migration.

按[接入步骤](new-repo.md)生成或核对各仓词表。先检查旧标签实际用法，并在模板、Dependabot、branch gate、工作流和发版文档中更新引用。停用 pr-agent 的 `review_labels`，再迁移自动标签。

Generate or validate each repository's vocabulary with the [onboarding steps](new-repo.md). Review how legacy labels were used and update references in forms, Dependabot, branch gates, workflows, and release documentation. Disable pr-agent's `review_labels` before migrating its labels.

只属于某个仓的旧标签迁移写在该仓 `.github/labels.json` 的可选 `renames` 数组里，组织标准只收录通用迁移。格式与标准一致，`from` 是旧名数组，`to` 是已登记的标准或本仓标签名（删除时用 `null`），`note` 说明用途，`milestone` 可选且仅用于迁移到新标签。两处旧名按大小写不敏感判重。`check` 校验迁移规则，`emit --extra` 校验并保留这些规则，`check-items` 只检查当前打标。

Store repository-specific legacy label migrations in the optional `renames` array of that repository's `.github/labels.json`. The organization standard contains shared migrations. Use the standard format with a `from` array of legacy names, a `to` name registered in the standard or repository (`null` to delete), a `note` explaining the rule, and an optional `milestone` when migrating to a new label. Legacy names must be unique across both files, ignoring case. `check` validates migration rules, `emit --extra` validates and preserves them, and `check-items` checks current label usage only.

1. 运行 `plan --out label-plan.json` 保存步骤和快照，审阅改名、合并、删除、milestone 和撞组清单，涉及 open 和 closed 的 issue 与 PR。计划的 `renames` 用 `source` 标明规则来自标准（`standard`）还是本仓词表（`repository`）。改名计划会显示颜色和说明的新旧值。声明计划需要的标准可选项和本仓 `area/` 目标。<br>Run `plan --out label-plan.json` to save the steps and snapshot. Review renames, merges, deletions, milestones, and collisions on open and closed issues and PRs. Each rule in the plan's `renames` has a `source` of `standard` or `repository`. Renames show both the old and new colors and descriptions. Declare any required optional standard labels and local `area/` destinations.
2. 迁移引入冲突时优先摘掉与其他状态并存的 `status/needs-triage`。已有另一已登记的主类型时，把 `ux-a11y` 或 `accessibility`、`perf`、`code-quality`、`safety` 转成 `area/a11y`、`area/perf`、`area/code-quality`、`area/safety`。遇到未登记类型与旧话题冲突时，计划会阻塞，需先选定已登记的主类型。其余冲突由维护者逐条决定后重跑。两个不同的旧话题标签单独撞组时也要先确定主类型。<br>Drop the triage status when another status exists. If another registered primary type exists, convert the listed legacy topic labels to their corresponding `area/` labels. An unregistered type conflicting with a legacy topic blocks the plan until a maintainer chooses a registered type. Maintainers resolve remaining collisions item by item before rerunning. When distinct legacy topics collide without a primary type, the maintainer chooses one.
3. `apply` 先创建或复用批次 milestone，将打着旧标签的 issue 和 PR 挂上，再迁移标签。例如，本仓将 `review-batch-1` 迁移到 `source/review` 时，可用同名 milestone 筛选历史批次，并更新文档里的筛选说明。计划会标明哪些项已有其他 milestone、此次会替换它。<br>`apply` creates or reuses the batch milestone and assigns all items carrying the legacy label before migrating labels. For a repository migration from `review-batch-1` to `source/review`, use the `review-batch-1` milestone to find the historical batch and update references to the old filter. The plan identifies items whose existing milestone will be replaced.
4. 额外标签默认保留。删除额外标签需在生成计划时加 `--prune`，词表必须包含全部 core 标签。逐项核对删除预览中的 issue 和 PR 数量。计算迁移冲突时排除待删标签。<br>Extra labels are kept by default. To delete them, use `--prune` with a vocabulary containing every core label. Review the issue and PR counts for each deletion. Migration collision checks exclude labels scheduled for deletion.
5. 维护者审阅计划后，在审批记录中保存并批准 `plan` 写出文件后打印的 SHA-256。执行 `apply --plan label-plan.json --sha256 APPROVED_SHA256` 时，将占位符替换为审批记录中的同一串 64 位十六进制校验码。校验失败时不会访问 GitHub。写入前比对线上标签、issue、PR 和 milestone 的快照，有差异就列出并停止。<br>After reviewing the plan, the maintainer records and approves the SHA-256 printed by `plan` after saving the file. Run `apply --plan label-plan.json --sha256 APPROVED_SHA256` with the exact 64 hexadecimal digits from the approval record. Verification failure stops execution before any GitHub access. Before writing, the script compares live labels, issues, PRs, and milestones with the snapshot and stops with a list of differences.
6. 目标名不存在时直接改名，保留原来的打标。目标名已存在时逐项先加新名，再摘旧名，最后删除旧标签。脚本在写入前复核受影响的 issue 或 PR。每次修改或删除仓库标签前还会核对 ID、名称、颜色和说明。读取和写入是独立的请求，执行时应暂停其他打标和里程碑操作。失败时按日志检查已完成的操作，再生成新计划，重新审阅并批准校验码。<br>Rename a legacy label in place when the target does not exist. Otherwise add the target to each item, remove the old label from each item, and delete the old repository label last. The script rechecks affected issues and PRs before writing. It also rechecks the label ID, name, color, and description immediately before each label update or deletion. Reads and writes are separate requests, so pause concurrent label and milestone edits during the run. If a step fails, review completed steps, then generate and review a fresh plan and approve its checksum.
