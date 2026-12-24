import * as core from '@actions/core'
import type { RunResult } from './type'

export async function report(result: RunResult) {
  const { pull: { action, pr }, mergedPaths, plannedPaths, releases: created, summary } = result
  const releases = created.map(({ name, path, version, tag_name, sha, html_url, upload_url, id, body }) =>
    ({ name, path, version, tag_name, sha, html_url, upload_url, id, body }))
  if (JSON.stringify(releases).length > 140_000) {
    core.warning('Release notes were shortened to fit GitHub Actions output limits.')
    const limit = Math.floor(100_000 / releases.length)
    for (const release of releases) release.body = release.body.slice(0, limit)
  }

  core.setOutput('pr_created', action === 'created')
  core.setOutput('pr_updated', action === 'updated')
  core.setOutput('pr', pr ? {
    number: pr.number, html_url: pr.html_url, title: pr.title, head: pr.head, sha: pr.sha,
  } : 'null')
  core.setOutput('releases_created', releases.length > 0)
  core.setOutput('releases', releases)
  core.setOutput('paths_released', [...new Set(releases.map(release => release.path))])

  function details(prefix: string, release?: typeof releases[number]): void {
    core.setOutput(`${prefix}release_created`, Boolean(release))
    for (const key of ['version', 'tag_name', 'sha', 'body', 'html_url', 'upload_url', 'id'] as const) {
      core.setOutput(`${prefix}${key}`, release?.[key] ?? '')
    }
  }

  details('', mergedPaths.size === 1 && releases.length === 1 ? releases[0] : undefined)
  for (const path of new Set([...mergedPaths, ...plannedPaths])) {
    details(`${path}--`, releases.findLast(release => release.path === path))
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const text = summary.join('\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    await core.summary.addHeading('Covector Action').addCodeBlock(text).write()
      .catch(() => core.warning('Could not write the job summary.'))
  }
}
