(() => {
  try {
    window.__avorythmPlusSourceBridge?.disconnect?.();
  } catch {}

  let media = null;
  let cleanup = () => {};
  let previous = null;
  let completionSent = false;
  let interval = null;
  let observer = null;
  let bridge = null;
  // Seek detection: expected playhead from last sample vs actual. A jump
  // beyond tolerance means the user skipped; captions/dub in flight belong
  // to the old position and must be dropped downstream.
  let baseline = null;
  let pollTicks = 0; // periodic exact-pcm-anchor cadence (~5s at 400ms poll)
  let seekTimer = null;
  let pendingSeek = null;
  let disposed = false;
  // Same-tab sync: hidden clone <audio> plays B seconds ahead of the muted
  // main video; tabCapture hears only the clone, offscreen delays it back.
  let clone = null;
  let cloneLead = 0;
  let cloneTimer = null;
  let mainWasMuted = null;
  let mainVolume = 1;
  const stopClone = () => {
    if (cloneTimer !== null) clearInterval(cloneTimer);
    cloneTimer = null;
    if (clone) { try { clone.pause(); clone.removeAttribute('src'); clone.load(); clone.remove(); } catch {} clone = null; }
    if (media && mainWasMuted !== null) { media.muted = mainWasMuted; media.volume = mainVolume; }
    mainWasMuted = null;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopClone();
    cleanup();
    cleanup = () => {};
    observer?.disconnect();
    if (seekTimer !== null) clearTimeout(seekTimer);
    seekTimer = null;
    pendingSeek = null;
    if (interval !== null) clearInterval(interval);
    interval = null;
    media = null;
    if (window.__avorythmPlusSourceBridge === bridge) delete window.__avorythmPlusSourceBridge;
  };
  const pick = () => [...document.querySelectorAll('video,audio')].filter((el) => !el.dataset?.avorythmClone)
    .filter((element) => Number.isFinite(element.duration) || !element.paused)
    .sort((left, right) => (right.clientWidth * right.clientHeight) - (left.clientWidth * left.clientHeight))[0] || null;
  const snapshot = () => ({
    currentTime: Number(media?.currentTime) || 0,
    duration: Number.isFinite(media?.duration) ? media.duration : null,
    paused: Boolean(media?.paused),
    ended: Boolean(media?.ended),
    mediaUrl: String(media?.currentSrc || media?.src || ''),
    pageUrl: String(window.location?.href || ''),
    title: String(document.title || '')
  });
  const report = (event = 'state', override = {}) => {
    if (disposed || !media) return;
    const state = {...snapshot(), ...override};
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'source-media-state',
        event,
        state
      })).catch(dispose);
    } catch {
      dispose();
      return;
    }
    previous = state;
  };
  const sampleBaseline = () => {
    if (!media) { baseline = null; return; }
    baseline = {
      time: Number(media.currentTime) || 0,
      wall: performance.now(),
      rate: Number(media.playbackRate) || 1,
      paused: Boolean(media.paused)
    };
  };
  const expectedTime = () => {
    if (!baseline) return Number(media?.currentTime) || 0;
    if (baseline.paused) return baseline.time;
    return baseline.time + ((performance.now() - baseline.wall) / 1000) * baseline.rate;
  };
  const sendSeek = () => {
    seekTimer = null;
    if (disposed || !media || !pendingSeek) return;
    const seek = pendingSeek;
    pendingSeek = null;
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'source-seek',
        event: 'seek',
        from: seek.from,
        to: seek.to,
        state: snapshot()
      })).catch(dispose);
    } catch {
      dispose();
    }
  };
  // Debounced: scrubbing fires many seeked events; only the landing spot
  // matters, so coalesce into one report ~300ms after the last jump.
  const noteSeek = (from, to) => {
    pendingSeek = {from, to};
    if (seekTimer !== null) clearTimeout(seekTimer);
    seekTimer = setTimeout(sendSeek, 300);
  };
  const checkSeek = (tolerance) => {
    if (disposed || !media || completionSent) return false;
    const actual = Number(media.currentTime) || 0;
    const expected = expectedTime();
    if (Math.abs(actual - expected) <= tolerance) {
      // Still scrubbing after an earlier jump: keep the pending report's
      // landing spot current so the debounced send carries the final `to`.
      if (pendingSeek) noteSeek(pendingSeek.from, actual);
      return false;
    }
    noteSeek(expected, actual);
    sampleBaseline();
    return true;
  };
  const poll = () => {
    if (disposed || !media || completionSent) return;
    const next = snapshot();
    const duration = previous?.duration;
    const nearEnd = Number.isFinite(duration) && previous.currentTime >= duration - Math.max(0.75, duration * 0.0025);
    const identityChanged = previous && (
      next.mediaUrl !== previous.mediaUrl ||
      next.pageUrl !== previous.pageUrl ||
      next.title !== previous.title
    );
    const restarted = previous && next.currentTime + 1 < previous.currentTime && next.currentTime <= 2;
    if (next.ended || nearEnd && (identityChanged || restarted)) {
      completionSent = true;
      report('completed', {completed: true, completionReason: next.ended ? 'ended' : 'media-transition'});
      return;
    }
    // Periodic main-media anchor for the low-latency PCM rolling exact
    // fallback (no-op while a clone runs — capture hears the clone then,
    // and exact-clone-anchor covers that mapping).
    pollTicks += 1;
    if (pollTicks % 13 === 0) sendPcmAnchor();
    // Poll fallback for players that suppress seeked: playhead >1.5s away
    // from where continuous playback would have put it.
    if (!identityChanged) checkSeek(1.5);
    sampleBaseline();
    previous = next;
  };
  const bind = () => {
    if (disposed) return;
    const next = pick();
    if (!next || next === media) return;
    const previousDuration = previous?.duration;
    const previousNearEnd = Number.isFinite(previousDuration) &&
      previous.currentTime >= previousDuration - Math.max(0.75, previousDuration * 0.0025);
    if (media && previousNearEnd && !completionSent) {
      completionSent = true;
      report('completed', {completed: true, completionReason: 'media-transition'});
      return;
    }
    cleanup();
    media = next;
    previous = snapshot();
    sampleBaseline();
    const events = ['play', 'pause', 'seeking', 'seeked', 'ratechange', 'durationchange', 'loadedmetadata', 'ended'];
    const listeners = events.map((event) => {
      const listener = () => {
        if (clone) {
          if (event === 'pause') clone.pause();
          else if (event === 'play') clone.play().catch(() => {});
          else if (event === 'ratechange') clone.playbackRate = media.playbackRate;
          else if (event === 'seeked') {
            try { clone.currentTime = media.currentTime + cloneLead; } catch {}
            sendAnchor();
          }
          if (['play', 'pause', 'seeked', 'ratechange', 'ended'].includes(event)) sendCloneAnchor();
        }
        // Main-media anchors for low-latency PCM rolling exact: sent
        // before the completed report below so the recorder can flush
        // its tail; background still stops the session on 'completed'
        // exactly as before. No clone is started for this — capture
        // already hears the main video at the playhead.
        if (!clone && ['play', 'pause', 'seeked', 'ratechange', 'ended'].includes(event)) {
          sendPcmAnchor();
        }
        if (event === 'ended') { poll(); return; }
        if (event === 'seeked') checkSeek(0.5);
        // On 'seeking', currentTime may already read as the target; keep the
        // old baseline so 'seeked' can measure the jump against it.
        if (event !== 'seeking') sampleBaseline();
        report(event);
      };
      media.addEventListener(event, listener);
      return [event, listener];
    });
    cleanup = () => listeners.forEach(([event, listener]) => media?.removeEventListener(event, listener));
    report('bound');
    sendPcmAnchor(); // seed the PCM rolling mapping at bind (no clone yet)
  };


  // Low-latency exact PCM rolling anchors: capture-timeline -> main
  // media-time mapping for the offscreen recorder (exact-clone.js
  // reused). Only while NO clone exists: with a clone running capture
  // hears the clone (ahead of main), so a main-media anchor would
  // mis-map every slice by the clone lead. Background additionally
  // gates relay on capture tab + active + not same-tab, and offscreen
  // only feeds its PCM recorder in low-latency mode.
  const sendPcmAnchor = () => {
    if (clone || !media || disposed) return;
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'exact-pcm-anchor',
        mediaTime: media.currentTime,
        mainTime: media.currentTime,
        paused: Boolean(media.paused),
        rate: media.playbackRate || 1,
        ended: Boolean(media.ended)
      })).catch(() => {});
    } catch {}
  };
  const sendAnchor = () => {
    if (!clone || !media) return;
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'same-tab-anchor',
        mediaTime: clone.currentTime,
        mainTime: media.currentTime,
        paused: media.paused,
        rate: clone.playbackRate
      })).catch(() => {});
    } catch {}
  };
  // Exact clone-record fallback anchors: capture-timeline -> clone
  // media-time mapping for the offscreen recorder (exact-clone.js).
  // Separate from same-tab-anchor so periodic re-anchoring never resets
  // the same-tab silence check or cue queue. Sent on play/pause/seek/
  // rate/ended and every ~5s while the clone exists.
  const sendCloneAnchor = () => {
    if (!clone || !media) return;
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'exact-clone-anchor',
        mediaTime: clone.currentTime,
        mainTime: media.currentTime,
        paused: Boolean(media.paused || clone.paused),
        rate: clone.playbackRate,
        ended: Boolean(clone.ended)
      })).catch(() => {});
    } catch {}
  };
  const failClone = (reason) => {
    stopClone();
    try {
      Promise.resolve(chrome.runtime.sendMessage({type: 'same-tab-failed', reason})).catch(() => {});
    } catch {}
  };
  const startClone = async (leadSeconds) => {
    const main = pick();
    if (!main) return {ok: false, reason: 'no_media'};
    media = main;
    const src = String(main.currentSrc || main.src || '');
    if (!/^https?:\/\//i.test(src) || /\.(m3u8|mpd)(\?|#|$)/i.test(src)) {
      return {ok: false, reason: 'not_direct_src'};
    }
    stopClone();
    cloneLead = Math.max(4, Math.min(30, Number(leadSeconds) || 8));
    mainWasMuted = main.muted;
    mainVolume = main.volume;
    clone = document.createElement('audio');
    clone.src = src;
    clone.preload = 'auto';
    clone.muted = false;
    clone.volume = Math.max(0.05, mainVolume || 1);
    clone.playbackRate = main.playbackRate || 1;
    clone.preservesPitch = true;
    clone.style.display = 'none';
    clone.dataset.avorythmClone = '1';
    document.documentElement.appendChild(clone);
    clone.addEventListener('error', () => failClone('clone_error'), {once: true});
    clone.addEventListener('ended', () => sendCloneAnchor(), {once: true});
    try {
      clone.currentTime = main.currentTime + cloneLead;
    } catch {}
    main.muted = true;
    try {
      await clone.play();
    } catch (error) {
      failClone('clone_autoplay_blocked');
      return {ok: false, reason: 'clone_autoplay_blocked'};
    }
    if (main.paused) clone.pause();
    sendAnchor();
    sendCloneAnchor();
    // Drift correction: hold clone-main == lead by nudging clone rate only.
    let cloneTicks = 0;
    cloneTimer = setInterval(() => {
      cloneTicks += 1;
      if (cloneTicks % 10 === 0) sendCloneAnchor(); // ~5s exact re-anchor
      if (!clone || !media || media.paused || clone.paused || clone.ended) return;
      const gap = (clone.currentTime - media.currentTime) - cloneLead;
      clone.playbackRate = (media.playbackRate || 1) * (gap > 0.35 ? 0.97 : gap < -0.35 ? 1.03 : 1);
    }, 500);
    return {ok: true, mediaTime: clone.currentTime, mainTime: main.currentTime};
  };
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== 'avorythm-same-tab') return false;
      if (message.action === 'start') {
        startClone(message.leadSeconds).then(sendResponse, () => sendResponse({ok: false, reason: 'clone_failed'}));
        return true;
      }
      if (message.action === 'stop') { stopClone(); sendResponse({ok: true}); }
      return false;
    });
  } catch {}

  bind();
  if (disposed) return;
  observer = new MutationObserver(bind);
  observer.observe(document.documentElement, {childList: true, subtree: true});
  interval = setInterval(poll, 400);
  bridge = {report, disconnect: dispose};
  window.__avorythmPlusSourceBridge = bridge;
})();
