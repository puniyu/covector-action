import { context } from '@actions/github'
import type { ReleasePackage, ReleaseResult } from '../type'
import { lookup, type GitHubClient } from './client'

export class GitHubRelease {
  private readonly repo = context.repo

  constructor(private readonly client: GitHubClient) {}

  private async exists(sha: string, tag: string): Promise<boolean> {
    const api = this.client.rest
    const ref = await lookup(api.git.getRef({ ...this.repo, ref: `tags/${tag}` }))
    if (ref) {
      let object = ref.object
      while (object.type === 'tag') {
        object = (await api.git.getTag({ ...this.repo, tag_sha: object.sha })).data.object
      }
      if (object.type !== 'commit' || object.sha !== sha) throw new Error(`Tag ${tag} does not point to ${sha}`)
    }
    const release = await lookup(api.repos.getReleaseByTag({ ...this.repo, tag }))
    if (release && !ref) throw new Error(`Release ${tag} has no matching tag`)
    return !!release
  }

  async missing(sha: string, packages: ReleasePackage[]): Promise<ReleasePackage[]> {
    const result: ReleasePackage[] = []
    for (const pkg of packages) if (!pkg.tag || !await this.exists(sha, pkg.tag)) result.push(pkg)
    return result
  }

  async create(sha: string, pkg: ReleasePackage): Promise<ReleaseResult | undefined> {
    if (!pkg.tag || await this.exists(sha, pkg.tag)) return undefined
    try {
      const { data } = await this.client.rest.repos.createRelease({
        ...this.repo, tag_name: pkg.tag, target_commitish: sha, name: pkg.tag, body: pkg.body,
      })
      const { id, html_url, upload_url, tag_name } = data
      return { ...pkg, id, sha, html_url, upload_url, tag_name }
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 422 && await this.exists(sha, pkg.tag)) return undefined
      throw error
    }
  }
}
