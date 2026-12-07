import { expect, test } from 'vite-plus/test'

import { nitroRequestEvent, nitroResponse } from '../../packages/nuxt-files-sdk/src/integration/nitro-event'

test('standalone Nitro adaptation retains Request, signal, URL, context and portable response changes', async () => {
    const controller = new AbortController()
    const req = new Request('https://files.test/gateway?tenant=a', {
        method: 'POST',
        body: JSON.stringify({ op: 'list' }),
        headers: { 'content-type': 'application/json', 'x-user': 'alice' },
        signal: controller.signal,
    })
    const context = { user: 'alice' }
    const event = nitroRequestEvent(req, context)
    expect(event.req).toBe(req)
    expect(event.context).toBe(context)
    expect(event.url.search).toBe('?tenant=a')
    expect(event.req.headers.get('x-user')).toBe('alice')
    expect(await event.req.json()).toEqual({ op: 'list' })
    event.res.status = 202
    event.res.headers.set('x-policy', 'allowed')
    const response = nitroResponse(Response.json({ ok: true }, { headers: { 'x-sdk': 'preserved' } }), event)
    expect(response.status).toBe(202)
    expect(response.headers.get('x-policy')).toBe('allowed')
    expect(response.headers.get('x-sdk')).toBe('preserved')
    expect(await response.json()).toEqual({ ok: true })
    controller.abort()
    expect(event.req.signal.aborted).toBe(true)
})

test('standalone response adaptation preserves separate portable Set-Cookie headers', () => {
    const event = nitroRequestEvent(new Request('https://files.test/gateway'), {})
    event.res.headers.append('set-cookie', 'first=a; Expires=Wed, 21 Oct 2026 07:28:00 GMT')
    event.res.headers.append('set-cookie', 'second=b; HttpOnly')
    const response = nitroResponse(new Response('body', { headers: { 'x-sdk': 'preserved' } }), event)
    expect(response.headers.getSetCookie()).toEqual(event.res.headers.getSetCookie())
    expect(response.headers.get('x-sdk')).toBe('preserved')
})

test('nitroResponse preserves original Set-Cookie headers and handles null-body statuses without throwing', () => {
    const event = nitroRequestEvent(new Request('https://files.test/gateway'), {})
    event.res.headers.append('set-cookie', 'auth=ok; HttpOnly')
    const baseHeaders = new Headers()
    baseHeaders.append('set-cookie', 'sdk=1; Path=/')
    const merged = nitroResponse(new Response('body', { headers: baseHeaders }), event)
    expect(merged.headers.getSetCookie()).toEqual(['sdk=1; Path=/', 'auth=ok; HttpOnly'])

    const noContentEvent = nitroRequestEvent(new Request('https://files.test/gateway'), {})
    noContentEvent.res.status = 204
    const noContent = nitroResponse(new Response('ignored body', { status: 200 }), noContentEvent)
    expect(noContent.status).toBe(204)
    expect(noContent.body).toBeNull()
})

test('nitroRequestEvent defaults missing context and handles relative request URLs', () => {
    const event = nitroRequestEvent({ url: '/gateway?cursor=1' } as Request)
    expect(event.context).toEqual({})
    expect(event.url.pathname).toBe('/gateway')
    expect(event.url.searchParams.get('cursor')).toBe('1')
})

test('nitroResponse returns original Response untouched when portable event.res is unmodified', () => {
    const event = nitroRequestEvent(new Request('https://files.test/gateway'), {})
    const original = new Response('ok', { status: 200, headers: { 'x-sdk': '1' } })
    expect(nitroResponse(original, event)).toBe(original)
})
