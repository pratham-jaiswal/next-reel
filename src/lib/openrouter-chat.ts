import {
  fetchTraktMediaDetails,
  fetchTraktShowProgress,
  type TraktLibrary,
  type TraktLibraryItem,
  type TraktMedia,
  type TraktMediaDetails,
  type TraktShowProgress,
} from './trakt'

export type ChatHistoryItem = {
  role: 'assistant' | 'user'
  text: string
}

export interface OpenRouterChatContext {
  view: 'watchlist' | 'watched'
  media: 'movies' | 'shows'
  library: TraktLibrary
  history: ChatHistoryItem[]
  summary?: string
  compactedCount?: number
}

export interface OpenRouterChatResult {
  reply: string
  summary: string
  compactedCount: number
}

type LibraryListName = 'watchlist' | 'watched'

type TaggedLibraryItem = {
  list: LibraryListName
  item: TraktLibraryItem
}

export type AgentToolCall = {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

function compactTitle(entry: TaggedLibraryItem) {
  const { item, list } = entry
  const media = item.movie ?? item.show
  return {
    title: media?.title ?? 'Untitled',
    list,
    type: item.show ? 'show' : 'movie',
    year: media?.year ?? null,
    rating: media?.rating ?? null,
    personalRating: item.my_rating ?? null,
    runtime: media?.runtime ?? null,
    certification: media?.certification ?? null,
    genres: media?.genres ?? [],
  }
}

const titleDetailsCache = new Map<string, Promise<TraktMediaDetails>>()

function getTitleDetails(item: TraktLibraryItem): Promise<TraktMediaDetails> | null {
  const media = item.movie ?? item.show
  if (!media) return null
  const key = `${item.show ? 'show' : 'movie'}-${media.ids.trakt}`
  let pending = titleDetailsCache.get(key)
  if (!pending) {
    pending = fetchTraktMediaDetails(item.show ? 'show' : 'movie', media.ids.trakt)
    titleDetailsCache.set(key, pending)
  }
  return pending
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function normalizedName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function personNameMatches(value: string, filter: string): boolean {
  const normalizedValue = normalizedName(value)
  const normalizedFilter = normalizedName(filter)
  if (!normalizedValue || !normalizedFilter) return false
  const filterWords = normalizedFilter.split(/\s+/)
  return filterWords.every((word) => normalizedValue.split(/\s+/).some((nameWord) => nameWord.includes(word)))
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function filterLibraryEntries(
  library: TraktLibrary,
  args: Record<string, unknown>,
): { listFilter: 'watchlist' | 'watched' | 'all'; mediaFilter: 'movies' | 'shows' | 'all'; entries: TaggedLibraryItem[] } {
  const listArg = text(args.list)
  const listFilter: 'watchlist' | 'watched' | 'all' =
    listArg === 'watchlist' || listArg === 'watched' ? listArg : 'all'

  const mediaArg = text(args.media)
  const mediaFilter: 'movies' | 'shows' | 'all' =
    mediaArg === 'movies' || mediaArg === 'shows' ? mediaArg : 'all'

  const rawEntries: TaggedLibraryItem[] = []
  if (listFilter === 'all' || listFilter === 'watchlist') {
    for (const item of library.watchlist) rawEntries.push({ list: 'watchlist', item })
  }
  if (listFilter === 'all' || listFilter === 'watched') {
    for (const item of library.watched) rawEntries.push({ list: 'watched', item })
  }

  const entries = rawEntries.filter(({ item }) => {
    if (mediaFilter === 'movies') return Boolean(item.movie)
    if (mediaFilter === 'shows') return Boolean(item.show)
    return Boolean(item.movie || item.show)
  })

  return { listFilter, mediaFilter, entries }
}

const franchiseCache = new Map<string, Promise<FranchiseLookupResponse>>()

interface FranchiseEntryResponse {
  title: string
  type: 'movie' | 'show'
  year: number | null
  releaseDate: string | null
  tmdbId?: number
  anilistId?: number
}

interface FranchiseLookupResponse {
  source: 'anilist' | 'tmdb' | 'none'
  franchiseName: string | null
  entries: FranchiseEntryResponse[]
}

function fetchFranchiseOrder(title: string, type: 'movie' | 'show', tmdbId?: number): Promise<FranchiseLookupResponse> {
  const key = `${type}:${normalizedName(title)}:${tmdbId ?? ''}`
  let pending = franchiseCache.get(key)
  if (!pending) {
    pending = fetch('/api/franchise', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, type, tmdbId }),
    })
      .then(async (response) => {
        if (!response.ok) return { source: 'none' as const, franchiseName: null, entries: [] }
        return (await response.json()) as FranchiseLookupResponse
      })
      .catch(() => ({ source: 'none' as const, franchiseName: null, entries: [] }))
    franchiseCache.set(key, pending)
  }
  return pending
}

