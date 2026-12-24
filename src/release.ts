import { warning } from '@actions/core'
import { plan, publish } from './covector'
import { withCheckout } from './git'
import { githubClient } from './github/client'
import { contributorContext } from './github/contributor'
import { PullRequest } from './github/pull-request'
import { GitHubRelease } from './github/release'
import type { ActionInput, ReleasePackage, ReleasePullRequest, RunResult } from './type'

function recordPaths(paths: Set<string>, packages: ReleasePackage[]) {
  for (const { path } of packages) {
    if (/[\r\n=]|<</.test(path)) throw new Error('Invalid package path for GitHub output')
    paths.add(path)
  }
}

async function publishMerged(
  cwd: string,
  changesDir: string,
  pull: ReleasePullRequest,
  releases: GitHubRelease,
  result: RunResult,
) {
  const { summary } = result
  const missing = await releases.missing(pull.sha, pull.packages)
  const published = await publish(cwd, changesDir, missing)
  summary.push(`#${pull.number} published ${published.join(', ') || 'no new packages'}.`)
  const before = result.releases.length
  for (const pkg of missing) {
    const created = await releases.create(pull.sha, pkg)
    if (!created) continue
    result.releases.push(created)
    summary.push(`Created ${created.tag_name} at ${created.html_url}`)
  }
  if (before === result.releases.length) summary.push(`#${pull.number} needed no new GitHub releases.`)
}

export async function release(input: ActionInput, result: RunResult) {
  const { token, changesDir, target } = input
  const client = githubClient(token)
  const pulls = new PullRequest(client, input)
  const releases = new GitHubRelease(client)
  const { summary } = result

  const pending = await pulls.pending()
  for (const pull of pending) recordPaths(result.mergedPaths, pull.packages)
  for (const pull of pending) {
    try {
      await withCheckout(token, pull.sha, cwd => publishMerged(cwd, changesDir, pull, releases, result))
      await pulls.mark(pull, 'published')
    } catch (error) {
      summary.push(`Publishing or releasing #${pull.number} failed.`)
      await pulls.mark(pull, 'failed').catch(() => warning(`Could not mark #${pull.number} as failed.`))
      throw error
    }
  }

  result.pull = await withCheckout(token, target, async cwd => {
    const next = await plan(cwd, changesDir, contributorContext(client))
    recordPaths(result.plannedPaths, next)
    return pulls.upsert(cwd, next)
  })
  const { action, pr } = result.pull
  summary.push(action === 'none' ? 'No release pull request changes needed.' :
    `Release pull request ${action} ${pr?.html_url ?? ''}`)
}
