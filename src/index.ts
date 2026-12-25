import { execFileSync } from 'node:child_process'
import { posix, win32 } from 'node:path'
import * as core from '@actions/core'
import { context } from '@actions/github'
import { createClient } from './client'
import { createCovector } from './covector'
import { createGit } from './git'
import { commentPreview, createPullRequest, releaseBranch } from './pull-request'
import { createRelease } from './release'
import type { ActionInput, ReleasePackage, RunResult } from './type'

function changesDirectory(): string {
  const input = core.getInput('changes-dir', { required: true }).replaceAll('\\', '/')
  if (win32.parse(input).root || /[\x00-\x1f:*?\[\]{}()!|]/.test(input) ||
      input.split('/').some(part => /^(\.\.|\.git)[ .]*$/i.test(part))) {
    throw new Error('changes-dir must be a literal repository-relative directory outside .git without traversal')
  }
  return posix.normalize(input).replace(/\/$/, '')
}

function input(): ActionInput {
  const token = core.getInput('token', { required: true })
  core.setSecret(token)
  delete process.env.INPUT_TOKEN
  const target = core.getInput('target-branch', { required: true })
  if (target === releaseBranch) throw new Error(`target-branch cannot be '${releaseBranch}' because it is the release PR branch`)
  return { token, target, changesDir: changesDirectory() }
}

function recordPaths(paths: Set<string>, packages: ReleasePackage[]) {
  for (const { path } of packages) {
    if (/[\r\n=]|<</.test(path)) throw new Error('Invalid package path for GitHub output')
    paths.add(path)
  }
}

async function release(input: ActionInput, result: RunResult) {
  const client = createClient(input)
  const git = createGit(input)
  const covector = createCovector(input, client)
  const pulls = createPullRequest(client, input, git)
  const releases = createRelease(client)
  const { summary } = result

  const pending = await pulls.pending()
  for (const pull of pending) recordPaths(result.mergedPaths, pull.packages)
  for (const pull of pending) {
    try {
      await git.checkout(pull.sha, async cwd => {
        const missing = await releases.missing(pull)
        const published = await covector.publish(cwd, missing)
        summary.push(`#${pull.number} published ${published.join(', ') || 'no new packages'}.`)
        const before = result.releases.length
        for await (const created of releases.create(pull, missing)) {
          result.releases.push(created)
          summary.push(`Created ${created.tag_name} at ${created.html_url}`)
        }
        if (before === result.releases.length) summary.push(`#${pull.number} needed no new GitHub releases.`)
      })
      await pulls.mark(pull, 'published')
    } catch (error) {
      summary.push(`Publishing or releasing #${pull.number} failed.`)
      await pulls.mark(pull, 'failed').catch(() => core.warning(`Could not mark #${pull.number} as failed.`))
      throw error
    }
  }

  result.pull = await git.checkout(input.target, async cwd => {
    const next = await covector.plan(cwd)
    recordPaths(result.plannedPaths, next)
    return pulls.upsert(cwd, next)
  })
  const { action, pr } = result.pull
  summary.push(action === 'none' ? 'No release pull request changes needed.' :
    `Release pull request ${action} ${pr?.html_url ?? ''}`)
}

async function report(result: RunResult) {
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

async function run() {
  const result: RunResult = {
    pull: { action: 'none' }, releases: [], summary: [],
    mergedPaths: new Set(), plannedPaths: new Set(),
  }
  try {
    if (context.eventName === 'pull_request') {
      const { action, pull_request: pull } = context.payload
      if (!pull || !['opened', 'synchronize', 'reopened'].includes(action ?? '') ||
        !pull.head?.repo?.id || pull.head.repo.id !== pull.base?.repo?.id ||
        pull.head.ref === releaseBranch || pull.base.ref !== core.getInput('target-branch')) {
        result.summary.push('Skipped pull request preview.')
        return
      }
      const options = input()
      const client = createClient(options)
      const covector = createCovector(options, client)
      const packages = await createGit(options).checkout(context.sha, cwd => covector.preview(cwd))
      if (!packages.length) {
        result.summary.push('Skipped preview because no package versions would change.')
        return
      }
      const handled = await commentPreview(client, options.target, pull.number, pull.head.sha, packages)
      result.summary.push(handled ? `Previewed ${packages.length} package version changes.` :
        'Skipped preview because the pull request was closed, retargeted, or updated.')
      return
    }
    const options = input()
    const { target } = options
    if (context.eventName !== 'push' || context.payload.deleted || context.ref !== `refs/heads/${target}`) {
      result.summary.push('Skipped because this event is not a push to the target branch.')
      return
    }
    if (target.startsWith('-') || target === 'HEAD') throw new Error('Invalid target-branch')
    execFileSync('git', ['check-ref-format', `refs/heads/${target}`])
    await release(options, result)
  } catch (error) {
    result.summary.push('Covector Action failed. See the job log for details.')
    throw error
  } finally {
    await report(result)
  }
}

run().catch((error: unknown) => core.setFailed(error instanceof Error ? error.message : String(error)))
