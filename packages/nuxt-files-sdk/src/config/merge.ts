const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SINGLE_STORAGE_KEYS = new Set([
    'adapter',
    'config',
    'prefix',
    'readonly',
    'receipts',
    'retries',
    'plugins',
    'hooks',
])

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

const isSingleStorage = (value: Record<string, unknown>): boolean =>
    typeof value.adapter === 'string' || typeof value.adapter === 'function'

const isNamedStorage = (value: Record<string, unknown>, requireCustomKey = false): boolean => {
    if (isSingleStorage(value)) return false
    const entries = Object.entries(value).filter(([key]) => !UNSAFE_KEYS.has(key))
    if (entries.length === 0) return false
    if (requireCustomKey && entries.every(([key]) => SINGLE_STORAGE_KEYS.has(key))) return false
    return entries.every(([, entry]) => isPlainObject(entry) && isSingleStorage(entry))
}

const safeClone = (source: Record<string, unknown>): Record<string, unknown> => {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(source)) {
        if (!UNSAFE_KEYS.has(key)) result[key] = value
    }
    return result
}

const merge = (override: unknown, base: unknown, scope?: 'root' | 'storage' | 'entry'): unknown => {
    if (override === undefined) return base
    if (!isPlainObject(override) || !isPlainObject(base)) return override
    if (scope === 'storage') {
        if (isSingleStorage(base) && isNamedStorage(override, true)) return merge(override, {}, 'storage')
        if (isNamedStorage(base) && isSingleStorage(override)) return merge(override, {}, 'entry')
    }
    const adapter = override.adapter ?? base.adapter
    const storageEntry =
        scope === 'entry' || (scope === 'storage' && (typeof adapter === 'string' || typeof adapter === 'function'))
    const providerChanged = storageEntry && override.adapter !== undefined && override.adapter !== base.adapter
    const result = safeClone(base)
    if (providerChanged) delete result.config
    for (const [key, value] of Object.entries(override)) {
        if (UNSAFE_KEYS.has(key)) continue
        const existing = Object.hasOwn(result, key) ? result[key] : undefined
        const merged = merge(
            value,
            existing,
            scope === 'root' && key === 'storage'
                ? 'storage'
                : scope === 'storage' && !storageEntry
                  ? 'entry'
                  : undefined,
        )
        if (merged !== undefined || Object.hasOwn(result, key)) result[key] = merged
    }
    return result
}

/** Merge with Files provider boundaries and replacement arrays. Sources are highest priority first. */
export const mergeFilesConfig = (...sources: unknown[]): Record<string, unknown> =>
    sources.reduceRight<Record<string, unknown>>((base, source) => {
        const value = merge(source, base, 'root')
        return isPlainObject(value) ? value : base
    }, {})

/**
 * Apply environment overrides to a raw config, at build time and in the generated runtime alike.
 * Later environments win, and `$env.<name>` wins over `$<name>`.
 */
export const selectFilesEnvironment = (
    raw: Record<string, unknown>,
    environments: readonly string[],
): Record<string, unknown> => {
    const named = isPlainObject(raw.$env) ? raw.$env : {}
    return mergeFilesConfig(
        ...environments
            .flatMap((name) => [
                name !== 'env' && Object.hasOwn(raw, `$${name}`) ? raw[`$${name}`] : undefined,
                Object.hasOwn(named, name) ? named[name] : undefined,
            ])
            .toReversed(),
        Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith('$') && !UNSAFE_KEYS.has(key))),
    )
}
