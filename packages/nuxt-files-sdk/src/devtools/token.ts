import { createFilesDevtoolsToken, isAllowedDevtoolsOrigin } from './auth'

export default async (
    event: {
        node: {
            req: {
                method?: string | undefined
                headers: { get?: (name: string) => string | null | undefined; [key: string]: unknown }
            }
        }
    },
    secret: string,
    authorize: (token: string) => Promise<void>,
) => {
    const req = event.node.req
    if (req.method && req.method.toUpperCase() !== 'POST') {
        return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
    }
    const headers = req.headers
    const host = headers.get?.('host') ?? headers.host
    const origin = headers.get?.('origin') ?? headers.origin
    if (!isAllowedDevtoolsOrigin(headers)) return new Response(null, { status: 403 })
    if (typeof origin === 'string' && typeof host === 'string') {
        try {
            if (new URL(origin).host !== host) return new Response(null, { status: 403 })
        } catch {
            return new Response(null, { status: 403 })
        }
    }
    const received = headers.get?.('x-nuxt-devtools-token') ?? headers['x-nuxt-devtools-token']
    if (typeof received !== 'string' || !received) return new Response(null, { status: 401 })
    try {
        await authorize(received)
    } catch {
        return new Response(null, { status: 401 })
    }
    return Response.json(await createFilesDevtoolsToken(secret), { headers: { 'cache-control': 'no-store' } })
}
