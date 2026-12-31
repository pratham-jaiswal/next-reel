import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveFranchiseOrder } from './api/_franchise.ts'

type ChatMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => void

function traktApiProxyPlugin(env: Record<string, string>): Plugin {
  const handler: ChatMiddleware = async (req, res) => {
    if (req.method !== 'GET') {
      res.statusCode = 405
      res.setHeader('Allow', 'GET')
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    const authorization = req.headers.authorization

    try {
      const requestUrl = new URL(req.url ?? '/', 'http://localhost')
      const queryPath = requestUrl.searchParams.get('path')?.trim()
      const traktPath = queryPath || (req.url ?? '').replace(/^\/?/, '/')
      if (!/^\/(?:sync|movies|shows|users|lists|calendars|recommendations)(?:\/|\?|$)/.test(traktPath)) {
        res.statusCode = 400
        res.end(JSON.stringify({ error: 'Unsupported Trakt API path' }))
        return
      }

      const isPublicMediaRequest = !/\/progress\//.test(traktPath) && /^\/(?:movies|shows)\/[^/?]+/.test(traktPath)
      if (!isPublicMediaRequest && (typeof authorization !== 'string' || !authorization.startsWith('Bearer '))) {
        res.statusCode = 401
        res.end(JSON.stringify({ error: 'Trakt authorization required' }))
        return
      }

      const upstream = await globalThis.fetch(`https://api.trakt.tv${traktPath}`, {
        headers: {
          ...(!isPublicMediaRequest ? { Authorization: authorization } : {}),
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'Next-Reel/1.0',
          'trakt-api-key': env.VITE_TRAKT_CLIENT_ID?.trim() ?? '',
          'trakt-api-version': '2',
        },
      })
      res.statusCode = upstream.status
      const upstreamText = await upstream.text()
      if (upstream.status === 403 && upstreamText.toLowerCase().includes('cloudflare')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          error: 'Trakt has blocked this network IP. Try again from another network or disable the VPN/proxy.',
          status: 403,
        }))
        return
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json')
      res.end(upstreamText)
    } catch {
      res.statusCode = 502
      res.end(JSON.stringify({ error: 'Trakt API request failed' }))
    }
  }

  return {
    name: 'next-reel-trakt-api-proxy',
    configureServer(server) {
      server.middlewares.use('/api/trakt', handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/trakt', handler)
    },
  }
}

