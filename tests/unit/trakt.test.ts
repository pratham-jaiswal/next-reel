import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/library-cache', () => ({
  readTraktDataCache: vi.fn().mockResolvedValue(null),
  writeTraktDataCache: vi.fn().mockResolvedValue(undefined),
}))

import {
  disconnectTrakt,
  fetchTraktLibrary,
  fetchTraktMediaDetails,
  fetchTraktShowProgress,
  fetchTraktShowSummary,
  hasTraktSession,
} from '../../src/lib/trakt'

function createStorageMock() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  }
}

describe('trakt client library & progress helpers', () => {
  let storage: ReturnType<typeof createStorageMock>

  beforeEach(() => {
    storage = createStorageMock()
    storage.setItem(
      'next-reel.trakt.tokens',
      JSON.stringify({
        access_token: 'tok-abc',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'ref-xyz',
        scope: 'public',
        created_at: Math.floor(Date.now() / 1000),
      }),
    )
    vi.stubGlobal('sessionStorage', storage)
    vi.stubGlobal('window', { sessionStorage: storage, location: { search: '' } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('tracks session state and disconnects cleanly', () => {
    expect(hasTraktSession()).toBe(true)
    disconnectTrakt()
    expect(hasTraktSession()).toBe(false)
  })

  it('fetches watchlist and watched library across movies and shows', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input))
      if (url.includes('/sync/watchlist/movies')) {
        return new Response(JSON.stringify([{ movie: { title: 'Dune', ids: { trakt: 1 } } }]), { status: 200 })
      }
      if (url.includes('/sync/watched/shows')) {
        return new Response(JSON.stringify([{ show: { title: 'Severance', ids: { trakt: 2 } } }]), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }))

    const library = await fetchTraktLibrary()
    expect(library.watchlist).toHaveLength(1)
    expect(library.watched).toHaveLength(1)
  })

  it('fetches show summary, show progress, and media details', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input))
      if (url.includes('/shows/501/progress/watched')) {
        return new Response(JSON.stringify({ aired: 33, completed: 33, seasons: [] }), { status: 200 })
      }
      if (url.includes('/shows/501/seasons')) {
        return new Response(JSON.stringify([{ number: 0, aired_episodes: 1 }, { number: 1, aired_episodes: 22 }]), { status: 200 })
      }
      if (url.includes('/shows/501/people')) {
        return new Response(JSON.stringify({ cast: [], crew: {} }), { status: 200 })
      }
      if (url.includes('/shows/501')) {
        return new Response(JSON.stringify({ title: 'Psycho-Pass', ids: { trakt: 501 } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    const summary = await fetchTraktShowSummary(501)
    expect(summary).toEqual({ season_count: 1, episode_count: 22 })

    const progress = await fetchTraktShowProgress(501)
    expect(progress.completed).toBe(33)

    const details = await fetchTraktMediaDetails('show', 501)
    expect(details.media.title).toBe('Psycho-Pass')
    expect(details.seasonSummary?.episode_count).toBe(22)
  })
})
