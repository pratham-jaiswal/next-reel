import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import chatHandler from '../../api/chat'
import traktHandler from '../../api/trakt'
import franchiseHandler from '../../api/franchise'
import type { ApiRequest, ApiResponse } from '../../api/_types'

function createMockResponse() {
  const headers = new Map<string, string | string[]>()
  const state: { statusCode: number; body: unknown } = {
    statusCode: 200,
    body: undefined,
  }

  const response: ApiResponse = {
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value)
      return response
    },
    status(code: number) {
      state.statusCode = code
      return response
    },
    json(body: unknown) {
      state.body = body
      return response
    },
    send(body: unknown) {
      state.body = body
      return response
    },
  }

  return { response, state, headers }
}

function createRequest(overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'POST',
    headers: {},
    query: {},
    body: {},
    ...overrides,
  }
}

describe('API handlers', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
    vi.restoreAllMocks()
  })

  describe('api/chat', () => {
    it('rejects non-POST requests with 405', async () => {
      const { response, state, headers } = createMockResponse()
      await chatHandler(createRequest({ method: 'GET' }), response)
      expect(state.statusCode).toBe(405)
      expect(headers.get('allow')).toBe('POST')
    })

    it('validates prompt length with 422', async () => {
      process.env.OPENROUTER_API_KEY = 'test-key'
      const { response, state } = createMockResponse()
      await chatHandler(createRequest({ body: { prompt: '   ' } }), response)
      expect(state.statusCode).toBe(422)
    })

    it('returns 503 when OPENROUTER_API_KEY is missing', async () => {
      delete process.env.OPENROUTER_API_KEY
      const { response, state } = createMockResponse()
      await chatHandler(
        createRequest({ body: { prompt: 'Recommend something', view: 'watchlist', media: 'movies' } }),
        response,
      )
      expect(state.statusCode).toBe(503)
      expect(state.body).toEqual({ error: 'OpenRouter is not configured' })
    })

    it('omits tools in compact mode and injects summary into system prompt', async () => {
      process.env.OPENROUTER_API_KEY = 'test-key'
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: '- Prefers sci-fi' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      vi.stubGlobal('fetch', fetchMock)

      const { response, state } = createMockResponse()
      await chatHandler(
        createRequest({
          body: {
            mode: 'compact',
            prompt: 'Summarize earlier conversation.',
            summary: 'Old summary',
            messages: [{ role: 'user', content: 'I like sci-fi' }],
          },
        }),
        response,
      )

      expect(state.statusCode).toBe(200)
      expect(state.body).toEqual({ reply: '- Prefers sci-fi' })
      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
      expect(sentBody.tools).toBeUndefined()
      expect((sentBody.messages as Array<{ content: string }>)[0].content).toContain('Old summary')
    })
  })

  describe('api/trakt', () => {
    it('rejects disallowed Trakt paths with 400', async () => {
      const { response, state } = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/oauth/token' } }), response)
      expect(state.statusCode).toBe(400)
    })

    it('requires Bearer auth for private sync and show progress routes', async () => {
      const syncRes = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/sync/watchlist/movies' } }), syncRes.response)
      expect(syncRes.state.statusCode).toBe(401)

      const progressRes = createMockResponse()
      await traktHandler(
        createRequest({ method: 'GET', query: { path: '/shows/12345/progress/watched' } }),
        progressRes.response,
      )
      expect(progressRes.state.statusCode).toBe(401)
    })

    it('forwards public movie requests without Bearer auth', async () => {
      process.env.VITE_TRAKT_CLIENT_ID = 'client-123'
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ title: 'Inception' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      vi.stubGlobal('fetch', fetchMock)

      const { response, state } = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/movies/27205?extended=full' } }), response)
      expect(state.statusCode).toBe(200)
      const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
      expect(headers['trakt-api-key']).toBe('client-123')
    })
  })

  describe('api/franchise', () => {
    it('returns chronologically sorted TMDB collection when AniList has no match', async () => {
      process.env.TMDB_READ_ACCESS_TOKEN = 'tmdb-token'
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('graphql.anilist.co')) {
          return new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })
        }
        if (url.includes('/movie/101')) {
          return new Response(JSON.stringify({ belongs_to_collection: { id: 99, name: 'Test Collection' } }), { status: 200 })
        }
        if (url.includes('/collection/99')) {
          return new Response(
            JSON.stringify({
              name: 'Test Collection',
              parts: [
                { id: 102, title: 'Part Two', release_date: '2022-05-01' },
                { id: 101, title: 'Part One', release_date: '2020-01-01' },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const { response, state } = createMockResponse()
      await franchiseHandler(createRequest({ body: { title: 'Part One', type: 'movie', tmdbId: 101 } }), response)
      expect(state.statusCode).toBe(200)
      expect(state.body).toEqual({
        source: 'tmdb',
        franchiseName: 'Test Collection',
        entries: [
          { title: 'Part One', type: 'movie', year: 2020, releaseDate: '2020-01-01', tmdbId: 101 },
          { title: 'Part Two', type: 'movie', year: 2022, releaseDate: '2022-05-01', tmdbId: 102 },
        ],
      })
    })
  })
})
