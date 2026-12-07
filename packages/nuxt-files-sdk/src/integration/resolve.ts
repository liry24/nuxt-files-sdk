import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveModulePath } from 'exsolve'
import { exports as resolveExports } from 'resolve.exports'

import { diagnostics } from '../diagnostics'

export interface PackageManifest {
    name: string
    version: string
    main?: string
    exports?: unknown
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

export interface PackageInfo {
    manifest: PackageManifest
    manifestPath: string
    root: string
}

/** The package name of a bare specifier, including its scope. */
export const packageName = (specifier: string): string =>
    specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/')

/** Find a package's manifest from its importer; a package can expose only subpaths, so never resolve its root. */
export const packageInfo = (specifier: string, from: URL | readonly URL[]): PackageInfo | undefined => {
    const name = packageName(specifier)
    const origins = Array.isArray(from) ? from : [from]
    const visited = new Set<string>()
    for (const origin of origins) {
        for (const directory of createRequire(origin).resolve.paths(name) ?? []) {
            if (visited.has(directory)) continue
            visited.add(directory)
            const path = join(directory, name, 'package.json')
            if (!existsSync(path)) continue
            let manifest: PackageManifest
            try {
                manifest = JSON.parse(readFileSync(path, 'utf8'))
            } catch {
                continue
            }
            if (manifest.name !== name) continue
            const manifestPath = realpathSync(path)
            return { manifest, manifestPath, root: dirname(manifestPath) }
        }
    }
    return undefined
}
export const resolvePackage = (
    specifier: string,
    from: URL | readonly URL[],
    conditions: string[] = ['node', 'import'],
):
    | { status: 'resolved'; entry: string; package: PackageInfo }
    | { status: 'unresolved'; package: PackageInfo }
    | { status: 'missing' } => {
    const info = packageInfo(specifier, from)
    if (!info) return { status: 'missing' }
    const entry = publicEntry(info, specifier, conditions)
    return entry
        ? { status: 'resolved', entry: entry.replaceAll('\\', '/'), package: info }
        : { status: 'unresolved', package: info }
}

export const resolveOwnedSdk = (from = import.meta.url): PackageInfo => {
    const result = resolvePackage('files-sdk', new URL(from))
    if (result.status !== 'resolved') throw diagnostics.NUXT_FILES_SDK_RESOLUTION()
    return result.package
}

const publicEntry = (info: PackageInfo, specifier: string, conditions: string[]): string | undefined => {
    // exsolve caches package.json internally even with cache:false. Resolve fresh exports first
    // so installing/replacing a dependency during development cannot retain a stale result.
    try {
        const suffix = specifier.slice(info.manifest.name.length)
        const effectiveConditions = conditions.includes('default') ? conditions : [...conditions, 'default']
        const targets = info.manifest.exports
            ? (resolveExports(info.manifest as Parameters<typeof resolveExports>[0], `.${suffix}`, {
                  conditions: effectiveConditions,
                  unsafe: true,
              }) ?? [])
            : [suffix ? `.${suffix}` : info.manifest.main || './index.js']
        for (const target of targets) {
            const resolved = resolveModulePath(new URL(target, pathToFileURL(info.manifestPath)).href, {
                conditions: effectiveConditions,
                cache: false,
                try: true,
                extensions: ['.js', '.mjs', '.cjs', '.json', '.node'],
                suffixes: ['', '/index'],
            })
            if (resolved) return resolved
        }
        return undefined
    } catch {
        return undefined
    }
}

export const sdkEntry = (sdk: PackageInfo, subpath: string, conditions = ['node', 'import']): string => {
    const entry = publicEntry(sdk, subpath, conditions)
    if (!entry) throw diagnostics.NUXT_FILES_SDK_EXPORTS({ reason: `Cannot resolve public entry ${subpath}.` })
    return entry.replaceAll('\\', '/')
}

const sdkAliasCache = new WeakMap<PackageInfo, Map<string, Record<string, string>>>()
const sdkTypePathsCache = new WeakMap<PackageInfo, Record<string, string[]>>()

/** Enumerate public subpaths without evaluating providers. Root comes last for prefix alias engines. */
export const sdkAliases = (sdk: PackageInfo, conditions = ['node', 'import']): Record<string, string> => {
    const cacheKey = conditions.join('\0')
    let byCondition = sdkAliasCache.get(sdk)
    if (!byCondition) {
        byCondition = new Map()
        sdkAliasCache.set(sdk, byCondition)
    }
    const cached = byCondition.get(cacheKey)
    if (cached) return { ...cached }
    const computed = Object.fromEntries(
        Object.keys(sdk.manifest.exports ?? {})
            .toSorted((a, b) => b.length - a.length)
            .map((key) => {
                if (key !== '.' && (!key.startsWith('./') || key.includes('*'))) {
                    throw diagnostics.NUXT_FILES_SDK_EXPORTS({ reason: `Unsupported public export pattern: ${key}` })
                }
                const suffix = key === '.' ? '' : key.slice(1)
                return [`#files-sdk${suffix}`, sdkEntry(sdk, `files-sdk${suffix}`, conditions)]
            }),
    )
    byCondition.set(cacheKey, computed)
    return { ...computed }
}

export const registerSdkAliases = (
    aliases: Record<string, string>,
    sdk: PackageInfo,
    conditions = ['node', 'import'],
): Record<string, string> => {
    const selected = sdkAliases(sdk, conditions)
    const isDefaultNode = conditions.length === 2 && conditions[0] === 'node' && conditions[1] === 'import'
    let node: Record<string, string> | undefined = isDefaultNode ? selected : undefined
    let browser: Record<string, string> | undefined
    for (const [name, path] of Object.entries(aliases)) {
        if (name !== '#files-sdk' && !name.startsWith('#files-sdk/')) continue
        const normalized = path.replaceAll('\\', '/')
        if (selected[name] === normalized) continue
        node ??= sdkAliases(sdk)
        browser ??= sdkAliases(sdk, ['browser', 'import'])
        if (![node[name], browser[name]].includes(normalized)) {
            throw diagnostics.NUXT_FILES_RESERVED_ALIAS({ alias: name })
        }
    }
    return { ...selected, ...Object.fromEntries(Object.entries(aliases).filter(([name]) => !(name in selected))) }
}

export const sdkTypePaths = (sdk: PackageInfo): Record<string, string[]> => {
    const cached = sdkTypePathsCache.get(sdk)
    if (cached) return { ...cached }
    const computed = Object.fromEntries(
        Object.entries(sdkAliases(sdk, ['types', 'import'])).map(([name, entry]) => [name, [entry]]),
    )
    sdkTypePathsCache.set(sdk, computed)
    return { ...computed }
}
