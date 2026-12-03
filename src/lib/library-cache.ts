import type { TraktLibrary } from './trakt'

const DATABASE_NAME = 'next-reel'
const DATABASE_VERSION = 3
const STORE_NAME = 'library-cache'
const POSTER_STORE_NAME = 'poster-cache'
const DATA_STORE_NAME = 'trakt-data-cache'
const LIBRARY_KEY = 'trakt-library'

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000

interface LibraryRecord {
  key: string
  value: TraktLibrary
  savedAt: number
}

interface DataRecord {
  key: string
  value: unknown
  savedAt: number
}

interface PosterRecord {
  url: string
  blob: Blob
  savedAt: number
}

let databasePromise: Promise<IDBDatabase> | null = null
const posterLoads = new Map<string, Promise<Blob>>()

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)

    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'key' })
      }
      if (!database.objectStoreNames.contains(POSTER_STORE_NAME)) {
        database.createObjectStore(POSTER_STORE_NAME, { keyPath: 'url' })
      }
      if (!database.objectStoreNames.contains(DATA_STORE_NAME)) {
        database.createObjectStore(DATA_STORE_NAME, { keyPath: 'key' })
      }
    }

    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Library cache is blocked.'))
  }).catch((error: unknown) => {
    databasePromise = null
    throw error
  })

  databasePromise = opening
  return opening
}

export async function readLibraryCache(): Promise<LibraryRecord | null> {
  const database = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const request = transaction.objectStore(STORE_NAME).get(LIBRARY_KEY)
    request.onsuccess = () => {
      const record = request.result as LibraryRecord | undefined
      if (!record || Date.now() - record.savedAt >= CACHE_TTL_MS) {
        resolve(null)
        return
      }
      resolve(record)
    }
    request.onerror = () => reject(request.error)
  })
}

export async function writeLibraryCache(value: TraktLibrary): Promise<void> {
  const database = await openDatabase()

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).put({
      key: LIBRARY_KEY,
      value,
      savedAt: Date.now(),
    } satisfies LibraryRecord)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

function normalizePosterUrl(imagePath: string): string {
  const source = imagePath.startsWith('//')
    ? `https:${imagePath}`
    : imagePath.startsWith('https://')
      ? imagePath
      : `https://${imagePath}`
  const url = new URL(source)

  if (url.protocol !== 'https:' || !url.hostname.endsWith('.trakt.tv')) {
    throw new Error('Unsupported poster image host.')
  }

  return url.href
}

async function loadPosterBlob(url: string): Promise<Blob> {
  const database = await openDatabase()
  const posterRecord = await new Promise<PosterRecord | null>((resolve, reject) => {
    const request = database
      .transaction(POSTER_STORE_NAME, 'readonly')
      .objectStore(POSTER_STORE_NAME)
      .get(url)
    request.onsuccess = () => resolve((request.result as PosterRecord | undefined) ?? null)
    request.onerror = () => reject(request.error)
  })

  if (posterRecord && Date.now() - posterRecord.savedAt < CACHE_TTL_MS * 30) {
    return posterRecord.blob
  }

  const response = await fetch(url, { mode: 'cors', credentials: 'omit' })
  if (!response.ok) throw new Error(`Poster request failed (${response.status}).`)

  const blob = await response.blob()
  if (!blob.type.startsWith('image/')) throw new Error('Poster response was not an image.')

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(POSTER_STORE_NAME, 'readwrite')
    transaction.objectStore(POSTER_STORE_NAME).put({ url, blob, savedAt: Date.now() } satisfies PosterRecord)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })

  return blob
}

export async function readTraktDataCache<T>(key: string): Promise<T | null> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(DATA_STORE_NAME, 'readonly')
    const request = transaction.objectStore(DATA_STORE_NAME).get(key)
    request.onsuccess = () => {
      const record = request.result as DataRecord | undefined
      if (!record || Date.now() - record.savedAt >= CACHE_TTL_MS) {
        resolve(null)
        return
      }
      resolve(record.value as T)
    }
    request.onerror = () => reject(request.error)
  })
}

export async function writeTraktDataCache<T>(key: string, value: T): Promise<void> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(DATA_STORE_NAME, 'readwrite')
    transaction.objectStore(DATA_STORE_NAME).put({ key, value, savedAt: Date.now() } satisfies DataRecord)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function clearTraktDataCaches(): Promise<void> {
  const database = await openDatabase()
  await Promise.all([
    new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(DATA_STORE_NAME, 'readwrite')
      transaction.objectStore(DATA_STORE_NAME).clear()
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    }),
    new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(POSTER_STORE_NAME, 'readwrite')
      transaction.objectStore(POSTER_STORE_NAME).clear()
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    }),
  ])
}

export function getCachedPoster(imagePath: string): Promise<Blob> {
  const url = normalizePosterUrl(imagePath)
  const inFlight = posterLoads.get(url)
  if (inFlight) return inFlight

  const loading = loadPosterBlob(url).finally(() => posterLoads.delete(url))
  posterLoads.set(url, loading)
  return loading
}