import { readTraktDataCache, writeTraktDataCache } from './library-cache'

const AUTH_URL = 'https://auth.trakt.tv'
const TOKEN_STORAGE_KEY = 'next-reel.trakt.tokens'
const STATE_STORAGE_KEY = 'next-reel.trakt.state'
const VERIFIER_STORAGE_KEY = 'next-reel.trakt.verifier'
const PAGE_SIZE = 100

export type TraktMediaType = 'movie' | 'show'
export type TraktListType = 'movies' | 'shows'

export interface TraktMedia {
  title: string
  year?: number | null
  genres?: string[]
  rating?: number
  votes?: number
  runtime?: number
  overview?: string | null
  certification?: string | null
  tagline?: string | null
  released?: string | null
  status?: string | null
  network?: string | null
  country?: string | null
  language?: string | null
  trailer?: string | null
  homepage?: string | null
  season_count?: number
  episode_count?: number
  images?: {
    poster?: string[]
  }
  ids: {
    trakt: number
    slug?: string
    tmdb?: number
    imdb?: string
  }
}

export interface TraktPersonCredit {
  character?: string
  job?: string
  person: {
    name: string
    ids: { trakt: number }
    images?: { headshot?: string[] }
  }
}

export interface TraktPeople {
  cast: TraktPersonCredit[]
  crew: {
    directing?: TraktPersonCredit[]
    production?: TraktPersonCredit[]
    writing?: TraktPersonCredit[]
  }
}

export interface TraktSeasonSummary {
  season_count: number
  episode_count: number
}

export interface TraktShowProgress {
  aired: number
  completed: number
  last_watched_at?: string | null
  seasons: Array<{
    number: number
    aired: number
    completed: number
  }>
  next_episode?: {
    season: number
    number: number
    title?: string | null
  } | null
}

export interface TraktMediaDetails {
  media: TraktMedia
  people: TraktPeople
  seasonSummary?: TraktSeasonSummary
}

export interface TraktLibraryItem {
  type?: TraktMediaType
  rank?: number
  id?: number
  listed_at?: string
  last_watched_at?: string
  plays?: number
  my_rating?: number | null
  movie?: TraktMedia
  show?: TraktMedia
}

export interface TraktLibrary {
  watchlist: TraktLibraryItem[]
  watched: TraktLibraryItem[]
}

interface TraktTokens {
  access_token: string
  token_type: string
  expires_in: number
  refresh_token: string
  scope: string
  created_at: number
}

interface TraktErrorBody {
  error?: string
  error_description?: string
  message?: string
}

export class TraktRequestError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'TraktRequestError'
    this.status = status
  }
}

let tokenRefreshInFlight: Promise<string> | null = null
let authorizationInFlight: Promise<void> | null = null

function clientId(): string {
  return import.meta.env.VITE_TRAKT_CLIENT_ID?.trim() ?? ''
}

function getRedirectUri(): string {
  const configuredUri = import.meta.env.VITE_TRAKT_REDIRECT_URI?.trim()
  const redirectUri = new URL('/callback', window.location.origin).toString()

  if (!redirectUri.startsWith('https://')) {
    throw new Error('Trakt sign-in requires the app to be served over HTTPS.')
  }

  if (configuredUri && configuredUri !== redirectUri) {
    throw new Error(
      'VITE_TRAKT_REDIRECT_URI must match this host with the /callback path and the URI registered in your Trakt app.',
    )
  }

  return redirectUri
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function randomUrlSafeString(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  )
  return encodeBase64Url(new Uint8Array(digest))
}

function saveTokens(tokens: TraktTokens): void {
  sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(tokens))
}

function readTokens(): TraktTokens | null {
  const storedTokens = sessionStorage.getItem(TOKEN_STORAGE_KEY)
  if (!storedTokens) return null

  try {
    return JSON.parse(storedTokens) as TraktTokens
  } catch {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY)
    return null
  }
}

function clearAuthorizationState(): void {
  sessionStorage.removeItem(STATE_STORAGE_KEY)
  sessionStorage.removeItem(VERIFIER_STORAGE_KEY)
}

