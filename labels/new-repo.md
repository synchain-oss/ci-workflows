# 新仓接入 / Repository onboarding

1. **选配置 / Choose a profile.** 按[标签规则](README.md)选 `core`、`plugin`、`website` 或 `tool`。运行脚本需要 Node.js 22。需要访问 GitHub 的命令还需 `gh` 和调用者环境里的 `GH_TOKEN` 或 `GITHUB_TOKEN`。  
   Choose `core`, `plugin`, `website`, or `tool` using the [label rules](README.md). The script uses Node.js 22. Commands that access GitHub also need `gh` and `GH_TOKEN` or `GITHUB_TOKEN` from the calling environment.
2. **生成词表 / Generate the vocabulary.** 在目标仓生成 UTF-8 编码的 `.github/labels.json`。把需启用的标准可选标签和仓库模块写进额外 JSON，格式同为 `{"labels":[{"name":"area/example","color":"bfd4f2","description":"模块 · Module"}]}`。标准标签的大小写、颜色和说明从 [标准词表](standard.json) 原样取。只需要默认配置时省略 `--extra`。  
   Generate the target repository's UTF-8 `.github/labels.json`. Put selected optional and local module labels in an extra JSON file using the same format as above. Copy standard label spelling, colors, and descriptions from the [standard](standard.json). Omit `--extra` for a profile's defaults.

   ```sh
   node labels/sync-labels.mjs emit --profile plugin --extra extra.json > .github/labels.json
   node labels/sync-labels.mjs check --labels .github/labels.json
   ```

   这些命令中的脚本路径指向本项目的 `labels/`，词表路径指向目标仓。  
   The script path points to this project's `labels/` directory. The label file path points to the target repository.

   只属于目标仓的旧标签迁移写在该仓 `.github/labels.json` 的 `renames` 中，组织标准只收录通用迁移。可以把 `renames` 与 `labels` 一起放入 `extra.json`，由 `emit --extra` 保留。下面的字段示例将 `review-batch-1` 迁移到 `source/review`，并用同名 milestone 保留批次。  
   Put legacy label migrations specific to the target repository in `renames` in its `.github/labels.json`. The organization standard contains shared migrations. To generate the file with these rules, include `renames` alongside `labels` in `extra.json` and pass it to `emit --extra`. This example migrates `review-batch-1` to `source/review` and preserves the batch with a milestone of the same name.

   ```json
   "renames": [
     {
       "from": ["review-batch-1"],
       "to": "source/review",
       "note": "保留历史评审批次 · Preserve the historical review batch",
       "milestone": "review-batch-1"
     }
   ]
   ```

3. **预览 / Preview.** 替换 `OWNER/REPO`，审阅所有迁移步骤。对旧仓，先按[迁移规则](README.md#迁移--migration)处理人工冲突，登记缺失的迁移目标，把 pr-agent 设置为 `review_labels: false`，并与工作流、模板等旧名引用的更新协调执行。  
   Replace `OWNER/REPO` and review the migration plan. For existing repositories, follow the [migration rules](README.md#迁移--migration) to resolve manual collisions, declare missing destinations, set pr-agent's `review_labels: false`, and coordinate the migration with updates to workflows, forms, and other legacy references.

   ```sh
   node labels/sync-labels.mjs plan --repo OWNER/REPO --labels .github/labels.json --out label-plan.json
   ```

4. **批准与同步 / Approve and apply.** 如需删除额外标签，生成计划时加 `--prune`，确保词表包含全部 core 标签并核对每个删除项影响的 issue 和 PR 数量。维护者审阅计划后，在审批记录中保存并批准 `plan` 打印的 SHA-256。执行时用审批记录中的同一串 64 位十六进制校验码替换 `APPROVED_SHA256`，使用目标仓有写权限的凭据。计划文件或线上状态变化后，重新生成计划、审阅并批准校验码。同步后用 `check-items` 检查 open 的 issue 和 PR。<br>
   To delete extra labels, plan with `--prune`, include every core label, and review each deletion's issue and PR counts. After reviewing the plan, a maintainer records and approves the SHA-256 printed by `plan`. Replace `APPROVED_SHA256` with the same 64 hexadecimal digits from the approval record and use credentials with write access to the repository. If the file or repository state changes, generate and review a new plan and approve its checksum. Run `check-items` after applying to check open issues and PRs.

   ```sh
   node labels/sync-labels.mjs apply --plan label-plan.json --sha256 APPROVED_SHA256
   node labels/sync-labels.mjs check-items --repo OWNER/REPO --labels .github/labels.json
   ```

5. **接好自动打标 / Configure automatic labeling.** 将[标准表单](templates/)复制到目标仓的 `.github/ISSUE_TEMPLATE/`，或将现有表单中的标签更新为标准名。确认标准标签已在 GitHub 建好，再启用表单和 [Dependabot 标签](templates/dependabot-labels.md)。确保 pr-agent 的可复用 workflow 调用方写有 `with: { review_labels: false }`。  
   Copy the [standard forms](templates/) into the target repository's `.github/ISSUE_TEMPLATE/` or update existing forms to use standard names. Confirm the labels exist in GitHub before enabling the forms and [Dependabot labels](templates/dependabot-labels.md). Set `with: { review_labels: false }` in the pr-agent reusable workflow caller.
