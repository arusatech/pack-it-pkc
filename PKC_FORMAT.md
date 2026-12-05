# Study PKC format

Live schema: [`src/pkc/study-types.ts`](src/pkc/study-types.ts). Packs use **Study schema v3** inside container **`PKC\x02`** (gzip JSON catalog + raw binary assets). Older Study v2 packs are rejected.

This document covers one container for both study content and interactive cartridges (**1A**), and the host-owned multiplayer bridge (**2A**).

## Locked architecture

| Layer | Owns |
|---|---|
| **`.pkc` file** | Catalog fields, binary assets, game `module` (HTML/CSS/JS), declared `bridge.permissions` |
| **This library** | Pack/unpack, game assemble helpers, chess/ride UI, `postMessage` contract + ride lock helpers |
| **Host app** | Login, geo presence, GPS, invite/realtime relay, sandbox iframe, granting permissions |

There is **no** second container for multiplayer/ride and **no** networking inside `@annadata/pack-it-pkc`.

```mermaid
sequenceDiagram
  participant Cart as RideOrChessCartridge
  participant Host as HostAppBridge
  participant Net as HostRealtime
  participant Peer as PeerHostAndCartridge

  Cart->>Host: invite or ride-broadcast
  Host->>Net: createRoom or fanout
  Net->>Peer: notify peer
  Peer->>Cart: open same pack
  Cart->>Host: session-send
  Host->>Net: relay
  Net->>Peer: session-message
  Peer->>Cart: apply update
```

## File layout

A `.pkc` Study file is:

1. Magic `PKC\x02`
2. Gzip-compressed JSON catalog (`PkcStudyDocument` without raw asset bytes)
3. Raw binary assets appended (images, optional video bytes, etc.)

| Piece | Field | Use |
|---|---|---|
| Title | `title` | List label |
| Category | `category` | Optional knowledge category id |
| Icon | `icon` | List / bubble icon (`emoji` and/or `assetId`) |
| Drive | `drive` | Optional owner Drive `{ fileId, url }` |
| Pages | `blocks` | Text, headings, formulas, images |
| Search | `chunks` | RAG chat |
| Flashcards | `flashCards` | Front `info`, back `solution.text`, optional `solution.imageIds` |
| MCQ | `mcqs` | Question, options, `answerIndex`, optional `imageIds` |
| Videos | `videos` | Optional tutorial clips + cues (format addition; omit on older packs) |
| Images / media | `assets` | Binary blobs referenced by id |
| Games | `games` | Interactive cartridges (chess, ride, sudoku, custom, …) |
| Counts | `stats` | Flash, MCQ, image, game counts |

Study/RAG arrays may be empty. A **game-first** pack (e.g. chess or ride only) is still a normal Study document with `games.length >= 1`.

## Optional catalog fields

Missing `icon`, `videos`, `category`, and `drive` are treated as absent when unpacking.

### Icon

```ts
icon?: {
  emoji?: string;    // used when there is no image
  assetId?: string;  // small image in assets (image/png | image/webp | image/jpeg)
};
```

### Video tutorial

```ts
videos?: Array<{
  id: string;
  title: string;
  url?: string;       // https link
  assetId?: string;   // or video/mp4 in assets
  cues: Array<{
    id: string;
    label: string;
    target: { kind: "block" | "flash" | "mcq"; id: string };
    start: string;      // "mm:ss" or "hh:mm:ss"
    offsetSec: number;
  }>;
}>;
```

One of `url` or `assetId` is required per video, not both. Playback seeks to `start` and runs for `offsetSec`.

### MCQ images

```ts
// on Mcq
imageIds?: string[];  // asset ids, same idea as flashCards[].solution.imageIds
```

## Interactive games

Each entry in `games[]` is a `StudyGameSpec`:

```ts
{
  kind: string;           // "chess" | "ride" | "sudoku" | "custom" | …
  id: string;
  title?: string;
  config?: Record<string, unknown>;  // exposed as window.__PKC_GAME__.config
  module?: {
    version: number;
    html?: string;
    css?: string;
    js?: string;
    documentHtml?: string;  // full document; preferred for chess
    assets?: Array<{ id: string; mimeType: string; data: string }>;
  };
  bridge?: {
    permissions?: StudyGameBridgePermission[];
  };
}
```

Hosts mount via `resolvePlayableGameHtml` / sandboxed iframe. Cartridges talk to the host only through `postMessage` (`source: "pkc-game"`).

### Bridge permissions

| Permission | Meaning |
|---|---|
| `close` | Ask host to dismiss the player |
| `storage` | Host-backed key/value (optional) |
| `tts` | Text-to-speech |
| `clipboard` | Clipboard write |
| `share-score` | Share a score/result |
| `presence` | Subscribe to host online-user list (optionally geo) |
| `invite` | Start or accept a peer session |
| `session-sync` | Send/receive opaque room messages (moves, FEN, resign, …) |
| `location` | Host GPS stream / one-shot location for the cartridge |

Transport (WebSocket, WebRTC, etc.) is **host-defined**. The library never opens sockets.

### `postMessage` protocol

All messages use `{ source: "pkc-game", type: string, ... }`.

**Cartridge → host**

