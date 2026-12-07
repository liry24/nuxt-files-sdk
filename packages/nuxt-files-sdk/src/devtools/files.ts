import type { RequestEvent } from '@nuxt/schema'
import type { Files } from 'files-sdk'
import { createFilesRouter, type FilesOperation } from 'files-sdk/api'
import { Diagnostic } from 'nostics'

import { useServerFiles } from '../runtime'
import { runtimeDiagnostics } from '../runtime/diagnostics'
import { authorizeFilesDevtoolsRequest, isAllowedDevtoolsOrigin } from './auth'
import { FILES_DEVTOOLS_MAX_UPLOAD_SIZE } from './paths'

const readOperations = [
    'capabilities',
    'list',
    'head',
    'exists',
    'download',
] as const satisfies readonly FilesOperation[]
const writeOperations = [...readOperations, 'upload', 'delete'] as const satisfies readonly FilesOperation[]
export const filesDevtoolsOperations = (write: boolean): readonly FilesOperation[] =>
    write ? writeOperations : readOperations
const getFiles: (name?: string) => Files = useServerFiles

const resolveFiles = (request: Request): Files => {
    const requested = new URL(request.url).searchParams.get('storage') ?? undefined
    try {
        return getFiles(requested)
    } catch (error) {
        if (error instanceof Diagnostic && error.code === 'NUXT_FILES_STORAGE_NAME_REQUIRED') {
            throw runtimeDiagnostics.NUXT_FILES_UNKNOWN_STORAGE({ name: requested })
        }
        throw error
    }
}

export const createFilesDevtoolsHandler = (write: boolean) => {
    const router = createFilesRouter({
        files: resolveFiles,
        operations: filesDevtoolsOperations(write),
        maxUploadSize: FILES_DEVTOOLS_MAX_UPLOAD_SIZE,
        secret: crypto.randomUUID(),
    })
    return async (event: RequestEvent, secret: string): Promise<Response> => {
        if (!isAllowedDevtoolsOrigin(event.req.headers, event.url.origin)) {
            return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })
        }
        if (!(await authorizeFilesDevtoolsRequest(event.req, secret))) {
            return new Response(null, { status: 401, headers: { 'cache-control': 'no-store' } })
        }
        const url = event.url
        if (event.req.method === 'GET' && url.searchParams.get('op') === 'devtools') {
            return Response.json(
                { write, maxUploadSize: FILES_DEVTOOLS_MAX_UPLOAD_SIZE },
                { headers: { 'cache-control': 'no-store' } },
            )
        }
        return router.handle(event.req)
    }
}
