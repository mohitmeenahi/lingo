// Node tests for the HLS subtitle-rendition rung (exact-hls.js
// downloadExactHlsSubtitles / selectSubtitleRendition). Mock fetch only.
// Run: node --test exact-hls-subtitles.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMasterPlaylist, selectSubtitleRendition,
  downloadExactHlsSubtitles, parseWebVttCues
} from './exact-hls.js';

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English forced",LANGUAGE="en",FORCED=YES,URI="subs/en-forced.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,AUTOSELECT=YES,URI="subs/ja.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",AUTOSELECT=YES,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",LANGUAGE="ja",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
video.m3u8
`;

const mediaPlaylist = (segments) => `#EXTM3U
#EXT-X-TARGETDURATION:10
${segments.map((uri) => `#EXTINF:10.000,\n${uri}`).join('\n')}
#EXT-X-ENDLIST
`;

const vtt = (cues) => `WEBVTT\n\n${cues.map(([start, end, text]) =>
  `00:00:${String(start).padStart(2, '0')}.000 --> 00:00:${String(end).padStart(2, '0')}.000\n${text}`).join('\n\n')}\n`;

function mockFetch(routes) {
  return async (url) => {
    const body = routes[String(url)];
    if (body === undefined) {
      return {ok: false, status: 404, url: String(url),
        text: async () => '', arrayBuffer: async () => new ArrayBuffer(0)};
    }
    const bytes = new TextEncoder().encode(body);
    return {ok: true, status: 200, url: String(url),
      text: async () => body,
      arrayBuffer: async () => bytes.buffer.slice(
        bytes.byteOffset, bytes.byteOffset + bytes.byteLength)};
  };
}

test('selectSubtitleRendition: target language beats default, forced last', () => {
  const master = parseMasterPlaylist(MASTER, 'https://cdn.example.com/master.m3u8');
  assert.equal(selectSubtitleRendition(master, {}).language, 'ja');
  const en = selectSubtitleRendition(master, {targetLanguage: 'en'});
  assert.equal(en.uri, 'https://cdn.example.com/subs/en.m3u8');
  assert.equal(en.forced, false);
  assert.equal(selectSubtitleRendition({media: []}, {}), null);
});

test('downloadExactHlsSubtitles: master -> rendition -> segmented VTT', async () => {
  const fetchFn = mockFetch({
    'https://cdn.example.com/master.m3u8': MASTER,
    'https://cdn.example.com/subs/ja.m3u8':
      mediaPlaylist(['ja-0.vtt', 'ja-1.vtt']),
    'https://cdn.example.com/subs/ja-0.vtt': vtt([[1, 3, 'こんにちは']]),
    // Segment-relative times in segment 2 shift by its 10s start.
    'https://cdn.example.com/subs/ja-1.vtt': vtt([[2, 4, '世界']])
  });
  const result = await downloadExactHlsSubtitles(
    'https://cdn.example.com/master.m3u8', {fetch: fetchFn});
  assert.equal(result.language, 'ja');
  assert.equal(result.durationSec, 20);
  assert.equal(result.segmentCount, 2);
  assert.deepEqual(result.cues, [
    {start: 1, end: 3, text: 'こんにちは'},
    {start: 12, end: 14, text: '世界'}
  ]);
});

test('downloadExactHlsSubtitles: absolute cue times are not shifted', async () => {
  const fetchFn = mockFetch({
    'https://cdn.example.com/subs.m3u8': mediaPlaylist(['a.vtt', 'b.vtt']),
    'https://cdn.example.com/a.vtt': vtt([[1, 3, 'one']]),
    'https://cdn.example.com/b.vtt':
      'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n'
      + '00:00:12.000 --> 00:00:14.000\ntwo\n'
  });
  const result = await downloadExactHlsSubtitles(
    'https://cdn.example.com/subs.m3u8', {fetch: fetchFn});
  assert.equal(result.directMedia, true);
  assert.deepEqual(result.cues.map((cue) => cue.start), [1, 12]);
});

test('downloadExactHlsSubtitles: no rendition / live / empty are coded', async () => {
  const noSubs = mockFetch({
    'https://x.example.com/m.m3u8': `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028"
v.m3u8
`
  });
  await assert.rejects(
    downloadExactHlsSubtitles('https://x.example.com/m.m3u8', {fetch: noSubs}),
    (error) => error.code === 'no_hls_subtitle_rendition');

  const live = mockFetch({
    'https://x.example.com/s.m3u8':
      '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\na.vtt\n'
  });
  await assert.rejects(
    downloadExactHlsSubtitles('https://x.example.com/s.m3u8', {fetch: live}),
    (error) => error.code === 'live_playlist');

  const empty = mockFetch({
    'https://x.example.com/s.m3u8': mediaPlaylist(['a.vtt']),
    'https://x.example.com/a.vtt': 'WEBVTT\n'
  });
  await assert.rejects(
    downloadExactHlsSubtitles('https://x.example.com/s.m3u8', {fetch: empty}),
    (error) => error.code === 'hls_subtitle_empty');
});

test('parseWebVttCues: tags stripped, bad blocks skipped', () => {
  const cues = parseWebVttCues(
    'WEBVTT\n\nNOTE comment\n\n00:01:02.500 --> 00:01:04.000 align:start\n'
    + '<c.yellow>Hello</c> <b>world</b>\n');
  assert.deepEqual(cues, [{start: 62.5, end: 64, text: 'Hello world'}]);
});
