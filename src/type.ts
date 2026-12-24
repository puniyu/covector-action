export interface ReleasePackage {
  name: string
  path: string
  version: string
  previousVersion: string
  tag: string | false
  body: string
}

export interface ReleaseResult extends ReleasePackage {
  id: number
  sha: string
  html_url: string
  upload_url: string
  tag_name: string
}

export interface ActionInput {
  token: string
  target: string
  changesDir: string
}

export interface ReleasePullRequest {
  number: number
  html_url: string
  title: string
  head: string
  sha: string
  packages: ReleasePackage[]
}

export interface PullResult {
  action: 'created' | 'updated' | 'none'
  pr?: ReleasePullRequest
}

export interface RunResult {
  pull: PullResult
  releases: ReleaseResult[]
  mergedPaths: Set<string>
  plannedPaths: Set<string>
  summary: string[]
}