function findLibraryMatch(
  items: TraktLibraryItem[],
  entry: { title: string; type?: 'movie' | 'show'; year?: number | null; tmdbId?: number },
): TraktLibraryItem | undefined {
  const typedItems = items.filter((item) => {
    if (entry.type === 'movie') return Boolean(item.movie)
    if (entry.type === 'show') return Boolean(item.show)
    return Boolean(item.movie || item.show)
  })

  if (entry.tmdbId) {
    const byTmdb = typedItems.find((item) => {
      const media = item.movie ?? item.show
      return media?.ids.tmdb === entry.tmdbId
    })
    if (byTmdb) return byTmdb
  }

  const targetTitle = normalizedName(entry.title)
  if (!targetTitle) return undefined

  const exactMatch = typedItems.find((item) => {
    const media = item.movie ?? item.show
    if (!media) return false
    if (normalizedName(media.title) !== targetTitle) return false
    if (entry.year && media.year && Math.abs(entry.year - media.year) > 1) return false
    return true
  })
  if (exactMatch) return exactMatch

  // Fuzzy fallback only when release years match (within 1 year) and most title tokens overlap,
  // so a short base title like "Psycho-Pass" never matches a longer sequel title.
  if (!entry.year) return undefined
  const targetTokens = new Set(targetTitle.split(/\s+/).filter(Boolean))
  return typedItems.find((item) => {
    const media = item.movie ?? item.show
    if (!media || !media.year || Math.abs(entry.year! - media.year) > 1) return false
    const mediaTokens = new Set(normalizedName(media.title).split(/\s+/).filter(Boolean))
    if (mediaTokens.size === 0 || targetTokens.size === 0) return false
    const shared = [...targetTokens].filter((token) => mediaTokens.has(token)).length
    const overlap = shared / Math.max(targetTokens.size, mediaTokens.size)
    return overlap >= 0.75
  })
}

function compactSeasons(seasons: TraktShowProgress['seasons']) {
  return seasons
    .filter((season) => season.number > 0)
    .map((season) => ({
      number: season.number,
      aired: season.aired,
      completed: season.completed,
    }))
}

async function getShowProgressSafe(traktId: number): Promise<TraktShowProgress | null> {
  try {
    return await fetchTraktShowProgress(traktId)
  } catch {
    return null
  }
}

