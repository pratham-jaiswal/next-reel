import {
  fetchTraktMediaDetails,
  type TraktLibraryItem,
  type TraktMedia,
  type TraktMediaDetails,
} from './trakt'

export type ChatHistoryItem = {
  role: 'assistant' | 'user'
  text: string
}

export interface OpenRouterChatContext {
  view: 'watchlist' | 'watched'
  media: 'movies' | 'shows'
  items: TraktLibraryItem[]
  history: ChatHistoryItem[]
}

export type AgentToolCall = {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

function compactTitle(item: TraktLibraryItem) {
  const media = item.movie ?? item.show
  return {
    title: media?.title ?? 'Untitled',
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

async function executeLibraryTool(items: TraktLibraryItem[], name: string, rawArguments: string): Promise<string> {
  let args: Record<string, unknown> = {}
  try {
    args = JSON.parse(rawArguments) as Record<string, unknown>
  } catch {
    return JSON.stringify({ error: 'Invalid tool arguments' })
  }

  const limit = typeof args.limit === 'number'
    ? Math.min(Math.max(Math.round(args.limit), 1), 20)
    : 10

  if (name === 'browse_titles') {
    const offset = typeof args.offset === 'number'
      ? Math.min(Math.max(Math.round(args.offset), 0), items.length)
      : 0
    const sort = typeof args.sort === 'string' ? args.sort : 'library'

    const sorted = [...items].sort((left, right) => {
      const leftMedia = left.movie ?? left.show
      const rightMedia = right.movie ?? right.show
      if (sort === 'rating') return (rightMedia?.rating ?? 0) - (leftMedia?.rating ?? 0)
      if (sort === 'year') return (rightMedia?.year ?? 0) - (leftMedia?.year ?? 0)
      if (sort === 'runtime') return (leftMedia?.runtime ?? 9999) - (rightMedia?.runtime ?? 9999)
      if (sort === 'title') return (leftMedia?.title ?? '').localeCompare(rightMedia?.title ?? '')
      return (left.rank ?? 9999) - (right.rank ?? 9999)
    })

    return JSON.stringify({
      total: items.length,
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

    let matches = items.filter((item) => {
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
        const batchMatches = await Promise.all(batch.map(async (item) => {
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

      matches = peopleCandidates.filter((_item, index) => peopleMatches[index])
    }

    return JSON.stringify({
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
    const item = items.find((candidate) => {
      const media = candidate.movie ?? candidate.show
      return media?.title.toLowerCase() === title
    }) ?? items.find((candidate) => {
      const media = candidate.movie ?? candidate.show
      return Boolean(title) && media?.title.toLowerCase().includes(title)
    })

    if (!item) return JSON.stringify({ found: false, title: args.title ?? null })

    const media: TraktMedia | undefined = item.movie ?? item.show
    let people: TraktMediaDetails['people'] | null = null
    try {
      people = (await getTitleDetails(item))?.people ?? null
    } catch {
      people = null
    }

    return JSON.stringify({
      found: true,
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
      cast: people?.cast.slice(0, 20).map((credit) => ({
        name: credit.person.name,
        character: credit.character ?? null,
      })) ?? [],
      directors: people?.crew.directing?.map((credit) => credit.person.name) ?? [],
      producers: people?.crew.production?.map((credit) => credit.person.name) ?? [],
      writers: people?.crew.writing?.map((credit) => credit.person.name) ?? [],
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

export async function requestOpenRouterChat(prompt: string, context: OpenRouterChatContext): Promise<string> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 30_000)

  try {
    const messages: Array<Record<string, unknown>> = context.history.slice(-6).map((message) => ({
      role: message.role,
      content: message.text.slice(0, 2_000),
    }))
    messages.push({ role: 'user', content: prompt })

    for (let step = 0; step < 8; step += 1) {
      const response = await postAgentRequest({
        prompt,
        view: context.view,
        media: context.media,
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
        return payload.reply.trim()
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
        const result = await executeLibraryTool(context.items, toolCall.function.name, toolCall.function.arguments)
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
