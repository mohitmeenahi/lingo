(() => {
  try {
    window.__lingoSourceBridge?.disconnect?.();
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
  let pollTicks = 0; // periodic exact-pcm-anchor cadence (~2s at 400ms poll)
  let seekTimer = null;
  let pendingSeek = null;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cleanup();
    cleanup = () => {};
    observer?.disconnect();
    if (seekTimer !== null) clearTimeout(seekTimer);
    seekTimer = null;
    pendingSeek = null;
    if (interval !== null) clearInterval(interval);
    interval = null;
    media = null;
    if (window.__lingoSourceBridge === bridge) delete window.__lingoSourceBridge;
  };

  function queryMediaDeep(root = document, maxNodes = 800) {
    const out = [];
    const seen = new Set();
    const roots = [root];
    let visited = 0;
    while (roots.length && visited < maxNodes) {
      const r = roots.shift();
      if (!r?.querySelectorAll) continue;
      try {
        for (const m of r.querySelectorAll('video,audio')) {
          if (!seen.has(m)) { seen.add(m); out.push(m); }
        }
        for (const el of r.querySelectorAll('*')) {
          visited += 1;
          if (visited >= maxNodes) break;
          if (el.id === 'lingo-subtitle-host') continue;
          if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
        }
      } catch {}
    }
    return out;
  }

  const pick = () => queryMediaDeep(document)
    .filter((element) => Number.isFinite(element.duration) || !element.paused)
    .sort((left, right) => {
      const lp = !left.paused && !left.ended ? 1 : 0;
      const rp = !right.paused && !right.ended ? 1 : 0;
      if (rp !== lp) return rp - lp;
      return (right.clientWidth * right.clientHeight) - (left.clientWidth * left.clientHeight);
    })[0] || null;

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
      if (pendingSeek) noteSeek(pendingSeek.from, actual);
      return false;
    }
    noteSeek(expected, actual);
    sampleBaseline();
    return true;
  };

  const sendPcmAnchor = () => {
    if (!media || disposed) return;
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'exact-pcm-anchor',
        mediaTime: media.currentTime,
        mainTime: media.currentTime,
        duration: Number.isFinite(media.duration) ? media.duration : 0,
        paused: Boolean(media.paused),
        rate: media.playbackRate || 1,
        ended: Boolean(media.ended)
      })).catch(() => {});
    } catch {}
  };

  const poll = () => {
    if (disposed || !media) return;
    if (completionSent) {
      if (!media.paused && !media.ended && Number(media.currentTime) < 3) {
        completionSent = false;
      } else {
        return;
      }
    }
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
    pollTicks += 1;
    if (pollTicks % 5 === 0) sendPcmAnchor();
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
    completionSent = false;
    media = next;
    previous = snapshot();
    sampleBaseline();
    const events = ['play', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'durationchange', 'loadedmetadata', 'ended'];
    const listeners = events.map((event) => {
      const listener = () => {
        if (['play', 'playing', 'pause', 'seeked', 'ratechange', 'durationchange', 'loadedmetadata', 'ended'].includes(event)) {
          sendPcmAnchor();
        }
        if (event === 'ended') { poll(); return; }
        if (event === 'seeked') checkSeek(0.5);
        if (event !== 'seeking') sampleBaseline();
        report(event);
      };
      media.addEventListener(event, listener);
      return [event, listener];
    });
    cleanup = () => listeners.forEach(([event, listener]) => media?.removeEventListener(event, listener));
    report('bound');
    sendPcmAnchor();
  };

  bind();
  if (disposed) return;
  observer = new MutationObserver(bind);
  observer.observe(document.documentElement, {childList: true, subtree: true});
  interval = setInterval(poll, 400);
  bridge = {report, disconnect: dispose};
  window.__lingoSourceBridge = bridge;
})();