async function executeLibraryTool(library: TraktLibrary, name: string, rawArguments: string): Promise<string> {
  let args: Record<string, unknown> = {}
  try {
    args = JSON.parse(rawArguments) as Record<string, unknown>
  } catch {
    return JSON.stringify({ error: 'Invalid tool arguments' })
  }

  const limit = typeof args.limit === 'number'
    ? Math.min(Math.max(Math.round(args.limit), 1), 20)
    : 10

  const { listFilter, mediaFilter, entries } = filterLibraryEntries(library, args)

  if (name === 'browse_titles') {
    const offset = typeof args.offset === 'number'
      ? Math.min(Math.max(Math.round(args.offset), 0), entries.length)
      : 0
    const sort = typeof args.sort === 'string' ? args.sort : 'library'

    const sorted = [...entries].sort((left, right) => {
      const leftMedia = left.item.movie ?? left.item.show
      const rightMedia = right.item.movie ?? right.item.show
      if (sort === 'rating') return (rightMedia?.rating ?? 0) - (leftMedia?.rating ?? 0)
      if (sort === 'year') return (rightMedia?.year ?? 0) - (leftMedia?.year ?? 0)
      if (sort === 'runtime') return (leftMedia?.runtime ?? 9999) - (rightMedia?.runtime ?? 9999)
      if (sort === 'title') return (leftMedia?.title ?? '').localeCompare(rightMedia?.title ?? '')
      return (left.item.rank ?? 9999) - (right.item.rank ?? 9999)
    })

    return JSON.stringify({
      list: listFilter,
      media: mediaFilter,
      total: entries.length,
      offset,
      returned: sorted.slice(offset, offset + limit).map(compactTitle),
    })
  }

  if (name === 'search_titles') {
    const query = text(args.query)
    const titleFilter = text(args.title)
    const descriptionFilter = text(args.description)
    const genreFilter = text(args.genre)
    const certificationFilter = text(args.certification)
    const statusFilter = text(args.status)
    const networkFilter = text(args.network)
    const languageFilter = text(args.language)
    const countryFilter = text(args.country)
    const minYear = numberValue(args.minYear)
    const maxYear = numberValue(args.maxYear)
    const yearFilter = numberValue(args.year)
    const minRating = numberValue(args.minRating)
    const maxRating = numberValue(args.maxRating)
    const minRuntime = numberValue(args.minRuntime)
    const maxRuntime = numberValue(args.maxRuntime)

    let matches = entries.filter(({ item }) => {
      const media = item.movie ?? item.show
      if (!media) return false

      if (titleFilter && !media.title.toLowerCase().includes(titleFilter)) return false
      if (descriptionFilter && !(media.overview ?? '').toLowerCase().includes(descriptionFilter)) return false
      if (genreFilter && !(media.genres ?? []).some((genre) => genre.toLowerCase().includes(genreFilter))) return false
      if (certificationFilter && !(media.certification ?? '').toLowerCase().includes(certificationFilter)) return false
      if (statusFilter && !(media.status ?? '').toLowerCase().includes(statusFilter)) return false
      if (networkFilter && !(media.network ?? '').toLowerCase().includes(networkFilter)) return false
      if (languageFilter && !(media.language ?? '').toLowerCase().includes(languageFilter)) return false
      if (countryFilter && !(media.country ?? '').toLowerCase().includes(countryFilter)) return false
      if (yearFilter !== null && media.year !== yearFilter) return false
      if (minYear !== null && (media.year ?? 0) < minYear) return false
      if (maxYear !== null && (media.year ?? 9999) > maxYear) return false
      if (minRating !== null && (media.rating ?? 0) < minRating) return false
      if (maxRating !== null && (media.rating ?? 11) > maxRating) return false
      if (minRuntime !== null && (media.runtime ?? 0) < minRuntime) return false
      if (maxRuntime !== null && (media.runtime ?? 9999) > maxRuntime) return false

      if (query) {
        const haystack = [
          media.title,
          media.year?.toString(),
          media.certification,
          media.runtime?.toString(),
          media.status,
          media.network,
          media.language,
          media.country,
          ...(media.genres ?? []),
          media.overview,
          media.tagline,
        ].filter(Boolean).join(' ').toLowerCase()
        if (!haystack.includes(query)) return false
      }
      return true
    })

    const castFilter = text(args.cast)
    const directorFilter = text(args.director)
    const producerFilter = text(args.producer)
    const writerFilter = text(args.writer)

    if (castFilter || directorFilter || producerFilter || writerFilter) {
      const peopleCandidates = matches
      const peopleMatches: boolean[] = []

      for (let index = 0; index < peopleCandidates.length; index += 8) {
        const batch = peopleCandidates.slice(index, index + 8)
        const batchMatches = await Promise.all(batch.map(async ({ item }) => {
          const pending = getTitleDetails(item)
          if (!pending) return false
          try {
            const details = await pending
            if (castFilter && !details.people.cast.some((credit) => personNameMatches(credit.person.name, castFilter))) return false
            if (directorFilter && !(details.people.crew.directing ?? []).some((credit) => personNameMatches(credit.person.name, directorFilter))) return false
            if (producerFilter && !(details.people.crew.production ?? []).some((credit) => personNameMatches(credit.person.name, producerFilter))) return false
            if (writerFilter && !(details.people.crew.writing ?? []).some((credit) => personNameMatches(credit.person.name, writerFilter))) return false
            return true
          } catch {
            return false
          }
        }))
        peopleMatches.push(...batchMatches)
      }

      matches = peopleCandidates.filter((_entry, index) => peopleMatches[index])
    }

    return JSON.stringify({
      list: listFilter,
      media: mediaFilter,
      query: args.query ?? null,
      filters: {
        title: args.title ?? null,
        description: args.description ?? null,
        genre: args.genre ?? null,
        cast: args.cast ?? null,
        director: args.director ?? null,
        producer: args.producer ?? null,
        writer: args.writer ?? null,
        year: args.year ?? null,
        minYear: args.minYear ?? null,
        maxYear: args.maxYear ?? null,
        minRating: args.minRating ?? null,
        maxRating: args.maxRating ?? null,
        certification: args.certification ?? null,
        minRuntime: args.minRuntime ?? null,
        maxRuntime: args.maxRuntime ?? null,
      },
      totalMatches: matches.length,
      returned: matches.slice(0, limit).map(compactTitle),
    })
  }

  if (name === 'get_title') {
    const title = typeof args.title === 'string' ? args.title.trim().toLowerCase() : ''
    const match = entries.find((candidate) => {
      const media = candidate.item.movie ?? candidate.item.show
      return media?.title.toLowerCase() === title
    }) ?? entries.find((candidate) => {
      const media = candidate.item.movie ?? candidate.item.show
      return Boolean(title) && media?.title.toLowerCase().includes(title)
    })

    if (!match) return JSON.stringify({ found: false, list: listFilter, title: args.title ?? null })

    const { item, list } = match
    const media: TraktMedia | undefined = item.movie ?? item.show
    let people: TraktMediaDetails['people'] | null = null
    try {
      people = (await getTitleDetails(item))?.people ?? null
    } catch {
      people = null
    }
    const progress = item.show && list === 'watched' && media?.ids.trakt
      ? await getShowProgressSafe(media.ids.trakt)
      : null

    return JSON.stringify({
      found: true,
      list,
      title: media?.title,
      type: item.show ? 'show' : 'movie',
      year: media?.year,
      rating: media?.rating,
      personalRating: item.my_rating,
      runtime: media?.runtime,
      certification: media?.certification,
      genres: media?.genres,
      overview: media?.overview,
      tagline: media?.tagline,
      released: media?.released,
      status: media?.status,
      network: media?.network,
      country: media?.country,
      language: media?.language,
      seasonCount: media?.season_count,
      episodeCount: media?.episode_count,
      progress: progress
        ? {
            aired: progress.aired,
            completed: progress.completed,
            nextEpisode: progress.next_episode ?? null,
            seasons: compactSeasons(progress.seasons),
          }
        : null,
      cast: people?.cast.slice(0, 20).map((credit) => ({
        name: credit.person.name,
        character: credit.character ?? null,
      })) ?? [],
      directors: people?.crew.directing?.map((credit) => credit.person.name) ?? [],
      producers: people?.crew.production?.map((credit) => credit.person.name) ?? [],
      writers: people?.crew.writing?.map((credit) => credit.person.name) ?? [],
    })
  }

  if (name === 'check_watch_order') {
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title) return JSON.stringify({ error: 'Title is required' })
    const typeHint = args.type === 'show' ? 'show' : 'movie'

    const localCandidate = findLibraryMatch([...library.watchlist, ...library.watched], {
      title,
      type: typeof args.type === 'string' ? typeHint : undefined,
    })
    const localMedia = localCandidate?.movie ?? localCandidate?.show
    const candidateType: 'movie' | 'show' = localCandidate?.show ? 'show' : typeHint

    const franchise = await fetchFranchiseOrder(
      localMedia?.title ?? title,
      candidateType,
      localMedia?.ids.tmdb,
    )

    if (franchise.entries.length === 0) {
      const progress = localCandidate?.show && localMedia?.ids.trakt
        ? await getShowProgressSafe(localMedia.ids.trakt)
        : null
      return JSON.stringify({
        found: false,
        source: 'none',
        franchiseName: null,
        showProgress: progress
          ? {
              aired: progress.aired,
              completed: progress.completed,
              nextEpisode: progress.next_episode ?? null,
              seasons: compactSeasons(progress.seasons),
            }
          : null,
        timeline: [],
      })
    }

    // Find a base Trakt show in watched (for franchises where Trakt groups seasons under one show
    // while AniList splits each season into a separate show entry).
    const showEntries = franchise.entries.filter((entry) => entry.type === 'show')
    let baseWatchedShowProgress: TraktShowProgress | null = null
    for (const showEntry of showEntries) {
      const matchedShow = findLibraryMatch(library.watched, showEntry)
      const matchedId = matchedShow?.show?.ids.trakt
      if (matchedId) {
        baseWatchedShowProgress = await getShowProgressSafe(matchedId)
        if (baseWatchedShowProgress) break
      }
    }
    const baseRegularSeasons = baseWatchedShowProgress
      ? compactSeasons(baseWatchedShowProgress.seasons)
      : []

    const timeline = await Promise.all(franchise.entries.map(async (entry) => {
      const watchedMatch = findLibraryMatch(library.watched, entry)
      const watchlistMatch = findLibraryMatch(library.watchlist, entry)
      const watchedMedia = watchedMatch?.movie ?? watchedMatch?.show

      let status: 'watched' | 'in_progress' | 'watchlist' | 'unwatched' = 'unwatched'
      let progressSummary: {
        aired: number
        completed: number
        nextEpisode: TraktShowProgress['next_episode']
        seasons: TraktShowProgress['seasons']
      } | null = null

      if (watchedMatch) {
        if (watchedMatch.show && watchedMedia?.ids.trakt) {
          const progress = await getShowProgressSafe(watchedMedia.ids.trakt)
          if (progress) {
            const regularSeasons = compactSeasons(progress.seasons)
            const mappedSeasonIndex = entry.type === 'show'
              ? showEntries.findIndex((s) => s.title === entry.title && s.year === entry.year)
              : -1
            const mappedSeason = mappedSeasonIndex >= 0 && regularSeasons.length > 1
              ? regularSeasons[mappedSeasonIndex]
              : undefined

            if (mappedSeason) {
              status = mappedSeason.aired > 0 && mappedSeason.completed >= mappedSeason.aired
                ? 'watched'
                : mappedSeason.completed > 0
                  ? 'in_progress'
                  : 'unwatched'
              progressSummary = {
                aired: mappedSeason.aired,
                completed: mappedSeason.completed,
                nextEpisode: status === 'in_progress' ? (progress.next_episode ?? null) : null,
                seasons: [mappedSeason],
              }
            } else {
              const isComplete = progress.aired > 0 && progress.completed >= progress.aired
              status = isComplete ? 'watched' : 'in_progress'
              progressSummary = {
                aired: progress.aired,
                completed: progress.completed,
                nextEpisode: progress.next_episode ?? null,
                seasons: regularSeasons,
              }
            }
          } else {
            status = 'watched'
          }
        } else {
          status = 'watched'
        }
      } else if (entry.type === 'show' && baseRegularSeasons.length > 1) {
        const showIndex = showEntries.findIndex((s) => s.title === entry.title && s.year === entry.year)
        const mappedSeason = showIndex >= 0 ? baseRegularSeasons[showIndex] : undefined
        if (mappedSeason) {
          status = mappedSeason.aired > 0 && mappedSeason.completed >= mappedSeason.aired
            ? 'watched'
            : mappedSeason.completed > 0
              ? 'in_progress'
              : watchlistMatch
                ? 'watchlist'
                : 'unwatched'
          progressSummary = {
            aired: mappedSeason.aired,
            completed: mappedSeason.completed,
            nextEpisode: status === 'in_progress' ? (baseWatchedShowProgress?.next_episode ?? null) : null,
            seasons: [mappedSeason],
          }
        } else if (watchlistMatch) {
          status = 'watchlist'
        }
      } else if (watchlistMatch) {
        status = 'watchlist'
      }

      return {
        title: entry.title,
        type: entry.type,
        year: entry.year,
        releaseDate: entry.releaseDate,
        status,
        inWatchlist: Boolean(watchlistMatch),
        progress: progressSummary,
      }
    }))

    const normalizedCandidate = normalizedName(localMedia?.title ?? title)
    const candidateIndex = timeline.findIndex((entry) => {
      const t = normalizedName(entry.title)
      return t === normalizedCandidate || t.includes(normalizedCandidate) || normalizedCandidate.includes(t)
    })

    const nextUp = timeline.find((entry) => entry.status !== 'watched') ?? null
    const unwatchedBeforeCandidate = candidateIndex > 0
      ? timeline.slice(0, candidateIndex).filter((entry) => entry.status !== 'watched')
      : []

    return JSON.stringify({
      found: true,
      source: franchise.source,
      franchiseName: franchise.franchiseName,
      candidateStatus: candidateIndex >= 0 ? timeline[candidateIndex].status : null,
      nextUp,
      unwatchedBeforeCandidate,
      timeline,
    })
  }

  return JSON.stringify({ error: `Unknown tool: ${name}` })
}

