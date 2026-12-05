# Developing a Study Game PKC

`@annadata/pack-it-pkc` is a **library only**. Any app can generate game PKCs.

It provides:

1. **Schema** — `PkcStudyDocument` / `StudyGameSpec` (Study v3 inside `PKC\x02`)
2. **Template** — `buildStudyGameCartridgeTemplate()` starter HTML/CSS/JS
3. **Default icon** — `DEFAULT_PKC_ICON_SVG` when the app does not supply `icon`
4. **Packer** — `createCustomStudyPkc()` + assemble/play helpers
5. **Shared runtime helpers** — bridge permissions, p2p, ride session (no game UIs)

**Game UIs** (chess, sudoku, ball-sort, ride screens, …) belong in the **host app**.

For local testing, first-party cartridges were moved to the sibling PKC tool:

`../pkc/src/cartridges/` — factories + modules + `npm run write:sample-games` → `../pkc/packs/`.

## 1. Mental model

| Layer | Owns |
|-------|------|
| **This library** | Schema, template, default icon, pack/unpack, assemble/play, bridge, p2p, ride session helpers |
| **Host app** | Cartridge HTML/CSS/JS (or adapted template), `.pkc` files on disk, Play iframe, signalling, GPS |

```text
  App (or library template) html / css / js
            │
            ▼
  createCustomStudyPkc()  →  Study document + .pkc bytes
            │                  (default PKC icon if icon omitted)
            ▼
  App stores / Upload / Play
            │
            ▼
  unpack + resolvePlayableGameHtml() → sandboxed iframe
  resolveStudyListIcon(doc)         → list icon (falls back to default)
```

## 2. Pack with schema + template + default icon

```ts
import {
  createCustomStudyPkc,
  buildStudyGameCartridgeTemplate,
  resolvePlayableGameHtml,
  resolveStudyListIcon,
  studyListIconToDataUrl,
  DEFAULT_PKC_ICON_SVG,
  STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS,
} from "@annadata/pack-it-pkc";
import { writeFileSync } from "node:fs";

const module = buildStudyGameCartridgeTemplate({
  // optional overrides — otherwise the starter template is used
  // html, css, js
});

const { document, pkc } = createCustomStudyPkc({
  title: "My Game",
  kind: "my-game",
  html: module.html,
  css: module.css,
  js: module.js,
  bridge: { permissions: ["close"] },
  // omit icon → DEFAULT_PKC_ICON_SVG is packed automatically
  // icon: { svg: "…" } to override, or icon: null to omit
  config: { level: 1 },
});

writeFileSync("packs/my-game.study.pkc", pkc);

const playHtml = resolvePlayableGameHtml(document.games[0]!);
const listIcon = resolveStudyListIcon(document); // default if missing
const imgSrc = studyListIconToDataUrl(listIcon);
```

At Play time the host injects `window.__PKC_GAME__` with `kind`, `id`, `title`, `config`.

## 3. Library surface for games

| Need | API |
|------|-----|
| Schema | `PkcStudyDocument`, `StudyGameSpec`, `PkcStudyIcon` |
| Template | `buildStudyGameCartridgeTemplate`, `STUDY_GAME_CARTRIDGE_TEMPLATE_*` |
| Default icon | `DEFAULT_PKC_ICON_SVG`, `defaultPkcStudyIcon()` |
| Pack | `createCustomStudyPkc` / `createCustomStudyDocument` |
| Play | `assembleGameDocument`, `resolvePlayableGameHtml` |
| List icon | `resolveStudyListIcon`, `studyListIconToDataUrl` (≤32×32) |
| Multiplayer bridge | `STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS`, session payload helpers |
| WebRTC | `@annadata/pack-it-pkc/p2p` |
| Ride session | `RideLockRegistry`, `handleRideCartMessage`, … |

There are **no** per-game factories (`createChessStudyPkc`, …) in this package.

## 4. Where binaries live

`npm run build` → **`dist/`** only (the library).

Sample `.pkc` files are written by the **host app**, not this repo.

## 5. Bridge minimum

```ts
bridge: { permissions: ["close"] }
```

Cartridge → host: `{ source: "pkc-game", type: "ready" | "close" | … }`

See [PKC_FORMAT.md](../PKC_FORMAT.md).

## 6. Checklist

- [ ] Cartridge UI lives in the **app** (start from the library template if helpful)
- [ ] Packed with `createCustomStudyPkc`
- [ ] Custom icon optional — default PKC icon applies when omitted
- [ ] Close posts `{ source: "pkc-game", type: "close" }`
- [ ] Icons ≤ 32×32 (`STUDY_LIST_ICON_MAX_PX`)
- [ ] Multiplayer uses bridge + app signalling / p2p — not sockets inside the `.pkc`
