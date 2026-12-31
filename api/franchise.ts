import type { ApiRequest, ApiResponse } from './_types'
import { resolveFranchiseOrder } from './_franchise'

export default async function handler(request: ApiRequest, response: ApiResponse) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST')
    return response.status(405).json({ error: 'Method not allowed' })
  }

  let payload: { title?: unknown; type?: unknown; tmdbId?: unknown }
  try {
    payload = typeof request.body === 'string' ? JSON.parse(request.body) as typeof payload : request.body as typeof payload
  } catch {
    return response.status(400).json({ error: 'Invalid JSON request' })
  }

  const title = typeof payload.title === 'string' ? payload.title.trim() : ''
  if (!title || title.length > 200) {
    return response.status(422).json({ error: 'Title must be between 1 and 200 characters' })
  }

  const type = payload.type === 'show' ? 'show' : 'movie'
  const tmdbId = typeof payload.tmdbId === 'number' && Number.isFinite(payload.tmdbId)
    ? payload.tmdbId
    : undefined

  try {
    const result = await resolveFranchiseOrder({
      title,
      type,
      tmdbId,
      tmdbToken: process.env.TMDB_READ_ACCESS_TOKEN,
    })
    return response.status(200).json(result)
  } catch {
    return response.status(502).json({ error: 'Franchise lookup failed' })
  }
}
