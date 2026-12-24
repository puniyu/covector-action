# Covector Action

Turn [Covector](https://github.com/jbolda/covector) change files into a release PR with version bumps and changelogs. Merge the PR to run configured publish commands and create GitHub Releases.

## Usage

For a repository with `.changes/config.json` and `main` as its default branch, save this workflow as `.github/workflows/release.yml`.

```yaml
name: Release

on:
  push:
    branches: [main]

permissions:
  contents: write
  pull-requests: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: puniyu/covector-action@main
```

Allow GitHub Actions to create pull requests in your repository settings. If your publish commands need registry credentials, pass them through the step’s `env`.

## Package releases

Set `publish` to run a package’s publish command and `releaseTag` to create a Git tag and GitHub Release. For example, `"releaseTag": "v${ pkgFile.version }"` produces `v1.2.3` for version `1.2.3`.

Packages inherit both settings from their package manager. Set `releaseTag` to `false` to disable inherited tags. With neither setting, the release PR only updates versions and changelogs.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `token` | `github.token` | Authenticate GitHub requests and Git operations. |
| `changes-dir` | `.changes` | Locate the directory containing `config.json` relative to the repository root. |
| `target-branch` | Repository default branch | Process pushes to this branch and target it for release PRs. |

See [action.yml](action.yml) for outputs, including `pr_created`, `pr_updated`, and `releases_created`.
