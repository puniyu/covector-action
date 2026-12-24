import { warning } from '@actions/core'
import { context } from '@actions/github'
import { until } from 'effection'
import { RateLimitError, type GitHubClient } from './client'

const contributorBatchSize = 50

type AssociatedPullRequest = {
  mergedAt: string | null
  author: { login: string } | null
}

type ContributorCommit = {
  associatedPullRequests?: { nodes: (AssociatedPullRequest | null)[] | null } | null
  author?: { user: { login: string } | null; email: string | null } | null
}

type ContributorData = {
  repository: Record<string, ContributorCommit | null> | null
}

function contributorLogin(commit: ContributorCommit | null | undefined) {
  let earliest: AssociatedPullRequest | undefined
  for (const pr of commit?.associatedPullRequests?.nodes ?? []) {
    if (pr?.mergedAt && (!earliest?.mergedAt || pr.mergedAt < earliest.mergedAt)) earliest = pr
  }
  const author = commit?.author
  const login = earliest?.author?.login ?? author?.user?.login
  if (login) return login
  return author?.email?.match(/^(?:\d+\+)?([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?(?:\[bot\])?)@users\.noreply\.github\.com$/i)?.[1]
}

async function contributorBatch(client: GitHubClient, refs: string[]) {
  const variables = Object.fromEntries(refs.map((ref, i) => [`c${i}`, ref]))
  const aliases = Object.keys(variables)
  const declarations = aliases.map(key => `$${key}: GitObjectID!`).join(', ')
  const fields = aliases.map(key => `${key}: object(oid: $${key}) { ...ContributorCommit }`)
  try {
    const data = await client.graphql<ContributorData>(`
      query ContributorLogins($owner: String!, $repo: String!, ${declarations}) {
        repository(owner: $owner, name: $repo) { ${fields.join('\n')} }
      }
      fragment ContributorCommit on Commit {
        associatedPullRequests(first: 50) {
          nodes { mergedAt author { login } }
        }
        author { user { login } email }
      }`, { ...context.repo, ...variables })
    return data.repository
  } catch (error) {
    if (error instanceof RateLimitError) throw error
    // Octokit throws even when only one alias failed. Keep the other authors.
    const partial = error instanceof Error && 'data' in error ? error.data as ContributorData | null : null
    warning(`Contributor lookup was incomplete for a batch of ${refs.length} commits.`)
    return partial?.repository
  }
}

export function createContributorContext(client: GitHubClient) {
  return function* ({ commits }: { commits: string[] }) {
    const authors: Record<string, { author: string }> = {}
    const refs = [...new Set(commits)]
    for (let start = 0; start < refs.length; start += contributorBatchSize) {
      const batch = refs.slice(start, start + contributorBatchSize)
      let repository: ContributorData['repository'] | undefined
      try {
        repository = yield* until(contributorBatch(client, batch))
      } catch (error) {
        if (!(error instanceof RateLimitError)) throw error
        warning(`${error.message} Skipping remaining contributor lookups.`)
        break
      }
      batch.forEach((ref, i) => {
        const login = contributorLogin(repository?.[`c${i}`])
        if (login) authors[`sha_${ref}`] = { author: login }
      })
    }
    return function* () { return { context: authors, changeContext: {} } }
  }
}