function openRouterChatPlugin(env: Record<string, string>): Plugin {
  const requests = new Map<string, { count: number; resetAt: number }>()
  const handler: ChatMiddleware = async (req, res) => {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.setHeader('Allow', 'POST')
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    const address = req.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    const requestWindow = requests.get(address)
    if (!requestWindow || requestWindow.resetAt <= now) {
      requests.set(address, { count: 1, resetAt: now + 60_000 })
    } else {
      requestWindow.count += 1
      if (requestWindow.count > 30) {
        res.statusCode = 429
        res.setHeader('Retry-After', '60')
        res.end(JSON.stringify({ error: 'Too many chat requests' }))
        return
      }
    }

    let body = ''
    let tooLarge = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      if (tooLarge) return
      body += chunk
      if (body.length > 128_000) {
        tooLarge = true
      }
    })

    req.on('end', async () => {
      if (tooLarge) {
        res.statusCode = 413
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'Request too large' }))
        return
      }
      try {
        const payload = JSON.parse(body) as {
          prompt?: unknown
          view?: unknown
          media?: unknown
          mode?: unknown
          summary?: unknown
          messages?: unknown
        }
        const mode = payload.mode === 'compact' ? 'compact' : 'chat'
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
        const summary = typeof payload.summary === 'string' ? payload.summary.trim().slice(0, 2_000) : ''
        const conversation: Array<Record<string, unknown>> = []
        if (Array.isArray(payload.messages)) {
          for (const entry of payload.messages.slice(-40)) {
            if (!entry || typeof entry !== 'object') continue
            const message = entry as Record<string, unknown>
            const role = message.role
            if (role === 'system') continue
            if (role !== 'assistant' && role !== 'user' && role !== 'tool') continue

            if (role === 'tool') {
              if (typeof message.tool_call_id !== 'string' || typeof message.content !== 'string') continue
              conversation.push({ role, tool_call_id: message.tool_call_id, content: message.content.slice(0, 12_000) })
              continue
            }

            if (role === 'assistant' && Array.isArray(message.tool_calls)) {
              const toolCalls = message.tool_calls.slice(0, 4).filter((toolCall) => {
                if (!toolCall || typeof toolCall !== 'object') return false
                const call = toolCall as Record<string, unknown>
                const fn = call.function as Record<string, unknown> | undefined
                return typeof call.id === 'string' && fn && typeof fn.name === 'string' && typeof fn.arguments === 'string'
              })
              if (toolCalls.length) {
                conversation.push({ role: 'assistant', content: null, tool_calls: toolCalls })
              }
              continue
            }

            if (typeof message.content !== 'string') continue
            const content = message.content.trim().slice(0, 2_000)
            if (content) conversation.push({ role, content })
          }
        }

        if (!prompt || prompt.length > 2_000) {
          res.statusCode = 422
          res.end(JSON.stringify({ error: 'Prompt must be between 1 and 2000 characters' }))
          return
        }

        const apiKey = env.OPENROUTER_API_KEY?.trim()
        if (!apiKey) {
          res.statusCode = 503
          res.end(JSON.stringify({ error: 'OpenRouter is not configured' }))
          return
        }

        const model = env.OPENROUTER_MODEL?.trim() || 'openai/gpt-5.4-mini'
        const fallbackModels = (env.OPENROUTER_FALLBACK_MODELS ?? '')
          .split(',')
          .map((fallback) => fallback.trim())
          .filter((fallback) => fallback && fallback !== model)
          .slice(0, 2)
        const models = [model, ...fallbackModels]
        const summaryNote = summary ? `\n\nEarlier conversation summary:\n${summary}` : ''
        const systemPrompt = mode === 'compact'
          ? `Summarize this conversation between a user and Next Reel (a movie and TV recommendation assistant). Preserve: (1) the user's stated preferences, moods, genres, people, runtime, and exclusions; (2) titles already recommended, liked, or rejected; and (3) key library facts established. Be concise and factual in bullet points under 250 words.${summaryNote}`
          : `You are Next Reel, a personal movie and TV recommendation assistant. Your prompt does not include the user's library; use browse_titles, search_titles, get_title, and check_watch_order to inspect their local Trakt library across both "watchlist" and "watched" lists and both "movies" and "shows". The user currently has the "${String(payload.view)}" (${String(payload.media)}) tab open in the UI. Use list="watchlist" when recommending something new to watch, list="watched" when asked about watch history or past favorites, and list="all" when comparing lists or searching across the whole library. Before recommending a title that may belong to a series or franchise (or when asked what to watch next in one), call check_watch_order to verify sequel/prequel order and show progress; if earlier entries are unwatched or in progress, recommend the next entry in order instead of jumping ahead. Search by title, description/overview, genre, cast, director, producer, writer, year, rating, runtime, certification, status, network, language, or country. For an actor/actress request, always set the cast parameter to the person's name rather than the general query field. For director, producer, or writer requests, use the matching dedicated filter. Browse only as needed, paginate when useful, and call get_title for deeper details. Never claim a title is in the library unless a tool result proves it. Keep answers concise and explain one useful reason for each recommendation.${summaryNote}`

        const tools = [
          {
            type: 'function',
            function: {
              name: 'browse_titles',
              description: 'Browse the local Trakt library across watchlist and/or watched lists in pages.',
              parameters: {
                type: 'object',
                properties: {
                  list: { type: 'string', enum: ['watchlist', 'watched', 'all'], description: 'Which library list to browse. Defaults to "all".' },
                  media: { type: 'string', enum: ['movies', 'shows', 'all'], description: 'Filter by movies, shows, or all. Defaults to "all".' },
                  offset: { type: 'number', description: 'Zero-based result offset.' },
                  limit: { type: 'number', description: 'Titles to return, from 1 to 20.' },
                  sort: { type: 'string', enum: ['library', 'rating', 'year', 'runtime', 'title'] },
                },
              },
            },
          },
          {
            type: 'function',
            function: {
              name: 'search_titles',
              description: 'Search local titles across watchlist and/or watched lists using structured metadata and people filters.',
              parameters: {
                type: 'object',
                properties: {
                  list: { type: 'string', enum: ['watchlist', 'watched', 'all'], description: 'Which library list to search. Defaults to "all".' },
                  media: { type: 'string', enum: ['movies', 'shows', 'all'], description: 'Filter by movies, shows, or all. Defaults to "all".' },
                  query: { type: 'string', description: 'General text phrase matched across title metadata.' },
                  title: { type: 'string', description: 'Title name or partial title.' },
                  description: { type: 'string', description: 'Words or phrase expected in the overview.' },
                  genre: { type: 'string', description: 'Genre name, such as drama or comedy.' },
                  cast: { type: 'string', description: 'Actor or cast member name.' },
                  director: { type: 'string', description: 'Director name.' },
                  producer: { type: 'string', description: 'Producer name.' },
                  writer: { type: 'string', description: 'Writer name.' },
                  year: { type: 'number', description: 'Exact release year.' },
                  minYear: { type: 'number', description: 'Earliest release year.' },
                  maxYear: { type: 'number', description: 'Latest release year.' },
                  minRating: { type: 'number', description: 'Minimum Trakt rating from 0 to 10.' },
                  maxRating: { type: 'number', description: 'Maximum Trakt rating from 0 to 10.' },
                  certification: { type: 'string', description: 'Certification, such as PG-13 or TV-MA.' },
                  minRuntime: { type: 'number', description: 'Minimum runtime in minutes.' },
                  maxRuntime: { type: 'number', description: 'Maximum runtime in minutes.' },
                  status: { type: 'string', description: 'Release or series status.' },
                  network: { type: 'string', description: 'TV network name.' },
                  language: { type: 'string', description: 'Original language name or code.' },
                  country: { type: 'string', description: 'Production country name or code.' },
                  limit: { type: 'number', description: 'Matches to return, from 1 to 20.' },
                },
              },
            },
          },
          {
            type: 'function',
            function: {
              name: 'get_title',
              description: 'Get detailed local metadata for one title from the watchlist or watched library.',
              parameters: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Exact or partial title from the library.' },
                  list: { type: 'string', enum: ['watchlist', 'watched', 'all'], description: 'Optional list to search in. Defaults to "all".' },
                },
                required: ['title'],
              },
            },
          },
          {
            type: 'function',
            function: {
              name: 'check_watch_order',
              description: 'Check if a title belongs to a multi-part franchise/series, see which parts are watched or in progress, and find the very next entry to watch.',
              parameters: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Title to check in the franchise/series.' },
                  type: { type: 'string', enum: ['movie', 'show'], description: 'Optional media type hint.' },
                },
                required: ['title'],
              },
            },
          },
        ]

        const abortController = new AbortController()
        const timeout = setTimeout(() => abortController.abort(), 25_000)
        let upstream: Response
        try {
          upstream = await globalThis.fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': env.OPENROUTER_SITE_URL?.trim() || 'http://localhost:5173',
              'X-Title': 'Next Reel',
            },
            body: JSON.stringify({
              model,
              models,
              temperature: mode === 'compact' ? 0.2 : 0.7,
              max_tokens: mode === 'compact' ? 350 : 500,
              ...(mode === 'compact' ? {} : { tools, tool_choice: 'auto' }),
              provider: {
                allow_fallbacks: true,
              },
              messages: [
                { role: 'system', content: systemPrompt },
                ...conversation,
              ],
            }),
            signal: abortController.signal,
          })
        } finally {
          clearTimeout(timeout)
        }

        if (!upstream.ok) {
          const errorBody = await upstream.text().catch(() => '')
          console.error('OpenRouter request failed', {
            status: upstream.status,
            statusText: upstream.statusText,
            body: errorBody.slice(0, 2_000),
          })
          res.statusCode = 502
          res.end(JSON.stringify({ error: 'OpenRouter request failed' }))
          return
        }

        const result = await upstream.json() as {
          choices?: Array<{
            message?: {
              content?: unknown
              tool_calls?: Array<{
                id?: unknown
                type?: unknown
                function?: { name?: unknown; arguments?: unknown }
              }>
            }
          }>
        }
        const message = result.choices?.[0]?.message
        const toolCalls = Array.isArray(message?.tool_calls)
          ? message.tool_calls.flatMap((toolCall) => {
              if (typeof toolCall.id !== 'string' || toolCall.type !== 'function') return []
              if (typeof toolCall.function?.name !== 'string' || typeof toolCall.function?.arguments !== 'string') return []
              return [{
                id: toolCall.id,
                type: 'function' as const,
                function: {
                  name: toolCall.function.name,
                  arguments: toolCall.function.arguments,
                },
              }]
            }).slice(0, 4)
          : []

        if (toolCalls.length > 0) {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ toolCalls }))
          return
        }

        const content = message?.content
        if (typeof content !== 'string' || !content.trim()) {
          res.statusCode = 502
          res.end(JSON.stringify({ error: 'OpenRouter returned an empty response' }))
          return
        }

        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ reply: content.trim().slice(0, 8_000) }))
      } catch {
        res.statusCode = body ? 502 : 400
        res.end(JSON.stringify({ error: body ? 'Chat service unavailable' : 'Invalid JSON request' }))
      }
    })
  }

  return {
    name: 'next-reel-openrouter-chat',
    configureServer(server) {
      server.middlewares.use('/api/chat', handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/chat', handler)
    },
  }
}

