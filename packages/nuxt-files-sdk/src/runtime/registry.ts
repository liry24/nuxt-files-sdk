import {
    createFiles,
    type Adapter,
    type ExtensionsOf,
    type Files,
    type FilesActionEvent,
    type FilesErrorEvent,
    type FilesRetryEvent,
    type ProviderSlug,
} from 'files-sdk'

import type { FilesConfig, StorageBranches, StorageConfig, StorageNames } from '../config'
import { filesDevtoolsCapabilities } from '../devtools/capabilities'
import type { FilesDevtoolsDiagnosticCode } from '../devtools/diagnostics'
import type { DependencyDiagnostic } from '../integration/diagnostics'
import { runtimeDiagnostics } from './diagnostics'
import { normalizeFilesConfig, type StorageEntry } from './normalize'
import type { ProviderFactoryMap } from './provider-types'

/** Native Files client plus the methods contributed by a storage's plugins. */
type AdapterFor<A> = A extends ProviderSlug
    ? ReturnType<ProviderFactoryMap[A]>
    : A extends (...args: never[]) => Adapter
      ? ReturnType<A>
      : never
type PluginsFor<T> = T extends { plugins: infer V }
    ? V extends (...args: never[]) => infer P
        ? P extends readonly import('files-sdk').FilesPlugin[]
            ? P
            : never
        : V extends readonly import('files-sdk').FilesPlugin[]
          ? V
          : never
    : never
export type FilesForStorage<T> = T extends { adapter: ProviderSlug | ((...args: never[]) => Adapter) }
    ? Files<AdapterFor<T['adapter']>> & ExtensionsOf<PluginsFor<T>>
    : never

type SingleEntry<C> = Extract<StorageBranches<C>, { adapter: ProviderSlug | ((...args: never[]) => Adapter) }>
type NamedSet<C> = Exclude<StorageBranches<C>, { adapter: ProviderSlug | ((...args: never[]) => Adapter) }>

type NamedEntry<C, Name extends PropertyKey> =
    NamedSet<C> extends infer S ? (S extends object ? (Name extends keyof S ? S[Name] : never) : never) : never
/** Map each configured storage name to its native Files client and plugin extensions. */
export type StorageRegistry<C extends object> = {
    [Name in StorageNames<C>]: FilesForStorage<
        Extract<NamedEntry<C, Name>, { adapter: ProviderSlug | ((...args: never[]) => Adapter) }>
    >
}

/** Files client returned by an unnamed single-storage configuration. */
export type SingleStorage<C extends object> = FilesForStorage<SingleEntry<C>>

/** Hooks emitted by the Nuxt/Nitro bridge after the storage's native hooks. */
export interface FilesRuntimeHooks {
    /** Observe a failed native Files operation. */
    onError?: (event: FilesErrorEvent, storage?: string) => void | Promise<void>
    /** Observe a completed native Files operation. */
    onAction?: (event: FilesActionEvent, storage?: string) => void | Promise<void>
    /** Observe a native Files retry. */
    onRetry?: (event: FilesRetryEvent, storage?: string) => void | Promise<void>
}

/** One provider factory statically supplied by the generated Nitro plugin. */
export type FilesProviderFactory = (config: never) => Adapter
/** Provider factories available in the current build. */
export type FilesProviderFactories = Partial<Record<ProviderSlug, FilesProviderFactory>>

const runHooks = async (...hooks: (() => void | Promise<void> | undefined)[]): Promise<void> => {
    for (const hook of hooks) {
        try {
            // Preserve user-before-bridge ordering without exposing hook failures to native operations.
            // oxlint-disable-next-line no-await-in-loop
            await hook()
        } catch {}
    }
}

const nativeFilesOptions = ({
    adapter: _adapter,
    config: _config,
    hooks: _hooks,
    plugins: _plugins,
    ...options
}: StorageConfig) => options

export type ProviderEnvironment = Partial<Record<ProviderSlug, readonly (readonly string[])[]>>
export interface RegistryDiagnostic {
    code: FilesDevtoolsDiagnosticCode
    name?: string
    adapter?: string
}

