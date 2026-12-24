import type { ActionInput } from './type'
import { setTimeout as sleep } from 'node:timers/promises'
import { warning } from '@actions/core'
import { getOctokit } from '@actions/github'

const maxRetries = 2
const maxWaitMs = 5 * 60_000

export class RateLimitError extends Error {}

type ApiResponse = {
  status: number
  headers: Record<string, string | number | undefined>
  data?: {
    message?: string
    errors?: { type?: string; message?: string }[]
    data?: Record<string, unknown> | null
  }
}

function rateLimited({ status, headers, data }: ApiResponse) {
  const limitMessage = /\brate limit (?:exceeded|reached)|secondary rate limit|abuse detection mechanism/i
  if (status === 429) return true
  if (status === 403) {
    return headers['retry-after'] != null || headers['x-ratelimit-remaining'] === '0' ||
      limitMessage.test(data?.message ?? '')
  }
  // GraphQL can return HTTP 200 for a rejection. Never replay a partial mutation.
  if (data?.data && Object.values(data.data).some(value => value != null)) return false
  return status === 200 && Array.isArray(data?.errors) && data.errors.some(error =>
    error.type === 'RATE_LIMITED' || limitMessage.test(error.message ?? ''))
}

function delayMs(headers: ApiResponse['headers'], attempt: number) {
  const retry = headers['retry-after']
  const after = typeof retry === 'string' && !/^\d+$/.test(retry)
    ? Date.parse(retry) - Date.now() : Number(retry) * 1000
  const reset = headers['x-ratelimit-remaining'] === '0'
    ? Number(headers['x-ratelimit-reset']) * 1000 - Date.now() + 1000 : 0
  const wait = Math.max(after || 0, reset || 0)
  return wait > 0 ? wait : 60_000 * 2 ** attempt
}

export function createClient({ token }: ActionInput) {
  const client = getOctokit(token)
  client.hook.wrap('request', async (request, options) => {
    let waited = 0
    for (let attempt = 0; ; attempt++) {
      let limited: ApiResponse
      try {
        const result = await request(options)
        if (!options.query || !rateLimited(result)) return result
        limited = result
      } catch (error) {
        const response = error instanceof Error && 'response' in error ? error.response as ApiResponse : undefined
        if (!response || !rateLimited(response)) throw error
        limited = response
      }
      const delay = delayMs(limited.headers, attempt)
      if (attempt >= maxRetries || waited + delay > maxWaitMs) {
        throw new RateLimitError(`GitHub API rate limit reached. Retry in ${Math.ceil(delay / 1000)} seconds.`)
      }
      warning(`GitHub API rate limit reached. Retrying in ${Math.ceil(delay / 1000)} seconds (${attempt + 1}/${maxRetries}).`)
      await sleep(delay)
      waited += delay
    }
  })
  return client
}

export type GitHubClient = ReturnType<typeof createClient>

export async function lookup<T>(request: Promise<{ data: T }>): Promise<T | undefined> {
  try {
    return (await request).data
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 404) return undefined
    throw error
  }
}
