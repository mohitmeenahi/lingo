// Acceptance & regression tests for R3 (Continuous/Chunked Persistence & Instant Rewind),
// R4 (0.75s Early Rendering vs Exact SRT), and 1,000-file LRU Cache Eviction.
// Run: node --test persistence-rewind.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {
  MAX_CACHE_FILES,
  RENDER_LEAD_SECONDS,
  CueStore,
  AutoSwitch,
  ExactCache,
  exportSRT,
  fingerprint,
  cacheKey,
  ChunkLedger
} = require('./exact-engine.js');

// Lightweight deterministic mock IndexedDB supporting v1 -> v2 upgrades,
// onversionchange, out-of-line & keyPath keys, and single/multi-store transactions.
function createMockIndexedDB({initialVersion = 0, initialStores = []} = {}) {
  const backing = new Map();
  for (const name of initialStores) backing.set(name, {keyPath: null, data: new Map()});
  let currentVersion = initialVersion;
  const openHandles = [];

  const makeStoreHandle = (storeName, txQueue) => {
    const store = backing.get(storeName);
    if (!store) throw new Error(`Missing objectStore: ${storeName}`);
    const runOp = (fn) => {
      const req = {result: undefined, error: null, onsuccess: null, onerror: null};
      txQueue.push(() => {
        try {
          req.result = fn();
          req.onsuccess?.({target: req});
        } catch (err) {
          req.error = err;
          req.onerror?.({target: req});
        }
      });
      return req;
    };
    return {
      get: (key) => runOp(() => {
        const val = store.data.get(key);
        return val === undefined ? undefined : structuredClone(val);
      }),
      put: (value, key) => runOp(() => {
        const k = key !== undefined ? key : (store.keyPath ? value?.[store.keyPath] : undefined);
        store.data.set(k, value);
        return k;
      }),
      delete: (key) => runOp(() => {
        store.data.delete(key);
        return undefined;
      }),
      getAll: () => runOp(() => [...store.data.values()])
    };
  };

  return {
    backing,
    openHandles,
    open(_name, version = 1) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };
      queueMicrotask(() => {
        const db = {
          closed: false,
          version: Math.max(currentVersion, version),
          onversionchange: null,
          objectStoreNames: {
            contains: (name) => backing.has(name)
          },
          createObjectStore: (name, opts = {}) => {
            if (!backing.has(name)) {
              backing.set(name, {keyPath: opts.keyPath || null, data: new Map()});
            }
            return {};
          },
          close: () => { db.closed = true; },
          transaction: (_storeNames, _mode = 'readonly') => {
            if (db.closed) throw new Error('InvalidStateError: database is closed');
            const txQueue = [];
            const tx = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: (name) => makeStoreHandle(name, txQueue)
            };
            queueMicrotask(() => {
              try {
                for (const fn of txQueue) fn();
                tx.oncomplete?.({target: tx});
              } catch (err) {
                tx.error = err;
                tx.onerror?.({target: tx});
              }
            });
            return tx;
          }
        };
        openHandles.push(db);
        req.result = db;
        if (version > currentVersion) {
          currentVersion = version;
          try {
            req.onupgradeneeded?.({target: req});
          } catch (err) {
            req.error = err;
            req.onerror?.({target: req});
            return;
          }
        }
        req.onsuccess?.({target: req});
      });
      return req;
    }
  };
}

