// Node tests for the DASH text AdaptationSet rung (exact-dash.js
// downloadExactDashSubtitles). Synthetic MPDs + mock fetch only.
// Run: node --test exact-dash-text.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMpd, isTextAdaptationSet, isAudioAdaptationSet,
  selectTextRepresentation, parseDashTtmlCues, downloadExactDashSubtitles,
} from './exact-dash.js';

const BASE = 'https://cdn.example.com/dash/manifest.mpd';

function mockFetch(routes, {delayMs = 0} = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn = async (url, init = {}) => {
    calls.push(String(url));
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const route = routes[String(url)];
      if (route === undefined) {
        return {
          ok: false, status: 404, url: String(url),
          headers: {get: () => null},
          text: async () => '', arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      const body = route.body ?? route;
      let bytes = typeof body === 'string'
        ? new TextEncoder().encode(body) : body;
      let status = route.status ?? 200;
      const range = init.headers?.Range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] === '' ? bytes.length : Number(m[2]) + 1;
          bytes = bytes.subarray(start, end);
          status = 206;
        }
      }
      const copy = bytes.slice();
      return {
        ok: status >= 200 && status < 300, status, url: String(url),
        headers: {get: () => null},
        text: async () => new TextDecoder().decode(copy),
        arrayBuffer: async () => copy.buffer.slice(
          copy.byteOffset, copy.byteOffset + copy.byteLength),
      };
    } finally {
      inFlight -= 1;
    }
  };
  fetchFn.calls = calls;
  fetchFn.maxInFlight = () => maxInFlight;
  return fetchFn;
}

const mpd = (periods, attrs = 'mediaPresentationDuration="PT20S"') =>
  `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" ${attrs}>
${periods}
</MPD>`;

const vtt = (cues) => `WEBVTT\n\n${cues.map(([start, end, text]) =>
  `${start} --> ${end}\n${text}`).join('\n\n')}\n`;

// ---------------------------------------------------------- ISOBMFF helpers

const ascii = (s) => new TextEncoder().encode(s);
const u32 = (v) => new Uint8Array(
  [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const part of parts) { out.set(part, off); off += part.length; }
  return out;
};
const box = (type, ...parts) => {
  const body = concat(parts);
  return concat([u32(body.length + 8), ascii(type), body]);
};
const fullBox = (type, version, flags, ...parts) => box(type,
  new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255,
    flags & 255]), ...parts);

function textInitSegment(format, timescale = 1000) {
  const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0),
    u32(0), u32(0), u32(0));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale),
    u32(0), new Uint8Array([0x55, 0xc4, 0, 0]));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('text'),
    u32(0), u32(0), u32(0), ascii('TextHandler\0'));
  const entry = format === 'stpp'
    ? box('stpp', new Uint8Array(6), new Uint8Array([0, 1]),
        ascii('http://www.w3.org/ns/ttml\0'))
    : box('wvtt', new Uint8Array(6), new Uint8Array([0, 1]));
  const stsd = fullBox('stsd', 0, 0, u32(1), entry);
  const trex = fullBox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0));
  return concat([
    box('ftyp', ascii('isom'), u32(0), ascii('isomiso6')),
    box('moov',
      box('trak', tkhd, box('mdia', mdhd, hdlr,
        box('minf', box('stbl', stsd)))),
      box('mvex', trex)),
  ]);
}

// samples: [{durationTicks, bytes}]; tfdtVersion 0 or 1.
function textMediaSegment(samples, decodeTicks, tfdtVersion = 1) {
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1)); // default-base-is-moof
  const tfdt = tfdtVersion === 1
    ? fullBox('tfdt', 1, 0, u32(Math.floor(decodeTicks / 2 ** 32)),
        u32(decodeTicks >>> 0))
    : fullBox('tfdt', 0, 0, u32(decodeTicks));
  const makeTrun = (dataOffset) => fullBox('trun', 0, 0x301,
    u32(samples.length), u32(dataOffset),
    ...samples.flatMap((s) => [u32(s.durationTicks), u32(s.bytes.length)]));
  const moofLength = box('moof',
    fullBox('mfhd', 0, 0, u32(1)),
    box('traf', tfhd, tfdt, makeTrun(0))).length;
  const moof = box('moof',
    fullBox('mfhd', 0, 0, u32(1)),
    box('traf', tfhd, tfdt, makeTrun(moofLength + 8)));
  return concat([moof, box('mdat', ...samples.map((s) => s.bytes))]);
}

