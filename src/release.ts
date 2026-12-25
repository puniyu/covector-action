import { context } from '@actions/github'
import type { ReleasePackage, ReleasePullRequest, ReleaseResult } from './type'
import { lookup, type GitHubClient } from './client'

export function formatReleaseBody(body: string): string {
  return body.replace(/^(## \[[^\]\r\n]+\][^\r\n]*)(\r?\n)(?=### )/, '$1$2$2')
}

export function createRelease(client: GitHubClient) {
  const repo = context.repo

  async function exists(sha: string, tag: string): Promise<boolean> {
    const api = client.rest
    const ref = await lookup(api.git.getRef({ ...repo, ref: `tags/${tag}` }))
    if (ref) {
      let object = ref.object
      while (object.type === 'tag') {
        object = (await api.git.getTag({ ...repo, tag_sha: object.sha })).data.object
      }
      if (object.type !== 'commit' || object.sha !== sha) throw new Error(`Tag ${tag} does not point to ${sha}`)
    }
    const release = await lookup(api.repos.getReleaseByTag({ ...repo, tag }))
    if (release && !ref) throw new Error(`Release ${tag} has no matching tag`)
    return !!release
  }

  async function missing({ sha, packages }: ReleasePullRequest): Promise<ReleasePackage[]> {
    const result: ReleasePackage[] = []
    for (const pkg of packages) if (!pkg.tag || !await exists(sha, pkg.tag)) result.push(pkg)
    return result
  }

  async function* create({ sha }: ReleasePullRequest, packages: ReleasePackage[]): AsyncGenerator<ReleaseResult> {
    for (const pkg of packages) {
      if (!pkg.tag || await exists(sha, pkg.tag)) continue
      try {
        const name = pkg.tag === `v${pkg.version}` ? pkg.tag : `${pkg.name} v${pkg.version}`
        const body = formatReleaseBody(pkg.body)
        const { data } = await client.rest.repos.createRelease({
          ...repo, tag_name: pkg.tag, target_commitish: sha, name, body,
        })
        const { id, html_url, upload_url, tag_name } = data
        yield { ...pkg, body, id, sha, html_url, upload_url, tag_name }
      } catch (error) {
        if (error instanceof Error && 'status' in error && error.status === 422 && await exists(sha, pkg.tag)) continue
        throw error
      }
    }
  }

  return { missing, create }
}
