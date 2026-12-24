import { randomUUID } from 'node:crypto'
import { warning } from '@actions/core'
import { context } from '@actions/github'
import type { Git } from './git'
import type { GitHubClient } from './client'

const signRelease = `
  mutation SignRelease($input: CreateCommitOnBranchInput!) {
    createCommitOnBranch(input: $input) {
      commit { oid tree { oid } signature { isValid wasSignedByGitHub state } }
    }
  }`

type Commit = {
  oid: string
  tree: { oid: string }
  signature: { isValid: boolean; wasSignedByGitHub: boolean; state: string } | null
}

interface CommitPlan {
  base: string
  tree: string
  headline: string
  trailer: string
}

export async function createSignedCommit(client: GitHubClient, git: Git, cwd: string, plan: CommitPlan) {
  const { base, tree, headline, trailer } = plan
  const { owner, repo } = context.repo
  const branchName = `covector-sign-${randomUUID()}`
  const ref = `refs/heads/${branchName}`
  const input = {
    branch: { repositoryNameWithOwner: `${owner}/${repo}`, branchName },
    expectedHeadOid: base,
    message: { headline, body: trailer },
  }
  const empty = { ...input, fileChanges: { additions: [], deletions: [] } }
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ query: signRelease, variables: { input: empty } }))
  const changes = await git.fileChanges(cwd, base, tree, envelopeBytes)

  // Build on the latest target without resetting an open PR or losing its push lease.
  await git.remote(cwd, ['push', `--force-with-lease=${ref}:`, 'origin', `${base}:${ref}`])
  let head = base
  try {
    const result = await client.graphql<{ createCommitOnBranch: { commit: Commit } }>(signRelease, {
      input: { ...input, fileChanges: changes },
    })
    const commit = result.createCommitOnBranch.commit
    head = commit.oid
    const signature = commit.signature
    if (!signature?.wasSignedByGitHub) throw new Error('Release commit was not signed by GitHub')
    if (!signature.isValid || signature.state !== 'VALID') {
      throw new Error(`GitHub could not verify the release commit signature (${signature.state})`)
    }
    if (commit.tree.oid !== tree) throw new Error('Signed commit does not match the planned release files')
    await git.remote(cwd, ['fetch', '--no-tags', 'origin', ref])
    if (await git.exec(cwd, ['rev-parse', 'FETCH_HEAD']) !== head) throw new Error('Signing branch changed')
    return head
  } finally {
    await git.remote(cwd, ['push', `--force-with-lease=${ref}:${head}`, 'origin', `:${ref}`])
      .catch(() => warning(`Could not remove temporary signing branch ${branchName}. Check its head before deleting it.`))
  }
}