const ttmlDoc = (inner) =>
  `<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml">` +
  `<body><div>${inner}</div></body></tt>`;

// ------------------------------------------------------------------- tests

test('template VTT: target language beats main default, forced last, ' +
     'timeline+PTO window, segment-relative cues shifted', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.640028">
      <Representation id="v1" bandwidth="800000"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2" lang="ja">
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="ja">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1000" presentationTimeOffset="2000"
          media="subs/ja-$Number$.vtt">
        <SegmentTimeline><S t="2000" d="10000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="ja" bandwidth="1000"/>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="forced-subtitle"/>
      <SegmentTemplate timescale="1000" media="subs/en-forced-$Number$.vtt">
        <SegmentTimeline><S t="0" d="10000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="enf" bandwidth="500"/>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Label>English</Label>
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1000" presentationTimeOffset="2000"
          media="subs/en-$Number$.vtt">
        <SegmentTimeline><S t="2000" d="10000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="en" bandwidth="2000"/>
    </AdaptationSet>
  </Period>`);
  const routes = {
    [BASE]: manifest,
    'https://cdn.example.com/dash/subs/en-1.vtt':
      vtt([['00:00:01.000', '00:00:03.000', 'Hello &amp; welcome']]),
    // Segment-relative times in segment 2 (window 10-20s) shift by 10s.
    'https://cdn.example.com/dash/subs/en-2.vtt':
      vtt([['00:00:02.000', '00:00:04.000', 'world']]),
    'https://cdn.example.com/dash/subs/ja-1.vtt':
      vtt([['00:00:01.000', '00:00:03.000', 'こんにちは']]),
    'https://cdn.example.com/dash/subs/ja-2.vtt':
      vtt([['00:00:12.000', '00:00:14.000', '世界']]),
  };

  const en = await downloadExactDashSubtitles(BASE,
    {fetch: mockFetch(routes), targetLanguage: 'en'});
  assert.equal(en.language, 'en');
  assert.equal(en.format, 'vtt');
  assert.equal(en.durationSec, 20);
  assert.equal(en.segmentCount, 2);
  assert.equal(en.directMedia, false);
  assert.equal(en.rendition.representationId, 'en');
  assert.equal(en.rendition.name, 'English');
  assert.equal(en.rendition.forced, false);
  assert.deepEqual(en.cues, [
    {start: 1, end: 3, text: 'Hello & welcome'},
    {start: 12, end: 14, text: 'world'},
  ]);

  // No language opts: main-role ja (lower bandwidth) wins over en main;
  // absolute cue times in segment 2 are not shifted.
  const ja = await downloadExactDashSubtitles(BASE,
    {fetch: mockFetch(routes)});
  assert.equal(ja.language, 'ja');
  assert.deepEqual(ja.cues.map((c) => [c.start, c.end]), [[1, 3], [12, 14]]);
});

test('media-time cue base: large presentationTimeOffset subtracted', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="ja">
      <SegmentTemplate timescale="1000" presentationTimeOffset="3600000"
          media="ja-$Number$.vtt">
        <SegmentTimeline><S t="3600000" d="10000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="ja" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const result = await downloadExactDashSubtitles(BASE, {fetch: mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/ja-1.vtt':
      vtt([['01:00:01.000', '01:00:03.000', 'one']]),
    'https://cdn.example.com/dash/ja-2.vtt':
      vtt([['01:00:12.000', '01:00:14.000', 'two']]),
  })});
  assert.deepEqual(result.cues, [
    {start: 1, end: 3, text: 'one'},
    {start: 12, end: 14, text: 'two'},
  ]);
});

test('TTML SegmentList: BaseURL chain, byte ranges, source-language ' +
     'selection, container offsets, span/br/entities', async () => {
  const doc1 = ttmlDoc(
    '<p begin="1s" end="3s">こんにちは <span>世界</span> &amp; friends<br/>again</p>');
  const doc2 = `<?xml version="1.0"?>
<tt xmlns="http://www.w3.org/ns/ttml"><body>
<div begin="1s"><p begin="1s" end="3s">second segment</p></div>
</body></tt>`;
  const len1 = new TextEncoder().encode(doc1).length;
  const len2 = new TextEncoder().encode(doc2).length;
  const manifest = mpd(`<Period>
    <BaseURL>subs/</BaseURL>
    <AdaptationSet mimeType="application/ttml+xml" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1000" duration="10000" media="en-$Number$.ttml"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="application/ttml+xml" lang="ja">
      <SegmentList timescale="1000" duration="10000">
        <SegmentURL media="ja.ttml" mediaRange="0-${len1 - 1}"/>
        <SegmentURL media="ja.ttml" mediaRange="${len1}-${len1 + len2 - 1}"/>
      </SegmentList>
      <Representation id="ja" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const fetchFn = mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/subs/ja.ttml': doc1 + doc2,
  });
  const result = await downloadExactDashSubtitles(BASE,
    {fetch: fetchFn, language: 'ja'});
  assert.equal(result.language, 'ja');
  assert.equal(result.format, 'ttml');
  assert.equal(result.segmentCount, 2);
  assert.deepEqual(result.cues, [
    {start: 1, end: 3, text: 'こんにちは 世界 & friends again'},
    // div begin 1s + p begin 1s = 2s segment-relative, shifted by 10s.
    {start: 12, end: 14, text: 'second segment'},
  ]);
});

