# Covector Action

Turn [Covector](https://github.com/jbolda/covector) change files into a release PR with version bumps and changelogs. Merge the PR to run configured publish commands and create GitHub Releases.

## Usage

Reserve the `release` branch for automation. The action may overwrite manual commits on this branch even when no pull request is open.

For a repository with `.changes/config.json` and `main` as its default branch, save this workflow as `.github/workflows/release.yml`.

```yaml
name: Release

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened]

jobs:
  preview:
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: puniyu/covector-action@main

  release:
    if: github.event_name == 'push'
    permissions:
      contents: write
      pull-requests: write
    runs-on: ubuntu-latest
    steps:
      - uses: puniyu/covector-action@main
```

When a PR opens, receives new commits, or reopens, the action posts or updates a single comment showing pending package versions as if the PR were merged. If no package versions would change, the action skips the preview and leaves existing comments untouched. Previews skip forks and the `release` branch and never publish. Both jobs use the built-in `github.token` and need no checkout step.

Allow GitHub Actions to create pull requests in your repository settings. If your publish commands need registry credentials, pass them through the action step’s `env` only in the `release` job.

## Package releases

Set `publish` to run a package’s publish command and `releaseTag` to create a Git tag and GitHub Release. For example, `"releaseTag": "v${ pkgFile.version }"` produces `v1.2.3` for version `1.2.3`.

Packages inherit both settings from their package manager. Set `releaseTag` to `false` to disable inherited tags. With neither setting, the release PR only updates versions and changelogs.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `token` | `github.token` | Authenticate GitHub requests and Git operations. |
| `changes-dir` | `.changes` | Locate the directory containing `config.json` relative to the repository root. |
| `target-branch` | Repository default branch | Preview PRs targeting this branch, process pushes to it, and use it as the base for release PRs. |

See [action.yml](action.yml) for outputs, including `pr_created`, `pr_updated`, and `releases_created`.
