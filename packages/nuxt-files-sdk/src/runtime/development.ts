import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const isUnsupportedFsError = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    if (code === 'ENOSYS' || code === 'ERR_UNSUPPORTED') return true
    const message = 'message' in error && typeof error.message === 'string' ? error.message.toLowerCase() : ''
    return message.includes('not implemented') || message.includes('unsupported')
}

export const fileHash = (path: string): string => {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch (error) {
        return isUnsupportedFsError(error) ? 'unsupported' : 'unavailable'
    }
}

/** Development only: a failed rebuild must never leave old authorization accepting requests. */
export const developmentConfigCurrent = (files: Record<string, string>): boolean => {
    const entries = Object.entries(files)
    if (entries.length === 0) return false
    // ponytail: hash the small config graph per dev request; use worker invalidation if this becomes costly.
    return entries.every(([path, hash]) => {
        if (hash === 'unavailable') return false
        const current = fileHash(path)
        return current === hash || current === 'unsupported'
    })
}
