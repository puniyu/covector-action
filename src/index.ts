import { execFileSync } from 'node:child_process'
import { posix, win32 } from 'node:path'
import * as core from '@actions/core'
import { context } from '@actions/github'
import { report } from './output'
import { release } from './release'
import type { ActionInput, RunResult } from './type'

function changesDirectory(): string {
  const input = core.getInput('changes-dir', { required: true }).replaceAll('\\', '/')
  if (win32.parse(input).root || /[\x00-\x1f:*?\[\]{}()!|]/.test(input) ||
      input.split('/').some(part => /^(\.\.|\.git)[ .]*$/i.test(part))) {
    throw new Error('changes-dir must be a literal repository-relative directory outside .git without traversal')
  }
  return posix.normalize(input).replace(/\/$/, '')
}

function input(): ActionInput {
  const token = core.getInput('token', { required: true })
  core.setSecret(token)
  delete process.env.INPUT_TOKEN
  const target = core.getInput('target-branch', { required: true })
  return { token, target, changesDir: changesDirectory() }
}

async function run() {
  const result: RunResult = {
    pull: { action: 'none' }, releases: [], summary: [],
    mergedPaths: new Set(), plannedPaths: new Set(),
  }
  try {
    const options = input()
    const { target } = options
    if (context.eventName !== 'push' || context.payload.deleted || context.ref !== `refs/heads/${target}`) {
      result.summary.push('Skipped because this event is not a push to the target branch.')
      return
    }
    if (target.startsWith('-') || target === 'HEAD') throw new Error('Invalid target-branch')
    execFileSync('git', ['check-ref-format', `refs/heads/${target}`])
    await release(options, result)
  } catch (error) {
    result.summary.push('Covector Action failed. See the job log for details.')
    throw error
  } finally {
    await report(result)
  }
}

run().catch((error: unknown) => core.setFailed(error instanceof Error ? error.message : String(error)))
