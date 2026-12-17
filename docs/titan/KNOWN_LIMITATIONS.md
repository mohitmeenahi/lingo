# CaptionFlow TITAN 2.0 — Known Limitations & External Blockers

## 1. Blocked / External Constraints

1. **CaptionFlow Mark #10 Artwork (`CF-BRAND-02`):**
   - The referenced custom artwork assets (`01_Final_Logo_Reference.png`, `02_Original_Selected_Concept_Sheet.png`, `CaptionFlow_AntiGravity_Handoff.txt`) live on a private Google Drive folder (`13hqy8lgC7XBNUBNvf_UBHtJy_OaUrA9y`) gated behind Google authentication and are not present anywhere locally on disk.
   - Per safety rules (`§§12–13`) and non-deceptive UI integrity, existing extension SVG/PNG icons were preserved instead of fabricating placeholder artwork.
2. **Google Chrome Branded CLI `--load-extension` Restriction:**
   - Google Chrome `159.0.8154.60` (and branded Chrome builds `137+`) silently ignore `--load-extension` CLI flags (`chrome://extensions` renders 0 items under automated launch).
   - Full MV3 automated extension testing executed cleanly on **Brave Browser** (which supports `--load-extension` identically on Chromium MV3), while Google Chrome `159.0.8154.60` was verified over local HTTP for popup DOM/CSS rendering. Installing unpacked into branded Chrome interactively works via `chrome://extensions` -> `Developer mode` -> `Load unpacked`.

## 2. Technical Platform Boundaries

1. **Widevine / FairPlay DRM Content:** Encrypted EME/DRM media segments cannot be decoded or demuxed in extension/browser userspace; subtitle tracks (`L1–L5` text tracks / external IMDb-matched databases) remain the primary path when clear external or page subtitle tracks exist.
2. **Sites Requiring Authentication Behind Cross-Site Cookies:** Some streaming CDNs reject cross-origin `chrome-extension://` fetches even with DNR `Referer`/`Origin` leases if strict `SameSite=Strict` cookies are enforced; the `page-fetch` same-tab proxy and MSE/Tab PCM fallbacks remain available when Master Audio Processing is ON.
3. **Unverified External Registries (`L0–L1`):** Community providers listed as `L0/L1` in `SOURCE_REGISTRY.md` without public anonymous endpoints (or permanently shut down sites such as Subscene/Subf2m/OpenSubtitles XML-RPC) are explicitly excluded from runtime adapters.
4. **Master Audio Processing OFF Trade-Off:** When Master Audio Processing is switched OFF, third-party streams without any pre-existing text/subtitle track or cached Vault entry intentionally do NOT record or transcribe tab audio; Precision Mode never overrides this setting.