test('ExactCache opens IDB v2 creating partial store and wires onversionchange', async () => {
  // Simulate existing v1 DB with meta, payload, ledger (no partial yet)
  const idb = createMockIndexedDB({
    initialVersion: 1,
    initialStores: ['meta', 'payload', 'ledger']
  });
  let clock = 1000;
  const cache = new ExactCache({indexedDB: idb, now: () => ++clock});
  const fp = fingerprint({url: 'https://www.youtube.com/watch?v=abc123def', title: 'Demo', duration: 600});
  const key = cacheKey(fp, {sourceLanguage: 'auto', targetLanguage: 'en', model: 'live'});

  const savePartialFn = typeof cache.putPartial === 'function'
    ? cache.putPartial.bind(cache)
    : cache.savePartial?.bind(cache);
  assert.equal(typeof savePartialFn, 'function', 'ExactCache must expose putPartial or savePartial');
  assert.equal(typeof cache.getPartial, 'function', 'ExactCache must expose getPartial');

  await savePartialFn(key, {
    fingerprint: fp,
    sourceLanguage: 'auto',
    targetLanguage: 'en',
    duration: 600,
    coveredRanges: [[0, 120]],
    cues: [{id: 'live-1', start: 5, end: 8, source: 'Hola', translated: 'Hello', quality: 'live'}]
  });

  assert.equal(idb.backing.has('partial'), true, 'IDB v2 upgrade must create partial store');
  assert.equal(typeof idb.openHandles[0].onversionchange, 'function', 'db.onversionchange must be wired');

  // Verify onversionchange closes the handle cleanly without blocking future opens
  idb.openHandles[0].onversionchange();
  assert.equal(idb.openHandles[0].closed, true);

  const restored = await cache.getPartial(key, fp);
  assert.ok(restored);
  assert.deepEqual(restored.coveredRanges, [[0, 120]]);
  assert.ok(restored.cues instanceof CueStore);
  assert.equal(restored.cues.length, 1);
  assert.equal(restored.cues.cues[0].translated, 'Hello');

  // list() and stats() must include partial entries tagged status: 'partial'
  const fullKey = cacheKey(fp, {sourceLanguage: 'auto', targetLanguage: 'en', model: 'subs'});
  await cache.put(fullKey, {
    fingerprint: fp,
    sourceLanguage: 'auto',
    targetLanguage: 'en',
    model: 'subs',
    cues: [{id: 'ex-1', start: 5, end: 8, source: 'Hola', translated: 'Hello exact', quality: 'exact'}],
    complete: true
  });

  const listed = await cache.list();
  assert.equal(listed.length, 2);
  assert.ok(listed.some((item) => item.key === key && item.status === 'partial'));
  assert.ok(listed.some((item) => item.key === fullKey && item.status === 'complete'));

  const stats = await cache.stats();
  assert.equal(stats.files, 2);
});

test('ExactCache enforces MAX_CACHE_FILES === 1000 LRU eviction boundary (1005 -> 1000)', async () => {
  assert.equal(MAX_CACHE_FILES, 1000);
  const idb = createMockIndexedDB();
  let clock = 10000;
  const cache = new ExactCache({indexedDB: idb, now: () => (clock += 10)});

  const keys = [];
  for (let i = 0; i < 1005; i += 1) {
    const fp = fingerprint({url: `https://video.example/watch/${i}`, title: `Video ${i}`, duration: 120});
    const key = cacheKey(fp, {targetLanguage: 'en', model: 'subs'});
    keys.push({key, fp});
    await cache.put(key, {
      fingerprint: fp,
      targetLanguage: 'en',
      model: 'subs',
      cues: [{id: `c-${i}`, start: 1, end: 3, source: `Line ${i}`, translated: `Line ${i}`}],
      complete: true
    });
    // Touch entry #0 after 500 inserts so it is NOT the LRU victim
    if (i === 500) {
      await cache.get(keys[0].key, keys[0].fp);
    }
  }

  const stats = await cache.stats();
  assert.equal(stats.files, 1000);
  assert.equal(stats.maxFiles, 1000);

  // Entry #0 was touched at i=500 so it survived; entries #1..#5 were evicted
  assert.ok(await cache.get(keys[0].key, keys[0].fp), 'recently accessed entry #0 must survive LRU');
  for (let evictedIdx = 1; evictedIdx <= 5; evictedIdx += 1) {
    assert.equal(await cache.get(keys[evictedIdx].key, keys[evictedIdx].fp), null, `entry #${evictedIdx} should be evicted`);
  }
  assert.ok(await cache.get(keys[1004].key, keys[1004].fp), 'newest entry #1004 must survive');
});