interface RegistryEntry extends StorageEntry {
    adapter?: Adapter
    files?: Files
    adapterInitializing?: boolean
    filesInitializing?: boolean
    pluginNames?: string[]
    diagnostic?: RegistryDiagnostic
}

/** Lazily construct and memoize native Files clients for a validated project configuration. */
export class FilesRegistry<const C extends FilesConfig = FilesConfig> {
    readonly #entries: Map<string | undefined, RegistryEntry>
    readonly #environment: ProviderEnvironment
    readonly #factories: FilesProviderFactories
    readonly #hooks: FilesRuntimeHooks
    readonly #dependencies: readonly DependencyDiagnostic[]
    readonly #attributedErrors = new WeakSet<object>()

    /** Create a registry without constructing a provider. */
    constructor(
        config: C,
        options: {
            environment?: ProviderEnvironment
            factories: FilesProviderFactories
            hooks?: FilesRuntimeHooks
            dependencies?: readonly DependencyDiagnostic[]
        },
    ) {
        this.#entries = normalizeFilesConfig(config)
        this.#environment = options.environment ?? {}
        this.#factories = options.factories
        this.#hooks = options.hooks ?? {}
        this.#dependencies = options.dependencies ?? []
    }

    /** Return the client from an unnamed single-storage configuration. */
    get(...args: SingleEntry<C> extends never ? [name: never] : []): SingleStorage<C>
    /** Return one named storage client. */
    get<Name extends Extract<keyof StorageRegistry<C>, string>>(name: Name): StorageRegistry<C>[Name]
    get(...args: [] | [string]): unknown {
        const name = args[0]
        const entry = this.#entry(name)
        const key = entry.name
        const cached = entry.files
        if (cached) return cached
        if (entry.filesInitializing) throw this.#circular(key)
        entry.filesInitializing = true
        try {
            const files = this.#create(entry)
            entry.files = files
            delete entry.diagnostic
            return files
        } catch (error) {
            if (!error || typeof error !== 'object' || !this.#attributedErrors.has(error)) {
                entry.diagnostic = {
                    code: 'NUXT_FILES_ADAPTER_INIT_FAILED',
                    ...(entry.name === undefined ? {} : { name: entry.name }),
                    adapter: typeof entry.storage.adapter === 'string' ? entry.storage.adapter : 'custom',
                }
                if (error && typeof error === 'object') this.#attributedErrors.add(error)
            }
            throw error
        } finally {
            entry.filesInitializing = false
        }
    }

    /** Return secret-free storage metadata and initialization state for development diagnostics. */
    inspect() {
        const storages: Array<{
            name?: string
            adapter: string
            plugins: string[]
            initialized: boolean
            capabilities?: ReturnType<typeof filesDevtoolsCapabilities>
        }> = []
        const diagnostics: RegistryDiagnostic[] = []
        for (const { name, storage, files, pluginNames, diagnostic } of this.#entries.values()) {
            storages.push({
                ...(name === undefined ? {} : { name }),
                adapter: typeof storage.adapter === 'string' ? storage.adapter : 'custom',
                plugins:
                    pluginNames ?? (Array.isArray(storage.plugins) ? storage.plugins.map((plugin) => plugin.name) : []),
                initialized: !!files,
                ...(files ? { capabilities: filesDevtoolsCapabilities(files.capabilities) } : {}),
            })
            if (diagnostic) diagnostics.push(diagnostic)
        }
        return {
            storages,
            diagnostics,
            dependencies: this.#dependencies,
        }
    }

