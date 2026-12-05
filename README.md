# FISS

FISS is a responsive multiplayer card-table client built with React, Vite, Tailwind, and a small authoritative WebSocket server.

## Run locally

Use Node.js 22.13 or newer. Install dependencies, then start both processes:

```bash
npm install
npm run dev
```

The client runs at `http://localhost:5173` and the realtime server runs at `http://localhost:3001`.
Locally, the client connects to the current hostname on port `3001` by default. When the realtime server uses another address, set `VITE_WS_URL` to its WebSocket URL (for example, `wss://realtime.example.com`).

## Deploy to Vercel

Vercel can host the Vite frontend, but this project's multiplayer server (`server/index.js`) is a long-running WebSocket server and must run separately as a Node web service. Deploy the repository's server on a host that supports persistent WebSocket connections, using `npm install` as the build command and `npm run dev:server` as the start command. The service must expose its assigned `PORT`; its `/` endpoint is a health check.

Then add `VITE_WS_URL` and `VITE_API_URL` to the Vercel project's environment variables, set them to the realtime service's secure WebSocket and HTTPS URLs (for example, `wss://fiss-realtime.example.com` and `https://fiss-realtime.example.com`), and redeploy the frontend so Vite includes the values in the build. Do not use the Vercel frontend URL or append port `3001` unless your realtime service is actually reachable there. Production builds without `VITE_WS_URL` show “Server URL not set” instead of retrying an invalid endpoint.

Configure `FRONTEND_ORIGIN` on the realtime service with the deployed frontend origin. For Google sign-in, also configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL` (the callback URL must be registered with Google). Keep the client secret only on the server. If the frontend and API are on separate sites, set `COOKIE_SAME_SITE=none` and `COOKIE_SECURE=true`; use HTTPS for both.

Useful individual commands:

```bash
npm run dev:client
npm run dev:server
npm run lint
npm test
npm run build
```

## Rooms

Rooms are joined from the URL. Open a specific table with:

```text
http://localhost:5173/?room=ALPHA-1001
```

The lobby copy action shares this same deep link. A room accepts up to four players and is removed from memory after its final connection closes.

## Accounts and rankings

Players can use guest play or create an account with an email, username, and a password of at least 12 characters. Passwords are stored as scrypt hashes; login sessions use persistent, HttpOnly cookies that last 30 days, and the app restores the signed-in profile when it loads. Session records are stored in SQLite, so deployments must keep the database on a persistent volume. If the frontend and API are on separate sites, configure `COOKIE_SAME_SITE=none` and `COOKIE_SECURE=true` as described above; use HTTPS for both.
The account username is prefilled as the room display name and can be changed without changing the account profile.

Account profiles track a starting Elo rating of 1000, games played, wins, stack-scoring points, and non-cash in-game credits. A multiplayer result updates each signed-in player's profile once; winning grants 100 credits. Guests can still play but do not appear in account rankings. The leaderboard can sort by Elo rating, wins, win rate, or total stack points. Credits have no cash value and cannot be purchased, transferred, or redeemed.

## In-game chat and voice

Multiplayer tables include room chat (the latest 50 messages are kept for players joining or reconnecting) and optional live voice. Chat uses the room's WebSocket connection. Voice uses browser microphone permission and peer-to-peer WebRTC audio; it is off until each player chooses **Join voice**.
The communications drawer can mute all incoming voice or chat, or mute either channel for individual members. These controls are local to your browser; your microphone mute and voice participation controls remain separate.

The room music drawer lets players share a YouTube link with the whole table and control shared playback. Each player can also save a personal winning song, which becomes the room soundtrack when they win. Autoplay may be blocked by browser settings; in that case, each player can start the video from its embedded controls.

Voice works when players' networks can connect directly. For players behind restrictive NATs or firewalls, configure ICE servers in the frontend build with `VITE_ICE_SERVERS`, a JSON array such as:

```text
VITE_ICE_SERVERS=[{"urls":"stun:stun.example.com:3478"}]
```

ICE server settings are public in the browser bundle. Do not put long-lived TURN credentials in this variable. Microphone access requires HTTPS in production (localhost is allowed for development).

## Turn protocol

The server owns turn order, phase, room membership, and scores. Each active turn follows one of two paths:

1. The active player may play one or more stacks from the `draw` phase, then end the turn. They may also insert or extend compatible stacks after playing a stack of their own.
2. Otherwise, they draw a card and discard one card from their hand; the next player then enters `draw`.

A player who has played a stack cannot draw during that turn. After their last stack action, they must choose **End turn** to pass play to the next player.

Invalid actions return typed errors such as `NOT_YOUR_TURN`, `DRAW_REQUIRED`, `ALREADY_DREW`, `INVALID_STACK`, and `INVALID_DISCARD`. The server also validates player IDs, limits tables to four players, sends heartbeat pings, and cleans up stale sockets.

## Stack scoring

Playing a valid stack awards 10 points per card. The score is stored by the realtime server and broadcast with every game action.
