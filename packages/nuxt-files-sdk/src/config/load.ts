import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import type { FilesConfig } from '../config'
import { registerSdkAliases, resolveOwnedSdk, type PackageInfo } from '../integration/resolve'
import { runtimeDiagnostics } from '../runtime/diagnostics'
import { isObject, normalizeFilesConfig, type StorageEntry } from '../runtime/normalize'
import { createFilesConfigEvaluator } from './evaluate'
import { selectFilesEnvironment } from './merge'

export interface FilesConfigLoaderOptions {
    configPath: string
    environments: readonly string[]
    alias?: Record<string, string> | undefined
    injectImports?: ((code: string, id?: string) => Promise<{ code: string }>) | undefined
    source?: string
    onSource?: ((filename: string) => void) | undefined
    onUnconfigured?: (() => void) | undefined
    sdk?: PackageInfo | undefined
    onEntries?: ((entries: Map<string | undefined, StorageEntry>) => void) | undefined
}

/** Only a missing entry file is optional; imported files and other I/O failures remain errors. */
export const readFilesConfigSource = async (configPath: string): Promise<string | undefined> => {
    try {
        return await readFile(configPath, 'utf8')
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
    }
}

const isUnconfiguredStorage = (storage: unknown): boolean =>
    storage == null || (isObject(storage) && Object.keys(storage).length === 0)

const isConfiguredStorage = (storage: unknown): boolean => isObject(storage) && Object.keys(storage).length > 0

const hasEnvironmentStorage = (config: Record<string, unknown>): boolean =>
    [
        ...Object.entries(config)
            .filter(([key]) => key.startsWith('$') && key !== '$env')
            .map(([, value]) => value),
        ...(isObject(config.$env) ? Object.values(config.$env) : []),
    ].some((branch) => isObject(branch) && isConfiguredStorage(branch.storage))

const extractDefaultExport = (module: unknown): unknown => {
    if (!isObject(module)) return module
    const isEsmNamespace =
        Reflect.get(module, Symbol.toStringTag) === 'Module' ||
        (Object.hasOwn(module, '__esModule') && Reflect.get(module, '__esModule') === true)
    return isEsmNamespace ? ('default' in module ? module.default : undefined) : module
}

export const loadFilesConfig = async ({
    configPath,
    environments,
    alias,
    injectImports,
    source,
    onSource,
    onUnconfigured,
    sdk: ownedSdk,
    onEntries,
}: FilesConfigLoaderOptions): Promise<FilesConfig | undefined> => {
    source ??= await readFilesConfigSource(configPath)
    if (source === undefined) {
        onUnconfigured?.()
        return undefined
    }
    // A normal import cannot honor source aliases/injection or fresh referenced files.
    // Evaluate the source once; never retry an authored failure with another loader.
    const sdk = ownedSdk ?? resolveOwnedSdk()
    const evaluate = await createFilesConfigEvaluator({
        alias: {
            ...registerSdkAliases(alias ?? {}, sdk),
            'nuxt-files-sdk/config': fileURLToPath(new URL('../config.js', import.meta.url)),
        },
        nativeRoots: [sdk.root],
        onSource,
    })
    const code = injectImports ? (await injectImports(source, configPath)).code : source
    const module = await evaluate(configPath, code)
    const raw = extractDefaultExport(module)
    if (!isObject(raw))
        throw runtimeDiagnostics.NUXT_FILES_INVALID_CONFIG({ reason: 'Files configuration must be an object.' })
    const config = selectFilesEnvironment(raw, environments)
    // Storage that exists only in another environment silently skips this one.
    if (config.storage === undefined && hasEnvironmentStorage(raw)) return undefined
    if (isUnconfiguredStorage(config.storage)) {
        onUnconfigured?.()
        return undefined
    }
    const entries = normalizeFilesConfig(config)
    onEntries?.(entries)
    // Storage is validated above; route validation follows during preparation.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return config as unknown as FilesConfig
}
