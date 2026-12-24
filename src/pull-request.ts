import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { context } from '@actions/github'
import type { Git } from './git'
import type { ActionInput, PullResult, ReleasePackage, ReleasePullRequest } from './type'
import { lookup, type GitHubClient } from './client'
import { createSignedCommit } from './commit'

type ListedPull = Awaited<ReturnType<GitHubClient['rest']['pulls']['list']>>['data'][number]

const pending = 'release: pending'
const failed = 'release: failed'
const published = 'release: published'

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function releaseBranch(target: string, changesDir: string): string {
  const dir = posix.normalize(changesDir).replace(/\/$/, '')
  if (target === 'main' && dir === '.changes') return 'covector-release--main'
  const slug = target.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)
  return `covector-release--${slug}-${hash(JSON.stringify([target, dir])).slice(0, 16)}`
}

function pullTitle(target: string, packages: ReleasePackage[]): string {
  return `chore(${target}): release${packages.length === 1 ? ` ${packages[0]!.version}` : ''}`
}

function manifest(packages: ReleasePackage[]): string {
  return Buffer.from(JSON.stringify(packages)).toString('base64')
}

function releaseTrailer(head: string, packages: ReleasePackage[]): string {
  return `Covector-Release: ${hash(`${head}\n${manifest(packages)}`)}`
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

function markerSha(text: string) {
  return marker.exec(text)?.[1]
}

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

export function createPullRequest(client: GitHubClient, { target, changesDir }: ActionInput, git: Git) {
  const repo = context.repo
  const head = releaseBranch(target, changesDir)

  async function listPulls(): Promise<ListedPull[]> {
    const pulls = await client.paginate(client.rest.pulls.list, {
      ...repo, state: 'all', base: target, head: `${repo.owner}:${head}`,
      sort: 'created', direction: 'desc', per_page: 100,
    })
    return pulls.filter(pr => pr.base.ref === target && pr.head.ref === head &&
      pr.head.repo?.id === pr.base.repo.id)
  }

  async function owned(pr: ListedPull, sha = pr.head.sha, message?: string): Promise<ReleasePullRequest> {
    const packages = parseManifest(pr.body ?? '', sha)
    message ??= (await client.rest.git.getCommit({ ...repo, commit_sha: sha })).data.message
    if (!message.trimEnd().endsWith(`\n\n${releaseTrailer(head, packages)}`)) {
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

  async function reusableCommit(
    pulls: ListedPull[], open: ListedPull | undefined, expected: string,
    base: string, tree: string, message: string,
  ) {
    if (!expected) return false
    const { data } = await client.rest.git.getCommit({ ...repo, commit_sha: expected })
    const matches = data.tree.sha === tree && data.parents.length === 1 &&
      data.parents[0]?.sha === base && data.message.replace(/\n$/, '') === message
    if (!matches) {
      const previous = open ?? pulls[0]
      if (!previous || previous.head.sha !== expected) throw new Error(`Unowned branch ${head}`)
      await owned(previous, expected, data.message)
      return false
    }
    // A previous push may have succeeded before the PR body was updated.
    if (open) {
      const marker = markerSha(open.body ?? '')
      await owned(open, marker, marker === expected ? data.message : undefined)
    }
    return Boolean(data.verification?.verified)
  }

  async function upsert(cwd: string, packages: ReleasePackage[]): Promise<PullResult> {
    const pulls = await listPulls()
    const open = pulls.find(pr => pr.state === 'open')
    const api = client.rest

    if (!packages.length && !open) return { action: 'none' }
    if (!packages.length && open) await owned(open)
    const base = await git.exec(cwd, ['rev-parse', 'HEAD'])
    const ref = `refs/heads/${head}`
    const targetRef = `refs/heads/${target}`
    const remote = await git.remote(cwd, ['ls-remote', '--refs', 'origin', targetRef, ref])
    const refs = new Map(remote.split('\n').map(line => {
      const [sha, name] = line.split('\t')
      return [name, sha]
    }))
    if (refs.get(targetRef) !== base) throw new Error(`Target branch ${target} changed`)
    const expected = refs.get(ref) ?? ''
    if (open && expected !== open.head.sha) throw new Error(`Release branch ${head} changed`)
    if (!packages.length) {
      if (open) await api.pulls.update({ ...repo, pull_number: open.number, state: 'closed' })
      return { action: 'none' }
    }

    await git.exec(cwd, ['add', '-A'])
    const tree = await git.exec(cwd, ['write-tree'])
    if (tree === await git.exec(cwd, ['rev-parse', 'HEAD^{tree}'])) return { action: 'none' }
    const subject = pullTitle(target, packages)
    const trailer = releaseTrailer(head, packages)
    const message = `${subject}\n\n${trailer}`
    const reuse = await reusableCommit(pulls, open, expected, base, tree, message)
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
