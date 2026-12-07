import { readFile } from 'node:fs/promises'

import type { Nuxt } from '@nuxt/schema'

import { createFilesDevtoolsToken, isAllowedDevtoolsOrigin } from './auth'
import { FILES_DEVTOOLS_PATH } from './paths'

let assets: Map<string, { contentType: string; content: Promise<string> }> | undefined
const getAssets = () => {
    if (!assets) {
        const html = {
            contentType: 'text/html; charset=utf-8',
            content: readFile(new URL('./client/index.html', import.meta.url), 'utf8'),
        }
        assets = new Map([
            ['/', html],
            ['/index.html', html],
            [
                '/app.js',
                {
                    contentType: 'text/javascript; charset=utf-8',
                    content: readFile(new URL('./client/app.js', import.meta.url), 'utf8'),
                },
            ],
        ])
    }
    return assets
}

export const nuxtV3UiHandler = async (event: {
    path: string
    node: { res: { setHeader(name: string, value: string): void } }
}) => {
    let pathname: string
    try {
        pathname = new URL(event.path, 'http://localhost').pathname
    } catch {
        return undefined
    }
    const asset = getAssets().get(pathname)
    if (!asset) return undefined
    event.node.res.setHeader('content-type', asset.contentType)
    event.node.res.setHeader('x-frame-options', 'SAMEORIGIN')
    event.node.res.setHeader(
        'content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'",
    )
    event.node.res.setHeader('x-content-type-options', 'nosniff')
    event.node.res.setHeader('cache-control', 'no-store')
    return asset.content
}

export const nuxtV3TokenHandler = async (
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

export const setupNuxtV3Devtools = (nuxt: Nuxt): void => {
    nuxt.hook('devtools:customTabs', (tabs) => {
        tabs.push({
            name: 'nuxt-files-sdk',
            title: 'Files',
            icon: 'ph:files-duotone',
            view: { type: 'iframe', src: `${FILES_DEVTOOLS_PATH}?host=nuxt-v3` },
        })
    })
}
