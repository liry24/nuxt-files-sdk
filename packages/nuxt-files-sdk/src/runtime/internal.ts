import type { Files } from 'files-sdk'

import type { FilesConfig } from '../config'
import { runtimeDiagnostics } from './diagnostics'
import { FilesRegistry, type RegistryDiagnostic } from './registry'

interface ProcessRegistryState {
    registry: FilesRegistry | undefined
    registryDiagnostic: RegistryDiagnostic | undefined
    registryDiagnosticReason: string | undefined
}

const REGISTRY_STATE_KEY = Symbol.for('nuxt-files-sdk.registry-state')

const isProcessRegistryState = (value: unknown): value is ProcessRegistryState =>
    value !== null && typeof value === 'object' && 'registry' in value && 'registryDiagnostic' in value

const registryState = (): ProcessRegistryState => {
    const existing: unknown = Reflect.get(globalThis, REGISTRY_STATE_KEY)
    if (isProcessRegistryState(existing)) return existing
    const created: ProcessRegistryState = {
        registry: undefined,
        registryDiagnostic: undefined,
        registryDiagnosticReason: undefined,
    }
    Reflect.set(globalThis, REGISTRY_STATE_KEY, created)
    return created
}

/** Configure the process-local Files registry used by {@link useServerFiles}. */
export const configureFiles = <const C extends FilesConfig>(
    config: C,
    options: ConstructorParameters<typeof FilesRegistry<C>>[1],
): FilesRegistry<C> => {
    const state = registryState()
    try {
        const value = new FilesRegistry(config, options)
        state.registry = value
        state.registryDiagnostic = undefined
        state.registryDiagnosticReason = undefined
        return value
    } catch (error) {
        if (!state.registry) {
            state.registryDiagnostic = { code: 'NUXT_FILES_INVALID_CONFIG' }
            state.registryDiagnosticReason = error instanceof Error ? error.message : 'Files configuration is invalid.'
        }
        throw error
    }
}

/** Return secret-free diagnostics for the configured process-local Files registry. */
export const inspectFiles = (): ReturnType<FilesRegistry['inspect']> => {
    const state = registryState()
    return (
        state.registry?.inspect() ?? {
            storages: [],
            dependencies: [],
            diagnostics: [state.registryDiagnostic ?? { code: 'NUXT_FILES_NOT_CONFIGURED' }],
        }
    )
}

export const getFiles = (name?: string): Files => {
    const state = registryState()
    if (!state.registry) {
        if (state.registryDiagnostic?.code === 'NUXT_FILES_INVALID_CONFIG') {
            throw runtimeDiagnostics.NUXT_FILES_INVALID_CONFIG({
                reason: state.registryDiagnosticReason ?? 'Files configuration is invalid.',
            })
        }
        throw runtimeDiagnostics.NUXT_FILES_NOT_CONFIGURED()
    }
    return name === undefined ? state.registry.get() : (state.registry.get as (storage: string) => Files)(name)
}

const nonBlank = (value: string | undefined): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

/** Resolve on the server only. Never serialize the resolved value during generation. */
export const resolveGatewaySecret = async (
    routeSecret: string | undefined,
    environmentSecret: string | undefined,
    derive?: () => Promise<string>,
): Promise<string> => {
    const explicit = nonBlank(routeSecret)
    if (explicit) return explicit
    const environment = nonBlank(environmentSecret)
    if (environment) return environment
    if (derive) {
        const derived = nonBlank(await derive())
        if (derived) return derived
    }
    throw runtimeDiagnostics.NUXT_FILES_GATEWAY_SECRET()
}
