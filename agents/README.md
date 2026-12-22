# AI 代理规则模板 / Templates for agent rules

各仓共用的 `AGENTS.md` 和 `CLAUDE.md` 模板。复制是手动的：这里改了，各仓不会自动更新。

Shared `AGENTS.md` and `CLAUDE.md` templates. Copying is manual: a change here does not reach the repositories by itself.

| 模板 / Template | 放到目标仓 / Copy to |
| --- | --- |
| [`AGENTS.template.md`](templates/AGENTS.template.md) | `AGENTS.md`，全部规则都在这里 / all rules live here |
| [`CLAUDE.template.md`](templates/CLAUDE.template.md) | `CLAUDE.md`，只用 `@AGENTS.md` 导入 / only imports `AGENTS.md` |
| [`contributing-branches.md`](templates/contributing-branches.md) | `CONTRIBUTING.md` 里的一节 / a section of it |

## 新仓 / New repository

1. 按上表复制，填完 `AGENTS.md` 里的每个【填写】。  
   Copy the files as listed and fill in every 【填写】 ("fill in") in `AGENTS.md`.
2. 把 `CONTRIBUTING.md` 那一节里的 `dev`、`prod` 换成本仓的分支名；没有 `dev` 的用 `main` 或 `master`。仓库允许 `feat/<slug>` 直接进 `dev` 的，在那里补一句。  
   In the `CONTRIBUTING.md` section, replace `dev` and `prod` with the repository's branch names (`main` or `master` where there is no `dev`). If `feat/<slug>` may go straight into `dev`, say so there.

## 已有仓库 / Existing repository

1. 把 `common:start` 到 `common:end` 之间的内容（含这两行标记）原样放进 `AGENTS.md`。以后更新也只替换这一段。  
   Copy the block from `common:start` to `common:end`, markers included, into `AGENTS.md` unchanged. Later updates replace only this block.
2. 把 `CLAUDE.md` 原有的规则移到 `AGENTS.md` 的「本仓规则」，删掉与通用规则重复或矛盾的。更严或有意不同的留下，写明与哪条不同、为什么。`CLAUDE.md` 改成模板的样子。  
   Move the existing rules from `CLAUDE.md` to 「本仓规则」 (this repository's rules) in `AGENTS.md`. Drop what repeats or contradicts the common rules. Keep what is stricter or different on purpose, and say which rule it differs from and why. Then reduce `CLAUDE.md` to the template.
3. 搜索 workflow、脚本和测试里的 `CLAUDE.md`，例如 review 提示词和保护规则文件的路径检查，按需改成或加上 `AGENTS.md`。  
   Search workflows, scripts and tests for `CLAUDE.md`, such as review prompts and path guards on rule files, and change them to `AGENTS.md` or add it.

## 注意 / Notes

- 不要反过来（全文在 `CLAUDE.md`，`AGENTS.md` 只写一句指过去），也不要用符号链接：pr-agent 和 Codex 默认只读 `AGENTS.md`；本仓的 claude-review 和 deepseek-review 不审含符号链接的 PR。  
  Do not do it the other way round (full text in `CLAUDE.md`, a pointer in `AGENTS.md`), and do not use a symlink. pr-agent and Codex read only `AGENTS.md` by default, and claude-review and deepseek-review refuse PRs that contain symlinks.
- `AGENTS.md` 保持在 500 行、32 KiB 以内：超出的部分，pr-agent（行数）和 Codex（大小）默认会截掉。  
  Keep `AGENTS.md` under 500 lines and 32 KiB. By default pr-agent (lines) and Codex (size) cut off the rest.
- 规则改动合并后才对 review 生效：pr-agent 读默认分支，claude-review 读 PR 的目标分支。  
  Reviews use a rule change only after it is merged: pr-agent reads the default branch, claude-review the PR's base branch.
- 模板文件名带 `.template`，避免工具把它们当成本仓自己的规则载入。  
  The `.template` in the file names keeps tools from loading them as this repository's own rules.
