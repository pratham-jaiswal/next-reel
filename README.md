# Next Reel

[![License: MIT](https://img.shields.io/github/license/pratham-jaiswal/next-reel?v=1)](./LICENSE)
[![CodeFactor](https://www.codefactor.io/repository/github/pratham-jaiswal/next-reel/badge)](https://www.codefactor.io/repository/github/pratham-jaiswal/next-reel)
<!-- [![codecov](https://codecov.io/gh/pratham-jaiswal/next-reel/graph/badge.svg)](https://codecov.io/gh/pratham-jaiswal/next-reel) -->

Next Reel is a chat-first personal movie and TV discovery app for Trakt users. It pairs your Watchlist and Watched history with a tool-calling AI assistant that understands your full library, season progress, and franchise watch order.

## Features

- **Trakt OAuth (PKCE):** Browser-based sign-in with no Trakt client secret required.
- **Unified Library View:** Browse **Watchlist** and **Watched** lists across **Movies** and **Shows** with Trakt ratings, personal ratings, votes, runtime, certification, genres, cast/crew portraits, and show season/episode counts.
- **Library-Aware AI Assistant (OpenRouter):**
  - Inspects **both** `watchlist` and `watched` lists (and both `movies` and `shows`) regardless of which tab is selected in the UI.
  - Supports structured filters across title, overview/description, genre, cast, director, producer, writer, year/rating/runtime ranges, certification, status, network, language, and country.
  - **Franchise & Watch-Order Aware:** Combines Trakt show progress (`/shows/{id}/progress/watched`), AniList GraphQL relations (for mixed TV + movie anime franchises), and TMDB Collections (for movie franchises) to recommend the exact next unwatched entry in order.
  - **Rolling Auto-Compaction:** Summarizes older conversation turns automatically while keeping recent messages verbatim.
  - **Offline/Fallback Mode:** Falls back to local deterministic filtering and ranking if OpenRouter is unavailable.
- **Local Caching:** Stores library records and metadata in IndexedDB for 24 hours and poster/headshot images for 30 days.

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 8
- **Backend / Proxies:** Vite dev/preview middleware + Vercel Serverless Functions (`api/chat.ts`, `api/trakt.ts`, `api/franchise.ts`)
- **APIs:** Trakt v2, OpenRouter, AniList GraphQL, TMDB v3
- **Testing:** Vitest

## Getting Started

### Prerequisites

- **Node.js 24+**
- A [Trakt](https://developer.trakt.tv/apps) API application
- An [OpenRouter](https://openrouter.ai/keys) API key
- *(Optional)* A [TMDB](https://www.themoviedb.org/settings/api) **API Read Access Token** for movie franchise/collection ordering

### Local Setup

```sh
git clone https://github.com/pratham-jaiswal/next-reel.git
cd next-reel
npm install
```

Copy `.env.example` to `.env` and fill in your credentials (see [Environment Variables](#environment-variables)).

Run the development server:

```sh
npm run dev
```

> **HTTPS required for Trakt OAuth:** Trakt does not allow plain `http://localhost` OAuth redirects. For local sign-in testing, expose your local Vite server over HTTPS (for example with ngrok) and add the tunnel hostname to `VITE_ALLOWED_HOSTS` and `VITE_TRAKT_REDIRECT_URI`.

> **Regional ISP note (TMDB):** If `api.themoviedb.org` is blocked by your ISP locally (e.g. in India), enable **Cloudflare One / WARP** when running locally. Hosted Vercel deployments make TMDB requests from Vercel's servers and are unaffected.

### Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the Vite dev server with local `/api/*` middleware |
| `npm run build` | Typecheck (`tsc -b`) and build the production bundle |
| `npm run preview` | Preview the production build locally |
| `npm test` | Run unit & API handler tests (`tests/unit`, mocked external APIs) |
| `npm run test:live` | Run live external-API contract tests (`tests/live`) using `.env` |

## Environment Variables

Create `.env` from [`.env.example`](./.env.example). Variables prefixed with `VITE_` are bundled into the frontend; **never** put private API keys in `VITE_` variables.

| Variable | Scope | Required | Description & How to Get It |
| --- | --- | --- | --- |
| `VITE_TRAKT_CLIENT_ID` | Public | Yes | From [Trakt API Apps](https://developer.trakt.tv/apps). Create an app and copy the **Client ID**. |
| `VITE_TRAKT_REDIRECT_URI` | Public | Yes | Exact HTTPS callback URL registered in your Trakt app (normally `https://<your-host>/callback`). Also add your app origin to Trakt's **JavaScript Origins**. |
| `VITE_ALLOWED_HOSTS` | Public | Local only | Comma-separated hostnames allowed by Vite (e.g. your ngrok domain for local HTTPS testing). |
| `OPENROUTER_API_KEY` | Server-only | Yes | From [OpenRouter Keys](https://openrouter.ai/keys). Used by `/api/chat`. |
| `OPENROUTER_MODEL` | Server-only | No | Primary OpenRouter model ID. Defaults to `openai/gpt-5.4-mini`. |
| `OPENROUTER_FALLBACK_MODELS` | Server-only | No | Comma-separated fallback model IDs (up to 2). Defaults to empty. |
| `OPENROUTER_SITE_URL` | Server-only | No | App URL sent in OpenRouter's `HTTP-Referer` header. |
| `TMDB_READ_ACCESS_TOKEN` | Server-only | No | From [TMDB API Settings](https://www.themoviedb.org/settings/api). Use the **API Read Access Token** (Bearer token), *not* the legacy API Key. |

## Architecture & Security

- **Dual API Runtime:** Local development uses middleware in [`vite.config.ts`](./vite.config.ts), while production deployments use Vercel serverless functions in [`api/chat.ts`](./api/chat.ts), [`api/trakt.ts`](./api/trakt.ts), and [`api/franchise.ts`](./api/franchise.ts).
- **Trakt Proxy:** `GET /api/trakt` restricts requests to allowlisted Trakt paths and enforces `Bearer` authorization on private routes (including `/sync/*` and `/shows/*/progress/*`).
- **Chat Limits:** Prompts are capped at 2,000 characters, local Vite middleware caps request bodies at 128 KB, and agent tool loops are bounded to 8 steps (up to 20 results per call).
- **Access Control:** If you deploy this publicly on Vercel with your own `OPENROUTER_API_KEY`, protect `/api/chat` with **Cloudflare Zero Trust Access** (or add a shared/distributed rate limiter and disable direct `*.vercel.app` access).

## License

This project is licensed under the [MIT License](./LICENSE).

## Support

If you find this project useful, you can support it on [Patreon](https://www.patreon.com/collection/1819237).


<a href="https://www.patreon.com/MaxxDevs"><img width="200px" src="https://res.cloudinary.com/dhzmockpa/image/upload/v1745678642/PATREON_Lockup_Horizontal_BLACK_RGB_rgl86v.svg" alt="Patreon" /></a>