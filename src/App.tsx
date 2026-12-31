import { useEffect, useRef, useState, type FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import { clearTraktDataCaches, getCachedPoster, readLibraryCache, writeLibraryCache } from './lib/library-cache'
import { requestOpenRouterChat } from './lib/openrouter-chat'
import {
  beginTraktAuthorization,
  clearTraktCallback,
  completeTraktAuthorization,
  disconnectTrakt,
  fetchTraktLibrary,
  getTraktCallback,
  hasTraktSession,
  fetchTraktMediaDetails,
  fetchTraktShowSummary,
  type TraktLibrary,
  type TraktLibraryItem,
  type TraktMedia,
  type TraktMediaDetails,
  type TraktPersonCredit,
  type TraktSeasonSummary,
} from './lib/trakt'

type LibraryView = 'watchlist' | 'watched'
type MediaView = 'movies' | 'shows'
type ChatRole = 'assistant' | 'user'

type ChatMessage = {
  role: ChatRole
  text: string
}

const INITIAL_CHAT_MESSAGE: ChatMessage = {
  role: 'assistant',
  text: 'Tell me what you feel like watching. I’ll use your Trakt library to narrow it down.',
}

const pendingPosterLoads = new Map<Element, () => void>()
let posterObserver: IntersectionObserver | null = null

function observePoster(element: Element, load: () => void): () => void {
  if (!('IntersectionObserver' in window)) {
    load()
    return () => undefined
  }

  posterObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        posterObserver?.unobserve(entry.target)
        const loadPoster = pendingPosterLoads.get(entry.target)
        pendingPosterLoads.delete(entry.target)
        loadPoster?.()
      }
    },
    { rootMargin: '240px' },
  )

  pendingPosterLoads.set(element, load)
  posterObserver.observe(element)
  return () => {
    posterObserver?.unobserve(element)
    pendingPosterLoads.delete(element)
  }
}

