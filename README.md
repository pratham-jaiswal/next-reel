# Next Reel

Next Reel is a chat-first personal movie and TV discovery app for Trakt users. The home page combines a library-aware assistant experience with a live Watchlist or Watched library, keeping recommendations close to titles already associated with the account.

## Current Features

- Trakt OAuth sign-in using PKCE.
- Watchlist and Watched views for movies and TV shows.
- Library counts and filtering by media type.
- Personal ratings, Trakt community ratings, votes, runtime, certification, year, and genres.
- Local prompt suggestions and library-based title filtering.
- Expanded movie and show detail dialogs.
- Full descriptions, release and status metadata, cast portraits, director credits, and producer credits when Trakt provides them.
- Season and episode counts for shows.
- IndexedDB caching for the library and fetched poster images.
- Responsive desktop and mobile layouts.

The assistant uses OpenRouter as a tool-calling agent. It does not receive the full Trakt library in its prompt; instead, it searches or browses the local active library through bounded tools and receives only the matching title records it requests. Search tools support title, overview/description, genre, cast, director, producer, writer, year range, rating range, runtime range, certification, status, network, language, and country filters. People filters use lazy Trakt detail lookups. The assistant can call tools repeatedly before producing a recommendation. If OpenRouter is missing or unavailable, the app falls back to local deterministic filtering and ranking.

## Stack

- React 19
- TypeScript
- Vite
- Trakt API
- OpenRouter chat proxy
- IndexedDB

## Development

Use Node.js 24.

```sh
npm install
npm run dev
```

Create a production build with:

```sh
npm run build
```

Preview the production build with:

```sh
npm run preview
```

## Environment

Create a local `.env` from `.env.example` and configure:

- `VITE_TRAKT_CLIENT_ID`: the public Trakt application client ID.
- `VITE_TRAKT_REDIRECT_URI`: the exact HTTPS callback URL registered with Trakt.
- `OPENROUTER_API_KEY`: the server-only OpenRouter API key.
- `OPENROUTER_MODEL`: primary OpenRouter model ID. The default is `openai/gpt-5.4-mini-20260317`.
- `OPENROUTER_FALLBACK_MODELS`: comma-separated ordered fallback model IDs. The default fallback chain is `openai/gpt-5.4-nano-20260317`, `google/gemini-2.5-flash`, and `openai/gpt-oss-120b`.
- `OPENROUTER_SITE_URL`: optional public HTTPS app URL used by OpenRouter attribution headers.

The callback URL is normally:

```text
https://your-host/callback
```

Register that exact URL as the Trakt redirect URI and add the app origin to the Trakt JavaScript origins.

Trakt OAuth requires HTTPS for browser sign-in. The local HTTP Vite server cannot complete the redirect flow.

## Data and Security

- Next Reel uses the Trakt PKCE browser authorization flow and does not use a Trakt client secret.
- OAuth tokens are stored for the browser session.
- Library records, title details, season summaries, and poster blobs are cached locally in IndexedDB for 24 hours (posters for 30 days).
- A startup load uses a fresh local library cache instead of contacting Trakt; Refresh or cache expiry forces a non-chat data refresh.
- Environment variables prefixed with `VITE_` are included in the frontend bundle.
- Never place private API keys or secrets in `VITE_` variables.
- OpenRouter credentials remain server-only and are read only by the Vite chat middleware.
- Chat requests are limited to 32 KB and prompts to 2000 characters.
- OpenRouter model fallbacks try the configured models in order when the primary or its provider fails, is rate-limited, or is unavailable. Provider fallback remains enabled, and providers must support the function-calling parameters used by Next Reel.
- Agent conversations allow up to 8 local tool-loop steps and return at most 20 titles per tool result.
- Cast, director, producer, and writer searches inspect every scalar-matched candidate, with batched Trakt detail requests.

For a static hosting deployment, replace or supplement the Vite middleware with a server-side or edge endpoint for `POST /api/chat`; browser-only static hosting cannot securely protect `OPENROUTER_API_KEY`.