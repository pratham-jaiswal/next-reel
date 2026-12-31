export interface FranchiseEntry {
  title: string
  type: 'movie' | 'show'
  year: number | null
  releaseDate: string | null
  tmdbId?: number
  anilistId?: number
  relation?: string
}

export interface FranchiseResult {
  source: 'anilist' | 'tmdb' | 'none'
  franchiseName: string | null
  entries: FranchiseEntry[]
}

function normalizeTitle(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function titlesRoughlyMatch(left: string, right: string): boolean {
  const a = normalizeTitle(left)
  const b = normalizeTitle(right)
  if (!a || !b) return false
  return a === b || a.includes(b) || b.includes(a)
}

interface AniListNode {
  id: number
  format?: string | null
  seasonYear?: number | null
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null
  title?: { english?: string | null; romaji?: string | null; native?: string | null } | null
  synonyms?: string[] | null
  relations?: {
    edges?: Array<{
      relationType?: string | null
      node?: AniListNode | null
    }> | null
  } | null
}

function aniListDisplayTitle(node: AniListNode): string {
  return node.title?.english?.trim() || node.title?.romaji?.trim() || node.title?.native?.trim() || 'Untitled'
}

function aniListAllTitles(node: AniListNode): string[] {
  return [
    node.title?.english,
    node.title?.romaji,
    node.title?.native,
    ...(node.synonyms ?? []),
  ].filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
}

function aniListEntryType(format?: string | null): 'movie' | 'show' {
  return format === 'MOVIE' ? 'movie' : 'show'
}

function aniListDateString(node: AniListNode): string | null {
  const year = node.startDate?.year ?? node.seasonYear
  if (!year) return null
  const month = String(node.startDate?.month ?? 1).padStart(2, '0')
  const day = String(node.startDate?.day ?? 1).padStart(2, '0')
  return `${year}-${month}-${day}`
}

async function queryAniList(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  try {
    const response = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    })
    if (!response.ok) return null
    const json = (await response.json()) as { data?: Record<string, unknown> }
    return json.data ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

const ANILIST_NODE_FIELDS = `
  id
  format
  seasonYear
  startDate { year month day }
  title { english romaji native }
  synonyms
  relations {
    edges {
      relationType
      node {
        id
        type
        format
        seasonYear
        startDate { year month day }
        title { english romaji native }
        synonyms
      }
    }
  }
`

async function resolveFromAniList(title: string): Promise<FranchiseResult | null> {
  const searchQuery = `
    query ($search: String) {
      Page(perPage: 5) {
        media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
          ${ANILIST_NODE_FIELDS}
        }
      }
    }
  `
  const searchData = await queryAniList(searchQuery, { search: title })
  const candidates = ((searchData?.Page as { media?: AniListNode[] } | undefined)?.media ?? [])
  const root = candidates.find((candidate) =>
    aniListAllTitles(candidate).some((candidateTitle) => titlesRoughlyMatch(candidateTitle, title)),
  )
  if (!root) return null

  const allowedFormats = new Set(['TV', 'TV_SHORT', 'MOVIE', 'OVA', 'ONA'])
  const allowedRelations = new Set(['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY'])
  const visited = new Map<number, AniListNode>([[root.id, root]])
  const queue: number[] = []

  for (const edge of root.relations?.edges ?? []) {
    const rel = edge.relationType ?? ''
    const node = edge.node as (AniListNode & { type?: string }) | null | undefined
    if (!node || node.type !== 'ANIME' || !allowedRelations.has(rel)) continue
    if (node.format && !allowedFormats.has(node.format)) continue
    if (!visited.has(node.id)) {
      visited.set(node.id, node)
      queue.push(node.id)
    }
  }

  const byIdQuery = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        ${ANILIST_NODE_FIELDS}
      }
    }
  `

  let fetches = 0
  while (queue.length > 0 && visited.size < 20 && fetches < 12) {
    const batchIds = queue.splice(0, 4)
    fetches += batchIds.length
    const fetchedNodes = await Promise.all(
      batchIds.map(async (id) => {
        const data = await queryAniList(byIdQuery, { id })
        return (data?.Media as AniListNode | undefined) ?? null
      }),
    )

    for (const fullNode of fetchedNodes) {
      if (!fullNode) continue
      visited.set(fullNode.id, fullNode)
      for (const edge of fullNode.relations?.edges ?? []) {
        const rel = edge.relationType ?? ''
        const neighbor = edge.node as (AniListNode & { type?: string }) | null | undefined
        if (!neighbor || neighbor.type !== 'ANIME' || !allowedRelations.has(rel)) continue
        if (neighbor.format && !allowedFormats.has(neighbor.format)) continue
        if (!visited.has(neighbor.id) && visited.size < 20) {
          visited.set(neighbor.id, neighbor)
          queue.push(neighbor.id)
        }
      }
    }
  }

  if (visited.size <= 1) return null

  const entries: FranchiseEntry[] = [...visited.values()]
    .map((node) => ({
      title: aniListDisplayTitle(node),
      type: aniListEntryType(node.format),
      year: node.startDate?.year ?? node.seasonYear ?? null,
      releaseDate: aniListDateString(node),
      anilistId: node.id,
    }))
    .sort((left, right) => {
      if (left.releaseDate && right.releaseDate) return left.releaseDate.localeCompare(right.releaseDate)
      if (left.year && right.year && left.year !== right.year) return left.year - right.year
      return left.title.localeCompare(right.title)
    })

  return {
    source: 'anilist',
    franchiseName: aniListDisplayTitle(root),
    entries,
  }
}

async function fetchTmdbJson<T>(path: string, token: string): Promise<T | null> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  try {
    const response = await fetch(`https://api.themoviedb.org/3${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    })
    if (!response.ok) return null
    return (await response.json()) as T
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

