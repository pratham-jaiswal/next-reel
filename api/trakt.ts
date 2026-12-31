import type { ApiRequest, ApiResponse } from './_types'

export default async function handler(request: ApiRequest, response: ApiResponse) {
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    return response.status(405).json({ error: 'Method not allowed' })
  }

  const pathParam = request.query.path
  const traktPath = (Array.isArray(pathParam) ? pathParam[0] : pathParam)?.trim()
  if (!traktPath || !/^\/(?:sync|movies|shows|users|lists|calendars|recommendations)(?:\/|\?|$)/.test(traktPath)) {
    return response.status(400).json({ error: 'Unsupported Trakt API path' })
  }

  const headerAuthorization = request.headers.authorization
  const authorization = Array.isArray(headerAuthorization) ? headerAuthorization[0] : headerAuthorization
  const isPublicMediaRequest = !/\/progress\//.test(traktPath) && /^\/(?:movies|shows)\/[^/?]+/.test(traktPath)
  if (!isPublicMediaRequest && (!authorization || !authorization.startsWith('Bearer '))) {
    return response.status(401).json({ error: 'Trakt authorization required' })
  }

  try {
    const upstream = await fetch(`https://api.trakt.tv${traktPath}`, {
      headers: {
        ...(!isPublicMediaRequest ? { Authorization: authorization ?? '' } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Next-Reel/1.0',
        'trakt-api-key': process.env.VITE_TRAKT_CLIENT_ID?.trim() ?? '',
        'trakt-api-version': '2',
      },
    })

    const text = await upstream.text()
    if (upstream.status === 403 && text.toLowerCase().includes('cloudflare')) {
      return response.status(403).json({ error: 'Trakt has blocked this network IP.', status: 403 })
    }

    response.status(upstream.status)
    response.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json')
    return response.send(text)
  } catch {
    return response.status(502).json({ error: 'Trakt API request failed' })
  }
}
