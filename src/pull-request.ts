import { createHash } from 'node:crypto'
import { context } from '@actions/github'
import type { Git } from './git'
import type { ActionInput, PullResult, ReleasePackage, ReleasePullRequest } from './type'
import { lookup, type GitHubClient } from './client'
import { createSignedCommit } from './commit'

type ListedPull = Awaited<ReturnType<GitHubClient['rest']['pulls']['list']>>['data'][number]

export const releaseBranch = 'release'
const pending = 'release: pending'
const failed = 'release: failed'
const published = 'release: published'

const previewMarker = '<!-- Covector Action -->'
type PreviewPackage = Pick<ReleasePackage, 'name' | 'previousVersion' | 'version'>
type PreviewQuery = {
  repository: {
    pullRequest: {
      state: string
      headRefOid: string
      baseRefName: string
      comments: {
        pageInfo: { hasPreviousPage: boolean; startCursor: string | null }
        nodes: Array<{ id: string; body: string; viewerDidAuthor: boolean } | null>
      }
    } | null
  }
}

function previewBody(sha: string, packages: PreviewPackage[]) {
  function code(value: string) {
    return '`' + value.replace(/[\r\n]+/g, ' ').replaceAll('`', 'ˋ').replaceAll('\\', '＼').replaceAll('|', '\\|') + '`'
  }
  let body = `${previewMarker}\n## Covector release preview\n\nHead commit ${code(sha)}\n\n`
  body += '| Package | Current | Next |\n| --- | --- | --- |'
  for (const pkg of packages) {
    const row = `\n| ${code(pkg.name)} | ${code(pkg.previousVersion)} | ${code(pkg.version)} |`
    if (body.length + row.length > 65_000) return body + '\n\nAdditional packages omitted due to the comment length limit.'
    body += row
  }
  return body
}