function clearTokens(): void {
  sessionStorage.removeItem(TOKEN_STORAGE_KEY)
}

async function readError(response: Response): Promise<TraktRequestError> {
  let message = `Trakt request failed (${response.status}).`
  try {
    const body = (await response.json()) as TraktErrorBody
    message = body.error_description || body.message || body.error || message
  } catch {
    // Keep the status-based message when the response has no JSON body.
  }
  return new TraktRequestError(message, response.status)
}

async function requestToken(
  payload: Record<string, string>,
): Promise<TraktTokens> {
  const response = await fetch(`${AUTH_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  if (!response.ok) throw await readError(response)
  return (await response.json()) as TraktTokens
}

export function hasTraktSession(): boolean {
  return readTokens() !== null
}

export function disconnectTrakt(): void {
  clearTokens()
  clearAuthorizationState()
}

export function getTraktCallback(): {
  code: string | null
  state: string | null
  error: string | null
} {
  const params = new URLSearchParams(window.location.search)
  return {
    code: params.get('code'),
    state: params.get('state'),
    error: params.get('error_description') || params.get('error'),
  }
}

export function clearTraktCallback(): void {
  window.history.replaceState({}, document.title, '/')
}

export async function beginTraktAuthorization(): Promise<void> {
  const configuredClientId = clientId()
  if (!configuredClientId) {
    throw new Error('Add VITE_TRAKT_CLIENT_ID to your local .env file first.')
  }

  const redirectUri = getRedirectUri()
  const verifier = randomUrlSafeString()
  const state = randomUrlSafeString()
  const challenge = await createCodeChallenge(verifier)

  sessionStorage.setItem(VERIFIER_STORAGE_KEY, verifier)
  sessionStorage.setItem(STATE_STORAGE_KEY, state)

  const authorizeUrl = new URL('/oauth/authorize', AUTH_URL)
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: configuredClientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()

  window.location.assign(authorizeUrl)
}

async function exchangeAuthorizationCode(
  code: string,
  returnedState: string,
): Promise<void> {
  const expectedState = sessionStorage.getItem(STATE_STORAGE_KEY)
  const verifier = sessionStorage.getItem(VERIFIER_STORAGE_KEY)
  if (!expectedState || returnedState !== expectedState || !verifier) {
    clearAuthorizationState()
    throw new Error('Trakt sign-in could not be verified. Please try again.')
  }

  try {
    const tokens = await requestToken({
      code,
      client_id: clientId(),
      redirect_uri: getRedirectUri(),
      grant_type: 'authorization_code',
      code_verifier: verifier,
    })
    saveTokens(tokens)
  } finally {
    clearAuthorizationState()
  }
}

export function completeTraktAuthorization(
  code: string,
  returnedState: string,
): Promise<void> {
  if (authorizationInFlight) return authorizationInFlight

  authorizationInFlight = exchangeAuthorizationCode(code, returnedState).finally(
    () => {
      authorizationInFlight = null
    },
  )
  return authorizationInFlight
}

async function refreshAccessToken(expectedAccessToken: string): Promise<string> {
  const currentTokens = readTokens()
  if (!currentTokens) throw new Error('Connect your Trakt account to continue.')
  if (currentTokens.access_token !== expectedAccessToken) {
    return currentTokens.access_token
  }
  if (tokenRefreshInFlight) return tokenRefreshInFlight

  tokenRefreshInFlight = requestToken({
    refresh_token: currentTokens.refresh_token,
    client_id: clientId(),
    redirect_uri: getRedirectUri(),
    grant_type: 'refresh_token',
  })
    .then((tokens) => {
      saveTokens(tokens)
      return tokens.access_token
    })
    .catch((error: unknown) => {
      if (error instanceof TraktRequestError && error.status === 400) {
        clearTokens()
        throw new Error('Trakt sign-in expired. Connect your account again.')
      }
      throw error
    })
    .finally(() => {
      tokenRefreshInFlight = null
    })

  return tokenRefreshInFlight
}

async function getValidAccessToken(): Promise<string> {
  const tokens = readTokens()
  if (!tokens) throw new Error('Connect your Trakt account to continue.')

  const expiresAt = (tokens.created_at + tokens.expires_in) * 1000
  if (Date.now() < expiresAt - 60_000) return tokens.access_token
  return refreshAccessToken(tokens.access_token)
}

async function fetchApiPage<T>(path: string): Promise<T> {
  let accessToken = await getValidAccessToken()

  const sendRequest = (token: string) =>
    fetch(`/api/trakt?path=${encodeURIComponent(path)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'trakt-api-key': clientId(),
        'trakt-api-version': '2',
      },
    })

  let response = await sendRequest(accessToken)
  if (response.status === 401) {
    accessToken = await refreshAccessToken(accessToken)
    response = await sendRequest(accessToken)
  }

  if (!response.ok) throw await readError(response)
  if (response.status === 204) return [] as T
  return (await response.json()) as T
}

