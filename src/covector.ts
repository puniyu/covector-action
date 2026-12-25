import { lstat, mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, changesConsideringParents, validateApply } from '@covector/apply'
import { assemble, mergeChangesToConfig, mergeIntoConfig } from '@covector/assemble'
import {
  changeFiles, configFile, configFileSchema, loadChangeFiles, loadFile, readAllPkgFiles, readPreFile, type ConfigFile,
} from '@covector/files'
import { covector, logger } from 'covector'
import { run } from 'effection'
import type { GitHubClient } from './client'
import { createContributorContext } from './contributor'
import { formatReleaseBody } from './release'
import type { ActionInput, ReleasePackage } from './type'

const log = logger.operations

async function folder(cwd: string, path: string, literal = false) {
  const dir = relative(cwd, resolve(cwd, path))
  const outside = dir === '..' || dir.startsWith(`..${sep}`)
  if (isAbsolute(path) || isAbsolute(dir) || outside || (!literal && [...dir].some(char => '*?{}[](!'.includes(char)))) {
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

  async function preview(cwd: string): Promise<Array<{ name: string; previousVersion: string; version: string }>> {
    function previewPath(path: string) {
      const parts = path.split(sep === '\\' ? /[\\/]/ : '/')
      if (isAbsolute(path) || path.includes(':') || parts.some(part =>
        part.includes('\\') || part === '..' || /^\.git$/i.test(part) ||
        (sep === '\\' && part !== '.' && /[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))
      )) throw new Error(`Invalid preview path ${path}`)
      return parts.join('/')
    }

    const dir = await folder(cwd, previewPath(changesDir || '.changes'))
    const file = await folder(cwd, join(dir, 'config.json'), true)
    const { content } = await run(() => loadFile(file, cwd))
    const parsed = configFileSchema('').parse(JSON.parse(content))
    const changeFolder = (await folder(cwd, previewPath(parsed.changeFolder ?? dir))).split(sep).join('/')
    await folder(cwd, join(changeFolder, 'pre.json'), true)
    const paths = await run(() => changeFiles({ cwd, changeFolder }))
    if (!paths.length) return []
    for (const path of paths) await folder(cwd, previewPath(path), true)

    const config: ConfigFile = { changeFolder, additionalBumpTypes: parsed.additionalBumpTypes, packages: {} }
    for (const [name, pkg] of Object.entries(parsed.packages)) {
      const { manager, dependencies } = pkg
      let { path, packageFileName } = pkg
      if (path) path = await folder(cwd, previewPath(path), true)
      if (path && (await lstat(join(cwd, path))).isFile()) {
        packageFileName = basename(path)
        path = dirname(path)
      }
      if (packageFileName) packageFileName = previewPath(packageFileName)
      const manifest = (path && packageFileName) || (manager?.includes('rust') ? 'Cargo.toml'
        : manager?.match(/dart|flutter/) ? 'pubspec.yaml' : 'package.json')
      await folder(cwd, join(path || '', manifest), true)
      const errorOnVersionRange = pkg.errorOnVersionRange ?? parsed.pkgManagers?.[manager ?? '']?.errorOnVersionRange
      config.packages[name] = { manager, dependencies, path, packageFileName, errorOnVersionRange }
    }

    return run(function* () {
      const pre = yield* readPreFile({ cwd, changeFolder })
      const files = yield* loadChangeFiles({ cwd, paths })
      const assembledPlan = yield* assemble({
        logger: log, files, config, preMode: { on: !!pre, prevFiles: pre?.changes ?? [] },
      })
      if (pre && !assembledPlan.changes.length) return []
      const allPackages = yield* readAllPkgFiles({ cwd, config })
      const prereleaseIdentifier = pre?.tag
      const assembledChanges = changesConsideringParents({ assembledPlan, config, allPackages, prereleaseIdentifier })
      const { commands } = yield* mergeChangesToConfig({ logger: log, config, assembledChanges, command: 'status' })
      const options = { logger: log, commands, prereleaseIdentifier }
      yield* validateApply({ ...options, allPackages: yield* readAllPkgFiles({ cwd, config }) })
      const applied = yield* apply({ ...options, allPackages, cwd, bump: false, logs: false })
      return applied.map(({ name, currentVersion, version }) => ({ name, previousVersion: currentVersion, version }))
    })
  }

  async function plan(cwd: string): Promise<ReleasePackage[]> {
    const config = await loadConfig(cwd)
    const { commandsRan } = await execute(cwd, config, 'version', [])
    const names = Object.keys(commandsRan).filter(name => commandsRan[name].applied)
    const resolved = await resolvePackages(cwd, config, names)
    return resolved.map(pkg => {
      const { applied, command } = commandsRan[pkg.name]
      if (!applied || applied.version !== pkg.version) throw new Error(`Version mismatch for ${pkg.name}`)
      return { ...pkg, previousVersion: applied.currentVersion, body: typeof command === 'string' ? formatReleaseBody(command.trim()) : '' }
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

  return { preview, plan, publish }
}