    #entry(name?: string): RegistryEntry {
        if (name === undefined && !this.#entries.has(undefined)) {
            throw runtimeDiagnostics.NUXT_FILES_STORAGE_NAME_REQUIRED()
        }
        const entry = this.#entries.get(name)
        if (!entry) throw runtimeDiagnostics.NUXT_FILES_UNKNOWN_STORAGE({ name })
        return entry
    }

    /** Resolve one selected adapter without constructing its Files client. */
    resolveAdapter(name?: string): Adapter {
        const entry = this.#entry(name)
        const key = entry.name
        const cached = entry.adapter
        if (cached) return cached
        if (entry.adapterInitializing) throw this.#circular(key)
        entry.adapterInitializing = true
        try {
            const adapter = this.#createAdapter(entry)
            entry.adapter = adapter
            delete entry.diagnostic
            return adapter
        } catch (error) {
            if (!error || typeof error !== 'object' || !this.#attributedErrors.has(error)) {
                entry.diagnostic = {
                    code: 'NUXT_FILES_ADAPTER_INIT_FAILED',
                    ...(entry.name === undefined ? {} : { name: entry.name }),
                    adapter: typeof entry.storage.adapter === 'string' ? entry.storage.adapter : 'custom',
                }
                if (error && typeof error === 'object') this.#attributedErrors.add(error)
            }
            throw error
        } finally {
            entry.adapterInitializing = false
        }
    }

    #circular(name?: string): Error {
        return runtimeDiagnostics.NUXT_FILES_CIRCULAR_INITIALIZATION({ name })
    }

    #createAdapter({ storage: selected }: StorageEntry): Adapter {
        const factory = typeof selected.adapter === 'string' ? this.#factories[selected.adapter] : selected.adapter
        if (!factory) {
            throw runtimeDiagnostics.NUXT_FILES_ADAPTER_NOT_GENERATED({
                adapter: typeof selected.adapter === 'string' ? selected.adapter : 'custom',
            })
        }
        const environment = typeof selected.adapter === 'string' ? (this.#environment[selected.adapter] ?? []) : []
        return withNuxtEnvironment(environment, () => {
            const input = typeof selected.config === 'function' ? selected.config() : selected.config
            if (input && typeof input === 'object' && 'then' in input) {
                throw runtimeDiagnostics.NUXT_FILES_ASYNC_CONFIG()
            }
            const value =
                selected.adapter === 's3'
                    ? withS3NuxtOptions(input)
                    : selected.adapter === 'bun-s3'
                      ? withBunS3NuxtOptions(input)
                      : input
            // Generated factories and configs share an adapter key; the broad registry type erases that correlation.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            return factory(value as never)
        })
    }

    #create(entry: RegistryEntry): Files {
        const { name, storage } = entry
        const adapter = this.resolveAdapter(name)
        const plugins =
            typeof storage.plugins === 'function'
                ? storage.plugins({ storage: (storageName) => this.resolveAdapter(storageName) })
                : storage.plugins
        if (plugins !== undefined && (!Array.isArray(plugins) || 'then' in plugins)) {
            throw runtimeDiagnostics.NUXT_FILES_INVALID_CONFIG({
                reason: 'Storage plugins must synchronously return an array.',
            })
        }
        const resolvedPlugins = plugins
        const onAction =
            storage.hooks?.onAction || this.#hooks.onAction
                ? (event: FilesActionEvent) =>
                      runHooks(
                          () => storage.hooks?.onAction?.(event),
                          () => this.#hooks.onAction?.(event, name),
                      )
                : undefined
        const onError =
            storage.hooks?.onError || this.#hooks.onError
                ? (event: FilesErrorEvent) =>
                      runHooks(
                          () => storage.hooks?.onError?.(event),
                          () => this.#hooks.onError?.(event, name),
                      )
                : undefined
        const onRetry =
            storage.hooks?.onRetry || this.#hooks.onRetry
                ? (event: FilesRetryEvent) =>
                      runHooks(
                          () => storage.hooks?.onRetry?.(event),
                          () => this.#hooks.onRetry?.(event, name),
                      )
                : undefined
        const hooks =
            onAction || onError || onRetry
                ? {
                      ...(onAction ? { onAction } : {}),
                      ...(onError ? { onError } : {}),
                      ...(onRetry ? { onRetry } : {}),
                  }
                : undefined
        const files = createFiles({
            adapter,
            ...nativeFilesOptions(storage),
            ...(hooks ? { hooks } : {}),
            ...(resolvedPlugins ? { plugins: resolvedPlugins } : {}),
        })
        if (resolvedPlugins) entry.pluginNames = resolvedPlugins.map((plugin) => plugin.name)
        return files
    }
}

