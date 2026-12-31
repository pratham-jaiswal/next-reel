import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TraktLibrary, TraktShowProgress } from '../../src/lib/trakt'

const showProgressById = new Map<number, TraktShowProgress>()

vi.mock('../../src/lib/library-cache', () => ({
  readTraktDataCache: vi.fn().mockResolvedValue(null),
  writeTraktDataCache: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/lib/trakt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/trakt')>()
  return {
    ...actual,
    fetchTraktShowProgress: vi.fn(async (id: number) => {
      const progress = showProgressById.get(id)
      if (!progress) throw new Error('Missing mock progress')
      return progress
    }),
  }
})

import { requestOpenRouterChat } from '../../src/lib/openrouter-chat'

const sampleLibrary: TraktLibrary = {
  watchlist: [
    {
      rank: 1,
      movie: { title: 'PSYCHO-PASS: Providence', year: 2023, rating: 7.4, runtime: 120, genres: ['anime', 'sci-fi'], ids: { trakt: 901 } },
    },
    {
      rank: 2,
      show: { title: 'Severance', year: 2022, rating: 8.7, runtime: 50, genres: ['drama', 'sci-fi'], ids: { trakt: 902 } },
    },
  ],
  watched: [
    {
      show: { title: 'Psycho-Pass', year: 2012, rating: 8.2, runtime: 24, genres: ['anime', 'crime'], ids: { trakt: 501 } },
    },
    {
      movie: { title: 'PSYCHO-PASS: The Movie', year: 2015, rating: 7.5, runtime: 113, genres: ['anime', 'sci-fi'], ids: { trakt: 502 } },
    },
  ],
}

describe('openrouter-chat agent tools & compaction', () => {
  beforeEach(() => {
    vi.stubGlobal('window', globalThis)
    showProgressById.clear()
    showProgressById.set(501, {
      aired: 41,
      completed: 33,
      seasons: [
        { number: 0, aired: 1, completed: 0 },
        { number: 1, aired: 22, completed: 22 },
        { number: 2, aired: 11, completed: 11 },
        { number: 3, aired: 8, completed: 0 },
      ],
      next_episode: { season: 3, number: 1, title: 'Laelaps Calling' },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('browses across both watchlist and watched regardless of active UI tab', async () => {
    const toolResults: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/chat') {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: string }> }
        const toolMsg = body.messages.find((m) => m.role === 'tool')
        if (!toolMsg) {
          return new Response(JSON.stringify({
            toolCalls: [{
              id: 'call_1',
              type: 'function',
              function: { name: 'browse_titles', arguments: JSON.stringify({ list: 'all', media: 'all', limit: 10 }) },
            }],
          }), { status: 200 })
        }
        toolResults.push(JSON.parse(toolMsg.content ?? '{}') as Record<string, unknown>)
        return new Response(JSON.stringify({ reply: 'Done' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestOpenRouterChat('Check everything', {
      view: 'watchlist',
      media: 'movies',
      library: sampleLibrary,
      history: [],
    })

    expect(result.reply).toBe('Done')
    expect(toolResults[0].total).toBe(4)
    const returned = toolResults[0].returned as Array<{ title: string; list: string }>
    expect(returned.some((entry) => entry.list === 'watched')).toBe(true)
    expect(returned.some((entry) => entry.list === 'watchlist')).toBe(true)
  })

  it('maps seasons and avoids false substring matches in check_watch_order', async () => {
    let watchOrderOutput: Record<string, unknown> | null = null

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/franchise') {
        return new Response(JSON.stringify({
          source: 'anilist',
          franchiseName: 'PSYCHO-PASS',
          entries: [
            { title: 'PSYCHO-PASS', type: 'show', year: 2012, releaseDate: '2012-10-12' },
            { title: 'PSYCHO-PASS 2', type: 'show', year: 2014, releaseDate: '2014-10-10' },
            { title: 'PSYCHO-PASS: The Movie', type: 'movie', year: 2015, releaseDate: '2015-01-09' },
            { title: 'PSYCHO-PASS: Sinners of the System 1 - Crime and Punishment', type: 'movie', year: 2019, releaseDate: '2019-01-25' },
            { title: 'PSYCHO-PASS 3', type: 'show', year: 2019, releaseDate: '2019-10-24' },
            { title: 'PSYCHO-PASS: Providence', type: 'movie', year: 2023, releaseDate: '2023-05-12' },
          ],
        }), { status: 200 })
      }

      if (url === '/api/chat') {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: string }> }
        const toolMsg = body.messages.find((m) => m.role === 'tool')
        if (!toolMsg) {
          return new Response(JSON.stringify({
            toolCalls: [{
              id: 'call_order',
              type: 'function',
              function: { name: 'check_watch_order', arguments: JSON.stringify({ title: 'Psycho-Pass', type: 'show' }) },
            }],
          }), { status: 200 })
        }
        watchOrderOutput = JSON.parse(toolMsg.content ?? '{}') as Record<string, unknown>
        return new Response(JSON.stringify({ reply: 'Watch Sinners of the System 1 next.' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestOpenRouterChat('What should I watch next in Psycho-Pass?', {
      view: 'watchlist',
      media: 'movies',
      library: sampleLibrary,
      history: [],
    })

    expect(result.reply).toContain('Sinners of the System 1')
    expect(watchOrderOutput).not.toBeNull()
    expect((watchOrderOutput!.nextUp as { title: string }).title).toBe(
      'PSYCHO-PASS: Sinners of the System 1 - Crime and Punishment',
    )
    const timeline = watchOrderOutput!.timeline as Array<{ title: string; status: string }>
    expect(timeline.find((e) => e.title === 'PSYCHO-PASS')?.status).toBe('watched')
    expect(timeline.find((e) => e.title === 'PSYCHO-PASS 2')?.status).toBe('watched')
    expect(timeline.find((e) => e.title === 'PSYCHO-PASS: The Movie')?.status).toBe('watched')
    expect(timeline.find((e) => e.title === 'PSYCHO-PASS 3')?.status).toBe('unwatched')
  })

  it('auto-compacts older messages once history reaches threshold', async () => {
    const history = Array.from({ length: 10 }, (_, index) => ({
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `Turn ${index + 1}: avoid horror`,
    }))

    const requests: Array<{ mode?: string; summary?: string; messages?: unknown[] }> = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { mode?: string; summary?: string; messages?: unknown[] }
      requests.push(body)
      if (body.mode === 'compact') {
        return new Response(JSON.stringify({ reply: '- User avoids horror' }), { status: 200 })
      }
      return new Response(JSON.stringify({ reply: 'Try Zootopia.' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await requestOpenRouterChat('Recommend a movie', {
      view: 'watchlist',
      media: 'movies',
      library: sampleLibrary,
      history,
      summary: '',
      compactedCount: 0,
    })

    expect(requests[0].mode).toBe('compact')
    expect(requests[1].mode).toBe('chat')
    expect(requests[1].summary).toBe('- User avoids horror')
    expect(result.summary).toBe('- User avoids horror')
    expect(result.compactedCount).toBe(4)
  })
})
