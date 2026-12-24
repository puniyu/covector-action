# Changelog

## [0.2.0]

- [`53531c9`](/commit/53531c9a279e0a581980ed6e541b24bfcbcde060) Use `release` as the PR head for every target branch and changes directory. This reserves `release` and prevents using it as `target-branch`. Close any open release PR from a generated `covector-release--*` branch and rerun the workflow to create its replacement from `release`.

## [0.1.1]

- [`0973d62`](/commit/0973d6273c53463332dd274b91d3b6ebc10c154a) Simplify release workflow internals and disable Git hooks during authenticated Git operations.

## [0.1.0]

- [`240487a`](/commit/240487a72f48343296e59e398f0ec13b83d5bf91) Create signed release pull requests from Covector changes and publish GitHub Releases after merge.
