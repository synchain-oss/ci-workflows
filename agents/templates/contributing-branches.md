## Branches

- Each feature gets its own new `feature/<name>` branch, taken from the latest `dev`. Several can
  exist side by side. There is no permanent shared feature branch.
- Work on a feature happens on `feat/<slug>`, taken from its `feature/<name>` and sent back to that
  same branch by pull request. After a clean review, with every comment handled, it may be merged
  there, also by an AI agent.
- Only the maintainer merges into `dev` and `prod`, creates tags and changes repository settings.
- Pull requests from forks go to `dev`. Use any branch name except `dev`, `stage`, `staging`,
  `prod`, `main`, `master` or anything that starts with `feature/`.
- Sign off every commit with `git commit -s`.
