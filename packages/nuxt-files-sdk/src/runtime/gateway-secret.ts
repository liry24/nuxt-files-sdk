import { runtimeDiagnostics } from './diagnostics'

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