function MediaPoster({ imagePath }: { imagePath?: string }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const [source, setSource] = useState<string | null>(null)

  useEffect(() => {
    if (!element || !imagePath) return

    let active = true
    let objectUrl: string | null = null
    const load = () => {
      void getCachedPoster(imagePath)
        .then((blob) => {
          if (!active) return
          objectUrl = URL.createObjectURL(blob)
          setSource(objectUrl)
        })
        .catch(() => undefined)
    }
    const stopObserving = observePoster(element, load)

    return () => {
      active = false
      stopObserving()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [element, imagePath])

  return (
    <div className="poster-shell" ref={setElement} aria-hidden="true">
      {source ? <img className="poster-image" src={source} alt="" /> : <span className="poster-placeholder" />}
    </div>
  )
}

function itemMedia(item: TraktLibraryItem): TraktMedia | undefined {
  return item.movie ?? item.show
}

function itemTitle(item: TraktLibraryItem): string {
  return itemMedia(item)?.title ?? 'Untitled'
}

function itemType(item: TraktLibraryItem): string {
  return item.show ? 'Show' : 'Movie'
}

function itemKey(item: TraktLibraryItem): string {
  const media = item.movie ?? item.show
  return `${item.type ?? itemType(item)}-${media?.ids.trakt ?? item.id ?? itemTitle(item)}`
}

const showSummaryCache = new Map<number, TraktSeasonSummary>()

function ShowCounts({ id }: { id: number }) {
  const [element, setElement] = useState<HTMLSpanElement | null>(null)
  const [summary, setSummary] = useState<TraktSeasonSummary | null>(showSummaryCache.get(id) ?? null)

  useEffect(() => {
    if (!element || summary) return

    const load = () => {
      void fetchTraktShowSummary(id)
        .then((value) => {
          showSummaryCache.set(id, value)
          setSummary(value)
        })
        .catch(() => undefined)
    }

    const stopObserving = observePoster(element, load)
    return stopObserving
  }, [element, id, summary])

  return (
    <span className="media-show-counts" ref={setElement}>
      {summary
        ? `${summary.season_count} ${summary.season_count === 1 ? 'season' : 'seasons'} · ${summary.episode_count} episodes`
        : 'Loading seasons…'}
    </span>
  )
}

function PersonHeadshot({ credit }: { credit: TraktPersonCredit }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const imagePath = credit.person.images?.headshot?.[0]

  useEffect(() => {
    if (!element || !imagePath) return

    let active = true
    let objectUrl: string | null = null
    const load = () => {
      void getCachedPoster(imagePath)
        .then((blob) => {
          if (!active) return
          objectUrl = URL.createObjectURL(blob)
          setSource(objectUrl)
        })
        .catch(() => undefined)
    }
    const stopObserving = observePoster(element, load)

    return () => {
      active = false
      stopObserving()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [element, imagePath])

  return (
    <div className="person-headshot" ref={setElement} aria-hidden="true">
      {source ? <img src={source} alt="" /> : <span>{credit.person.name.charAt(0)}</span>}
    </div>
  )
}

function buildLibraryResponse(prompt: string, items: TraktLibraryItem[], isConnected: boolean): string {
  const normalizedPrompt = prompt.toLowerCase()

  if (!isConnected && items.length === 0) {
    return 'Connect Trakt first, then I can recommend from your watchlist and watched history.'
  }

  if (items.length === 0) {
    return 'Nothing in this part of your library matches the current view. Try changing the watchlist or media tabs.'
  }

  const shortItems = items.filter((item) => {
    const runtime = itemMedia(item)?.runtime
    return typeof runtime === 'number' && runtime <= 100
  })

  if (/short|quick|under 100/.test(normalizedPrompt) && shortItems.length > 0) {
    const picks = shortItems.slice(0, 3)
    return `For something shorter, try ${picks.map(itemTitle).join(', ')}. These are 100 minutes or less.`
  }

  if (/high|top|rated|rating/.test(normalizedPrompt)) {
    const picks = [...items]
      .sort((left, right) => (itemMedia(right)?.rating ?? 0) - (itemMedia(left)?.rating ?? 0))
      .slice(0, 3)
    return `Your strongest-rated matches are ${picks.map((item) => `${itemTitle(item)} (${itemMedia(item)?.rating?.toFixed(1) ?? 'new'} Trakt)`).join(', ')}.`
  }

  if (/random|tonight|watch now|surprise/.test(normalizedPrompt)) {
    const picks = [...items].sort(() => Math.random() - 0.5).slice(0, 3)
    return `For tonight, I’d start with ${picks.map(itemTitle).join(', ')}. Pick the one whose title and mood fit first.`
  }

  const picks = items.slice(0, 3)
  return `A good place to start is ${picks.map(itemTitle).join(', ')}. Tell me whether you want something lighter, darker, shorter, or highly rated.`
}

function App() {
  const [library, setLibrary] = useState<TraktLibrary | null>(null)
  const [cachedAt, setCachedAt] = useState<number | null>(null)
  const [isConnected, setIsConnected] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [selectedView, setSelectedView] = useState<LibraryView>('watchlist')
  const [selectedMedia, setSelectedMedia] = useState<MediaView>('movies')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [chatInput, setChatInput] = useState('')
  const [isChatThinking, setIsChatThinking] = useState(false)
  const [expandedItem, setExpandedItem] = useState<TraktLibraryItem | null>(null)
  const [expandedDetails, setExpandedDetails] = useState<TraktMediaDetails | null>(null)
  const [isLoadingDetails, setIsLoadingDetails] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const detailDialogRef = useRef<HTMLDialogElement | null>(null)
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([INITIAL_CHAT_MESSAGE])
  const [chatSummary, setChatSummary] = useState('')
  const [compactedCount, setCompactedCount] = useState(0)
  const [isConfirmingClearChat, setIsConfirmingClearChat] = useState(false)
  const chatEndRef = useRef<HTMLDivElement | null>(null)

  async function refreshLibrary() {
    setError(null)
    setNotice(null)
    setIsRefreshing(true)

    try {
      await clearTraktDataCaches()
      showSummaryCache.clear()
      const freshLibrary = await fetchTraktLibrary()
      setLibrary(freshLibrary)
      setCachedAt(Date.now())
      setIsConnected(true)
      void writeLibraryCache(freshLibrary).catch(() => {
        setNotice('Library loaded. Local caching is unavailable in this browser.')
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load your Trakt library.')
      setIsConnected(hasTraktSession())
    } finally {
      setIsRefreshing(false)
    }
  }

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [chatMessages, isChatThinking])

  useEffect(() => {
    const dialog = detailDialogRef.current
    if (!expandedItem || !dialog) return

    if (!dialog.open) dialog.showModal()
  }, [expandedItem])

  useEffect(() => {
    async function initialize() {
      const { pathname } = window.location
      if (pathname !== '/' && pathname !== '/callback') {
        window.history.replaceState(
          {},
          document.title,
          `/${window.location.search}${window.location.hash}`,
        )
      }

      let hasFreshLibraryCache = false
      try {
        const cachedLibrary = await readLibraryCache()
        if (cachedLibrary) {
          hasFreshLibraryCache = true
          setLibrary(cachedLibrary.value)
          setCachedAt(cachedLibrary.savedAt)
        }
      } catch {
        setNotice('Local library cache is unavailable in this browser.')
      }

      const callback = getTraktCallback()
      if (callback.error) {
        clearTraktCallback()
        setError(`Trakt sign-in was not completed: ${callback.error}`)
        return
      }

      if (callback.code) {
        setIsRefreshing(true)
        try {
          await completeTraktAuthorization(callback.code, callback.state ?? '')
          clearTraktCallback()
          setIsConnected(true)
          await refreshLibrary()
        } catch (cause) {
          clearTraktCallback()
          setError(cause instanceof Error ? cause.message : 'Trakt sign-in failed.')
          setIsConnected(hasTraktSession())
          setIsRefreshing(false)
        }
        return
      }

      if (hasTraktSession()) {
        setIsConnected(true)
        if (!hasFreshLibraryCache) {
          await refreshLibrary()
        }
      }
    }

    void initialize()
  }, [])

  async function connectTrakt() {
    setError(null)
    setNotice(null)
    try {
      await beginTraktAuthorization()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start Trakt sign-in.')
    }
  }

  function disconnect() {
    disconnectTrakt()
    setIsConnected(false)
    setNotice('Disconnected. Your last synced library remains available on this device.')
    setError(null)
  }

  const listItems = library?.[selectedView] ?? []
  const visibleItems = listItems.filter((item) =>
    selectedMedia === 'movies' ? Boolean(item.movie) : Boolean(item.show),
  )
  const viewTitle = selectedView === 'watchlist' ? 'Watchlist' : 'Watched'
  const movieCount = listItems.filter((item) => item.movie).length
  const showCount = listItems.filter((item) => item.show).length

  function sendChatPrompt(prompt: string) {
    const trimmedPrompt = prompt.trim()
    if (!isConnected || !trimmedPrompt || isChatThinking) return

    setIsConfirmingClearChat(false)
    const history = [...chatMessages, { role: 'user' as const, text: trimmedPrompt }]
    setChatMessages(history)
    setChatInput('')
    setIsChatThinking(true)

    void requestOpenRouterChat(trimmedPrompt, {
      view: selectedView,
      media: selectedMedia,
      library: library ?? { watchlist: [], watched: [] },
      history: chatMessages,
      summary: chatSummary,
      compactedCount,
    }).then((result) => {
      setChatSummary(result.summary)
      setCompactedCount(result.compactedCount)
      setChatMessages((messages) => [...messages, { role: 'assistant', text: result.reply }])
    }).catch((cause) => {
      const fallback = buildLibraryResponse(trimmedPrompt, visibleItems, isConnected)
      const message = cause instanceof Error ? cause.message : 'OpenRouter is unavailable'
      setChatMessages((messages) => [
        ...messages,
        { role: 'assistant', text: `${fallback}\n\nAI fallback: ${message}.` },
      ])
    }).finally(() => {
      setIsChatThinking(false)
    })
  }

  function submitChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    sendChatPrompt(chatInput)
  }

  function askSuggestion(prompt: string) {
    sendChatPrompt(prompt)
  }

  function clearChat() {
    setChatMessages([INITIAL_CHAT_MESSAGE])
    setChatSummary('')
    setCompactedCount(0)
    setIsConfirmingClearChat(false)
  }

  function openDetails(item: TraktLibraryItem) {
    const media = itemMedia(item)
    if (!media) return

    setExpandedItem(item)
    setExpandedDetails(null)
    setDetailError(null)
    setIsLoadingDetails(true)

    void fetchTraktMediaDetails(item.show ? 'show' : 'movie', media.ids.trakt)
      .then((details) => setExpandedDetails(details))
      .catch((cause) => {
        setDetailError(cause instanceof Error ? cause.message : 'Could not load title details.')
      })
      .finally(() => setIsLoadingDetails(false))
  }

  function closeDetails() {
    detailDialogRef.current?.close()
    setExpandedItem(null)
    setExpandedDetails(null)
    setDetailError(null)
  }

  function renderMediaItem(item: TraktLibraryItem) {
    const media = itemMedia(item)
    const runtime = media?.runtime
    const runtimeLabel = runtime
      ? item.show
        ? `${runtime} min / episode`
        : `${Math.floor(runtime / 60)}h ${runtime % 60}m`
      : null

    return (
      <li className="media-row" key={itemKey(item)}>
        <div className="media-primary">
          <MediaPoster imagePath={media?.images?.poster?.[0]} />
          <div className="media-main">
            <div className="media-name">
              <span className="media-title">{itemTitle(item)}</span>
            </div>
            {(media?.year || media?.certification) && (
              <p className="media-release-meta">
                {media?.year && <span>{media.year}</span>}
                {media?.certification && (
                  <span className="media-certification">{media.certification}</span>
                )}
              </p>
            )}
            {media?.overview && <p className="media-overview">{media.overview}</p>}
            {media?.genres && media.genres.length > 0 && (
              <p className="media-genres">
                {media.genres.map((genre) => genre.replaceAll('-', ' ')).join(' · ')}
              </p>
            )}
          </div>
        </div>
        <div className="media-details" aria-label={`${itemType(item)} details`}>
          {typeof media?.rating === 'number' && (
            <span className="media-rating">
              Trakt <strong>{media.rating.toFixed(1)}</strong>
            </span>
          )}
          {typeof item.my_rating === 'number' && (
            <span className="media-personal-rating">
              You <strong>{item.my_rating}/10</strong>
            </span>
          )}
          {typeof media?.votes === 'number' && (
            <span className="media-votes">{media.votes.toLocaleString()} ratings</span>
          )}
          {item.show && media?.ids.trakt && <ShowCounts id={media.ids.trakt} />}
          {runtimeLabel && <span className="media-runtime">{runtimeLabel}</span>}
          <button
            className="media-expand-button"
            type="button"
            onClick={() => openDetails(item)}
            aria-label={`View details for ${itemTitle(item)}`}
          >
            Details
          </button>
        </div>
      </li>
    )
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Next Reel home">
          Next Reel
        </a>
        <div className="account-actions">
          <span className={`connection-status${isConnected ? ' is-connected' : ''}`}>
            <span className="status-dot" />
            {isRefreshing ? 'Syncing' : isConnected ? 'Trakt connected' : 'Not connected'}
          </span>
          {isConnected ? (
            <button className="text-button" onClick={disconnect} type="button">
              Disconnect
            </button>
          ) : (
            <button className="primary-button" onClick={connectTrakt} type="button">
              Connect Trakt
            </button>
          )}
        </div>
      </header>

      <div className="home-layout">
        <section className="chat-panel" aria-labelledby="chat-title">
          <div className="chat-heading">
            <div>
              <p className="chat-kicker">NEXT REEL ASSISTANT</p>
              <h1 id="chat-title">What do you want to watch?</h1>
            </div>
            {chatMessages.length > 1 && (
              <div className="chat-heading-actions">
                {isConfirmingClearChat ? (
                  <div className="chat-clear-confirm" role="group" aria-label="Confirm clearing chat">
                    <span className="chat-clear-warning">Chats aren’t saved.</span>
                    <button
                      className="text-button chat-clear-yes"
                      type="button"
                      disabled={isChatThinking}
                      onClick={clearChat}
                    >
                      Clear chat
                    </button>
                    <button
                      className="text-button"
                      type="button"
                      onClick={() => setIsConfirmingClearChat(false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    className="text-button"
                    type="button"
                    disabled={isChatThinking}
                    onClick={() => setIsConfirmingClearChat(true)}
                  >
                    New chat
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="chat-thread" role="log" aria-live="polite">
            {chatMessages.map((message, index) => (
              <div className={`chat-message chat-message-${message.role}`} key={`${message.role}-${index}`}>
                {message.role === 'assistant'
                  ? <div className="chat-markdown"><ReactMarkdown>{message.text}</ReactMarkdown></div>
                  : <p>{message.text}</p>}
              </div>
            ))}
            {!isConnected && (
              <>
                <div className="chat-message chat-message-user">
                  <p>Something fun for tonight, maybe a quick movie.</p>
                </div>
                <div className="chat-message chat-message-assistant">
                  <div className="chat-markdown">
                    <ReactMarkdown>{'Try **The Nice Guys** for a fast-paced comedy, or **Bullet Train** for a lighter action pick.'}</ReactMarkdown>
                  </div>
                </div>
              </>
            )}
            {isChatThinking && (
              <div className="chat-message chat-message-assistant chat-thinking" aria-label="Assistant is thinking">
                <span /><span /><span />
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="chat-suggestions" aria-label="Suggested prompts">
            {['What should I watch tonight?', 'Find highly rated titles', 'Short movies under 100 minutes'].map((prompt) => (
              <button key={prompt} type="button" disabled={!isConnected} onClick={() => askSuggestion(prompt)}>{prompt}</button>
            ))}
          </div>

          <form className="chat-composer" onSubmit={submitChat}>
            <label className="sr-only" htmlFor="chat-input">Ask Next Reel</label>
            <input
              id="chat-input"
              value={chatInput}
              onChange={(event) => setChatInput(event.target.value)}
              placeholder={isConnected ? 'Ask for a movie, show, mood, or runtime…' : 'Connect Trakt to start chatting'}
              autoComplete="off"
              disabled={!isConnected}
            />
            <button type="submit" disabled={!isConnected || !chatInput.trim() || isChatThinking} aria-label="Send message">
              Send
            </button>
          </form>
        </section>

        <aside className="library" aria-labelledby="library-title" aria-busy={isRefreshing}>
        <div className="library-heading">
          <div>
            <p className="eyebrow">YOUR LIBRARY</p>
            <h1 id="library-title">{viewTitle}</h1>
          </div>
          <div className="library-tools">
            <p className="section-summary">
              {visibleItems.length} {visibleItems.length === 1 ? 'title' : 'titles'}
              {!isConnected && cachedAt ? ' · saved on this device' : ''}
            </p>
            {isConnected && (
              <button
                className="text-button"
                disabled={isRefreshing}
                onClick={() => void refreshLibrary()}
                type="button"
              >
                {isRefreshing ? 'Refreshing…' : 'Refresh'}
              </button>
            )}
          </div>
        </div>

        <div className="library-tabs">
          <div className="view-tabs" role="tablist" aria-label="Library status">
            <button
              aria-selected={selectedView === 'watchlist'}
              className="view-tab"
              onClick={() => setSelectedView('watchlist')}
              role="tab"
              type="button"
            >
              Watchlist
            </button>
            <button
              aria-selected={selectedView === 'watched'}
              className="view-tab"
              onClick={() => setSelectedView('watched')}
              role="tab"
              type="button"
            >
              Watched
            </button>
          </div>
          <div className="media-tabs" role="tablist" aria-label="Media type">
            <button
              aria-selected={selectedMedia === 'movies'}
              className="view-tab"
              onClick={() => setSelectedMedia('movies')}
              role="tab"
              type="button"
            >
              Movies <span className="tab-count" aria-hidden="true">{movieCount}</span>
            </button>
            <button
              aria-selected={selectedMedia === 'shows'}
              className="view-tab"
              onClick={() => setSelectedMedia('shows')}
              role="tab"
              type="button"
            >
              Shows <span className="tab-count" aria-hidden="true">{showCount}</span>
            </button>
          </div>
        </div>

        {error && <p className="feedback error-message" role="alert">{error}</p>}
        {notice && <p className="feedback" role="status">{notice}</p>}

        {visibleItems.length > 0 ? (
          <ul className="media-list" role="tabpanel" aria-label={`${viewTitle} ${selectedMedia}`}>
            {visibleItems.map(renderMediaItem)}
          </ul>
        ) : (
          <div className="empty-state" role="tabpanel" aria-label={viewTitle}>
            <h2>
              {isRefreshing
                ? 'Loading your library'
                : !isConnected && !cachedAt
                  ? 'Connect Trakt to get started'
                  : `No ${selectedMedia} in your ${selectedView}`}
            </h2>
            <p>
              {isRefreshing
                ? 'Your latest titles will appear here.'
                : !isConnected && !cachedAt
                  ? 'Your Trakt titles will appear here after you connect.'
                  : `There are no ${selectedMedia} in your ${selectedView} yet.`}
            </p>
          </div>
        )}
        </aside>
      </div>

      <dialog
        className="detail-dialog"
        ref={detailDialogRef}
        onClose={closeDetails}
        aria-labelledby="detail-title"
      >
        {expandedItem && (() => {
          const originalMedia = itemMedia(expandedItem)
          const media = expandedDetails?.media ?? originalMedia
          const seasonSummary = expandedDetails?.seasonSummary
          const cast = expandedDetails?.people.cast ?? []
          const directors = expandedDetails?.people.crew.directing ?? []
          const producers = expandedDetails?.people.crew.production ?? []
          const runtime = media?.runtime
          const runtimeLabel = runtime
            ? expandedItem.show
              ? `${runtime} min / episode`
              : `${Math.floor(runtime / 60)}h ${runtime % 60}m`
            : null

          return (
            <div className="detail-dialog-content">
              <div className="detail-dialog-header">
                <div>
                  <p className="detail-type">{expandedItem.show ? 'Show' : 'Movie'}</p>
                  <h2 id="detail-title">{media?.title ?? itemTitle(expandedItem)}</h2>
                </div>
                <button className="detail-close" type="button" onClick={closeDetails} aria-label="Close details">
                  Close
                </button>
              </div>

              {isLoadingDetails ? (
                <p className="detail-loading" role="status">Loading full details…</p>
              ) : detailError ? (
                <p className="detail-error" role="alert">{detailError}</p>
              ) : null}

              <div className="detail-layout">
                <MediaPoster imagePath={media?.images?.poster?.[0]} />
                <div className="detail-summary">
                  {media?.tagline && <p className="detail-tagline">{media.tagline}</p>}
                  {media?.overview && <p className="detail-overview">{media.overview}</p>}

                  <dl className="detail-facts">
                    {media?.year && <div><dt>Year</dt><dd>{media.year}</dd></div>}
                    {media?.certification && <div><dt>Rating</dt><dd>{media.certification}</dd></div>}
                    {runtimeLabel && <div><dt>Runtime</dt><dd>{runtimeLabel}</dd></div>}
                    {media?.released && <div><dt>Released</dt><dd>{media.released}</dd></div>}
                    {media?.status && <div><dt>Status</dt><dd>{media.status}</dd></div>}
                    {media?.network && <div><dt>Network</dt><dd>{media.network}</dd></div>}
                    {media?.country && <div><dt>Country</dt><dd>{media.country}</dd></div>}
                    {media?.language && <div><dt>Language</dt><dd>{media.language}</dd></div>}
                    {seasonSummary && <div><dt>Seasons</dt><dd>{seasonSummary.season_count}</dd></div>}
                    {seasonSummary && <div><dt>Episodes</dt><dd>{seasonSummary.episode_count}</dd></div>}
                    {typeof media?.rating === 'number' && <div><dt>Trakt</dt><dd>{media.rating.toFixed(1)} / 10</dd></div>}
                    {typeof expandedItem.my_rating === 'number' && <div><dt>Your rating</dt><dd>{expandedItem.my_rating} / 10</dd></div>}
                  </dl>

                  {media?.genres && media.genres.length > 0 && (
                    <p className="detail-genres">{media.genres.join(' · ')}</p>
                  )}
                </div>
              </div>

              {(directors.length > 0 || producers.length > 0) && (
                <section className="detail-credits" aria-label="Key crew">
                  {directors.length > 0 && (
                    <div>
                      <h3>Director</h3>
                      <p>{Array.from(new Set(directors.map((credit) => credit.person.name))).join(', ')}</p>
                    </div>
                  )}
                  {producers.length > 0 && (
                    <div>
                      <h3>Producer</h3>
                      <p>{Array.from(new Set(producers.map((credit) => credit.person.name))).join(', ')}</p>
                    </div>
                  )}
                </section>
              )}

              {cast.length > 0 && (
                <section className="detail-cast" aria-label="Cast">
                  <h3>Cast</h3>
                  <div className="person-grid">
                    {cast.slice(0, 12).map((credit) => (
                      <article className="person-card" key={`${credit.person.ids.trakt}-${credit.character ?? ''}`}>
                        <PersonHeadshot credit={credit} />
                        <div>
                          <strong>{credit.person.name}</strong>
                          {credit.character && <span>{credit.character}</span>}
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )
        })()}
      </dialog>
    </main>
  )
}

export default App