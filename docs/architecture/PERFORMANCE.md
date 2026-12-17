# Performance architecture

CaptionFlow 2.0.1 keeps the caption, translation, vault, and audio pipeline. This version changes when that pipeline is allowed to touch a page.

## Decision

The service worker used to register `page-player-probe.js`, `mse-capture.js`, and `player-probe-bridge.js` with `persistAcrossSessions` for every granted origin, in every frame, at `document_start`. Those files wrap `fetch`, `XMLHttpRequest`, and `SourceBuffer.appendBuffer`, and they observe the document. That work ran while the user was only browsing.

Media URLs are still recorded by the existing non-blocking `webRequest` listeners. The same probe files are injected by `injectPlayerProbe()` into the active tab when Translate starts, and `dispose()` runs on stop.

Segments that were buffered before the click are no longer stashed. The session uses sniffed URLs, subtitle files, and tab audio after the click.

## Other cuts in this version

- Caption rendering follows `requestVideoFrameCallback` while a video is playing. The 250ms timer does not also render that frame. Saved captions use the same clock. The old 80ms saved-caption poll is gone.
- The popup redraws the home status only when engine state changes.
- Pointer tracking no longer reads `offsetParent` (that forces layout) and no longer drops its geometry cache on color or opacity transitions.

## Measured

`node scripts/bench-append-hotpath.mjs` on this machine, four runs, 3,000 `appendBuffer` calls of a 256KB chunk, after the buffer mime was already classified:

| Buffer | `checkpoint/pre-idle-cutover` | 2.0.1 |
| --- | ---: | ---: |
| `video/mp4` | 3.11–5.63 ms | 0.74–0.79 ms |
| `audio/mp4` | 66.58–78.39 ms | 56.45–62.86 ms |

The video path was already a reject. The early return avoids building a byte view first, and that result is stable. The audio difference moves between runs; audio segments are still inspected during an active session, which is the capture feature. Idle pages no longer install the hook, so those appends cost nothing from this extension until Translate is pressed.

`node --test` on the idle-policy tests plus the existing exact, titan, UI, permission, and persistence suites: 49 passed, 0 failed.

## Not measured

No Brave CPU profile of a live YouTube page was captured for this change. Do not read the table above as a claim about whole-browser CPU while watching a video. The idle win is that the hooks are not installed. Confirm it by reloading the unpacked extension, reloading open tabs, playing a video without pressing Translate, and checking that the page has no `__lingoPlayerProbe` or `__lingoMseCapture`.

## Rollback

Previous implementation: branch `checkpoint/pre-idle-cutover` at `c323719`.

```sh
git stash push -u -m "idle cutover"
git checkout checkpoint/pre-idle-cutover
```

Return with `git checkout project-silk` and `git stash pop`. Reload the extension and open tabs afterward. A page that already ran the old hooks keeps them until it navigates.