async function postAgentRequest(
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
}

const KEEP_RECENT_MESSAGES = 6
const COMPACT_TRIGGER_MESSAGES = 10
const COMPACT_TRIGGER_CHARS = 6_000

async function compactOlderHistory(
  olderMessages: ChatHistoryItem[],
  existingSummary: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const response = await postAgentRequest({
      mode: 'compact',
      prompt: 'Summarize the earlier conversation.',
      summary: existingSummary,
      messages: [
        ...olderMessages.map((message) => ({
          role: message.role,
          content: message.text.slice(0, 2_000),
        })),
        { role: 'user', content: 'Summarize the earlier conversation.' },
      ],
    }, signal)

    if (!response.ok) return null
    const payload = (await response.json()) as { reply?: unknown }
    return typeof payload.reply === 'string' && payload.reply.trim()
      ? payload.reply.trim().slice(0, 2_000)
      : null
  } catch {
    return null
  }
}

export async function requestOpenRouterChat(prompt: string, context: OpenRouterChatContext): Promise<OpenRouterChatResult> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 30_000)

  try {
    let summary = context.summary ?? ''
    let compactedCount = Math.min(context.compactedCount ?? 0, context.history.length)
    const uncompacted = context.history.slice(compactedCount)

    if (uncompacted.length > KEEP_RECENT_MESSAGES) {
      const toCompactCount = uncompacted.length - KEEP_RECENT_MESSAGES
      const olderSlice = uncompacted.slice(0, toCompactCount)
      const olderChars = olderSlice.reduce((total, message) => total + message.text.length, 0)

      if (uncompacted.length >= COMPACT_TRIGGER_MESSAGES || olderChars >= COMPACT_TRIGGER_CHARS) {
        const compacted = await compactOlderHistory(olderSlice, summary, controller.signal)
        if (compacted) {
          summary = compacted
          compactedCount += toCompactCount
        }
      }
    }

    const recentHistory = context.history.slice(compactedCount).slice(-KEEP_RECENT_MESSAGES)
    const messages: Array<Record<string, unknown>> = recentHistory.map((message) => ({
      role: message.role,
      content: message.text.slice(0, 2_000),
    }))
    messages.push({ role: 'user', content: prompt })

    for (let step = 0; step < 8; step += 1) {
      const response = await postAgentRequest({
        mode: 'chat',
        prompt,
        view: context.view,
        media: context.media,
        summary,
        messages,
      }, controller.signal)

      const responseText = await response.text()
      let payload: {
        reply?: unknown
        toolCalls?: AgentToolCall[]
        error?: unknown
      }
      try {
        payload = JSON.parse(responseText) as typeof payload
      } catch {
        throw new Error(responseText.trim().startsWith('A server error')
          ? 'Chat server failed (HTTP 500). Check the Vercel function logs.'
          : 'Chat service returned an invalid response.')
      }
      if (!response.ok) {
        throw new Error(typeof payload.error === 'string' ? payload.error : 'Chat service unavailable')
      }

      if (typeof payload.reply === 'string' && payload.reply.trim()) {
        return {
          reply: payload.reply.trim(),
          summary,
          compactedCount,
        }
      }

      if (!Array.isArray(payload.toolCalls) || payload.toolCalls.length === 0) {
        throw new Error('Chat service returned neither a reply nor tool calls')
      }

      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: payload.toolCalls,
      })

      for (const toolCall of payload.toolCalls) {
        const result = await executeLibraryTool(context.library, toolCall.function.name, toolCall.function.arguments)
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: result,
        })
      }
    }

    throw new Error('Chat agent reached its tool-call limit')
  } finally {
    window.clearTimeout(timeout)
  }
}