export async function commentPreview(client: GitHubClient, target: string, number: number, sha: string, packages: PreviewPackage[]) {
  const repo = context.repo
  const body = previewBody(sha, packages)
  let cursor: string | null = null
  do {
    const data: PreviewQuery = await client.graphql<PreviewQuery>(`
      query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            state headRefOid baseRefName
            comments(last: 100, before: $cursor) {
              pageInfo { hasPreviousPage startCursor }
              nodes { id body viewerDidAuthor }
            }
          }
        }
      }`, { ...repo, number, cursor })
    const pull = data.repository.pullRequest
    if (pull?.state !== 'OPEN' || pull.headRefOid !== sha || pull.baseRefName !== target) return false
    const { nodes, pageInfo } = pull.comments
    const comment = nodes.find(node => node?.viewerDidAuthor && node.body.startsWith(previewMarker))
    if (comment) {
      if (comment.body === body) return true
      await client.graphql(`
        mutation($id: ID!, $body: String!) {
          updateIssueComment(input: { id: $id, body: $body }) { issueComment { id } }
        }`, { id: comment.id, body })
      return true
    }
    if (!pageInfo.hasPreviousPage) break
    cursor = pageInfo.startCursor
    if (!cursor) throw new Error('Missing preview comment cursor')
  } while (cursor)
  await client.rest.issues.createComment({ ...repo, issue_number: number, body })
  return true
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pullTitle(target: string, packages: ReleasePackage[]): string {
  return `chore(${target}): release${packages.length === 1 ? ` ${packages[0]!.version}` : ''}`
}

function manifest(packages: ReleasePackage[]): string {
  return Buffer.from(JSON.stringify(packages)).toString('base64')
}

function releaseTrailer(packages: ReleasePackage[]): string {
  return `Covector-Release: ${hash(`${releaseBranch}\n${manifest(packages)}`)}`
}

function pullBody(packages: ReleasePackage[], sha: string): string {
  const rows = packages.map(pkg => {
    const [major, minor] = pkg.previousVersion.split('.')
    const [nextMajor, nextMinor] = pkg.version.split('.')
    const bump = major !== nextMajor ? 'major' : minor !== nextMinor ? 'minor' : 'patch'
    return `| ${pkg.name} | ${pkg.previousVersion} | ${pkg.version} | ${bump} |`
  })
  return [
    `<!-- covector-release ${sha} ${manifest(packages)} -->`,
    '',
    '| Package | Previous | New | Bump |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    packages.map(pkg => `## ${pkg.name}\n\n${pkg.body}`).join('\n\n'),
  ].join('\n').trimEnd()
}

const marker = /^<!-- covector-release ([a-f0-9]{40}) ([A-Za-z0-9+/]+=*) -->/

function parseManifest(text: string, sha: string): ReleasePackage[] {
  const match = marker.exec(text)
  if (!match || match[1] !== sha) throw new Error('Missing or stale Covector release marker')
  const packages: unknown = JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8'))
  const keys = ['name', 'path', 'version', 'previousVersion', 'body']
  if (!Array.isArray(packages) || !packages.length || packages.some(pkg =>
    !pkg || typeof pkg !== 'object' || (pkg.tag !== false && typeof pkg.tag !== 'string') ||
    keys.some(key => typeof pkg[key] !== 'string')
  )) throw new Error('Invalid Covector release packages')
  return packages
}

export function createPullRequest(client: GitHubClient, { target }: ActionInput, git: Git) {
  const repo = context.repo
  const head = releaseBranch

  async function listPulls(): Promise<ListedPull[]> {
    const pulls = await client.paginate(client.rest.pulls.list, {
      ...repo, state: 'all', base: target, head: `${repo.owner}:${head}`,
      sort: 'created', direction: 'desc', per_page: 100,
    })
    return pulls.filter(pr => pr.base.ref === target && pr.head.ref === head &&
      pr.head.repo?.id === pr.base.repo.id)
  }

  async function owned(pr: ListedPull): Promise<ReleasePullRequest> {
    const sha = pr.head.sha
    const packages = parseManifest(pr.body ?? '', sha)
    const message = (await client.rest.git.getCommit({ ...repo, commit_sha: sha })).data.message
    if (!message.trimEnd().endsWith(`\n\n${releaseTrailer(packages)}`)) {
      throw new Error(`Unrecognized release commit for PR #${pr.number}`)
    }
    return {
      number: pr.number, html_url: pr.html_url, title: pr.title, head,
      sha: pr.merged_at ? pr.merge_commit_sha! : sha, packages,
    }
  }

  async function listPending(): Promise<ReleasePullRequest[]> {
    const merged = (await listPulls()).filter(pr => pr.merged_at &&
      !pr.labels.some(label => label.name === published) &&
      (pr.body?.startsWith('<!-- covector-release ') || pr.labels.some(label => [pending, failed].includes(label.name))))
    merged.sort((a, b) => a.merged_at!.localeCompare(b.merged_at!) || a.number - b.number)
    const result: ReleasePullRequest[] = []
    for (const pr of merged) {
      const pull = await owned(pr)
      if (!pull.sha) throw new Error(`Missing merge commit for PR #${pr.number}`)
      const { data } = await client.rest.repos.compareCommits({ ...repo, base: pull.sha, head: target })
      if (data.merge_base_commit.sha !== pull.sha) throw new Error(`PR #${pr.number} is outside ${target}`)
      result.push(pull)
    }
    return result
  }

  async function addLabel(issue_number: number, name: string): Promise<void> {
    const issues = client.rest.issues
    const request = { ...repo, issue_number, labels: [name] }
    try {
      const { data } = await issues.addLabels(request)
      if (data.some(label => label.name === name)) return
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && (error.status === 404 || error.status === 422))) throw error
    }
    try {
      await issues.createLabel({ ...repo, name })
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 422)) throw error
    }
    const { data } = await issues.addLabels(request)
    if (!data.some(label => label.name === name)) throw new Error(`Could not attach label ${name}`)
  }

  async function mark(pr: ReleasePullRequest, state: 'published' | 'failed'): Promise<void> {
    const issue = { ...repo, issue_number: pr.number }
    const name = state === 'published' ? published : failed
    await addLabel(pr.number, name)
    for (const stale of state === 'published' ? [pending, failed] : [pending]) {
      await lookup(client.rest.issues.removeLabel({ ...issue, name: stale }))
    }
  }

  async function reusableCommit(expected: string, base: string, tree: string, message: string) {
    if (!expected) return false
    const { data } = await client.rest.git.getCommit({ ...repo, commit_sha: expected })
    return Boolean(data.verification?.verified) && data.tree.sha === tree && data.parents.length === 1 &&
      data.parents[0]?.sha === base && data.message.replace(/\n$/, '') === message
  }

  async function upsert(cwd: string, packages: ReleasePackage[]): Promise<PullResult> {
    const pulls = await listPulls()
    const open = pulls.find(pr => pr.state === 'open')
    const api = client.rest

    if (!packages.length) {
      if (!open || !marker.test(open.body ?? '')) return { action: 'none' }
      await owned(open)
    }
    const base = await git.exec(cwd, ['rev-parse', 'HEAD'])
    const ref = `refs/heads/${head}`
    const targetRef = `refs/heads/${target}`
    const expected = await git.exec(cwd, ['branch', '--remotes', '--format=%(objectname)', '--list', `origin/${head}`])
    const remote = await git.remote(cwd, ['ls-remote', '--refs', 'origin', targetRef, ref])
    const refs = new Map(remote.split('\n').map(line => {
      const [sha, name] = line.split('\t')
      return [name, sha]
    }))
    if (refs.get(targetRef) !== base) throw new Error(`Target branch ${target} changed`)
    if ((refs.get(ref) ?? '') !== expected || (open && expected !== open.head.sha)) {
      throw new Error(`Release branch ${head} changed`)
    }
    if (!packages.length) {
      if (open) await api.pulls.update({ ...repo, pull_number: open.number, state: 'closed' })
      return { action: 'none' }
    }

    await git.exec(cwd, ['add', '-A'])
    const tree = await git.exec(cwd, ['write-tree'])
    if (tree === await git.exec(cwd, ['rev-parse', 'HEAD^{tree}'])) return { action: 'none' }
    const subject = pullTitle(target, packages)
    const trailer = releaseTrailer(packages)
    const message = `${subject}\n\n${trailer}`
    const reuse = await reusableCommit(expected, base, tree, message)
    let sha = expected
    if (pullBody(packages, base).length > 65536) throw new Error('Release PR body exceeds GitHub’s length limit')
    if (!reuse) {
      sha = await createSignedCommit(client, git, cwd, { base, tree, headline: subject, trailer })
      const latest = await git.remote(cwd, ['ls-remote', '--refs', 'origin', targetRef])
      if (latest.split('\t')[0] !== base) throw new Error(`Target branch ${target} changed during signing`)
    }
    if (sha !== expected) {
      await git.remote(cwd, ['push', `--force-with-lease=${ref}:${expected}`, 'origin', `${sha}:${ref}`])
    }
    const fields = { ...repo, title: subject, body: pullBody(packages, sha) }
    const changed = open && (open.title !== subject || open.body !== fields.body)
    const pr = !open ? (await api.pulls.create({ ...fields, head, base: target })).data
      : changed ? (await api.pulls.update({ ...fields, pull_number: open.number })).data : open
    if (!pr.labels.some(label => label.name === pending)) {
      await addLabel(pr.number, pending)
    }
    return {
      action: !open ? 'created' : changed || sha !== expected ? 'updated' : 'none',
      pr: { number: pr.number, html_url: pr.html_url, title: subject, head, sha, packages },
    }
  }

  return { pending: listPending, mark, upsert }
}
