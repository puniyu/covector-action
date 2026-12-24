---
"covector-action": minor
---

Use `release` as the PR head for every target branch and changes directory. This reserves `release` and prevents using it as `target-branch`. Close any open release PR from a generated `covector-release--*` branch and rerun the workflow to create its replacement from `release`.