test('SegmentBase whole file + multi-period period-relative cues', async () => {
  const manifest = mpd(`
  <Period id="p1" start="PT0S" duration="PT10S">
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Representation id="en1" bandwidth="1000"><BaseURL>en-1.vtt</BaseURL></Representation>
    </AdaptationSet>
  </Period>
  <Period id="p2" start="PT10S" duration="PT10S">
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Representation id="en2" bandwidth="1000"><BaseURL>en-2.vtt</BaseURL></Representation>
    </AdaptationSet>
  </Period>`);
  const result = await downloadExactDashSubtitles(BASE, {fetch: mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/en-1.vtt':
      vtt([['00:00:01.000', '00:00:03.000', 'first period']]),
    // Period-relative times in period 2 shift by the 10s period start.
    'https://cdn.example.com/dash/en-2.vtt':
      vtt([['00:00:01.000', '00:00:03.000', 'second period']]),
  })});
  assert.equal(result.segmentCount, 2);
  assert.equal(result.durationSec, 20);
  assert.deepEqual(result.cues, [
    {start: 1, end: 3, text: 'first period'},
    {start: 11, end: 13, text: 'second period'},
  ]);
});

test('stpp encapsulated: init + timeline/PTO + tfdt sample timing', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2" lang="ja">
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="application/mp4" codecs="stpp" lang="ja">
      <SegmentTemplate timescale="1000" presentationTimeOffset="5000"
          initialization="subs/init.mp4" media="subs/seg-$Number$.m4s">
        <SegmentTimeline><S t="5000" d="10000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="stpp-ja" bandwidth="2000"/>
    </AdaptationSet>
  </Period>`);
  const seg1 = textMediaSegment([{
    durationTicks: 10000,
    bytes: ascii(ttmlDoc('<p begin="1s" end="3s">stpp one</p>')),
  }], 5000, 1);
  const seg2 = textMediaSegment([{
    durationTicks: 10000,
    bytes: ascii(ttmlDoc('<p begin="2s" end="4s">stpp two</p>')),
  }], 15000, 0);
  const result = await downloadExactDashSubtitles(BASE, {fetch: mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/subs/init.mp4': textInitSegment('stpp'),
    'https://cdn.example.com/dash/subs/seg-1.m4s': seg1,
    'https://cdn.example.com/dash/subs/seg-2.m4s': seg2,
  })});
  assert.equal(result.format, 'stpp');
  assert.equal(result.language, 'ja');
  assert.deepEqual(result.cues, [
    {start: 1, end: 3, text: 'stpp one'},
    {start: 12, end: 14, text: 'stpp two'},
  ]);
});

test('wvtt encapsulated: vtte/vttc samples timed by trun durations', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet mimeType="application/mp4" codecs="wvtt" lang="en">
      <SegmentTemplate timescale="1000" duration="10000"
          initialization="init.mp4" media="seg$Number$.m4s"/>
      <Representation id="wvtt-en" bandwidth="2000"/>
    </AdaptationSet>
  </Period>`);
  const cueSample = (text) => box('vttc', box('payl', ascii(text)));
  const seg1 = textMediaSegment([
    {durationTicks: 2000, bytes: box('vtte')},
    {durationTicks: 3000, bytes: cueSample('Hello <b>wvtt</b>')},
    {durationTicks: 5000, bytes: box('vtte')},
  ], 0);
  const seg2 = textMediaSegment([
    {durationTicks: 4000, bytes: cueSample('second wvtt cue')},
    {durationTicks: 6000, bytes: box('vtte')},
  ], 10000);
  const result = await downloadExactDashSubtitles(BASE, {fetch: mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/init.mp4': textInitSegment('wvtt'),
    'https://cdn.example.com/dash/seg1.m4s': seg1,
    'https://cdn.example.com/dash/seg2.m4s': seg2,
  })});
  assert.equal(result.format, 'wvtt');
  assert.deepEqual(result.cues, [
    {start: 2, end: 5, text: 'Hello wvtt'},
    {start: 10, end: 14, text: 'second wvtt cue'},
  ]);
});

