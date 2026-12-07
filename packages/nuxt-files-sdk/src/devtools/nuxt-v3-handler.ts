import { readFile } from 'node:fs/promises'

const html = {
    contentType: 'text/html; charset=utf-8',
    content: readFile(new URL('./client/index.html', import.meta.url), 'utf8'),
}
const assets = new Map([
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

export default async (event: { path: string; node: { res: { setHeader(name: string, value: string): void } } }) => {
    let pathname: string
    try {
        pathname = new URL(event.path, 'http://localhost').pathname
    } catch {
        return undefined
    }
    const asset = assets.get(pathname)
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
