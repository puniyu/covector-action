# Changelog

## [0.3.1]

- [`a8e7935`](/commit/a8e7935a8a75e04b6df87c1f0d3ac2350dd85a96) Use package names and versions in GitHub Release titles for custom tags and separate version headings from release note sections with a blank line.

## [0.3.0]

- [`91a88b8`](/commit/91a88b81607e9bbbac5103908987f96d4f622490) Preview pending package versions in a single comment that updates as a same-repository pull request changes.
    
    Reuse existing `release` pull requests and replace manual commits on the reserved `release` branch, even without an open pull request.

## [0.2.0]

- [`53531c9`](/commit/53531c9a279e0a581980ed6e541b24bfcbcde060) Use `release` as the PR head for every target branch and changes directory. This reserves `release` and prevents using it as `target-branch`. Close any open release PR from a generated `covector-release--*` branch and rerun the workflow to create its replacement from `release`.

## [0.1.1]

- [`0973d62`](/commit/0973d6273c53463332dd274b91d3b6ebc10c154a) Simplify release workflow internals and disable Git hooks during authenticated Git operations.

## [0.1.0]

- [`240487a`](/commit/240487a72f48343296e59e398f0ec13b83d5bf91) Create signed release pull requests from Covector changes and publish GitHub Releases after merge.