async function fetchAllPages(path: string): Promise<TraktLibraryItem[]> {
  const items: TraktLibraryItem[] = []

  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const pageItems = await fetchApiPage<TraktLibraryItem[]>(
      `${path}${separator}page=${page}&limit=${PAGE_SIZE}`,
    )
    items.push(...pageItems)
    if (pageItems.length < PAGE_SIZE) return items
  }
}

export async function fetchTraktShowSummary(id: number): Promise<TraktSeasonSummary> {
  const cacheKey = `show-summary:${id}`
  const cached = await readTraktDataCache<TraktSeasonSummary>(cacheKey)
  if (cached) return cached

  interface TraktSeason {
    number: number
    episode_count?: number
    aired_episodes?: number
  }

  const [media, seasons] = await Promise.all([
    fetchApiPage<TraktMedia>(`/shows/${id}?extended=full`),
    fetchApiPage<TraktSeason[]>(`/shows/${id}/seasons?extended=full`),
  ])

  const regularSeasons = seasons.filter((season) => season.number > 0)
  const episode_count = regularSeasons.reduce(
    (total, season) => total + (season.aired_episodes ?? season.episode_count ?? 0),
    0,
  )

  const summary = {
    season_count: media.season_count ?? regularSeasons.length,
    episode_count: media.episode_count ?? episode_count,
  }
  await writeTraktDataCache(cacheKey, summary).catch(() => undefined)
  return summary
}

export async function fetchTraktShowProgress(id: number): Promise<TraktShowProgress> {
  const cacheKey = `show-progress:${id}`
  const cached = await readTraktDataCache<TraktShowProgress>(cacheKey)
  if (cached) return cached

  const progress = await fetchApiPage<TraktShowProgress>(`/shows/${id}/progress/watched`)
  await writeTraktDataCache(cacheKey, progress).catch(() => undefined)
  return progress
}

export async function fetchTraktMediaDetails(
  type: TraktMediaType,
  id: number,
): Promise<TraktMediaDetails> {
  const cacheKey = `media-details:${type}:${id}`
  const cached = await readTraktDataCache<TraktMediaDetails>(cacheKey)
  if (cached) return cached

  const pluralType = type === 'movie' ? 'movies' : 'shows'
  const [media, people, seasonSummary] = await Promise.all([
    fetchApiPage<TraktMedia>(`/${pluralType}/${id}?extended=full`),
    fetchApiPage<TraktPeople>(`/${pluralType}/${id}/people?extended=images`),
    type === 'show' ? fetchTraktShowSummary(id) : Promise.resolve(undefined),
  ])

  const details = { media, people, seasonSummary }
  await writeTraktDataCache(cacheKey, details).catch(() => undefined)
  return details
}

export async function fetchTraktLibrary(): Promise<TraktLibrary> {
  const [watchlistMovies, watchlistShows, watchedMovies, watchedShows] =
    await Promise.all([
      fetchAllPages('/sync/watchlist/movies/rank/asc?extended=full'),
      fetchAllPages('/sync/watchlist/shows/rank/asc?extended=full'),
      fetchAllPages('/sync/watched/movies?extended=full'),
      fetchAllPages('/sync/watched/shows?extended=full'),
    ])

  return {
    watchlist: [...watchlistMovies, ...watchlistShows],
    watched: [...watchedMovies, ...watchedShows],
  }
}