function franchisePlugin(env: Record<string, string>): Plugin {
  const handler: ChatMiddleware = (req, res) => {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.setHeader('Allow', 'POST')
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
    })
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body) as { title?: unknown; type?: unknown; tmdbId?: unknown }
        const title = typeof payload.title === 'string' ? payload.title.trim() : ''
        if (!title || title.length > 200) {
          res.statusCode = 422
          res.end(JSON.stringify({ error: 'Title must be between 1 and 200 characters' }))
          return
        }

        const result = await resolveFranchiseOrder({
          title,
          type: payload.type === 'show' ? 'show' : 'movie',
          tmdbId: typeof payload.tmdbId === 'number' && Number.isFinite(payload.tmdbId) ? payload.tmdbId : undefined,
          tmdbToken: env.TMDB_READ_ACCESS_TOKEN,
        })
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(result))
      } catch {
        res.statusCode = 502
        res.end(JSON.stringify({ error: 'Franchise lookup failed' }))
      }
    })
  }

  return {
    name: 'next-reel-franchise-lookup',
    configureServer(server) {
      server.middlewares.use('/api/franchise', handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/franchise', handler)
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '')
  const allowedHosts = (env.VITE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)

  return {
    plugins: [react(), traktApiProxyPlugin(env), openRouterChatPlugin(env), franchisePlugin(env)],
    server: {
      allowedHosts,
    },
    preview: {
      allowedHosts,
    },
  }
})