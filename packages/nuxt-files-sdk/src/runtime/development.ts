import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

interface CachedFileHash {
    mtimeNs: bigint
    ctimeNs: bigint
    size: bigint
    hash: string
}

const maxHashCacheEntries = 256
const hashCache = new Map<string, CachedFileHash>()

const isUnsupportedFsError = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    if (code === 'ENOSYS' || code === 'ERR_UNSUPPORTED') return true
    const message = 'message' in error && typeof error.message === 'string' ? error.message.toLowerCase() : ''
    return message.includes('not implemented') || message.includes('unsupported')
}

export const fileHash = (path: string): string => {
    try {
        const stats = statSync(path, { bigint: true })
        const cached = hashCache.get(path)
        if (
            cached &&
            cached.mtimeNs === stats.mtimeNs &&
            cached.ctimeNs === stats.ctimeNs &&
            cached.size === stats.size
        ) {
            return cached.hash
        }
        const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
        if (hashCache.size >= maxHashCacheEntries && !hashCache.has(path)) {
            const oldest = hashCache.keys().next().value
            if (oldest !== undefined) hashCache.delete(oldest)
        }
        hashCache.set(path, { mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs, size: stats.size, hash })
        return hash
    } catch (error) {
        hashCache.delete(path)
        return isUnsupportedFsError(error) ? 'unsupported' : 'unavailable'
    }
}

/** Development only: a failed rebuild must never leave old authorization accepting requests. */
export const developmentConfigCurrent = (files: Record<string, string>): boolean => {
    const entries = Object.entries(files)
    if (entries.length === 0) return false
    return entries.every(([path, hash]) => {
        if (hash === 'unavailable') return false
        const current = fileHash(path)
        return current === hash || current === 'unsupported'
    })
}
