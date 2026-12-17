# CaptionFlow — Branding Specification (TITAN 2.0)

**Product Name:** CaptionFlow  
**Tagline:** Every Word in Sync.  
**Advanced Processing Mode:** Precision Mode  
**Intelligent Source Selection:** Smart Auto  
**Status:** Active (Text/UI branding migrated; Graphical Mark #10 toolbar/header artwork **BLOCKED** pending private Google Drive assets)

---

## 1. Authorized Brand Identity (`§§10–19`)

| Attribute | Approved Value | Forbidden Variants |
| --- | --- | --- |
| Product Name | `CaptionFlow` | `Lingo`, `Lingo AI`, `Caption Flow AI`, `CaptionFlow AI` |
| Tagline | `Every Word in Sync.` | `AI-powered translation`, marketing taglines in popup header |
| Advanced Mode Name | `Precision Mode` | `Exact Mode`, `Exact mode` (visible UI) |
| Retry Action | `Retry Precision` | `Retry Exact` |
| Mode Subtitle | `Enhanced accuracy & synchronization` | Old background audio extraction / precise subtitles copy where replaced |
| Mode Tooltip | `Downloads, verifies, aligns and saves captions for more accurate playback and seamless seeking.` | — |

---

## 2. CaptionFlow Mark #10 Asset Blocker (`§§12–16`)

### Checked Locations & Exact Evidence
The specification references private Google Drive assets under folder `13hqy8lgC7XBNUBNvf_UBHtJy_OaUrA9y`:
- `01_Final_Logo_Reference.png` (`1dprEOn6-y9DvZ1ZAr0_neY8FQ6zb5Ni5`)
- `02_Original_Selected_Concept_Sheet.png` (`1OCFo3TfyXekXG2Zcgb3EYuo6yjrTOuTQ`)
- `CaptionFlow_AntiGravity_Handoff.txt` (`1EZJpnnBb2EwaEBXwEZL4pfYPBY2fmIK_`)

Verification performed before any branding artwork changes:
1. Unauthenticated HTTPS checks on all three file URLs redirected to `Google Drive: Sign-in` (`TITLE: ['Google Drive: Sign-in']`).
2. `list_plugin_accounts` returned zero connected Drive/plugin accounts.
3. Local search across `~/Downloads`, `~/Desktop`, `~/Documents`, and workspace `/Users/mohitmina/Documents/cli google/lingo` found zero `CaptionFlow*` / `01_Final_Logo_Reference*` / `02_Original_Selected_Concept_Sheet*` files.

### Compliance Decision
Per `§12` ("Do not invent another logo based solely on this textual description. Do not substitute another numbered concept.") and `§13` ("Do not attempt to bypass Google Drive authentication. If references remain unavailable, report the branding asset blocker and continue independent approved backend work."):
- Existing icon files (`icons/icon16.png`, `icons/icon32.png`, `icons/icon48.png`, `icons/icon128.png`, `assets/lingo-logo.png`, `assets/logo.svg`) are preserved untouched rather than replaced with fabricated CF artwork.
- Logo asset replacement is explicitly flagged `BLOCKED (Awaiting User-Supplied Mark #10 Reference Files)` in `IMPLEMENTATION_LEDGER.md`, `REQUIREMENTS_MATRIX.md`, and `KNOWN_LIMITATIONS.md`.
- Once the user attaches `01_Final_Logo_Reference.png` (or enables the Google Drive plugin / drops the files in `~/Downloads`), `assets/logo.svg`, `assets/lingo-logo.png` / replacement master PNG, and `icons/icon{16,32,48,128}.png` can be swapped cleanly without changing header layout.

---

## 3. Header Integration & CF Velocity Flow Readiness (`§§16–17`)

- Header wordmark displays `CaptionFlow` and tagline `Every Word in Sync.` with minimum spacing adjustment (`no layout shift`, Obsidian dark-blue glass header preserved).
- Logo image `alt` text updated to `CaptionFlow`.
- Export filenames migrated cleanly to `captionflow-captions.srt`, `captionflow-captions.vtt`, `captionflow-backup-*.cfzip` (preserving `.lzip` / `lingo-*` import compatibility).

---

## 4. Compatibility & Non-Breaking Persistence Rules (`§§18, 44, 167`)

To guarantee zero data loss or broken user settings:
- **IndexedDB Database Name Preserved:** `lingo-exact-v1` (stores `meta`, `payload`, `ledger`, `partial`, plus v3 `calibration` / `journal` stores added safely on upgrade).
- **Storage Preference Key Preserved:** `exactPrepEnabled` remains the persisted setting key (no user setting reset; previous Exact Mode ON/OFF state carries directly into Precision Mode ON/OFF).
- **Overlay Host Compatibility:** Legacy `#lingo-subtitle-host` / DOM selectors cleaned only in user-visible badge/status copy (`Precision`, `CaptionFlow`) without breaking existing page styles or stored records.