test('parallel segment fetch respects concurrency', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <SegmentTemplate timescale="1000" duration="2000" media="s$Number$.vtt"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`, 'mediaPresentationDuration="PT12S"');
  const routes = {[BASE]: manifest};
  for (let i = 1; i <= 6; i++) {
    routes[`https://cdn.example.com/dash/s${i}.vtt`] =
      vtt([['00:00:00.500', '00:00:01.000', `cue ${i}`]]);
  }
  const fetchFn = mockFetch(routes, {delayMs: 20});
  const result = await downloadExactDashSubtitles(BASE,
    {fetch: fetchFn, concurrency: 3});
  assert.ok(fetchFn.maxInFlight() > 1, 'segments fetched in parallel');
  assert.ok(fetchFn.maxInFlight() <= 3, 'concurrency cap respected');
  assert.deepEqual(result.cues.map((c) => c.start),
    [0.5, 2.5, 4.5, 6.5, 8.5, 10.5]);
});

test('injected parseCues: .source cues accepted, throw falls back', async () => {
  const manifest = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <SegmentTemplate timescale="1000" duration="20000" media="en.vtt"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const routes = {
    [BASE]: manifest,
    'https://cdn.example.com/dash/en.vtt':
      vtt([['00:00:01.000', '00:00:03.000', 'injected']]),
  };
  // media-sniff parseSubtitleCues shape: {id, start, end, source, translated}
  const injected = await downloadExactDashSubtitles(BASE, {
    fetch: mockFetch(routes),
    parseCues: () => [{id: 'sub:1.000:0', start: 1, end: 3,
      source: 'injected', translated: ''}],
  });
  assert.deepEqual(injected.cues, [{start: 1, end: 3, text: 'injected'}]);

  const fallback = await downloadExactDashSubtitles(BASE, {
    fetch: mockFetch(routes),
    parseCues: () => { throw new Error('parser boom'); },
  });
  assert.deepEqual(fallback.cues, [{start: 1, end: 3, text: 'injected'}]);
});