test('CueStore.replaceRange upgrades live cues with exact and never overwrites exact with live', () => {
  const store = new CueStore([
    {id: 'live-1', start: 10, end: 14, source: 'live a', translated: 'live a', quality: 'live'},
    {id: 'live-2', start: 18, end: 22, source: 'live b', translated: 'live b', quality: 'live'},
    {id: 'exact-1', start: 32, end: 36, source: 'exact c', translated: 'exact c', quality: 'exact'},
    {id: 'live-3', start: 50, end: 54, source: 'live d', translated: 'live d', quality: 'live'}
  ]);

  assert.equal(typeof store.replaceRange, 'function', 'CueStore.replaceRange must exist');

  // Exact cues replace live cues in [10, 40], preserving exact-1 at [32, 36] and live-3 at [50, 54]
  store.replaceRange(10, 40, [
    {id: 'exact-a', start: 10.2, end: 14.2, source: 'exact a', translated: 'exact a', quality: 'exact'},
    {id: 'exact-b', start: 18.1, end: 22.1, source: 'exact b', translated: 'exact b', quality: 'exact'}
  ], {onlyQuality: 'live'});

  const ids = store.cues.map((c) => c.id);
  assert.equal(ids.includes('live-1'), false);
  assert.equal(ids.includes('live-2'), false);
  assert.ok(ids.includes('exact-a'));
  assert.ok(ids.includes('exact-b'));
  assert.ok(ids.includes('exact-1'), 'existing exact cue in range must not be removed');
  assert.ok(ids.includes('live-3'), 'live cue outside range must remain');

  // Attempting to overwrite exact cues with live cues via replaceRange({onlyQuality: 'live'}) leaves exact cues intact
  store.replaceRange(0, 60, [
    {id: 'live-new', start: 10.5, end: 12, source: 'live override', translated: 'live override', quality: 'live'}
  ], {onlyQuality: 'live'});
  assert.ok(store.cues.some((c) => c.id === 'exact-a'));
  assert.ok(store.cues.some((c) => c.id === 'exact-1'));
  assert.equal(store.cues.some((c) => c.id === 'live-3'), false);
});

test('multi-interval coveredRanges merging stays finite (never Infinity) and supports instant rewind <60s or failed phase', () => {
  // ChunkLedger multi-interval contiguity
  const fp = fingerprint({url: 'https://video.example/watch/99', duration: 1200});
  const ledger = new ChunkLedger({fingerprint: fp, duration: 1200});
  ledger.mark(0, 'done'); // [0, 120]
  ledger.mark(2, 'done'); // [420, 1020]
  const ranges = ledger.coveredRanges();
  assert.deepEqual(ranges, [[0, 120], [420, 1020]]);
  for (const [s, e] of ranges) {
    assert.ok(Number.isFinite(s) && Number.isFinite(e), 'coveredRanges must only contain finite numbers');
  }

  // AutoSwitch instant rewind (seek: true) enters exact immediately even with lead < 60s and prepAlive: false (failed)
  const auto = new AutoSwitch();
  assert.equal(auto.mode, 'live');

  // Normal forward play with lead < 60s stays live
  const fwd = auto.update({
    playhead: 45, lead: 15, covered: true, coverageEnd: 60,
    duration: 900, prepAlive: true, atCueBoundary: true, seek: false
  });
  assert.equal(fwd.mode, 'live');
  assert.equal(fwd.changed, false);

  // Instant rewind (seek: true) into covered partial/live chunk with lead = 15s and prepAlive = false enters exact!
  const rewind = auto.update({
    playhead: 45, lead: 15, covered: true, coverageEnd: 60,
    duration: 900, prepAlive: false, atCueBoundary: false, seek: true
  });
  assert.equal(rewind.mode, 'exact');
  assert.equal(rewind.changed, true);

  // Seeking outside covered ranges exits back to live cleanly
  const out = auto.update({
    playhead: 250, lead: 0, covered: false, coverageEnd: 120,
    duration: 900, prepAlive: false, atCueBoundary: false, seek: true
  });
  assert.equal(out.mode, 'live');
  assert.equal(out.changed, true);
});

test('renderer shift shows cues +0.75s early (delayMs: -750) while exportSRT() keeps exact unshifted timestamps', () => {
  assert.equal(RENDER_LEAD_SECONDS, 0.75);
  const store = new CueStore([
    {id: 'q1', start: 10, end: 13.5, source: 'Original line', translated: 'Translated line', quality: 'exact'}
  ]);

  // delayMs: -750 => renderer shift = +0.75s => cue at t=10.000 appears at t=9.250
  assert.equal(store.cueAt(9.20, {shift: 0.75}), null);
  assert.equal(store.cueAt(9.25, {shift: 0.75})?.id, 'q1');

  // Exported SRT must use exact unshifted timestamps (00:00:10,000 --> 00:00:13,500)
  const exported = exportSRT(store);
  assert.match(exported, /00:00:10,000 --> 00:00:13,500/);
  assert.match(exported, /Translated line/);
});
