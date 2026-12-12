// Node tests for TTML/DFXP + ASS/SSA subtitle parsing and classification.
// Run: node --test subtitle-parsers.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SNIFF_URL_PATTERNS, classifySniffedUrl, detectSubtitleFormat,
  parseSubtitleCues, parseTtmlCues, parseAssCues
} from './media-sniff.mjs';
import {classifyPlayerEntry} from './player-config.mjs';

const slim = (cues) => cues.map(({start, end, source}) => ({start, end, source}));

// ---- classification: media-sniff ------------------------------------------

test('sniff patterns + extension classification cover ttml/dfxp/ass/ssa', () => {
  for (const ext of ['ttml', 'dfxp', 'ass', 'ssa']) {
    assert.ok(SNIFF_URL_PATTERNS.includes(`*://*/*.${ext}*`), ext);
    assert.deepEqual(
      classifySniffedUrl(`https://cdn.example.com/subs/movie.en.${ext}?sig=abc`),
      {kind: 'subtitle', ext, lang: 'en', score: 0});
  }
  assert.equal(
    classifySniffedUrl('https://cdn.example.com/ja/caps.dfxp').lang, 'ja');
});

test('content-type classification for extensionless subtitle tracks', () => {
  assert.deepEqual(
    classifySniffedUrl('https://cdn.example.com/track?id=1',
      'application/ttml+xml; charset=utf-8'),
    {kind: 'subtitle', ext: 'ttml', lang: '', score: 0});
  assert.equal(classifySniffedUrl('https://x.example/t', 'application/x-dfxp+xml').ext, 'dfxp');
  assert.equal(classifySniffedUrl('https://x.example/t', 'application/x-ass').ext, 'ass');
  assert.equal(classifySniffedUrl('https://x.example/t', 'text/x-ssa').ext, 'ssa');
  assert.equal(classifySniffedUrl('https://x.example/t', 'application/x-subrip').ext, 'srt');
});

test('generic .xml and skipped hosts still do not classify by sniffing', () => {
  assert.equal(classifySniffedUrl('https://cdn.example.com/caps.xml'), null);
  assert.equal(classifySniffedUrl('https://cdn.example.com/caps.xml', 'text/xml'), null);
  assert.equal(classifySniffedUrl('https://r1.googlevideo.com/caps.ttml'), null);
});

// ---- classification: player-config ----------------------------------------

test('player caption entries accept ttml/dfxp/ass/ssa (no TTML rejection)', () => {
  for (const ext of ['ttml', 'dfxp', 'ass', 'ssa']) {
    const candidate = classifyPlayerEntry(
      {url: `https://x.example/caps.ja.${ext}`, role: 'caption', player: 'jwplayer'});
    assert.equal(candidate.kind, 'subtitle', ext);
    assert.equal(candidate.ext, ext);
    assert.equal(candidate.lang, 'ja');
    assert.equal(candidate.origin, 'player');
  }
});

test('player .xml caption is tried as subtitle; .xml source is not', () => {
  const caption = classifyPlayerEntry({url: 'https://x.example/caps.xml', role: 'caption'});
  assert.equal(caption.kind, 'subtitle');
  assert.equal(classifyPlayerEntry({url: 'https://x.example/caps.xml', role: 'source'}), null);
});

test('player type hints classify extensionless ttml/ass tracks', () => {
  const bare = classifyPlayerEntry(
    {url: 'https://x.example/track?id=1', role: 'caption', type: 'ttml', lang: 'en'});
  assert.deepEqual([bare.kind, bare.ext, bare.lang], ['subtitle', 'ttml', 'en']);
  const mime = classifyPlayerEntry(
    {url: 'https://x.example/track?id=2', role: 'caption', type: 'application/x-ass'});
  assert.deepEqual([mime.kind, mime.ext], ['subtitle', 'ass']);
  const dfxpMime = classifyPlayerEntry(
    {url: 'https://x.example/track?id=3', role: 'caption', type: 'application/ttml+xml'});
  assert.deepEqual([dfxpMime.kind, dfxpMime.ext], ['subtitle', 'ttml']);
});

// ---- TTML / DFXP parsing ---------------------------------------------------