async function resolveFromTmdb(
  title: string,
  type: 'movie' | 'show',
  tmdbId: number | undefined,
  token: string,
): Promise<FranchiseResult | null> {
  if (!token || type !== 'movie') return null

  let resolvedMovieId = tmdbId
  if (!resolvedMovieId) {
    const search = await fetchTmdbJson<{ results?: Array<{ id: number; title?: string }> }>(
      `/search/movie?query=${encodeURIComponent(title)}`,
      token,
    )
    resolvedMovieId = search?.results?.[0]?.id
  }
  if (!resolvedMovieId) return null

  const movie = await fetchTmdbJson<{
    belongs_to_collection?: { id: number; name?: string } | null
  }>(`/movie/${resolvedMovieId}`, token)
  const collectionId = movie?.belongs_to_collection?.id
  if (!collectionId) return null

  const collection = await fetchTmdbJson<{
    name?: string
    parts?: Array<{ id: number; title?: string; release_date?: string }>
  }>(`/collection/${collectionId}`, token)
  const parts = collection?.parts ?? []
  if (parts.length <= 1) return null

  const entries: FranchiseEntry[] = [...parts]
    .sort((left, right) => {
      if (left.release_date && right.release_date) return left.release_date.localeCompare(right.release_date)
      if (left.release_date) return -1
      if (right.release_date) return 1
      return (left.title ?? '').localeCompare(right.title ?? '')
    })
    .map((part) => {
      const year = part.release_date ? Number(part.release_date.slice(0, 4)) : NaN
      return {
        title: part.title ?? 'Untitled',
        type: 'movie' as const,
        year: Number.isFinite(year) ? year : null,
        releaseDate: part.release_date || null,
        tmdbId: part.id,
      }
    })

  return {
    source: 'tmdb',
    franchiseName: collection?.name ?? null,
    entries,
  }
}

export async function resolveFranchiseOrder(options: {
  title: string
  type?: 'movie' | 'show'
  tmdbId?: number
  tmdbToken?: string
}): Promise<FranchiseResult> {
  const title = options.title.trim()
  if (!title) return { source: 'none', franchiseName: null, entries: [] }

  const mediaType = options.type === 'show' ? 'show' : 'movie'
  const tmdbToken = options.tmdbToken?.trim() ?? ''

  // Check AniList first for anime (handles mixed TV + Movie franchises like Psycho-Pass)
  const aniListResult = await resolveFromAniList(title)
  if (aniListResult && aniListResult.entries.length > 1) {
    return aniListResult
  }

  // Check TMDB movie collections for non-anime movie franchises
  const tmdbResult = await resolveFromTmdb(title, mediaType, options.tmdbId, tmdbToken)
  if (tmdbResult && tmdbResult.entries.length > 1) {
    return tmdbResult
  }

  return { source: 'none', franchiseName: null, entries: [] }
}
