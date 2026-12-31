// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { TraktLibrary, TraktMediaDetails } from '../../src/lib/trakt'

const mockState = vi.hoisted(() => ({
  connected: false,
  cachedLibrary: null as { value: TraktLibrary; savedAt: number } | null,
  freshLibrary: {
    watchlist: [
      {
        rank: 1,
        movie: {
          title: 'Dune',
          year: 2021,
          rating: 8.1,
          runtime: 155,
          certification: 'PG-13',
          overview: 'A noble family becomes embroiled in a war for a desert planet.',
          genres: ['science-fiction', 'adventure'],
          ids: { trakt: 101 },
        },
      },
      {
        rank: 2,
        movie: {
          title: 'Short Film',
          year: 2020,
          rating: 7.0,
          runtime: 90,
          genres: ['comedy'],
          ids: { trakt: 102 },
        },
      },
    ],
    watched: [
      {
        show: {
          title: 'Severance',
          year: 2022,
          rating: 8.7,
          runtime: 50,
          genres: ['drama', 'sci-fi'],
          ids: { trakt: 201 },
        },
      },
    ],
  } satisfies TraktLibrary,
  chatReply: 'Try **Dune** tonight.',
  chatError: null as Error | null,
  chatCalls: [] as Array<{ prompt: string; view: string; media: string; library: TraktLibrary }>,
}))

vi.mock('../../src/lib/library-cache', () => ({
  clearTraktDataCaches: vi.fn().mockResolvedValue(undefined),
  getCachedPoster: vi.fn().mockRejectedValue(new Error('no poster')),
  readLibraryCache: vi.fn(async () => mockState.cachedLibrary),
  writeLibraryCache: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/lib/openrouter-chat', () => ({
  requestOpenRouterChat: vi.fn(async (prompt: string, context: { view: string; media: string; library: TraktLibrary }) => {
    mockState.chatCalls.push({ prompt, view: context.view, media: context.media, library: context.library })
    if (mockState.chatError) throw mockState.chatError
    return { reply: mockState.chatReply, summary: '', compactedCount: 0 }
  }),
}))

vi.mock('../../src/lib/trakt', () => ({
  beginTraktAuthorization: vi.fn().mockResolvedValue(undefined),
  clearTraktCallback: vi.fn(),
  completeTraktAuthorization: vi.fn().mockResolvedValue(undefined),
  disconnectTrakt: vi.fn(() => { mockState.connected = false }),
  fetchTraktLibrary: vi.fn(async () => mockState.freshLibrary),
  getTraktCallback: vi.fn(() => ({ code: null as string | null, state: null as string | null, error: null as string | null })),
  hasTraktSession: vi.fn(() => mockState.connected),
  fetchTraktMediaDetails: vi.fn(async (): Promise<TraktMediaDetails> => ({
    media: mockState.freshLibrary.watchlist[0].movie!,
    people: {
      cast: [{ person: { name: 'Timothée Chalamet', ids: { trakt: 1 } }, character: 'Paul Atreides' }],
      crew: {
        directing: [{ person: { name: 'Denis Villeneuve', ids: { trakt: 2 } } }],
        production: [{ person: { name: 'Mary Parent', ids: { trakt: 3 } } }],
      },
    },
  })),
  fetchTraktShowSummary: vi.fn().mockResolvedValue({ season_count: 2, episode_count: 19 }),
}))

import App from '../../src/App'
import {
  beginTraktAuthorization,
  completeTraktAuthorization,
  disconnectTrakt,
  fetchTraktLibrary,
  getTraktCallback,
} from '../../src/lib/trakt'

describe('App UI', () => {
  beforeEach(() => {
    mockState.connected = false
    mockState.cachedLibrary = null
    mockState.chatError = null
    mockState.chatCalls = []
    Element.prototype.scrollIntoView = vi.fn()
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    })
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('renders disconnected state and handles Connect Trakt click', async () => {
    render(<App />)
    const connectBtn = screen.getByRole('button', { name: 'Connect Trakt' })
    expect((screen.getByLabelText('Ask Next Reel') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(connectBtn)
    await waitFor(() => {
      expect(beginTraktAuthorization).toHaveBeenCalledTimes(1)
    })
  })

  it('handles OAuth callback error and code completion', async () => {
    vi.mocked(getTraktCallback).mockReturnValueOnce({ code: null, state: null, error: 'access_denied' })
    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('access_denied')
    })
    cleanup()

    vi.mocked(getTraktCallback).mockReturnValueOnce({ code: 'abc-code', state: 'st-1', error: null })
    render(<App />)
    await waitFor(() => {
      expect(completeTraktAuthorization).toHaveBeenCalledWith('abc-code', 'st-1')
      expect(fetchTraktLibrary).toHaveBeenCalled()
    })
  })

  it('loads cached library, switches tabs, opens details, chats, and clears chat', async () => {
    mockState.connected = true
    mockState.cachedLibrary = { value: mockState.freshLibrary, savedAt: Date.now() }

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('Dune')).toBeTruthy()
    })

    // Switch to Watched -> Shows
    fireEvent.click(screen.getByRole('tab', { name: 'Watched' }))
    fireEvent.click(screen.getByRole('tab', { name: /Shows/ }))
    expect(screen.getByText('Severance')).toBeTruthy()

    // Switch back to Watchlist -> Movies and open Details modal
    fireEvent.click(screen.getByRole('tab', { name: 'Watchlist' }))
    fireEvent.click(screen.getByRole('tab', { name: /Movies/ }))
    fireEvent.click(screen.getByRole('button', { name: 'View details for Dune' }))
    await waitFor(() => {
      expect(screen.getByText('Denis Villeneuve')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))

    // Send chat and verify full library is passed regardless of active tab
    const input = screen.getByLabelText('Ask Next Reel')
    fireEvent.change(input, { target: { value: 'What should I watch?' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(screen.getByText(/Try/)).toBeTruthy()
    })
    expect(mockState.chatCalls[0].library.watched).toHaveLength(1)
    expect(mockState.chatCalls[0].library.watchlist).toHaveLength(2)

    // Two-step New chat -> Clear chat
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    expect(screen.getByText('Chats aren’t saved.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    expect(screen.queryByText('What should I watch?')).toBeNull()

    // AI fallback when OpenRouter errors (short, high-rated, and random branches)
    mockState.chatError = new Error('OpenRouter down')
    fireEvent.click(screen.getByRole('button', { name: 'Short movies under 100 minutes' }))
    await waitFor(() => {
      expect(screen.getByText(/100 minutes or less/)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Find highly rated titles' }))
    await waitFor(() => {
      expect(screen.getByText(/strongest-rated matches/)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'What should I watch tonight?' }))
    await waitFor(() => {
      expect(screen.getByText(/For tonight, I’d start with/)).toBeTruthy()
    })

    // Refresh library and Disconnect
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(fetchTraktLibrary).toHaveBeenCalled()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(disconnectTrakt).toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toContain('Disconnected')
  })
})
