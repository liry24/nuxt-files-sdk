import type { RequestEvent } from '@nuxt/schema'
import type { AdapterCapabilities } from 'files-sdk'

import type { DependencyDiagnostic } from '../integration/diagnostics'
import { inspectFiles } from '../runtime/internal'
import { authorizeFilesDevtoolsRequest, isAllowedDevtoolsOrigin } from './auth'
import { createFilesDevtoolsDiagnostic, type FilesDevtoolsDiagnostic } from './diagnostics'

export interface FilesDevtoolsSnapshot {
    storages: Array<{
        name?: string
        adapter: string
        plugins: string[]
        initialized: boolean
        capabilities?: AdapterCapabilities
    }>
    diagnostics: FilesDevtoolsDiagnostic[]
    dependencies: DependencyDiagnostic[]
}

export default async (event: RequestEvent, secret: string) => {
    if (!isAllowedDevtoolsOrigin(event.req.headers, event.url.origin)) {
        return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })
    }
    if (!(await authorizeFilesDevtoolsRequest(event.req, secret))) {
        return new Response(null, { status: 401, headers: { 'cache-control': 'no-store' } })
    }
    const snapshot = inspectFiles()
    return Response.json(
        {
            ...snapshot,
            diagnostics: snapshot.diagnostics.map(({ code, name, adapter }) =>
                createFilesDevtoolsDiagnostic(
                    code,
                    adapter
                        ? `${name === undefined ? 'The single storage' : `Storage "${name}"`} (${adapter}) could not be initialized.`
                        : undefined,
                ),
            ),
        },
        { headers: { 'cache-control': 'no-store' } },
    )
}
