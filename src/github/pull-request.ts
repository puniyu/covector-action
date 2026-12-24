import { context } from '@actions/github'
import { git } from '../git'
import type { ActionInput, PullResult, ReleasePackage, ReleasePullRequest } from '../type'
import { lookup, type GitHubClient } from './client'
import { signedCommit } from './commit'
import { markerSha, parseManifest, pullBody, pullTitle, releaseBranch, releaseTrailer } from './template'

type ListedPull = Awaited<ReturnType<GitHubClient['rest']['pulls']['list']>>['data'][number]

const pending = 'release: pending'
const failed = 'release: failed'
const published = 'release: published'

export class PullRequest {
  private readonly repo = context.repo
  private readonly head: string
  private readonly target: string
  private readonly token: string

  constructor(private readonly client: GitHubClient, input: ActionInput) {
    this.target = input.target
    this.token = input.token
    this.head = releaseBranch(input.target, input.changesDir)
  }

  private async pulls(): Promise<ListedPull[]> {
    const pulls = await this.client.paginate(this.client.rest.pulls.list, {
      ...this.repo, state: 'all', base: this.target, head: `${this.repo.owner}:${this.head}`,
      sort: 'created', direction: 'desc', per_page: 100,
    })
    return pulls.filter(pr => pr.base.ref === this.target && pr.head.ref === this.head &&
      pr.head.repo?.id === pr.base.repo.id)
  }

  private async owned(pr: ListedPull, sha = pr.head.sha, message?: string): Promise<ReleasePullRequest> {
    const packages = parseManifest(pr.body ?? '', sha)
    message ??= (await this.client.rest.git.getCommit({ ...this.repo, commit_sha: sha })).data.message
    if (!message.trimEnd().endsWith(`\n\n${releaseTrailer(this.head, packages)}`)) {
      throw new Error(`Unrecognized release commit for PR #${pr.number}`)
    }
    return {
      number: pr.number, html_url: pr.html_url, title: pr.title, head: this.head,
      sha: pr.merged_at ? pr.merge_commit_sha! : sha, packages,
    }
  }

  async pending(): Promise<ReleasePullRequest[]> {
    const merged = (await this.pulls()).filter(pr => pr.merged_at &&
      !pr.labels.some(label => label.name === published) &&
      (pr.body?.startsWith('<!-- covector-release ') || pr.labels.some(label => [pending, failed].includes(label.name))))
    merged.sort((a, b) => a.merged_at!.localeCompare(b.merged_at!) || a.number - b.number)
    const result: ReleasePullRequest[] = []
    for (const pr of merged) {
      const pull = await this.owned(pr)
      if (!pull.sha) throw new Error(`Missing merge commit for PR #${pr.number}`)
      const { data } = await this.client.rest.repos.compareCommits({ ...this.repo, base: pull.sha, head: this.target })
      if (data.merge_base_commit.sha !== pull.sha) throw new Error(`PR #${pr.number} is outside ${this.target}`)
      result.push(pull)
    }
    return result
  }

