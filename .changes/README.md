# Change files

For each user-facing change, add a short Markdown file such as `.changes/fix-retry.md`.

```md
---
"covector-action": patch
---

Skip existing GitHub Releases when retrying a partial release.
```

Use `patch` for fixes, `minor` for new features, and `major` for breaking changes.

The release PR updates `package.json` and `CHANGELOG.md` and removes the processed change files.
