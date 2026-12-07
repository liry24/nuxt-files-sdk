import { errorDocs } from '../runtime/diagnostics'
import { isObject } from '../runtime/normalize'

export interface FilesDevtoolsDiagnostic {
    code: FilesDevtoolsDiagnosticCode
    level: 'info' | 'warning' | 'error'
    message: string
    hint?: string
    docs?: string
}

export const FILES_DEVTOOLS_DIAGNOSTICS = {
    NUXT_FILES_NOT_CONFIGURED: {
        level: 'warning',
        message: 'The Files registry has not been configured.',
        hint: 'Check that files.config.ts is loaded by the Nuxt or Nitro integration.',
        docs: errorDocs('NUXT_FILES_NOT_CONFIGURED'),
    },
    NUXT_FILES_INVALID_CONFIG: {
        level: 'error',
        message: 'The Files registry rejected the storage configuration.',
        hint: 'Check the storage shape in the active files.config.ts environment.',
        docs: errorDocs('NUXT_FILES_INVALID_CONFIG'),
    },
    NUXT_FILES_ADAPTER_INIT_FAILED: {
        level: 'error',
        message: 'A configured storage adapter could not be initialized.',
        hint: 'Check the provider package, runtime support, and required configuration.',
        docs: errorDocs('NUXT_FILES_ADAPTER_INIT_FAILED'),
    },
    NUXT_FILES_GATEWAY_FAILED: {
        level: 'error',
        message: 'The Files DevTools gateway could not complete a request.',
        hint: 'Check the Nitro development server and the Files registry diagnostics.',
        docs: errorDocs('NUXT_FILES_GATEWAY_FAILED'),
    },
} as const satisfies Record<string, Omit<FilesDevtoolsDiagnostic, 'code'>>

export type FilesDevtoolsDiagnosticCode = keyof typeof FILES_DEVTOOLS_DIAGNOSTICS

export const createFilesDevtoolsDiagnostic = (
    code: FilesDevtoolsDiagnosticCode,
    message?: string,
): FilesDevtoolsDiagnostic => ({ code, ...FILES_DEVTOOLS_DIAGNOSTICS[code], ...(message ? { message } : {}) })

const DIAGNOSTIC_LEVELS = new Set<unknown>(['info', 'warning', 'error'])
const FAILURE_KINDS = new Set<unknown>(['upload', 'delete', 'initialization', 'gateway'])
const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === 'string'

export const isFilesDevtoolsDiagnostic = (value: unknown): value is FilesDevtoolsDiagnostic =>
    isObject(value) &&
    typeof value.code === 'string' &&
    Object.hasOwn(FILES_DEVTOOLS_DIAGNOSTICS, value.code) &&
    DIAGNOSTIC_LEVELS.has(value.level) &&
    typeof value.message === 'string' &&
    isOptionalString(value.hint) &&
    isOptionalString(value.docs)

export type FilesDevtoolsFailureKind = 'upload' | 'delete' | 'initialization' | 'gateway'

export interface FilesDevtoolsFailure {
    kind: FilesDevtoolsFailureKind
    message: string
    target?: string
}

export const isFilesDevtoolsFailure = (value: unknown): value is FilesDevtoolsFailure =>
    isObject(value) &&
    FAILURE_KINDS.has(value.kind) &&
    typeof value.message === 'string' &&
    isOptionalString(value.target)
