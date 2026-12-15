# Lingo Living Glass 4.2 — Complete Interaction & DOM Coverage Report

**Automated Verification:** Playwright headless Brave runner (`task-3934`) traversing all **24 popup views, modals, nested subpages, and full-page extension tabs** plus dedicated live typography inspection (`task-3925`).

---

## 1. Full DOM & Route Coverage Matrix (`task-3934`)

| View / Route / Subview | Probed Targets | Uncovered Targets | Status |
|---|---:|---:|---|
| `Home` (`#viewHome`) | 31 | **0** | Covered |
| `Modal:SourceLang` (`#langModal`) | 83 | **0** | Covered |
| `Modal:VoicePicker` (`#voiceModal`) | 46 | **0** | Covered |
| `Modal:Confirm` (`#confirmModal`) | 6 | **0** | Covered |
| `Session:Live` (`#sesLivePane`) | 21 | **0** | Covered |
| `Session:Saved` (`#sesSavedPane`) | 10 | **0** | Covered |
| `Studio:Look` (`#studioPaneLook`) | 33 | **0** | Covered |
| `Studio:Position` (`#studioPanePosition`) | 19 | **0** | Covered |
| `Studio:Text` (`#studioPaneText`) | 46 | **0** | Covered |
| `Studio:Advanced` (`#studioPaneAdvanced`) | 24 | **0** | Covered |
| `Library:Saved` (`#libPaneSaved`) | 16 | **0** | Covered |
| `Library:Import` (`#libPaneImport`) | 10 | **0** | Covered |
| `Library:Backup` (`#libPaneBackup`) | 19 | **0** | Covered |
| `Settings:Root` | 19 | **0** | Covered |
| `Settings:API:Gemini` | 15 | **0** | Covered |
| `Settings:API:Groq` | 16 | **0** | Covered |
| `Settings:Audio` | 14 | **0** | Covered |
| `Settings:Captions` | 9 | **0** | Covered |
| `Settings:Sync` | 9 | **0** | Covered |
| `Settings:Companion` | 10 | **0** | Covered |
| `Settings:Privacy` | 8 | **0** | Covered |
| `Full:SessionDashboard` ([`session.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/session.html)) | 12 | **0** | Covered |
| `Full:Options` ([`options.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/options.html)) | 57 | **0** | Covered |
| `Full:ExactGuide` ([`exact-guide.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/exact-guide.html)) | 17 | **0** | Covered |
| **Total Probed DOM Targets** | **550** | **0** | **100% Covered · 0 Console Errors** |

---

## 2. Dynamic State & Typography Coverage (`qa_42_metrics.json`)
- Verified `20 / 20` representative popup text categories (signature glyphs, headings, counts, helper notes, idle labels, empty hints) + all `3` full-page entrypoints respond with computed chromatic & shadow shifts (`changed: true`) and restore exact idle appearance on pointer exit (`restoredCleanly: true`).
- Note on native `<select>` option popup menus: native Chromium `<option>` popups inside opened `<select>` dropdowns are rendered by OS/browser chrome and cannot accept custom CSS hover shadows without breaking native accessibility; outer `<select>` triggers and all custom glass pickers (`#langModal`, `#voiceModal`) are fully covered.
