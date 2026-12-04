const environment = (globalThis as typeof globalThis & { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } })
  }

  const url = new URL(request.url)
  const traktPath = url.pathname.replace(/^\/api\/trakt/, '') + url.search
  if (!/^\/(?:sync|movies|shows|users|lists|calendars|recommendations)(?:\/|\?|$)/.test(traktPath)) {
    return Response.json({ error: 'Unsupported Trakt API path' }, { status: 400 })
  }

  const authorization = request.headers.get('authorization')
  const isPublicMediaRequest = /^\/(?:movies|shows)\/[^/?]+/.test(traktPath)
  if (!isPublicMediaRequest && (!authorization || !authorization.startsWith('Bearer '))) {
    return Response.json({ error: 'Trakt authorization required' }, { status: 401 })
  }

  try {
    const upstream = await fetch(`https://api.trakt.tv${traktPath}`, {
      headers: {
        ...(!isPublicMediaRequest ? { Authorization: authorization ?? '' } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Next-Reel/1.0',
        'trakt-api-key': environment.VITE_TRAKT_CLIENT_ID?.trim() ?? '',
        'trakt-api-version': '2',
      },
    })

    const text = await upstream.text()
    if (upstream.status === 403 && text.toLowerCase().includes('cloudflare')) {
      return Response.json({ error: 'Trakt has blocked this network IP.', status: 403 }, { status: 403 })
    }

    return new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json' },
    })
  } catch {
    return Response.json({ error: 'Trakt API request failed' }, { status: 502 })
  }
}