  private async addLabel(issue_number: number, name: string): Promise<void> {
    const issues = this.client.rest.issues
    const request = { ...this.repo, issue_number, labels: [name] }
    try {
      const { data } = await issues.addLabels(request)
      if (data.some(label => label.name === name)) return
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && (error.status === 404 || error.status === 422))) throw error
    }
    try {
      await issues.createLabel({ ...this.repo, name })
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 422)) throw error
    }
    const { data } = await issues.addLabels(request)
    if (!data.some(label => label.name === name)) throw new Error(`Could not attach label ${name}`)
  }

  async mark(pr: ReleasePullRequest, state: 'published' | 'failed'): Promise<void> {
    const issue = { ...this.repo, issue_number: pr.number }
    const name = state === 'published' ? published : failed
    await this.addLabel(pr.number, name)
    for (const stale of state === 'published' ? [pending, failed] : [pending]) {
      await lookup(this.client.rest.issues.removeLabel({ ...issue, name: stale }))
    }
  }

  private async reusableCommit(
    pulls: ListedPull[], open: ListedPull | undefined, expected: string,
    base: string, tree: string, message: string,
  ) {
    if (!expected) return false
    const { data } = await this.client.rest.git.getCommit({ ...this.repo, commit_sha: expected })
    const matches = data.tree.sha === tree && data.parents.length === 1 &&
      data.parents[0]?.sha === base && data.message.replace(/\n$/, '') === message
    if (!matches) {
      const previous = open ?? pulls[0]
      if (!previous || previous.head.sha !== expected) throw new Error(`Unowned branch ${this.head}`)
      await this.owned(previous, expected, data.message)
      return false
    }
    // A previous push may have succeeded before the PR body was updated.
    if (open) {
      const marker = markerSha(open.body ?? '')
      await this.owned(open, marker, marker === expected ? data.message : undefined)
    }
    return Boolean(data.verification?.verified)
  }

  async upsert(cwd: string, packages: ReleasePackage[]): Promise<PullResult> {
    const pulls = await this.pulls()
    const open = pulls.find(pr => pr.state === 'open')
    const api = this.client.rest

    if (!packages.length && !open) return { action: 'none' }
    if (!packages.length && open) await this.owned(open)
    const base = await git(cwd, ['rev-parse', 'HEAD'])
    const ref = `refs/heads/${this.head}`
    const targetRef = `refs/heads/${this.target}`
    const remote = await git(cwd, ['ls-remote', '--refs', 'origin', targetRef, ref], this.token)
    const refs = new Map(remote.split('\n').map(line => {
      const [sha, name] = line.split('\t')
      return [name, sha]
    }))
    if (refs.get(targetRef) !== base) throw new Error(`Target branch ${this.target} changed`)
    const expected = refs.get(ref) ?? ''
    if (open && expected !== open.head.sha) throw new Error(`Release branch ${this.head} changed`)
    if (!packages.length) {
      if (open) await api.pulls.update({ ...this.repo, pull_number: open.number, state: 'closed' })
      return { action: 'none' }
    }

    await git(cwd, ['add', '-A'])
    const tree = await git(cwd, ['write-tree'])
    if (tree === await git(cwd, ['rev-parse', 'HEAD^{tree}'])) return { action: 'none' }
    const subject = pullTitle(this.target, packages)
    const trailer = releaseTrailer(this.head, packages)
    const message = `${subject}\n\n${trailer}`
    const reuse = await this.reusableCommit(pulls, open, expected, base, tree, message)
    let sha = expected
    if (pullBody(packages, base).length > 65536) throw new Error('Release PR body exceeds GitHub’s length limit')
    if (!reuse) {
      sha = await signedCommit(this.client, this.token, cwd, { base, tree, headline: subject, trailer })
      const latest = await git(cwd, ['ls-remote', '--refs', 'origin', targetRef], this.token)
      if (latest.split('\t')[0] !== base) throw new Error(`Target branch ${this.target} changed during signing`)
    }
    if (sha !== expected) {
      await git(cwd, ['push', `--force-with-lease=${ref}:${expected}`, 'origin', `${sha}:${ref}`], this.token)
    }
    const fields = { ...this.repo, title: subject, body: pullBody(packages, sha) }
    const changed = open && (open.title !== subject || open.body !== fields.body)
    const pr = !open ? (await api.pulls.create({ ...fields, head: this.head, base: this.target })).data
      : changed ? (await api.pulls.update({ ...fields, pull_number: open.number })).data : open
    if (!pr.labels.some(label => label.name === pending)) {
      await this.addLabel(pr.number, pending)
    }
    return {
      action: !open ? 'created' : changed || sha !== expected ? 'updated' : 'none',
      pr: { number: pr.number, html_url: pr.html_url, title: subject, head: this.head, sha, packages },
    }
  }
}