const processEnv = (): NodeJS.ProcessEnv | undefined => (typeof process === 'undefined' ? undefined : process.env)

const S3_CREDENTIAL_ENV_KEYS = [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_PROFILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
] as const

const BUN_S3_ENV_MAPPINGS = [
    ['accessKeyId', 'AWS_ACCESS_KEY_ID', 'S3_ACCESS_KEY_ID'],
    ['secretAccessKey', 'AWS_SECRET_ACCESS_KEY', 'S3_SECRET_ACCESS_KEY'],
    ['sessionToken', 'AWS_SESSION_TOKEN', 'S3_SESSION_TOKEN'],
    ['region', 'AWS_REGION', 'S3_REGION'],
    ['bucket', 'AWS_BUCKET', 'S3_BUCKET'],
] as const

const hasDefinedProperty = (value: unknown, key: string): boolean =>
    value !== null && typeof value === 'object' && Reflect.get(value, key) !== undefined

/** Capture options the AWS SDK otherwise resolves after temporary NUXT_ aliases are removed. */
const withS3NuxtOptions = (input: unknown): unknown => {
    const env = processEnv()
    if (!env || Array.isArray(input) || (input !== undefined && (!input || typeof input !== 'object'))) return input
    let base: Record<string, unknown> | undefined
    const endpoint =
        env.AWS_ENDPOINT_URL_S3 ?? env.AWS_ENDPOINT_URL ?? env.NUXT_AWS_ENDPOINT_URL_S3 ?? env.NUXT_AWS_ENDPOINT_URL
    if (!hasDefinedProperty(input, 'endpoint') && endpoint !== undefined) {
        base = input ? { ...input } : {}
        base.endpoint = endpoint
    }
    if (!hasDefinedProperty(input, 'credentials') && !S3_CREDENTIAL_ENV_KEYS.some((key) => env[key] !== undefined)) {
        const accessKeyId = env.NUXT_AWS_ACCESS_KEY_ID
        const secretAccessKey = env.NUXT_AWS_SECRET_ACCESS_KEY
        if (accessKeyId && secretAccessKey) {
            const sessionToken = env.AWS_SESSION_TOKEN ?? env.NUXT_AWS_SESSION_TOKEN
            base ??= input ? { ...input } : {}
            base.credentials = {
                accessKeyId,
                secretAccessKey,
                ...(sessionToken && { sessionToken }),
            }
        }
    }
    return base ?? input
}

/** Bun resolves these environment keys in its own client; pass NUXT_ aliases as explicit options. */
const withBunS3NuxtOptions = (input: unknown): unknown => {
    const env = processEnv()
    if (!env || Array.isArray(input) || (input && (typeof input !== 'object' || 'client' in input))) return input
    let options: Record<string, unknown> | undefined
    for (const [field, key, alias] of BUN_S3_ENV_MAPPINGS) {
        if (hasDefinedProperty(input, field) || env[key] !== undefined || env[alias] !== undefined) continue
        const value = env[`NUXT_${key}`] ?? env[`NUXT_${alias}`]
        if (value !== undefined) {
            options ??= typeof input === 'object' && input ? { ...input } : {}
            options[field] = value
        }
    }
    return options ?? input
}

/** Bridge only NUXT_ aliases declared by the configured native provider during synchronous construction. */
export const withNuxtEnvironment = <T>(variables: readonly (readonly string[])[], load: () => T): T => {
    const env = processEnv()
    if (!env) return load()
    const injected: string[] = []
    try {
        for (const keys of variables) {
            if (keys.some((key) => env[key] !== undefined)) continue
            for (const key of keys) {
                const value = env[`NUXT_${key}`]
                if (value !== undefined && env[key] === undefined) {
                    env[key] = value
                    injected.push(key)
                }
            }
        }
        return load()
    } finally {
        for (const key of injected) {
            try {
                delete env[key]
            } catch {}
        }
    }
}