test('coded errors: no text / DRM / live / empty / http / too large', async () => {
  const noText = mpd(`<Period>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.640028">
      <Representation id="v1" bandwidth="800000"/>
    </AdaptationSet>
  </Period>`);
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({[BASE]: noText})}),
    (e) => e.code === 'no_dash_text');

  const drm = mpd(`<Period>
    <AdaptationSet mimeType="application/mp4" codecs="stpp" lang="en">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" value="Widevine"/>
      <SegmentTemplate timescale="1000" duration="10000" media="s$Number$.m4s"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const drmFetch = mockFetch({[BASE]: drm});
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: drmFetch}),
    (e) => e.code === 'dash_text_drm_protected');
  assert.deepEqual(drmFetch.calls, [BASE], 'no segment fetched when DRM');

  // A clear track in another language beats a DRM track in the target one.
  const drmPlusClear = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
      <SegmentTemplate timescale="1000" duration="20000" media="en.vtt"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="text/vtt" lang="ja">
      <SegmentTemplate timescale="1000" duration="20000" media="ja.vtt"/>
      <Representation id="ja" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const clear = await downloadExactDashSubtitles(BASE, {
    fetch: mockFetch({
      [BASE]: drmPlusClear,
      'https://cdn.example.com/dash/ja.vtt':
        vtt([['00:00:01.000', '00:00:02.000', 'clear ja']]),
    }),
    targetLanguage: 'en',
  });
  assert.equal(clear.language, 'ja');

  const live = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <SegmentTemplate timescale="1000" duration="10000" media="s$Number$.vtt"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`, '').replace('type="static"', 'type="dynamic"');
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({[BASE]: live})}),
    (e) => e.code === 'dash_text_live_mpd');

  const simple = mpd(`<Period>
    <AdaptationSet mimeType="text/vtt" lang="en">
      <SegmentTemplate timescale="1000" duration="10000" media="s$Number$.vtt"/>
      <Representation id="en" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({
      [BASE]: simple,
      'https://cdn.example.com/dash/s1.vtt': 'WEBVTT\n',
      'https://cdn.example.com/dash/s2.vtt': 'WEBVTT\n',
    })}),
    (e) => e.code === 'dash_text_empty');
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({[BASE]: simple})}),
    (e) => e.code === 'dash_text_segment_http' && e.status === 404);
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({})}),
    (e) => e.code === 'dash_text_manifest_http' && e.status === 404);
  await assert.rejects(
    downloadExactDashSubtitles(BASE,
      {fetch: mockFetch({[BASE]: simple}), maxSegments: 1}),
    (e) => e.code === 'dash_text_too_large');
  await assert.rejects(
    downloadExactDashSubtitles(BASE,
      {fetch: mockFetch({[BASE]: '<html>not a manifest</html>'})}),
    (e) => e.code === 'dash_text_not_mpd');
});

test('selection helpers + TTML parser units', () => {
  const manifest = mpd(`<Period>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="a1" bandwidth="128000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="application/mp4" codecs="wvtt" lang="en">
      <Representation id="t1" bandwidth="1000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="application/ttml+xml" lang="ja">
      <Representation id="t2" bandwidth="1000"/>
    </AdaptationSet>
  </Period>`);
  const parsed = parseMpd(manifest, BASE);
  const [audio, wvttSet, ttmlSet] = parsed.periods[0].adaptationSets;
  assert.equal(isTextAdaptationSet(audio), false);
  assert.equal(isAudioAdaptationSet(audio), true);
  assert.equal(isTextAdaptationSet(wvttSet), true);
  assert.equal(isAudioAdaptationSet(wvttSet), false);
  assert.equal(isTextAdaptationSet(ttmlSet), true);
  // Plain TTML preferred over encapsulated wvtt at equal language rank;
  // explicit language opts override.
  assert.equal(selectTextRepresentation(parsed, {}).format, 'ttml');
  assert.equal(selectTextRepresentation(parsed, {language: 'en'}).format,
    'wvtt');
  assert.throws(
    () => selectTextRepresentation(
      parseMpd(mpd('<Period/>'), BASE), {}),
    (e) => e.code === 'no_dash_text');

  const cues = parseDashTtmlCues(
    `<tt xmlns="http://www.w3.org/ns/ttml" ` +
    `xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ` +
    `ttp:tickRate="10" ttp:frameRate="25"><body>` +
    `<div timeContainer="seq">` +
    `<p dur="20t">ticks</p><p dur="1s">sequential</p></div>` +
    `<div><p begin="00:00:05:12" end="00:00:07.000">frames</p>` +
    `<p begin="8s">begin only</p></div></body></tt>`);
  assert.deepEqual(cues, [
    {start: 0, end: 2, text: 'ticks'},
    {start: 2, end: 3, text: 'sequential'},
    {start: 5.48, end: 7, text: 'frames'},
    {start: 8, end: 12, text: 'begin only'},
  ]);
});

test('SegmentBase whole-file stpp keeps absolute sample time; ' +
     'video codec in a text set is not a candidate', async () => {
  const whole = concat([
    textInitSegment('stpp'),
    textMediaSegment([{
      durationTicks: 10000,
      bytes: ascii(ttmlDoc('<p begin="1s" end="3s">late cue</p>')),
    }], 10000),
  ]);
  const manifest = mpd(`<Period>
    <AdaptationSet contentType="text" mimeType="application/mp4" codecs="stpp" lang="en">
      <Representation id="en" bandwidth="2000"><BaseURL>subs.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period>`);
  const result = await downloadExactDashSubtitles(BASE, {fetch: mockFetch({
    [BASE]: manifest,
    'https://cdn.example.com/dash/subs.mp4': whole,
  })});
  // Sample starts at 10s in the file; it is not re-anchored to 0.
  assert.deepEqual(result.cues, [{start: 11, end: 13, text: 'late cue'}]);
  assert.equal(result.segmentCount, 1);

  const malformed = mpd(`<Period>
    <AdaptationSet contentType="text" mimeType="application/mp4" lang="en">
      <Representation id="v" bandwidth="800000" codecs="avc1.640028"/>
    </AdaptationSet>
  </Period>`);
  await assert.rejects(
    downloadExactDashSubtitles(BASE, {fetch: mockFetch({[BASE]: malformed})}),
    (e) => e.code === 'no_dash_text');
});
