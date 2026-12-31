import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearTraktDataCaches,
  getCachedPoster,
  readLibraryCache,
  readTraktDataCache,
  writeLibraryCache,
  writeTraktDataCache,
} from '../../src/lib/library-cache'

function createFakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>()

  function makeRequest<T>(executor: () => T) {
    const req: {
      result?: T
      error?: unknown
      onsuccess?: () => void
      onerror?: () => void
    } = {}
    queueMicrotask(() => {
      try {
        req.result = executor()
        req.onsuccess?.()
      } catch (err) {
        req.error = err
        req.onerror?.()
      }
    })
    return req
  }

  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => {
      stores.set(name, new Map())
    },
    transaction: (storeNames: string | string[]) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames]
      const tx: {
        oncomplete?: () => void
        onerror?: () => void
        onabort?: () => void
        error?: unknown
        objectStore: (name: string) => {
          get: (key: string) => ReturnType<typeof makeRequest>
          put: (record: { key?: string; url?: string }) => ReturnType<typeof makeRequest>
          clear: () => ReturnType<typeof makeRequest>
        }
      } = {
        objectStore: (name: string) => {
          if (!stores.has(name)) stores.set(name, new Map())
          const map = stores.get(name)!
          return {
            get: (key: string) => makeRequest(() => map.get(key)),
            put: (record: { key?: string; url?: string }) => {
              const req = makeRequest(() => {
                const k = record.key ?? record.url ?? 'default'
                map.set(k, record)
                return k
              })
              queueMicrotask(() => tx.oncomplete?.())
              return req
            },
            clear: () => {
              const req = makeRequest(() => {
                map.clear()
                return undefined
              })
              queueMicrotask(() => tx.oncomplete?.())
              return req
            },
          }
        },
      }
      void names
      return tx
    },
  }

  return {
    open: () => {
      const req: {
        result: typeof db
        error?: unknown
        onupgradeneeded?: () => void
        onsuccess?: () => void
        onerror?: () => void
      } = { result: db }
      queueMicrotask(() => {
        req.onupgradeneeded?.()
        req.onsuccess?.()
      })
      return req
    },
    stores,
  }
}

describe('library-cache IndexedDB helpers', () => {
  let fakeDb: ReturnType<typeof createFakeIndexedDb>

  beforeEach(() => {
    fakeDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', { open: fakeDb.open })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('writes and reads library cache, and returns null when expired', async () => {
    const library = { watchlist: [], watched: [] }
    await writeLibraryCache(library)
    const cached = await readLibraryCache()
    expect(cached?.value).toEqual(library)

    // Simulate expired entry (> 24h)
    const store = [...fakeDb.stores.values()][0]!
    const existing = [...store.values()][0] as { savedAt: number }
    existing.savedAt = Date.now() - 25 * 60 * 60 * 1000
    expect(await readLibraryCache()).toBeNull()
  })

  it('writes, reads, and clears trakt data caches', async () => {
    await writeTraktDataCache('show-progress:501', { aired: 10, completed: 5 })
    expect(await readTraktDataCache('show-progress:501')).toEqual({ aired: 10, completed: 5 })

    await clearTraktDataCaches()
    expect(await readTraktDataCache('show-progress:501')).toBeNull()
  })

  it('fetches, caches, and validates poster images', async () => {
    const blob = new Blob(['img-bytes'], { type: 'image/jpeg' })
    const fetchMock = vi.fn().mockResolvedValue(new Response(blob, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await getCachedPoster('media.trakt.tv/images/posters/abc.jpg')
    expect(first.type).toBe('image/jpeg')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Second call hits IndexedDB cache without fetching
    const second = await getCachedPoster('https://media.trakt.tv/images/posters/abc.jpg')
    expect(second.type).toBe('image/jpeg')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Non-image response throws
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not-img', { status: 200, headers: { 'Content-Type': 'text/plain' } })))
    await expect(getCachedPoster('https://media.trakt.tv/images/posters/bad.txt')).rejects.toThrow('Poster response was not an image.')
  })
})