test('ttml: basic cues, br/span, entities, head/style ignored', () => {
  const cues = parseTtmlCues(`<?xml version="1.0" encoding="UTF-8"?>
    <tt xmlns="http://www.w3.org/ns/ttml">
      <head><styling><style xml:id="s1"/></styling>
      <metadata><title>Not a cue</title></metadata></head>
      <body><div>
        <p begin="00:00:01.000" end="00:00:03.500">Hello &amp; welcome<br/>second line</p>
        <p begin="00:00:04.000" end="00:00:06.000"><span>Span</span> text &#8212; ok</p>
      </div></body>
    </tt>`);
  assert.deepEqual(slim(cues), [
    {start: 1, end: 3.5, source: 'Hello & welcome second line'},
    {start: 4, end: 6, source: 'Span text — ok'}
  ]);
  assert.equal(cues[0].id, 'sub:1.000:0');
  assert.equal(cues[0].translated, '');
});

test('ttml: offset times, dur, ticks and frames', () => {
  const cues = parseTtmlCues(`
    <tt xmlns="http://www.w3.org/ns/ttml"
        xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
        ttp:frameRate="25" ttp:tickRate="10000000">
      <body><div>
        <p begin="1500ms" dur="2s">offset</p>
        <p begin="10000000t" end="35000000t">ticks</p>
        <p begin="00:00:10:12" end="00:00:12:00">frames</p>
        <p begin="1m" end="1m">zero length dropped</p>
      </div></body>
    </tt>`);
  assert.deepEqual(slim(cues), [
    {start: 1, end: 3.5, source: 'ticks'},
    {start: 1.5, end: 3.5, source: 'offset'},
    {start: 10.48, end: 12, source: 'frames'}
  ]);
});

test('ttml: nested div offsets accumulate and clip to container end', () => {
  const cues = parseTtmlCues(`
    <tt><body>
      <div begin="10s" end="20s">
        <p begin="2s" end="5s">nested</p>
        <p begin="8s" end="30s">clipped</p>
      </div>
    </body></tt>`);
  assert.deepEqual(slim(cues), [
    {start: 12, end: 15, source: 'nested'},
    {start: 18, end: 20, source: 'clipped'}
  ]);
});

test('ttml: seq container runs children back to back', () => {
  const cues = parseTtmlCues(`
    <tt><body><div timeContainer="seq" begin="5s">
      <p dur="2s">one</p>
      <p dur="3s">two</p>
    </div></body></tt>`);
  assert.deepEqual(slim(cues), [
    {start: 5, end: 7, source: 'one'},
    {start: 7, end: 10, source: 'two'}
  ]);
});

test('ttml: begin-only cues end at next cue (capped), last gets +4s', () => {
  const cues = parseTtmlCues(`
    <tt><body><div>
      <p begin="1s">first</p>
      <p begin="20s">second</p>
      <p begin="24s">third</p>
    </div></body></tt>`);
  assert.deepEqual(slim(cues), [
    {start: 1, end: 8, source: 'first'},
    {start: 20, end: 24, source: 'second'},
    {start: 24, end: 28, source: 'third'}
  ]);
});

test('ttml: namespaces, CDATA, div-as-cue and wrapper divs', () => {
  const cues = parseTtmlCues(`
    <tt:tt xmlns:tt="http://www.w3.org/ns/ttml"><tt:body>
      <tt:div begin="1s" end="2s"><![CDATA[Raw <not-a-tag> & stuff]]></tt:div>
      <tt:div>
        <tt:div begin="3s" end="4s">child one</tt:div>
        <tt:div begin="5s" end="6s">child two</tt:div>
      </tt:div>
    </tt:body></tt:tt>`);
  assert.deepEqual(slim(cues), [
    {start: 1, end: 2, source: 'Raw <not-a-tag> & stuff'},
    {start: 3, end: 4, source: 'child one'},
    {start: 5, end: 6, source: 'child two'}
  ]);
});

test('ttml: malformed/empty input yields no cues; maxCues respected', () => {
  assert.deepEqual(parseTtmlCues(''), []);
  assert.deepEqual(parseTtmlCues('<tt><body><div><p>no timing text</p>'), [
    {id: 'sub:0.000:0', start: 0, end: 4, source: 'no timing text', translated: ''}
  ]);
  assert.deepEqual(parseTtmlCues('not xml at all'), []);
  const many = `<tt><body><div>${Array.from({length: 5}, (_, i) =>
    `<p begin="${i}s" end="${i + 1}s">cue ${i}</p>`).join('')}</div></body></tt>`;
  assert.equal(parseTtmlCues(many, {maxCues: 2}).length, 2);
});

