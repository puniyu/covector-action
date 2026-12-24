import { lstat, mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { assemble, mergeIntoConfig } from '@covector/assemble'
import { configFile, type ConfigFile } from '@covector/files'
import { covector, logger } from 'covector'
import { run } from 'effection'
import type { GitHubClient } from './client'
import { createContributorContext } from './contributor'
import type { ActionInput, ReleasePackage } from './type'

const log = logger.operations

async function folder(cwd: string, path: string) {
  const dir = relative(cwd, resolve(cwd, path))
  const outside = dir === '..' || dir.startsWith(`..${sep}`)
  if (isAbsolute(path) || outside || [...dir].some(char => '*?{}[](!'.includes(char))) {
    throw new Error(`Invalid changes directory ${path}`)
  }
  let current = cwd
  for (const part of dir.split(sep)) {
    current = join(current, part)
    const stat = await lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat?.isSymbolicLink()) throw new Error(`Invalid changes directory ${path}`)
  }
  return dir || '.'
}

async function resolvePackages(cwd: string, config: ConfigFile, names: string[]) {
  if (!names.length) return []
  const packages = { ...config.packages }
  for (const name of names) {
    if (!Object.hasOwn(packages, name)) throw new Error(`Unknown package ${name}`)
    const pkg = packages[name]
    const manager = config.pkgManagers?.[pkg.manager ?? '']
    // Resolve metadata without enabling Covector's implicit tag template.
    packages[name] = {
      ...pkg,
      publish: (pkg.publish ?? manager?.publish) || 'true',
      releaseTag: pkg.releaseTag ?? manager?.releaseTag ?? false,
    }
  }
  const { commands } = await run(function* () {
    const assembledPlan = yield* assemble({ logger: log, cwd, config, files: [] })
    return yield* mergeIntoConfig({
      logger: log, config: { ...config, packages }, cwd, assembledPlan,
      command: 'publish', filterPackages: names,
    })
  })
  const tags = new Set<string>()
  return names.map(name => {
    const pkg = commands.find(command => command.pkg === name)
    if (!pkg?.pkgFile?.version || (!pkg.releaseTag && pkg.releaseTag !== false)) throw new Error(`Missing version or release tag for ${name}`)
    if (pkg.releaseTag && tags.has(pkg.releaseTag)) throw new Error(`Duplicate release tag ${pkg.releaseTag}`)
    if (pkg.releaseTag) tags.add(pkg.releaseTag)
    return { name, path: pkg.path ?? '', version: pkg.pkgFile.version, tag: pkg.releaseTag }
  })
}

export function createCovector({ changesDir }: ActionInput, client: GitHubClient) {
  const createContext = createContributorContext(client)

  async function loadConfig(cwd: string) {
    const changeFolder = await folder(cwd, changesDir || '.changes')
    const config = await run(() => configFile({ cwd, changeFolder }))
    config.changeFolder = await folder(cwd, config.changeFolder ?? changeFolder)
    return config
  }

  async function execute<C extends 'version' | 'publish'>(
    cwd: string,
    config: Awaited<ReturnType<typeof loadConfig>>,
    command: C,
    filterPackages: string[],
  ) {
    const dir = join(cwd, '.changes')
    const file = join(dir, 'config.json')
    let created = false
    let temporary = false
    async function modifyConfig() {
      if (temporary) await rm(file)
      if (created) await rmdir(dir)
      temporary = created = false
      return config
    }
    try {
      if (config.file.path !== '.changes/config.json') {
        await folder(cwd, '.changes')
        created = !!await mkdir(dir, { recursive: true })
        try {
          await writeFile(file, config.file.content, { flag: 'wx' })
          temporary = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
      return await run(() => covector({
        logger: log, cwd, command, filterPackages, modifyConfig,
        createContext: command === 'version' ? createContext : undefined,
      }))
    } finally {
      await modifyConfig()
    }
  }

  async function plan(cwd: string): Promise<ReleasePackage[]> {
    const config = await loadConfig(cwd)
    const { commandsRan } = await execute(cwd, config, 'version', [])
    const names = Object.keys(commandsRan).filter(name => commandsRan[name].applied)
    const resolved = await resolvePackages(cwd, config, names)
    return resolved.map(pkg => {
      const { applied, command } = commandsRan[pkg.name]
      if (!applied || applied.version !== pkg.version) throw new Error(`Version mismatch for ${pkg.name}`)
      return { ...pkg, previousVersion: applied.currentVersion, body: typeof command === 'string' ? command.trim() : '' }
    })
  }

  async function publish(cwd: string, packages: ReleasePackage[]): Promise<string[]> {
    if (!packages.length) return []
    const config = await loadConfig(cwd)
    const names = packages.map(pkg => pkg.name)
    if (new Set(names).size !== names.length) throw new Error('Duplicate package selection')
    const resolved = await resolvePackages(cwd, config, names)
    for (const [index, pkg] of resolved.entries()) {
      const expected = packages[index]
      if (pkg.path !== expected.path || pkg.version !== expected.version || pkg.tag !== expected.tag) {
        throw new Error(`Release metadata mismatch for ${pkg.name}`)
      }
    }
    const { commandsRan } = await execute(cwd, config, 'publish', names)
    return names.filter(name => commandsRan[name]?.published)
  }

  return { plan, publish }
}
