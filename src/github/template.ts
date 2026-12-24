import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { ReleasePackage } from '../type'

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function releaseBranch(target: string, changesDir: string): string {
  const dir = posix.normalize(changesDir).replace(/\/$/, '')
  if (target === 'main' && dir === '.changes') return 'covector-release--main'
  const slug = target.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)
  return `covector-release--${slug}-${hash(JSON.stringify([target, dir])).slice(0, 16)}`
}

export function pullTitle(target: string, packages: ReleasePackage[]): string {
  return `chore(${target}): release${packages.length === 1 ? ` ${packages[0]!.version}` : ''}`
}

function manifest(packages: ReleasePackage[]): string {
  return Buffer.from(JSON.stringify(packages)).toString('base64')
}

export function releaseTrailer(head: string, packages: ReleasePackage[]): string {
  return `Covector-Release: ${hash(`${head}\n${manifest(packages)}`)}`
}

export function pullBody(packages: ReleasePackage[], sha: string): string {
  const rows = packages.map(pkg => {
    const [major, minor] = pkg.previousVersion.split('.')
    const [nextMajor, nextMinor] = pkg.version.split('.')
    const bump = major !== nextMajor ? 'major' : minor !== nextMinor ? 'minor' : 'patch'
    return `| ${pkg.name} | ${pkg.previousVersion} | ${pkg.version} | ${bump} |`
  })
  return [
    `<!-- covector-release ${sha} ${manifest(packages)} -->`,
    '',
    '| Package | Previous | New | Bump |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    packages.map(pkg => `## ${pkg.name}\n\n${pkg.body}`).join('\n\n'),
  ].join('\n').trimEnd()
}

const marker = /^<!-- covector-release ([a-f0-9]{40}) ([A-Za-z0-9+/]+=*) -->/

export function markerSha(text: string) {
  return marker.exec(text)?.[1]
}

export function parseManifest(text: string, sha: string): ReleasePackage[] {
  const match = marker.exec(text)
  if (!match || match[1] !== sha) throw new Error('Missing or stale Covector release marker')
  const packages: unknown = JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8'))
  const keys = ['name', 'path', 'version', 'previousVersion', 'body']
  if (!Array.isArray(packages) || !packages.length || packages.some(pkg =>
    !pkg || typeof pkg !== 'object' || (pkg.tag !== false && typeof pkg.tag !== 'string') ||
    keys.some(key => typeof pkg[key] !== 'string')
  )) throw new Error('Invalid Covector release packages')
  return packages
}
