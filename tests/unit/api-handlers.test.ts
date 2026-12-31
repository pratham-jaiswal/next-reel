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

    it('returns 400 for invalid JSON string body', async () => {
      const { response, state } = createMockResponse()
      await chatHandler(createRequest({ body: '{bad-json' }), response)
      expect(state.statusCode).toBe(400)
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

    it('forwards toolCalls and filters invalid conversation entries', async () => {
      process.env.OPENROUTER_API_KEY = 'test-key'
      process.env.OPENROUTER_FALLBACK_MODELS = 'google/gemini-2.5-flash,openai/gpt-oss-120b'
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({
          choices: [{
            message: {
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'browse_titles', arguments: '{}' } }],
            },
          }],
        }), { status: 200 }),
      )
      vi.stubGlobal('fetch', fetchMock)

      const { response, state } = createMockResponse()
      await chatHandler(
        createRequest({
          body: {
            prompt: 'List movies',
            view: 'watchlist',
            media: 'movies',
            messages: [
              { role: 'system', content: 'ignored' },
              { role: 'tool', tool_call_id: 't1', content: '{"total":1}' },
              { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'browse_titles', arguments: '{}' } }] },
              { role: 'user', content: 'List movies' },
            ],
          },
        }),
        response,
      )

      expect(state.statusCode).toBe(200)
      expect(state.body).toEqual({
        toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'browse_titles', arguments: '{}' } }],
      })
    })

    it('returns 502 when OpenRouter fails or returns empty', async () => {
      process.env.OPENROUTER_API_KEY = 'test-key'
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad', { status: 500 })))
      const failRes = createMockResponse()
      await chatHandler(createRequest({ body: { prompt: 'Hi', view: 'watchlist', media: 'movies' } }), failRes.response)
      expect(failRes.state.statusCode).toBe(502)

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 })))
      const emptyRes = createMockResponse()
      await chatHandler(createRequest({ body: { prompt: 'Hi', view: 'watchlist', media: 'movies' } }), emptyRes.response)
      expect(emptyRes.state.statusCode).toBe(502)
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
    it('rejects non-GET and disallowed Trakt paths', async () => {
      const methodRes = createMockResponse()
      await traktHandler(createRequest({ method: 'POST' }), methodRes.response)
      expect(methodRes.state.statusCode).toBe(405)

      const pathRes = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/oauth/token' } }), pathRes.response)
      expect(pathRes.state.statusCode).toBe(400)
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

    it('maps Cloudflare 403 and network errors cleanly', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Attention Required! Cloudflare', { status: 403 })))
      const cfRes = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/movies/27205' } }), cfRes.response)
      expect(cfRes.state.statusCode).toBe(403)

      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')))
      const errRes = createMockResponse()
      await traktHandler(createRequest({ method: 'GET', query: { path: '/movies/27205' } }), errRes.response)
      expect(errRes.state.statusCode).toBe(502)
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
    it('validates method, JSON, and title', async () => {
      const mRes = createMockResponse()
      await franchiseHandler(createRequest({ method: 'GET' }), mRes.response)
      expect(mRes.state.statusCode).toBe(405)

      const jRes = createMockResponse()
      await franchiseHandler(createRequest({ body: '{bad' }), jRes.response)
      expect(jRes.state.statusCode).toBe(400)

      const tRes = createMockResponse()
      await franchiseHandler(createRequest({ body: { title: '' } }), tRes.response)
      expect(tRes.state.statusCode).toBe(422)
    })

    it('resolves mixed TV + movie AniList franchise graph chronologically', async () => {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { variables?: { search?: string; id?: number } }
        if (body.variables?.search) {
          return new Response(JSON.stringify({
            data: {
              Page: {
                media: [{
                  id: 1,
                  format: 'TV',
                  seasonYear: 2012,
                  startDate: { year: 2012, month: 10, day: 12 },
                  title: { english: 'PSYCHO-PASS', romaji: 'PSYCHO-PASS' },
                  synonyms: [],
                  relations: {
                    edges: [{
                      relationType: 'SEQUEL',
                      node: {
                        id: 2,
                        type: 'ANIME',
                        format: 'MOVIE',
                        seasonYear: 2015,
                        startDate: { year: 2015, month: 1, day: 9 },
                        title: { english: 'PSYCHO-PASS: The Movie' },
                        synonyms: [],
                      },
                    }],
                  },
                }],
              },
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            Media: {
              id: 2,
              format: 'MOVIE',
              seasonYear: 2015,
              startDate: { year: 2015, month: 1, day: 9 },
              title: { english: 'PSYCHO-PASS: The Movie' },
              synonyms: [],
              relations: { edges: [] },
            },
          },
        }), { status: 200 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const { response, state } = createMockResponse()
      await franchiseHandler(createRequest({ body: { title: 'Psycho-Pass', type: 'show' } }), response)
      expect(state.statusCode).toBe(200)
      expect(state.body).toEqual({
        source: 'anilist',
        franchiseName: 'PSYCHO-PASS',
        entries: [
          { title: 'PSYCHO-PASS', type: 'show', year: 2012, releaseDate: '2012-10-12', anilistId: 1 },
          { title: 'PSYCHO-PASS: The Movie', type: 'movie', year: 2015, releaseDate: '2015-01-09', anilistId: 2 },
        ],
      })
    })

    it('returns chronologically sorted TMDB collection when AniList has no match', async () => {
      process.env.TMDB_READ_ACCESS_TOKEN = 'tmdb-token'
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('graphql.anilist.co')) {
          return new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })
        }
        if (url.includes('/search/movie')) {
          return new Response(JSON.stringify({ results: [{ id: 101, title: 'Part One' }] }), { status: 200 })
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
      await franchiseHandler(createRequest({ body: { title: 'Part One', type: 'movie' } }), response)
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

    it('handles missing TMDB token, network errors, and no-collection results gracefully', async () => {
      delete process.env.TMDB_READ_ACCESS_TOKEN
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))

      const { response, state } = createMockResponse()
      await franchiseHandler(createRequest({ body: { title: 'Standalone Film', type: 'movie' } }), response)
      expect(state.statusCode).toBe(200)
      expect(state.body).toEqual({ source: 'none', franchiseName: null, entries: [] })
    })
  })
})
