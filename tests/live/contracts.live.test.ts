import { describe, expect, it } from 'vitest'
import { loadEnv } from 'vite'
import { resolveFranchiseOrder } from '../../api/_franchise'

const env = loadEnv('', process.cwd(), '')

describe('Live external API contracts', () => {
  it('AniList returns ordered Psycho-Pass franchise relations', async () => {
    const result = await resolveFranchiseOrder({
      title: 'Psycho-Pass',
      type: 'show',
    })
    expect(result.source).toBe('anilist')
    expect(result.entries.length).toBeGreaterThanOrEqual(5)
    expect(result.entries[0].title.toLowerCase()).toContain('psycho-pass')
  }, 15_000)

  it('TMDB returns collection parts when TMDB_READ_ACCESS_TOKEN is configured', async () => {
    const token = env.TMDB_READ_ACCESS_TOKEN?.trim()
    if (!token) {
      throw new Error('TMDB_READ_ACCESS_TOKEN is missing in .env')
    }

    const result = await resolveFranchiseOrder({
      title: 'John Wick',
      type: 'movie',
      tmdbId: 245891,
      tmdbToken: token,
    })
    expect(result.source).toBe('tmdb')
    expect(result.entries.length).toBeGreaterThanOrEqual(3)
    expect(result.entries[0].title).toBe('John Wick')
  }, 15_000)

  it('Trakt public movie endpoint returns expected metadata and tmdb id', async () => {
    const clientId = env.VITE_TRAKT_CLIENT_ID?.trim()
    if (!clientId) {
      throw new Error('VITE_TRAKT_CLIENT_ID is missing in .env')
    }

    const response = await fetch('https://api.trakt.tv/movies/john-wick-2014?extended=full', {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Next-Reel-Contract-Test/1.0',
        'trakt-api-key': clientId,
        'trakt-api-version': '2',
      },
    })
    expect(response.ok).toBe(true)
    const movie = (await response.json()) as { title?: string; year?: number; ids?: { tmdb?: number } }
    expect(movie.title).toBe('John Wick')
    expect(typeof movie.ids?.tmdb).toBe('number')
  }, 15_000)

  it('OpenRouter responds with valid tool_calls or message content shape', async () => {
    const apiKey = env.OPENROUTER_API_KEY?.trim()
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY is missing in .env')
    }

    const model = env.OPENROUTER_MODEL?.trim() || 'openai/gpt-5.4-mini'
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: 40,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      }),
    })
    expect(response.ok).toBe(true)
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> }
    expect(typeof data.choices?.[0]?.message?.content).toBe('string')
  }, 20_000)
})