// ---- ASS / SSA parsing -----------------------------------------------------

const ASS_SAMPLE = `[Script Info]
Title: Sample
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\pos(10,10)\\fad(200,200)}Hello, world\\Nsecond\\h line
Comment: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,not a cue
Dialogue: 0,0:00:06.00,0:00:08.25,Sign,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}Visible sign
Dialogue: 0,0:00:09.00,0:00:09.00,Default,,0,0,0,,zero length dropped
Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\an8}
`;

test('ass: dialogue cues, commas in text, overrides/drawing stripped', () => {
  assert.deepEqual(slim(parseAssCues(ASS_SAMPLE)), [
    {start: 1, end: 3.5, source: 'Hello, world second line'},
    {start: 6, end: 8.25, source: 'Visible sign'}
  ]);
});

test('ass: custom Format order and SSA Marked field', () => {
  const custom = `[Events]
Format: Start, End, Text
Dialogue: 0:00:02.00,0:00:04.00,Reordered, with comma
`;
  assert.deepEqual(slim(parseAssCues(custom)),
    [{start: 2, end: 4, source: 'Reordered, with comma'}]);

  const ssa = `[Script Info]
ScriptType: v4.00
[Events]
Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: Marked=0,0:00:01.50,0:00:02.50,Default,,0,0,0,,SSA cue
`;
  assert.deepEqual(slim(parseAssCues(ssa)),
    [{start: 1.5, end: 2.5, source: 'SSA cue'}]);
});

test('ass: headerless fragment, sorting, maxCues, empty input', () => {
  const fragment = [
    'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,later',
    'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,earlier'
  ].join('\n');
  assert.deepEqual(slim(parseAssCues(fragment)).map((cue) => cue.source),
    ['earlier', 'later']);
  assert.equal(parseAssCues(fragment, {maxCues: 1}).length, 1);
  assert.deepEqual(parseAssCues(''), []);
  assert.deepEqual(parseAssCues('[Script Info]\nTitle: x\n'), []);
});

// ---- detection + dispatch (offscreen calls parseSubtitleCues(text)) -------

test('detectSubtitleFormat + parseSubtitleCues auto-detect', () => {
  const ttml = '<tt xmlns="http://www.w3.org/ns/ttml"><body><div>'
    + '<p begin="1s" end="2s">ttml cue</p></div></body></tt>';
  assert.equal(detectSubtitleFormat(ttml), 'ttml');
  assert.equal(parseSubtitleCues(ttml)[0].source, 'ttml cue');

  assert.equal(detectSubtitleFormat(ASS_SAMPLE), 'ass');
  assert.equal(parseSubtitleCues(ASS_SAMPLE)[0].source, 'Hello, world second line');

  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nvtt cue\n';
  assert.equal(detectSubtitleFormat(vtt), 'vtt');
  assert.equal(parseSubtitleCues(vtt)[0].source, 'vtt cue');

  assert.equal(detectSubtitleFormat('plain text, no cues'), '');
  assert.deepEqual(parseSubtitleCues('plain text, no cues'), []);
  assert.deepEqual(parseSubtitleCues('<html><body>not subtitles</body></html>'), []);
});

test('parseSubtitleCues format hint overrides detection', () => {
  const ttml = '<tt><body><div><p begin="1s" end="2s">hinted</p></div></body></tt>';
  assert.equal(parseSubtitleCues(ttml, {format: '.dfxp'})[0].source, 'hinted');
  assert.equal(parseSubtitleCues(ASS_SAMPLE, {format: 'ssa'}).length, 2);
});

test('vtt/srt regression: tags, entities, cue settings', () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,500\n<i>Hello</i> &amp; hi\n\n'
    + '2\n00:00:03,000 --> 00:00:04,000\nSecond &#8212; line\n';
  assert.deepEqual(slim(parseSubtitleCues(srt)), [
    {start: 1, end: 2.5, source: 'Hello & hi'},
    {start: 3, end: 4, source: 'Second — line'}
  ]);
});
