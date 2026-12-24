import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export async function fixture(t, configure) {
  const root = mkdtempSync(join(tmpdir(), 'covector-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bare = join(root, 'org/demo.git')
  const work = join(root, 'work')
  const env = {
    HOME: root, TMPDIR: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }
  mkdirSync(work)
  const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }).trim()
  const remote = (...args) => git('--git-dir=' + bare, ...args)
  function write(file, content) {
    const path = join(work, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  git('init', '-qb', 'main')
  git('init', '--bare', '-qb', 'main', bare)
  git('remote', 'add', 'origin', bare)
  const packages = {}
  for (const name of ['alpha', 'beta']) {
    write(`${name}/package.json`, JSON.stringify({ name, version: '1.0.0' }))
    packages[name] = {
      path: name, manager: 'javascript', packageFileName: 'package.json',
      releaseTag: name + '-v${ pkgFile.version }',
      publish: `sh ../publish ${name}`, getPublishedVersion: `sh ../check ${name}`,
    }
    writeFileSync(join(root, name), '1.0.0\n')
  }
  configure?.(packages)
  write('check', 'cat "$HOME/$1"\n')
  write('publish', 'echo "$1" >> "$HOME/hooks"\necho 1.0.1 > "$HOME/$1"\n')
  write(`notes/config.json`, JSON.stringify({ pkgManagers: { javascript: { version: true } }, packages }))
  write(`notes/change.md`, '---\n"alpha": patch\n"beta": patch\n---\n\nOffline fix.\n')
  function push(message) {
    git('add', '-A')
    git('commit', '--allow-empty', '-qm', message)
    git('push', '-q', 'origin', 'main')
  }
  push('fix: initial change (#12)')

  const { state, apiUrl, failures } = await mockGitHub(t, { remote, bare, root, work, env })

  async function run(expectedError) {
    const output = join(root, 'output')
    writeFileSync(output, '')
    const result = await exec(process.execPath, [join(process.cwd(), 'dist/index.js')], {
      cwd: work, timeout: 30_000,
      env: {
        ...env, GITHUB_API_URL: apiUrl, GITHUB_SERVER_URL: pathToFileURL(root).href,
        GITHUB_REPOSITORY: 'org/demo', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_OUTPUT: output,
        INPUT_TOKEN: 'fixture', 'INPUT_CHANGES-DIR': 'notes', 'INPUT_TARGET-BRANCH': 'main',
      },
    }).catch(error => error)
    if (failures.length) throw failures[0]
    const log = result.stdout + result.stderr
    assert.equal(result.code ?? 0, expectedError ? 1 : 0, log)
    if (expectedError) assert.match(log, expectedError)
    assert.equal(remote('branch', '--list', 'covector-sign-*'), '')
    const entries = readFileSync(output, 'utf8').matchAll(/^([^\n]+?)<<(\S+)\n([\s\S]*?)\n\2$/gm)
    return Object.fromEntries([...entries].map(m => [m[1], m[3]]))
  }

  function merge() {
    const pr = state.pulls[0]
    git('fetch', '-q', 'origin')
    git('merge', '--no-ff', '-qm', 'merge', pr.head.sha)
    const sha = git('rev-parse', 'HEAD')
    Object.assign(pr, { merged_at: new Date().toISOString(), merge_commit_sha: sha, state: 'closed' })
    push('later push')
    return sha
  }
  return { remote, root, state, run, write, push, merge }
}

async function mockGitHub(t, { remote, bare, root, work, env }) {
  const state = { pulls: [], releases: [], writes: [], verified: true }
  function sign({ branch, expectedHeadOid: base, message, fileChanges }) {
    assert.equal(branch.repositoryNameWithOwner, 'org/demo')
    assert.match(branch.branchName, /^covector-sign-/)
    const ref = `refs/heads/${branch.branchName}`
    assert.equal(remote('rev-parse', ref), base)
    assert.equal(remote('rev-parse', 'main'), base)
    const index = (args, input) => execFileSync('git', ['--git-dir=' + bare, ...args], {
      cwd: work, input, encoding: 'utf8', env: { ...env, GIT_WORK_TREE: work, GIT_INDEX_FILE: join(root, 'index') },
    }).trim()
    index(['read-tree', base])
    for (const { path, contents } of fileChanges.additions) {
      const oid = index(['hash-object', '-w', '--stdin'], Buffer.from(contents, 'base64'))
      index(['update-index', '--add', '--cacheinfo', '100644', oid, path])
    }
    for (const { path } of fileChanges.deletions) index(['update-index', '--force-remove', '--', path])
    const tree = index(['write-tree'])
    const oid = index(['commit-tree', tree, '-p', base, '-m', message.headline, '-m', message.body])
    remote('update-ref', ref, oid, base)
    const signature = state.verified ? { isValid: true, wasSignedByGitHub: true, state: 'VALID' } : null
    return { oid, tree: { oid: tree }, signature }
  }

  function respond(method, path, body) {
    const pr = state.pulls[0]
    if (path === '/graphql' && body.query.includes('ContributorLogins')) {
      return { data: { repository: {} } }
    }
    if (method !== 'GET') state.writes.push(`${method} ${path}`)
    if (path === '/graphql') {
      assert.match(body.query, /createCommitOnBranch/)
      return { data: { createCommitOnBranch: { commit: sign(body.variables.input) } } }
    }
    if (path === '/pulls' && method === 'GET') {
      if (pr?.state === 'open') pr.head.sha = remote('rev-parse', pr.head.ref)
      return state.pulls
    }
    if (path === '/pulls' && method === 'POST') {
      const pull = {
        ...body, number: 1, html_url: 'https://example.invalid/pr/1', state: 'open', labels: [],
        head: { ref: body.head, sha: remote('rev-parse', body.head), repo: { id: 1 } },
        base: { ref: body.base, repo: { id: 1 } },
      }
      state.pulls.push(pull)
      return pull
    }
    if (path === '/pulls/1' && method === 'PATCH') return Object.assign(pr, body)
    if (path.startsWith('/issues/1/labels')) {
      if (method === 'POST') pr.labels.push(...body.labels.map(name => ({ name })))
      else pr.labels = pr.labels.filter(label => !path.endsWith('/' + label.name))
      return pr.labels
    }
    if (path.startsWith('/git/commits/')) {
      const sha = path.split('/').pop()
      const show = fmt => remote('show', '-s', '--format=' + fmt, sha)
      return { sha, message: show('%B'), tree: { sha: show('%T') }, parents: [{ sha: show('%P') }], verification: { verified: true } }
    }
    if (path.startsWith('/compare/')) return { merge_base_commit: { sha: remote('merge-base', ...path.slice(9).split('...')) } }
    if (path.startsWith('/git/ref/tags/')) {
      const tag = path.slice(14)
      if (!remote('tag', '-l', tag)) return undefined
      return { object: { type: 'commit', sha: remote('rev-parse', tag) } }
    }
    if (path.startsWith('/releases/tags/')) return state.releases.find(r => path.endsWith('/' + r.tag_name))
    if (path === '/releases' && method === 'POST') {
      if (state.failSecond && state.releases.length === 1) {
        state.failSecond = false
        return { message: 'Second release denied', status: 403 }
      }
      remote('tag', body.tag_name, body.target_commitish)
      const release = { ...body, id: state.releases.length + 1, html_url: 'https://example.invalid/release', upload_url: 'https://example.invalid/upload' }
      state.releases.push(release)
      return release
    }
    throw new Error(`Unexpected API request ${method} ${path}`)
  }

  const failures = []
  const server = createServer(async (req, res) => {
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const path = decodeURIComponent(req.url.split('?')[0]).replace(/^\/repos\/org\/demo/, '')
      const data = respond(req.method, path, JSON.parse(raw || '{}'))
      res.writeHead(data?.status ?? (data ? 200 : 404), { 'content-type': 'application/json', ...data?.headers })
      res.end(JSON.stringify(data ?? { message: 'Not Found' }))
    } catch (error) {
      failures.push(error)
      res.writeHead(500).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const apiUrl = `http://127.0.0.1:${server.address().port}`
  return { state, apiUrl, failures }
}
