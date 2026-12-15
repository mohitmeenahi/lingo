# Lingo Living Glass 4.0 — Authoritative Motion & Accent Tokens

Defined in [`obsidian.css`](file:///Users/mohitmina/Documents/cli%20google/lingo/obsidian.css) (`:root`) and mirrored in [`transition-engine.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/transition-engine.mjs).

---

## 1. Timing Curves (`cubic-bezier`)

| Token | Value | Purpose |
|---|---|---|
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` | Primary UI hover, card lift, route shared-element entrances |
| `--ease-in-out` | `cubic-bezier(0.77, 0, 0.175, 1)` | Toggle thumbs, continuous playback breathing/equalizer loops |
| `--ease-drawer` | `cubic-bezier(0.32, 0.72, 0, 1)` | Modals, nested Settings subpages, back-stack drawer exits |
| `--ease-spring` | `cubic-bezier(0.22, 1.28, 0.36, 1)` | Micro-rebound on switch thumbs, prism ignition, numeric metric bump |
| `--ob-ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` | Outgoing screen fade/recede |

---

## 2. Duration Tiers

| Token | Value | Usage |
|---|---|---|
| `--lingo-press` | `85ms` | Active pointerdown press compression (`scale(0.97)`) |
| `--lingo-hover` | `170ms` | Radial glass rim reveal, text shift, semantic stroke tint |
| `--lingo-release` | `180ms` | Springy release rebound & switch thumb travel |
| `--lingo-icon` | `250ms` | Multi-part SVG semantic choreography |
| `--lingo-route` | `270ms` | Cross-route navigation (`Home <-> Session`, `Settings` mechanical entry) |
| `--lingo-shared` | `380ms` | Signature shared-element morph (`Studio` Layer Unfold, `Library` Folder Unseal, `See All` Gallery Bloom) |
| `--lingo-electric` | `480ms` | Exact Mode lightning bolt pop, shockwave ring & 3 electric arcs |

---

## 3. Expressive Amplitude Tokens

| Token | Value | Usage |
|---|---|---|
| `--lingo-icon-scale` | `1.16` | Default semantic icon hover emphasis |
| `--lingo-icon-scale-major` | `1.22` | Major feature cards (`Privacy` shield, primary action emphasis) |
| `--lingo-starburst-scale` | `1.40` | AI Dubbing signature `lingo-starlight-burst` peak scale |

---

## 4. Semantic Interaction Accent Palette
Used temporarily on hover/active/transition states so the idle Obsidian palette remains calm and unpolluted:

| Token | Hex | Assigned To |
|---|---|---|
| `--accent-glass` | `#80c8ff` | Universal pointer border glow & dock Home/Settings hover |
| `--accent-text` | `#d7eeff` | Interactive labels & section headings on hover |
| `--accent-prism-a` / `b` | `#6595ff` / `#a78bfa` | Brand Prism Ignition glow |
| `--accent-exact` / `-core` | `#ffd35a` / `#fff4c2` | Exact Mode lightning & golden-blue reflection |
| `--accent-playback` | `#63d9ff` | Waveform equalizer & Session bar-chart active/hover glow |
| `--accent-dubbing` | `#d8b4fe` | AI Dubbing `sparkles` starburst & audio glow |
| `--accent-gemini` | `#b3a4ff` | Gemini API row & tab sweep |
| `--accent-groq` | `#ff936b` | Groq API Key `32deg` turn & coral sweep |
| `--accent-studio` | `#8ac7ff` | Caption Studio `layers` unfold & tab accents |
| `--accent-library` | `#8dbbff` | Caption Library `folder` unseal & tab accents |
| `--accent-sync` | `#67d8ff` | Sync timing clock tick |
| `--accent-companion` | `#85e0c4` | Companion Tools terminal prompt + mint caret blink |
| `--accent-privacy` | `#6ee7b7` | Privacy shield & clipboard copied state |
| `--accent-danger` | `#fb7185` | Trash lid tilt & Reset anticlockwise spin |