| `type` | Fields | Role |
|---|---|---|
| `ready` | `{ title? }` | Player booted |
| `close` | — | Dismiss |
| `invite` | `{ peerUserId }` | Invite a logged-in peer |
| `session-send` | `{ roomId?, payload }` | Relay opaque JSON to room peers |
| `presence-subscribe` | `{ radiusM? }` | Ask host for online updates |
| `presence-unsubscribe` | — | Stop updates |
| `location-subscribe` | `{ highAccuracy?, intervalMs? }` | Start GPS ticks |
| `location-unsubscribe` | — | Stop GPS |
| `location-get` | — | One-shot location |
| `ride-broadcast` | `{ payload, radiusM? }` | Fan-out ride request to nearby users |
| `ride-accept` | `{ requestId, riderId, request, payload }` | Driver accepts; host first-wins locks |
| `ride-cancel` | `{ requestId?, roomId?, payload? }` | Cancel open request or active ride |

**Host → cartridge**

| `type` | Fields | Role |
|---|---|---|
| `invite-received` | `{ roomId, fromUserId, role? }` | Incoming invite (optional UI) |
| `invite-accepted` | `{ roomId, peerUserId, playerColor? }` | Room live; set role / roomId |
| `session-message` | `{ roomId?, fromUserId?, payload }` | Peer payload |
| `peer-joined` / `peer-left` | `{ roomId?, userId }` | Presence in room |
| `presence` | `{ users: Array<{ id, displayName?, lat?, lng?, distanceM?, role? }> }` | Online / nearby list |
| `location` | `{ lat, lng, accuracy?, heading?, speed?, t? }` | Self GPS tick |
| `ride-offer` | `{ payload }` | Incoming ride request for drivers |
| `ride-locked` | `{ requestId, roomId, riderId, driverId, origin, destination }` | First accept won |
| `ride-rejected` | `{ requestId, reason }` | Accept lost (`taken` / `expired` / …) |
| `close` | — | Host forces close |

### Chess session payload

Opaque to the host; interpreted only by the chess cartridge:

```ts
{
  v: 1,
  kind: "move" | "fen" | "resign",
  move?: { from: string; to: string; promotion?: string };
  fen?: string;
  fromColor?: "w" | "b";
}
```

- On a local legal move in a live room, the cartridge `session-send`s `{ kind: "move", move, fen }`.
- On `session-message` with `kind: "move"`, apply the move if legal; with `kind: "fen"`, load FEN (resync / late join).
- Solo / AI mode is unchanged when `roomId` is absent or the host does not grant `invite` / `session-sync`.

### Ride session payload

Opaque ride payloads (host may parse via `parseRideSessionPayload` / `handleRideCartMessage`):

```ts
{ v: 1, kind: "ride-request", requestId, riderId, origin, destination, createdAt, expiresAt? }
{ v: 1, kind: "ride-accept", requestId, driverId }
{ v: 1, kind: "ride-locked", requestId, roomId, riderId, driverId, origin, destination }
{ v: 1, kind: "location", phase: "to-pickup" | "to-dest", lat, lng, t, speed?, distanceM?, etaSec?, fromUserId? }
{ v: 1, kind: "picked-up", roomId, t }
{ v: 1, kind: "completed", roomId, t }
{ v: 1, kind: "cancel", requestId?, roomId?, reason?, t }
```

Flow:

1. Passenger opens the `ride` PKC → host streams geo `presence` (available riders) + `location`.
2. Passenger sets origin/destination → `ride-broadcast` (host fans out `ride-offer` to nearby riders/drivers).
3. First accept → host `RideLockRegistry.tryAccept` (or `handleRideCartMessage`) → both sides get `ride-locked`.
4. While `phase: "to-pickup"`, the accepted rider streams location + `etaSec`/`distanceM` so the passenger tracks arrival ETA.
5. **Arrived / picked up** → phase becomes `to-dest`; destination ETA continues until complete.
6. **Complete** or **cancel** ends the room.

Library entry points for hosts: `createRideStudyPkc`, `RideLockRegistry`, `handleRideCartMessage`, `filterNearbyUsers`, `buildHostLocationMessage`, `buildHostPresenceMessage`.

### Host responsibilities (2A)

1. Authenticate users and run a timely presence heartbeat (include lat/lng for ride).
2. On `invite`, create a room, notify the peer, open the **same** PKC cartridge for player 2 with `config.roomId`, `config.playerColor`, and `config.mode: "multiplayer"` (via `__PKC_GAME__` / boot).
3. Relay `session-send` → peer `session-message` blindly.
4. On ride: GPS → `location` messages; nearby fan-out; first-wins lock; deliver `ride-locked` to both users.
5. Sandbox the iframe; honor only declared `bridge.permissions`.

## Model list (host UI)

Suggested row for one PKC file:

- icon (`icon.assetId`, else `icon.emoji`)
- title
- counts from `stats`
- video mark when `videos` has at least one cue

Opening a flash/MCQ/block that has a cue seeks the attached video. Packs without video behave as before.

## Versioning notes

- **Container**: `PKC\x02` for Study packs with binary assets.
- **Study schema**: `version: 3` in the catalog (`PKC_STUDY_VERSION`). New optional fields (`icon`, `videos`, `category`, `drive`, MCQ `imageIds`, richer `bridge.permissions`) do not bump the catalog version; older readers ignore unknown keys, and this library treats missing optionals as empty.
- **Game module**: `STUDY_GAME_MODULE_VERSION` gates assemble/bridge expectations for stitched modules; chess player HTML uses `CHESS_PLAYER_VERSION` internally.
