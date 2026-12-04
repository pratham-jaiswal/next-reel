import type { VercelRequest, VercelResponse } from '@vercel/node'

const requests = new Map<string, { count: number; resetAt: number }>()

export default async function handler(request: VercelRequest, response: VercelResponse) {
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

  let payload: { prompt?: unknown; view?: unknown; media?: unknown; messages?: unknown }
  try {
    payload = typeof request.body === 'string' ? JSON.parse(request.body) as typeof payload : request.body as typeof payload
  } catch {
    return response.status(400).json({ error: 'Invalid JSON request' })
  }

  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : ''
  if (!prompt || prompt.length > 2000) {
    return response.status(422).json({ error: 'Prompt must be between 1 and 2000 characters' })
  }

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

  const systemPrompt = `You are Next Reel, a personal movie and TV recommendation assistant. You do not have the user's full library in this prompt. Use browse_titles, search_titles, and get_title to inspect the active ${String(payload.view)} library filtered to ${String(payload.media)}. Search by title, description/overview, genre, cast, director, producer, writer, year, rating, runtime, certification, status, network, language, or country. For an actor/actress request, always set the cast parameter to the person's name. For director, producer, or writer requests, use the matching filter. Never claim a title is in the library unless a tool result proves it. Keep answers concise and explain one useful reason for each recommendation.`

  const tools = [
    {
      type: 'function',
      function: {
        name: 'browse_titles',
        description: 'Browse the active local Trakt library in pages.',
        parameters: { type: 'object', properties: { offset: { type: 'number' }, limit: { type: 'number' }, sort: { type: 'string', enum: ['library', 'rating', 'year', 'runtime', 'title'] } } },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_titles',
        description: 'Search local titles using metadata and people filters.',
        parameters: { type: 'object', properties: {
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
        description: 'Get detailed local metadata for one title.',
        parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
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
      body: JSON.stringify({ model, models, temperature: 0.7, max_tokens: 500, tools, tool_choice: 'auto', provider: { allow_fallbacks: true }, messages: [{ role: 'system', content: systemPrompt }, ...conversation] }),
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
