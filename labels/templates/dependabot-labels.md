# Dependabot 标签 / Dependabot labels

每个 `.github/dependabot.yml` 的每条 `updates` 配置都必须显式指定下面的标签。先在 GitHub 建好两个标签，再启用配置。排查旧标签被重新创建时，检查所有生态和目录的配置。

Set the labels below explicitly on every entry in `updates` in each `.github/dependabot.yml`. Create both labels in GitHub before enabling the configuration. If legacy labels reappear, review the configuration for all ecosystems and directories.

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    labels: [type/deps, prio/P3]
```
