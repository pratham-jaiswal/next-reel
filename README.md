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

The assistant in the current version uses deterministic, in-browser rules. It can filter and rank visible Trakt titles for prompts such as tonight's recommendations, highly rated titles, and short movies. It does not yet call an external AI model or use OpenRouter.

## Stack

- React 19
- TypeScript
- Vite
- Trakt API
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

The callback URL is normally:

```text
https://your-host/callback
```

Register that exact URL as the Trakt redirect URI and add the app origin to the Trakt JavaScript origins.

Trakt OAuth requires HTTPS for browser sign-in. The local HTTP Vite server cannot complete the redirect flow.

## Data and Security

- Next Reel uses the Trakt PKCE browser authorization flow and does not use a Trakt client secret.
- OAuth tokens are stored for the browser session.
- Library records and poster blobs are cached locally in IndexedDB.
- Environment variables prefixed with `VITE_` are included in the frontend bundle.
- Never place private API keys or secrets in `VITE_` variables.

External AI integrations should run through a server-side or edge proxy so provider credentials stay private.