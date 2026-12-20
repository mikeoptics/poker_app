# Poker Blind Timer

SvelteKit + Svelte 5 poker tournament blind timer.

## Features

- Start / pause / reset
- Editable blind levels
- Editable level duration
- Automatic level advancement
- Automatic game rotation every 2 blind levels
- NLH → PLO5 → Pineapple → PLO4 → Crazy Pineapple → repeat
- Manual previous/next level controls
- Optional level-change sound
- Keyboard shortcuts
- Responsive layout for desktop, tablet and phone

## Run locally

```bash
npm install
npm run dev
```

Then open the local URL printed by Vite.

## Build

```bash
npm run check
npm run build
npm run preview
```

## Production server

The project uses `@sveltejs/adapter-node`. Build the standalone Node server and start it with:

```bash
npm run build
npm start
```

The production server is configured to listen on port `5173`, matching the existing Cloudflare Tunnel origin. Keep the Node process running while tournaments are active. Do not run the Vite development server and production server simultaneously because they use the same port.

Requires Node.js 22.17.0 or later. The app uses Node's built-in SQLite module, so no native SQLite package installation is required.

The dependency ranges are intentionally kept on current major versions so `npm install` resolves current compatible Svelte/SvelteKit releases.

## Venue-specific tournaments

- `/` opens the Redtooth Tournament Director sign-in. Successful sign-in selects the venue assigned to that TD account.
- `/<venueid>` opens the authenticated TD's tournament admin; access is restricted to the venue assigned to that login.
- `/<venueid>/display` opens the public read-only TV display.
- Tournament data is stored in `.data/poker.sqlite`, with one row per venue.

The development server is already configured to listen on the local network. Run:

```bash
npm run dev
```

Use the Mac's LAN IP address (for example, `http://192.168.1.20:5173`) on a phone or other device on the same Wi-Fi. The Mac's firewall must allow incoming connections on port 5173.

## Tournament Director sign-in

- TDs sign in with their existing Redtooth Tournament Director username and password. Stacks authenticates against Redtooth and reads the venue ID from the authenticated TD dashboard.
- The Redtooth PHP session is stored server-side in the existing SQLite database. The browser receives only a random, opaque, HttpOnly Stacks session ID; only its SHA-256 hash is stored in SQLite.
- TD sessions expire after 12 hours or can be ended with Sign out. Redtooth passwords are not retained, and no additional TD encryption secret is required.

- The existing Stacks `/admin` login remains separate. The TV display and its read-only data/event endpoints remain public.

## Chromecast receiver setup

1. Register a **Custom Receiver** in the Google Cast SDK Developer Console.
2. Host `static/cast-receiver/receiver.html` at a publicly reachable HTTPS URL and use that URL as the receiver application URL.
3. Copy the receiver application ID into `.env`:

```bash
VITE_CAST_RECEIVER_APP_ID=YOUR_GOOGLE_CAST_RECEIVER_APP_ID
```

4. Restart the Vite development server after changing `.env`.

The receiver must be reachable by the Chromecast over HTTPS. A local `localhost` URL is not reachable from a Chromecast; for local testing, use a secure public tunnel or a deployed HTTPS environment. The admin page and TV display should use the same app origin so the receiver can read the venue's public display data.

## Server-authoritative tournament state

- The Node server owns the canonical timer, player state, blind structure, tournament settings and lifecycle events.
- Tournament mutations use explicit POST actions and are serialized per venue before being committed to the SQLite database. Background blind-level push notifications also read their live tournament state from SQLite; push subscriptions and delivery cursors remain under `.data/push/`.
- The admin page, public display and Chromecast receiver subscribe to `/api/tournament/<venueid>/events` using Server-Sent Events. They reload the authoritative state when a change is published.
- Clients retain a 15-second refresh fallback so they can recover if an event connection is interrupted. The display and receiver animate the countdown locally from the server's timer timestamps.
- The event hub is in-process. Run one persistent Node server for this architecture; separate Node instances do not share event notifications.
- Keep the Mac awake and the Node server running while tournaments are in progress. SQLite is the durable source of truth; imported JSON files are retained as backups.

## Redtooth network database

- The backend discovers public Redtooth venues by checking every four-digit ID from `0000` to `9999`. Valid venue IDs and names are stored in the network database.
- It refreshes each discovered venue's current-season league table and linked player graphs, then recalculates the shared STACKS Global Rating.
- The first request to the persistent Node server starts the initial scan. Later updates run every seven days; the venue directory is rediscovered every 30 days.
- Scan progress, retryable failures, player identities, venue memberships, weekly finishes and calculated ratings are persisted in `.data/poker.sqlite`. Interrupted scans resume from their saved cursor.
- Admin users can see network scan status and start a scan from `/admin`.
- The initial import begins with the active Redtooth season. Earlier seasons are not automatically backfilled; ratings accumulate from the first completed network scan onwards.

## SQLite persistence and JSON migration

- The first server start imports valid `.data/venues/<venueid>.json` files into `.data/poker.sqlite` in a single SQLite transaction.
- Import is idempotent. Existing SQLite rows are never overwritten by legacy JSON files, and the original JSON files are retained as backups.
- SQLite uses WAL journaling and full synchronous writes. The database and its journal files are ignored by Git.
- Back up the entire `.data/` directory, especially `.data/poker.sqlite`, before moving or reinstalling the app.
- The app still expects one persistent Node process because live Server-Sent Event notifications are held in-process. SQLite provides durable transactional storage, but does not make the current SSE event hub multi-instance aware.
