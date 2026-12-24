import type { ActionInput } from './type'
import { setSecret } from '@actions/core'
import { getExecOutput } from '@actions/exec'
import { context } from '@actions/github'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function gitEnv(token?: string) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' } as Record<string, string>
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
    delete env[key]
  }
  if (token) {
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64')
    setSecret(auth)
    env.GIT_CONFIG_COUNT = '2'
    env.GIT_CONFIG_KEY_1 = 'core.hooksPath'
    env.GIT_CONFIG_VALUE_1 = devNull
    env.GIT_CONFIG_KEY_0 = `http.${context.serverUrl}/.extraheader`
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${auth}`
  }
  return env
}

async function exec(cwd: string, args: string[], env = gitEnv()): Promise<string> {
  const result = await getExecOutput('git', args, { cwd, env, silent: true, ignoreReturnCode: true })
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout.trim()
}

// Local safeguard for the entire JSON request, including base64 and GraphQL metadata.
const signingLimit = 8 * 1024 * 1024

async function fileChanges(cwd: string, base: string, tree: string, envelopeBytes: number) {
  const additions: { path: string; contents: string }[] = []
  const deletions: { path: string }[] = []
  let remaining = signingLimit - envelopeBytes
  const tooLarge = (path: string) => new Error(
    `Signed release request exceeds the Action's 8 MiB limit at ${path}. Reduce the changed files or split the release.`)
  const diff = await exec(cwd, ['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames', base, tree])
  const fields = diff.split('\0')
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, , oid, status] = fields[i].split(' ')
    const path = fields[i + 1]
    if (status === 'D') {
      remaining -= Buffer.byteLength(JSON.stringify({ path })) + (deletions.length ? 1 : 0)
      if (remaining < 0) throw tooLarge(path)
      deletions.push({ path })
      continue
    }
    if (mode !== '100644' && mode !== '100755') throw new Error(`Cannot sign changes to ${path} (${mode})`)
    remaining -= Buffer.byteLength(JSON.stringify({ path, contents: '' })) + (additions.length ? 1 : 0)
    if (remaining < 0) throw tooLarge(path)
    const { stdout } = await execFileAsync('git', ['cat-file', 'blob', oid], {
      cwd, env: gitEnv(), encoding: 'buffer', maxBuffer: Math.max(1, Math.floor(remaining / 4) * 3),
    }).catch(error => {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw tooLarge(path)
      throw error
    })
    const contents = stdout.toString('base64')
    remaining -= contents.length
    if (remaining < 0) throw tooLarge(path)
    additions.push({ path, contents })
  }
  return { additions, deletions }
}

export function createGit({ token }: ActionInput) {
  function remote(cwd: string, args: string[]) {
    return exec(cwd, args, gitEnv(token))
  }

  async function checkout<T>(ref: string, work: (cwd: string) => Promise<T>): Promise<T> {
    const cwd = await mkdtemp(join(tmpdir(), 'covector-'))
    try {
      const { owner, repo } = context.repo
      await exec(cwd, ['init', '--quiet'])
      await exec(cwd, ['remote', 'add', 'origin', `${context.serverUrl}/${owner}/${repo}.git`])
      const sha = /^[a-f0-9]{40}$/i.test(ref)
      if (!sha) await exec(cwd, ['check-ref-format', `refs/heads/${ref}`])
      await remote(cwd, ['fetch', '--tags', 'origin', '+refs/heads/*:refs/remotes/origin/*', ...(sha ? [ref] : [])])
      await exec(cwd, ['checkout', '--detach', sha ? ref : `refs/remotes/origin/${ref}`, '--'])
      return await work(cwd)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }

  return { checkout, exec, remote, fileChanges }
}

export type Git = ReturnType<typeof createGit>
