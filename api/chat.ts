import type { ApiRequest, ApiResponse } from './_types'

const requests = new Map<string, { count: number; resetAt: number }>()

export default async function handler(request: ApiRequest, response: ApiResponse) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST')
    return response.status(405).json({ error: 'Method not allowed' })
  }

  const forwardedAddress = request.headers['x-forwarded-for']
  const address = (Array.isArray(forwardedAddress) ? forwardedAddress[0] : forwardedAddress)?.split(',')[0]?.trim() || 'unknown'
  const now = Date.now()
  const requestWindow = requests.get(address)
  if (!requestWindow || requestWindow.resetAt <= now) {
    requests.set(address, { count: 1, resetAt: now + 60_000 })
  } else {
    requestWindow.count += 1
    if (requestWindow.count > 30) {
      response.setHeader('Retry-After', '60')
      return response.status(429).json({ error: 'Too many chat requests' })
    }
  }

  let payload: { prompt?: unknown; view?: unknown; media?: unknown; mode?: unknown; summary?: unknown; messages?: unknown }
  try {
    payload = typeof request.body === 'string' ? JSON.parse(request.body) as typeof payload : request.body as typeof payload
  } catch {
    return response.status(400).json({ error: 'Invalid JSON request' })
  }

  const mode = payload.mode === 'compact' ? 'compact' : 'chat'
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
  if (!prompt || prompt.length > 2000) {
    return response.status(422).json({ error: 'Prompt must be between 1 and 2000 characters' })
  }
  const summary = typeof payload.summary === 'string' ? payload.summary.trim().slice(0, 2000) : ''

  const apiKey = process.env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) {
    return response.status(503).json({ error: 'OpenRouter is not configured' })
  }

  const model = process.env.OPENROUTER_MODEL?.trim() || 'openai/gpt-5.4-mini'
  const models = [model, ...(process.env.OPENROUTER_FALLBACK_MODELS ?? '')
    .split(',')
    .map((fallback) => fallback.trim())
    .filter((fallback) => fallback && fallback !== model)
    .slice(0, 2)]

  const conversation: Array<Record<string, unknown>> = []
  if (Array.isArray(payload.messages)) {
    for (const entry of payload.messages.slice(-40)) {
      if (!entry || typeof entry !== 'object') continue
      const message = entry as Record<string, unknown>
      const role = message.role
      if (role === 'system') continue
      if (role === 'tool') {
        if (typeof message.tool_call_id === 'string' && typeof message.content === 'string') {
          conversation.push({ role, tool_call_id: message.tool_call_id, content: message.content.slice(0, 12000) })
        }
        continue
      }
      if (role === 'assistant' && Array.isArray(message.tool_calls)) {
        conversation.push({ role: 'assistant', content: null, tool_calls: message.tool_calls.slice(0, 4) })
        continue
      }
      if ((role === 'assistant' || role === 'user') && typeof message.content === 'string') {
        const content = message.content.trim().slice(0, 2000)
        if (content) conversation.push({ role, content })
      }
    }
  }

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
        parameters: { type: 'object', properties: { list: { type: 'string', enum: ['watchlist', 'watched', 'all'] }, media: { type: 'string', enum: ['movies', 'shows', 'all'] }, offset: { type: 'number' }, limit: { type: 'number' }, sort: { type: 'string', enum: ['library', 'rating', 'year', 'runtime', 'title'] } } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_titles',
        description: 'Search local titles across watchlist and/or watched lists using metadata and people filters.',
        parameters: { type: 'object', properties: {
          list: { type: 'string', enum: ['watchlist', 'watched', 'all'] }, media: { type: 'string', enum: ['movies', 'shows', 'all'] },
          query: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, genre: { type: 'string' },
          cast: { type: 'string' }, director: { type: 'string' }, producer: { type: 'string' }, writer: { type: 'string' },
          year: { type: 'number' }, minYear: { type: 'number' }, maxYear: { type: 'number' }, minRating: { type: 'number' }, maxRating: { type: 'number' },
          certification: { type: 'string' }, minRuntime: { type: 'number' }, maxRuntime: { type: 'number' }, status: { type: 'string' }, network: { type: 'string' },
          language: { type: 'string' }, country: { type: 'string' }, limit: { type: 'number' },
        } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_title',
        description: 'Get detailed local metadata for one title from the watchlist or watched library.',
        parameters: { type: 'object', properties: { title: { type: 'string' }, list: { type: 'string', enum: ['watchlist', 'watched', 'all'] } }, required: ['title'] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'check_watch_order',
        description: 'Check if a title belongs to a multi-part franchise/series, see which parts are watched or in progress, and find the very next entry to watch.',
        parameters: { type: 'object', properties: { title: { type: 'string' }, type: { type: 'string', enum: ['movie', 'show'] } }, required: ['title'] },
      },
    },
  ]

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 25000)
  try {
    const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': process.env.OPENROUTER_SITE_URL?.trim() || 'https://nextreel.prathamjaiswal.com',
        'X-Title': 'Next Reel',
      },
      body: JSON.stringify({
        model,
        models,
        temperature: mode === 'compact' ? 0.2 : 0.7,
        max_tokens: mode === 'compact' ? 350 : 500,
        ...(mode === 'compact' ? {} : { tools, tool_choice: 'auto' }),
        provider: { allow_fallbacks: true },
        messages: [{ role: 'system', content: systemPrompt }, ...conversation],
      }),
      signal: controller.signal,
    })

    if (!upstream.ok) {
      const errorBody = await upstream.text().catch(() => '')
      console.error('OpenRouter request failed', { status: upstream.status, statusText: upstream.statusText, body: errorBody.slice(0, 2000) })
      return response.status(502).json({ error: 'OpenRouter request failed' })
    }

    const result = await upstream.json() as { choices?: Array<{ message?: { content?: unknown; tool_calls?: Array<{ id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }> } }> }
    const message = result.choices?.[0]?.message
    const toolCalls = Array.isArray(message?.tool_calls)
      ? message.tool_calls.flatMap((toolCall) => {
          if (typeof toolCall.id !== 'string' || toolCall.type !== 'function') return []
          if (typeof toolCall.function?.name !== 'string' || typeof toolCall.function?.arguments !== 'string') return []
          return [{ id: toolCall.id, type: 'function' as const, function: { name: toolCall.function.name, arguments: toolCall.function.arguments } }]
        }).slice(0, 4)
      : []

    if (toolCalls.length) return response.json({ toolCalls })
    if (typeof message?.content === 'string' && message.content.trim()) {
      return response.json({ reply: message.content.trim().slice(0, 8000) })
    }
    return response.status(502).json({ error: 'OpenRouter returned an empty response' })
  } catch {
    return response.status(502).json({ error: 'Chat service unavailable' })
  } finally {
    clearTimeout(timeout)
  }
}
