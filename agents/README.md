# AI 代理规则模板 / Templates for agent rules

各仓共用的 `AGENTS.md` 和 `CLAUDE.md` 模板。复制是手动的：这里改了，各仓不会自动更新。

Shared `AGENTS.md` and `CLAUDE.md` templates. Copying is manual: a change here does not reach the repositories by itself.

| 模板 / Template | 放到目标仓 / Copy to |
| --- | --- |
| [`AGENTS.template.md`](templates/AGENTS.template.md) | `AGENTS.md`，全部规则都在这里 / all rules live here |
| [`CLAUDE.template.md`](templates/CLAUDE.template.md) | `CLAUDE.md`，只用 `@AGENTS.md` 导入 / only imports `AGENTS.md` |
| [`contributing-branches.md`](templates/contributing-branches.md) | `CONTRIBUTING.md` 里的一节 / a section of it |

## 新仓 / New repository

1. 先按[标签接入步骤](../labels/new-repo.md)建好 `.github/labels.json` 和 GitHub 上的标签，规则里的标签一节要用到。  
   First set up `.github/labels.json` and the labels on GitHub, following the [label onboarding steps](../labels/new-repo.md). The label rules depend on them.
2. 按上表复制，填完 `AGENTS.md` 里的每个【填写】。  
   Copy the files as listed and fill in every 【填写】 ("fill in") in `AGENTS.md`.
3. 把 `CONTRIBUTING.md` 那一节里的 `dev`、`prod` 换成本仓的分支名；没有 `dev` 的用 `main` 或 `master`。没有发布分支的，删掉「只由维护者合」那条里的 `prod`；有预发布分支的，在那条里一并列出。fork 分支名那条里的禁用名单保持不变。仓库允许 `feat/<slug>` 直接进 `dev` 的，在那里补一句。  
   In the `CONTRIBUTING.md` section, replace `dev` and `prod` with the repository's branch names (`main` or `master` where there is no `dev`). With no release branch, drop `prod` from the "Only the maintainer merges" bullet; with a pre-release branch, list it there too. Keep the list of names forks may not use as it is. If `feat/<slug>` may go straight into `dev`, say so there.

## 已有仓库 / Existing repository

1. 把整个 `AGENTS.template.md` 复制成 `AGENTS.md`（已有 `AGENTS.md` 的，先留好原来的规则），填完每个【填写】。以后更新只替换 `common:start` 到 `common:end` 之间的内容（含这两行标记）。  
   Copy the whole `AGENTS.template.md` to `AGENTS.md` (keep the old rules aside if there already is one) and fill in every 【填写】. Later updates replace only the block from `common:start` to `common:end`, markers included.
2. 没有 `.github/labels.json` 的，先按[标签接入步骤](../labels/new-repo.md)接入，或在「本仓规则」里写明现在用哪些标签，包括 workflow 会读的 CI 开关标签。  
   If there is no `.github/labels.json`, adopt the label standard first ([steps](../labels/new-repo.md)), or list the labels in use under 「本仓规则」 (this repository's rules), including CI switches that workflows read.
3. 把 `CLAUDE.md` 和旧 `AGENTS.md` 原有的规则移到 `AGENTS.md` 的「本仓规则」，删掉与通用规则重复或矛盾的。更严或有意不同的留下，写明与哪条不同、为什么。`CLAUDE.md` 改成模板的样子。  
   Move the existing rules from `CLAUDE.md` and the old `AGENTS.md` to 「本仓规则」. Drop what repeats or contradicts the common rules. Keep what is stricter or different on purpose, and say which rule it differs from and why. Then reduce `CLAUDE.md` to the template.
4. 把 `contributing-branches.md` 放进 `CONTRIBUTING.md`，按「新仓」第 3 步改分支名，删掉那里旧的分支规则。  
   Put `contributing-branches.md` into `CONTRIBUTING.md`, adjust the branch names as in step 3 for new repositories, and remove the old branch rules there.
5. 在 `CONTRIBUTING.md`、脚本和检查的报错文字里搜索 `git rebase --signoff` 和 `--amend`，写明只能用于还没推送的提交。  
   Search `CONTRIBUTING.md`, scripts and the error messages of checks for `git rebase --signoff` and `--amend`, and say there that they are only for commits that have not been pushed.
6. 搜索 workflow、脚本和测试里的 `CLAUDE.md`，例如 review 提示词和保护规则文件的路径检查，按需改成或加上 `AGENTS.md`。  
   Search workflows, scripts and tests for `CLAUDE.md`, such as review prompts and path guards on rule files, and change them to `AGENTS.md` or add it.

## 注意 / Notes

- 不要反过来（全文在 `CLAUDE.md`，`AGENTS.md` 只写一句指过去），也不要用符号链接：pr-agent 和 Codex 默认只读 `AGENTS.md`；本仓的 claude-review 和 deepseek-review 不审含符号链接的 PR。  
  Do not do it the other way round (full text in `CLAUDE.md`, a pointer in `AGENTS.md`), and do not use a symlink. pr-agent and Codex read only `AGENTS.md` by default, and claude-review and deepseek-review refuse PRs that contain symlinks.
- `AGENTS.md` 保持在 500 行、32 KiB 以内：超出的部分，pr-agent（行数）和 Codex（大小）默认会截掉。Codex 的 32 KiB 是所有载入的 `AGENTS.md` 加在一起算的。  
  Keep `AGENTS.md` under 500 lines and 32 KiB. By default pr-agent (lines) and Codex (size) cut off the rest. Codex counts all loaded `AGENTS.md` files together.
- 规则改动合并后才对 review 生效：pr-agent 读默认分支，claude-review 读 PR 的目标分支。  
  Reviews use a rule change only after it is merged: pr-agent reads the default branch, claude-review the PR's base branch.
- 模板文件名带 `.template`，避免工具把它们当成本仓自己的规则载入。  
  The `.template` in the file names keeps tools from loading them as this repository's own rules.
