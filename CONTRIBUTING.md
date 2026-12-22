# Contributing

Changes go through a pull request to `main`. Sign off every commit with `git commit -s`.

## Labels

This repository's labels are listed in [`.github/labels.json`](.github/labels.json). The
[label standard](labels/README.md) says when to use each one. Do not create labels outside that
list by hand.

- Every issue and PR has exactly one `type/` label and one `prio/` label. A PR linked to an
  issue uses the same two.
- Reporters do not need to set labels; maintainers set the priority during triage.
- Maintainers and AI agents who open an issue directly set both labels right away and do not add
  `status/needs-triage`. Only issue forms add that label.
- An issue for a review comment that is left for later also gets `source/review`.
