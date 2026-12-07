import type { RequestEvent } from '@nuxt/schema'

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

/** Adapt standalone Nitro only. Nuxt handlers already receive its public RequestEvent. */
const requestUrl = (url: string): URL => {
    try {
        return new URL(url)
    } catch {
        return new URL(url, 'http://localhost')
    }
}

export const nitroRequestEvent = (req: Request, context?: RequestEvent['context']): RequestEvent => {
    let parsedUrl: URL | undefined
    return {
        req,
        get url() {
            return (parsedUrl ??= requestUrl(req.url))
        },
        context: context ?? {},
        res: { headers: new Headers() },
    }
}

/** Preserve response changes made by portable authorization callbacks. */
export const nitroResponse = (response: Response, event: RequestEvent): Response => {
    if (
        event.res.status === undefined &&
        event.res.statusText === undefined &&
        event.res.headers.entries().next().done
    ) {
        return response
    }
    const headers = new Headers(response.headers)
    for (const [name, value] of event.res.headers) {
        if (name !== 'set-cookie') headers.set(name, value)
    }
    if (event.res.headers.has('set-cookie')) {
        for (const cookie of event.res.headers.getSetCookie()) headers.append('set-cookie', cookie)
    }
    const status = event.res.status ?? response.status
    const nullBody = NULL_BODY_STATUSES.has(status)
    if (nullBody && response.body) void response.body.cancel()
    return new Response(nullBody ? null : response.body, {
        status,
        statusText: event.res.statusText ?? response.statusText,
        headers,
    })
}
