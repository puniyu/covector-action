import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from './fixture.mjs'

test('new changes update the existing release PR', async t => {
  const { run, state, write, push, remote } = await fixture(t)
  assert.equal((await run()).pr_created, 'true')
  assert.equal(state.pulls[0].head.ref, 'release')
  const first = state.pulls[0].head.sha
  write('notes/change.md', '---\n"alpha": minor\n---\n\nNew feature.\n')
  push('feat: update (#13)')
  assert.equal((await run()).pr_updated, 'true')
  assert.equal(state.pulls.length, 1)
  assert.notEqual(remote('rev-parse', state.pulls[0].head.ref), first)
  assert.match(state.pulls[0].body, /1\.1\.0 \| minor/)
})

test('oversized changes abort before signing or pushing any branch', async t => {
  const { write, push, run, state, remote } = await fixture(t)
  write('alpha/CHANGELOG.md', '# Changelog\n\n## [1.0.0]\n' + 'x'.repeat(6 * 1024 * 1024))
  push('large changelog')
  await run(/8 MiB limit at alpha\/CHANGELOG.md/)
  assert.deepEqual(state.writes, [])
  assert.equal(remote('branch', '--format=%(refname:short)'), 'main')
})

test('unverified signature leaves the release branch untouched', async t => {
  const { state, run, remote } = await fixture(t)
  state.verified = false
  await run(/not signed by GitHub/)
  assert.equal(remote('branch', '--format=%(refname:short)'), 'main')
  assert.equal(state.pulls.length, 0)
})

test('a conflicting tag stops publishing before any package hooks', async t => {
  const { state, root, run, merge, remote } = await fixture(t)
  await run()
  merge()
  remote('tag', 'beta-v1.0.1', 'main')
  await run(/Tag beta-v1.0.1 does not point to/)
  assert.equal(existsSync(join(root, 'hooks')), false)
  assert.equal(state.releases.length, 0)
  assert.deepEqual(state.pulls[0].labels, [{ name: 'release: failed' }])
})

test('partial release retry publishes once and creates only the missing release at the merge SHA', async t => {
  const { run, merge, state, remote, root } = await fixture(t)
  await run()
  const sha = merge()
  state.failSecond = true
  await run(/Second release denied/)
  assert.equal(state.releases.length, 1)
  const first = state.releases[0].tag_name.split('-')[0]
  const second = first === 'alpha' ? 'beta' : 'alpha'
  const result = await run()
  assert.equal(state.releases.length, 2)
  assert.deepEqual(state.pulls[0].labels, [{ name: 'release: published' }])
  for (const release of state.releases) {
    assert.equal(release.name, release.tag_name.replace('-v', ' v'))
    assert.equal(release.target_commitish, sha)
    assert.equal(remote('rev-parse', release.tag_name), sha)
  }
  assert.deepEqual(JSON.parse(result.paths_released), [second])
  assert.equal(result[`${first}--release_created`], 'false')
  assert.equal(result[`${second}--sha`], sha)
  assert.equal(result.release_created, 'false')
  const count = state.writes.length
  assert.equal((await run()).releases_created, 'false')
  assert.equal(state.writes.length, count)
  assert.deepEqual(readFileSync(join(root, 'hooks'), 'utf8').trim().split('\n').sort(), ['alpha', 'beta'])
})

test('publish and GitHub releases are independent per package', async t => {
  const { run, merge, root, remote } = await fixture(t, ({ alpha, beta }) => {
    delete alpha.releaseTag
    delete beta.publish
  })
  await run()
  merge()
  assert.deepEqual(JSON.parse((await run()).paths_released), ['beta'])
  assert.equal(remote('tag'), 'beta-v1.0.1')
  assert.equal(readFileSync(join(root, 'hooks'), 'utf8'), 'alpha\n')
})
