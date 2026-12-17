// Node tests for exact-providers.js — mock fetch only, no network.
// Run: node --test exact-providers.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectProvider, parseJwMedia, parseVimeoConfig, parseCloudflareManifest,
  buildCloudflareUrls, parseBrightcoveVideo, parseBrightcovePlayerConfig,
  buildMuxUrls, parseMuxManifest, buildBunnyUrls, parseBunnyEmbed,
  parseBunnyManifest, parseWistiaMedia, parseDailymotionMetadata,
  resolveProvider, resolveBrightcove, selectCaption, PROVIDERS,
} from './exact-providers.js';

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

// Mock fetch recording calls; handler(url, init) -> response.
function mockFetch(handler) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({url: String(url), init});
    return handler(String(url), init);
  };
  return {fetchFn, calls};
}

// ---------------------------------------------------------------- detection

test('detect: JW media/manifest/video/player URLs, not track ids', () => {
  assert.deepEqual(
    detectProvider('https://cdn.jwplayer.com/v2/media/AbCd1234'),
    {provider: 'jw', id: 'AbCd1234'});
  assert.equal(detectProvider('https://cdn.jwplayer.com/manifests/AbCd1234.m3u8').id, 'AbCd1234');
  assert.equal(
    detectProvider('https://content.jwplatform.com/videos/AbCd1234-XyZ98765.m4a').id, 'AbCd1234');
  assert.equal(
    detectProvider('https://cdn.jwplayer.com/players/AbCd1234-XyZ98765.js').id, 'AbCd1234');
  assert.equal(detectProvider('https://cdn.jwplayer.com/tracks/XyZ98765.vtt'), null);
});

test('detect: Vimeo watch/embed/channel/unlisted hash', () => {
  assert.deepEqual(detectProvider('https://vimeo.com/123456789'),
    {provider: 'vimeo', id: '123456789', hash: ''});
  assert.deepEqual(detectProvider('https://player.vimeo.com/video/123456789?h=abc123def4'),
    {provider: 'vimeo', id: '123456789', hash: 'abc123def4'});
  assert.equal(detectProvider('https://vimeo.com/channels/staffpicks/123456789').id, '123456789');
  assert.equal(detectProvider('https://vimeo.com/123456789/abc123def4').hash, 'abc123def4');
  assert.equal(detectProvider('https://vimeo.com/about'), null);
});

test('detect: Cloudflare customer/legacy/signed, identity never holds token', () => {
  const uid = 'a'.repeat(32);
  const ref = detectProvider(`https://customer-xyz123.cloudflarestream.com/${uid}/iframe`);
  assert.equal(ref.provider, 'cloudflare');
  assert.equal(ref.id, uid);
  assert.equal(ref.customerCode, 'xyz123');
  assert.equal(ref.signed, false);
  const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart';
  const signed = detectProvider(
    `https://customer-xyz123.cloudflarestream.com/${token}/manifest/video.m3u8`);
  assert.equal(signed.signed, true);
  assert.equal(signed.id, '');
  assert.equal(detectProvider(`https://videodelivery.net/${uid}/manifest/video.mpd`).id, uid);
  assert.equal(detectProvider('https://customer-xyz123.cloudflarestream.com/not-a-uid/iframe'), null);
});

test('detect: Brightcove player + playback API URLs; unknown -> null', () => {
  const ref = detectProvider(
    'https://players.brightcove.net/1234567890001/AbCdEf_default/index.html?videoId=9876543210001');
  assert.equal(ref.provider, 'brightcove');
  assert.equal(ref.accountId, '1234567890001');
  assert.equal(ref.id, '9876543210001');
  assert.equal(ref.playerId, 'AbCdEf');
  assert.equal(
    detectProvider('https://edge.api.brightcove.com/playback/v1/accounts/111/videos/ref:promo-1').id,
    'ref:promo-1');
  assert.equal(detectProvider('https://example.com/video/123'), null);
  assert.equal(detectProvider('not a url'), null);
});

// ----------------------------------------------------------------------- JW

const JW_JSON = {
  title: 'Feed title',
  playlist: [{
    mediaid: 'AbCd1234',
    title: 'Episode 1',
    duration: 183,
    sources: [
      {file: 'https://cdn.jwplayer.com/manifests/AbCd1234.m3u8', type: 'application/vnd.apple.mpegurl'},
      {file: 'https://cdn.jwplayer.com/videos/AbCd1234-aaaa1111.mp4', type: 'video/mp4', height: 720, bitrate: 900000},
      {file: 'https://cdn.jwplayer.com/videos/AbCd1234-bbbb2222.m4a', type: 'audio/mp4', label: 'AAC Audio', bitrate: 114010},
      {file: 'https://cdn.jwplayer.com/videos/AbCd1234-cccc3333.m4a', type: 'audio/mp4', label: 'AAC Low', bitrate: 64000},
    ],
    tracks: [
      {file: 'https://cdn.jwplayer.com/tracks/TrackEn1.vtt', kind: 'captions', label: 'English', language: 'en', default: true},
      {file: 'https://cdn.jwplayer.com/tracks/TrackJa1.srt', kind: 'captions', label: 'Japanese', language: 'ja'},
      {file: 'https://cdn.jwplayer.com/tracks/Thumbs01.vtt', kind: 'thumbnails'},
    ],
  }],
};

test('jw parse: captions + .m4a audio first, muxed mp4 rejected', () => {
  const result = parseJwMedia(JW_JSON, {mediaId: 'AbCd1234'});
  assert.equal(result.identity, 'jw:AbCd1234');
  assert.equal(result.durationSeconds, 183);
  assert.deepEqual(result.captions.map((c) => [c.lang, c.ext]), [['en', 'vtt'], ['ja', 'srt']]);
  // Lowest usable bitrate (>=48k) first.
  assert.deepEqual(result.audio.map((a) => a.bitrate), [64000, 114010]);
  assert.equal(result.manifests[0].kind, 'hls');
  assert.equal(result.rejected.muxedVideo, 1);
  assert.equal(result.rejected.unsupported, 1); // thumbnails track
  assert.deepEqual(result.candidates.map((c) => c.kind),
    ['subtitle', 'subtitle', 'audio', 'audio', 'hls']);
  assert.ok(result.candidates.every((c) => c.origin === 'provider' && !c.url.endsWith('.mp4')));
});

test('jw resolve: one GET to v2/media; DRM source excluded, captions kept', async () => {
  const drmJson = structuredClone(JW_JSON);
  drmJson.playlist[0].sources.push({
    file: 'https://cdn.jwplayer.com/manifests/AbCd1234-drm.mpd',
    type: 'application/dash+xml',
    drm: {widevine: {url: 'https://license.example.com'}},
  });
  const {fetchFn, calls} = mockFetch(() => jsonResponse(drmJson));
  const result = await resolveProvider('https://cdn.jwplayer.com/v2/media/AbCd1234', {fetch: fetchFn});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://cdn.jwplayer.com/v2/media/AbCd1234');
  assert.equal(result.drm, true);
  assert.equal(result.rejected.drmSources, 1);
  assert.ok(!result.candidates.some((c) => c.url.includes('-drm')));
  assert.equal(result.captions.length, 2);
});

// -------------------------------------------------------------------- Vimeo

const VIMEO_JSON = {
  video: {id: 123456789, title: 'Vimeo Film', duration: 600},
  request: {
    text_tracks: [
      {id: 1, lang: 'en-x-autogen', kind: 'captions', label: 'English (auto-generated)',
        url: 'https://captions.vimeo.com/captions/1.vtt?sig=aaa'},
      {id: 2, lang: 'ja', kind: 'subtitles', label: 'Japanese', default: true,
        url: 'https://captions.vimeo.com/captions/2.vtt?sig=bbb'},
    ],
    files: {
      hls: {
        separate_av: true,
        default_cdn: 'akfire_interconnect_quic',
        cdns: {
          fastly_skyfire: {url: 'https://skyfire.vimeocdn.com/x/master.m3u8'},
          akfire_interconnect_quic: {
            url: 'https://vod-adaptive.akamaized.net/x/master.m3u8',
            avc_url: 'https://vod-adaptive.akamaized.net/x/master-avc.m3u8',
          },
        },
      },
      dash: {cdns: {akfire_interconnect_quic: {url: 'https://vod-adaptive.akamaized.net/x/master.json'}}},
      progressive: [
        {url: 'https://vod-progressive.akamaized.net/x/720.mp4', quality: '720p', mime: 'video/mp4'},
      ],
    },
  },
};

test('vimeo parse: text_tracks + default-CDN HLS (avc), dash json + mp4 excluded', () => {
  const result = parseVimeoConfig(VIMEO_JSON);
  assert.equal(result.identity, 'vimeo:123456789');
  assert.equal(result.captions[0].autogenerated, true);
  assert.equal(result.captions[1].default, true);
  assert.equal(result.manifests[0].url, 'https://vod-adaptive.akamaized.net/x/master-avc.m3u8');
  assert.equal(result.manifests[0].separateAv, true);
  assert.equal(result.manifests.length, 2); // backup CDN kept
  assert.ok(result.warnings.includes('vimeo_dash_json_unsupported'));
  assert.equal(result.rejected.muxedVideo, 1);
  assert.ok(!result.candidates.some((c) => c.url.endsWith('.json') || c.url.endsWith('.mp4')));
});

test('vimeo resolve: config URL carries unlisted hash; http error is coded', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(VIMEO_JSON));
  await resolveProvider('https://player.vimeo.com/video/123456789?h=abc123def4', {fetch: fetchFn});
  assert.equal(calls[0].url, 'https://player.vimeo.com/video/123456789/config?h=abc123def4');

  const failing = mockFetch(() => jsonResponse('nope', 403));
  await assert.rejects(
    resolveProvider('https://vimeo.com/123456789', {fetch: failing.fetchFn}),
    (error) => error.code === 'vimeo_http_403' && error.status === 403);
});

// --------------------------------------------------------------- Cloudflare

const CF_UID = 'b'.repeat(32);
const CF_MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="../captions/en/playlist.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Japanese",LANGUAGE="ja",DEFAULT=NO,URI="https://customer-xyz123.cloudflarestream.com/'
    + `${CF_UID}/captions/ja"`,
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC",INSTREAM-ID="CC1"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio",SUBTITLES="subs"',
  'video/720p.m3u8',
].join('\n');

test('cloudflare urls: manifest + captions paths (customer vs legacy)', () => {
  const urls = buildCloudflareUrls(
    detectProvider(`https://customer-xyz123.cloudflarestream.com/${CF_UID}/iframe`),
    {captionLanguages: ['en', 'pt-BR']});
  assert.equal(urls.hls, `https://customer-xyz123.cloudflarestream.com/${CF_UID}/manifest/video.m3u8`);
  assert.equal(urls.dash, `https://customer-xyz123.cloudflarestream.com/${CF_UID}/manifest/video.mpd`);
  assert.equal(urls.captions[0].url,
    `https://customer-xyz123.cloudflarestream.com/${CF_UID}/captions/en`);
  const legacy = buildCloudflareUrls(
    detectProvider(`https://videodelivery.net/${CF_UID}/manifest/video.m3u8`),
    {captionLanguages: ['en']});
  assert.equal(legacy.captions[0].url, `https://videodelivery.net/${CF_UID}/caption/en`);
});

test('cloudflare manifest parse: subtitle playlist listed, direct vtt + audio rendition candidates', () => {
  const manifestUrl = `https://customer-xyz123.cloudflarestream.com/${CF_UID}/manifest/video.m3u8`;
  const result = parseCloudflareManifest(CF_MASTER, manifestUrl);
  assert.equal(result.identity, `cf:${CF_UID}`);
  const en = result.captions.find((c) => c.lang === 'en');
  assert.equal(en.playlist, true);
  assert.ok(!result.candidates.includes(en)); // playlist not a ladder candidate
  const ja = result.captions.find((c) => c.lang === 'ja');
  assert.ok(result.candidates.includes(ja));
  const audio = result.manifests.find((m) => m.audioOnly);
  assert.equal(audio.url, `https://customer-xyz123.cloudflarestream.com/${CF_UID}/manifest/audio/en.m3u8`);
  assert.equal(result.rejected.unsupported, 1); // closed-captions
});

test('cloudflare resolve: probes master, merges; probe failure keeps manifests', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(CF_MASTER));
  const result = await resolveProvider(
    `https://customer-xyz123.cloudflarestream.com/${CF_UID}/iframe`,
    {fetch: fetchFn, captionLanguages: ['en']});
  assert.equal(calls[0].url,
    `https://customer-xyz123.cloudflarestream.com/${CF_UID}/manifest/video.m3u8`);
  assert.deepEqual(result.manifests.map((m) => m.kind), ['hls', 'hls', 'dash']); // audio-only HLS ahead of DASH
  assert.equal(result.manifests[0].audioOnly, true);
  const direct = result.captions.find((c) => c.verified === false);
  assert.ok(direct.url.endsWith('/captions/en'));

  const failing = mockFetch(() => jsonResponse('gone', 404));
  const degraded = await resolveProvider(
    `https://customer-xyz123.cloudflarestream.com/${CF_UID}/iframe`, {fetch: failing.fetchFn});
  assert.equal(degraded.candidates.length, 2); // hls + dash survive
  assert.ok(degraded.warnings.some((w) => w.startsWith('cloudflare_manifest_probe_')));

  const noProbe = mockFetch(() => { throw new Error('must not fetch'); });
  const skipped = await resolveProvider(
    `https://customer-xyz123.cloudflarestream.com/${CF_UID}/iframe`,
    {fetch: noProbe.fetchFn, probeManifest: false});
  assert.equal(noProbe.calls.length, 0);
  assert.equal(skipped.candidates.length, 2);
});

test('cloudflare signed: token in candidate URLs, never in identity/warnings', async () => {
  const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart';
  const result = await resolveProvider(
    `https://customer-xyz123.cloudflarestream.com/${token}/iframe`,
    {probeManifest: false});
  assert.equal(result.identity, 'cf:signed');
  assert.ok(result.candidates[0].url.includes(token));
  assert.ok(!JSON.stringify([result.identity, result.warnings]).includes(token));
});

// --------------------------------------------------------------- Brightcove

const BC_JSON = {
  id: '9876543210001',
  account_id: '1234567890001',
  name: 'Brightcove Film',
  duration: 3600000,
  text_tracks: [
    {src: 'https://cdn.example.com/captions/en.vtt', srclang: 'en', label: 'English', kind: 'captions', default: true},
    {src: 'https://cdn.example.com/captions/chapters.vtt', srclang: 'en', kind: 'chapters'},
  ],
  sources: [
    {src: 'https://cdn.example.com/hls/master.m3u8', type: 'application/x-mpegURL'},
    {src: 'https://cdn.example.com/dash/manifest.mpd', type: 'application/dash+xml',
      key_systems: {'com.widevine.alpha': {license_url: 'https://license.example.com'}}},
    {src: 'https://cdn.example.com/audio/track.m4a', type: 'audio/mp4', container: 'M4A', avg_bitrate: 128000},
    {src: 'https://cdn.example.com/video/720.mp4', type: 'video/mp4', avg_bitrate: 1500000},
  ],
};

test('brightcove parse: captions, m4a, clear HLS; DRM dash + mp4 excluded', () => {
  const result = parseBrightcoveVideo(BC_JSON);
  assert.equal(result.identity, 'brightcove:1234567890001:9876543210001');
  assert.equal(result.durationSeconds, 3600);
  assert.equal(result.captions.length, 1);
  assert.equal(result.audio[0].ext, 'm4a');
  assert.deepEqual(result.manifests.map((m) => m.kind), ['hls']);
  assert.equal(result.drm, true);
  assert.equal(result.rejected.drmSources, 1);
  assert.equal(result.rejected.muxedVideo, 1);
});

test('brightcove resolve: no policy key = coded skip, zero network', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(BC_JSON));
  await assert.rejects(
    resolveBrightcove(
      'https://players.brightcove.net/1234567890001/AbCdEf_default/index.html?videoId=9876543210001',
      {fetch: fetchFn}),
    (error) => error.code === 'brightcove_policy_key_missing');
  assert.equal(calls.length, 0);
});

test('brightcove resolve: key in Accept header only, never in URL/result', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(BC_JSON));
  const result = await resolveProvider(
    {provider: 'brightcove', accountId: '1234567890001', videoId: '9876543210001'},
    {fetch: fetchFn, policyKey: 'BCpkTESTKEY'});
  assert.equal(calls[0].url,
    'https://edge.api.brightcove.com/playback/v1/accounts/1234567890001/videos/9876543210001');
  assert.equal(calls[0].init.headers.Accept, 'application/json;pk=BCpkTESTKEY');
  assert.ok(!calls[0].url.includes('BCpkTESTKEY'));
  assert.ok(!JSON.stringify(result).includes('BCpkTESTKEY'));
  assert.deepEqual(
    parseBrightcovePlayerConfig({video_cloud: {policy_key: 'BCpkX', account_id: '42'}}),
    {policyKey: 'BCpkX', accountId: '42'});
});

// ------------------------------------------------------------------- shared

test('selectCaption: manual beats autogen, target-language manual wins', () => {
  const captions = [
    {url: 'https://x/en-auto.vtt', lang: 'en-x-autogen', autogenerated: true, default: true},
    {url: 'https://x/ja.vtt', lang: 'ja', autogenerated: false, default: false},
    {url: 'https://x/en.vtt', lang: 'en', autogenerated: false, default: false},
  ];
  assert.equal(selectCaption(captions, {targetLanguage: 'en'}).url, 'https://x/en.vtt');
  assert.equal(selectCaption(captions, {sourceLanguage: 'ja'}).url, 'https://x/ja.vtt');
  assert.equal(selectCaption([], {}), null);
});

test('resolveProvider: unknown input -> null; bad provider JSON -> coded', async () => {
  assert.equal(await resolveProvider('https://example.com/watch?v=1', {}), null);
  const {fetchFn} = mockFetch(() => jsonResponse('<html>not json</html>'));
  await assert.rejects(
    resolveProvider('https://vimeo.com/123456789', {fetch: fetchFn}),
    (error) => error.code === 'vimeo_invalid_json');
});

test('relative + protocol-relative provider URLs resolve, not dropped', () => {
  const jw = parseJwMedia({playlist: [{mediaid: 'AbCd1234', duration: 10,
    sources: [{file: '/videos/AbCd1234-aaaa1111.m4a', type: 'audio/mp4'}],
    tracks: [{file: '//cdn.jwplayer.com/tracks/TrackEn1.vtt', kind: 'captions', language: 'en'}]}]});
  assert.equal(jw.audio[0].url, 'https://cdn.jwplayer.com/videos/AbCd1234-aaaa1111.m4a');
  assert.equal(jw.captions[0].url, 'https://cdn.jwplayer.com/tracks/TrackEn1.vtt');
});

// ---------------------------------------------------------------------- Mux

const MUX_ID = 'DS00Spx1CVZcMG8KzlMhJ2kQ8vR5tN3wXyZab';
const MUX_TRACK = 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345';

test('detect: Mux stream/image/player + text track; storyboard is not a track', () => {
  assert.deepEqual(detectProvider(`https://stream.mux.com/${MUX_ID}.m3u8`),
    {provider: 'mux', id: MUX_ID, playbackId: MUX_ID});
  assert.equal(detectProvider(`https://image.mux.com/${MUX_ID}/thumbnail.jpg`).id, MUX_ID);
  assert.equal(detectProvider(`https://player.mux.com/${MUX_ID}`).id, MUX_ID);
  const text = detectProvider(`https://stream.mux.com/${MUX_ID}/text/${MUX_TRACK}.vtt`);
  assert.equal(text.trackId, MUX_TRACK);
  const board = detectProvider(`https://image.mux.com/${MUX_ID}/storyboard.vtt`);
  assert.equal(board.id, MUX_ID);
  assert.equal(board.trackId, undefined);
  assert.equal(detectProvider('https://stream.mux.com/short.m3u8'), null);
  assert.equal(detectProvider({provider: 'mux', playbackId: MUX_ID}).id, MUX_ID);
});

test('mux urls: HLS + audio.m4a + text/{trackId}.vtt; no lang-derived caption', () => {
  const urls = buildMuxUrls(MUX_ID, {
    captionTracks: [{id: MUX_TRACK, lang: 'ja', label: 'Japanese'}],
  });
  assert.equal(urls.hls, `https://stream.mux.com/${MUX_ID}.m3u8`);
  assert.equal(urls.audio, `https://stream.mux.com/${MUX_ID}/audio.m4a`);
  assert.equal(urls.captions[0].url,
    `https://stream.mux.com/${MUX_ID}/text/${MUX_TRACK}.vtt`);
  assert.equal(urls.captions[0].lang, 'ja');
  assert.throws(() => buildMuxUrls('nope'), (e) => e.code === 'mux_playback_id_not_found');
});

const MUX_MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub1",NAME="English",LANGUAGE="en-US",DEFAULT=YES,URI="https://stream.mux.com/${MUX_ID}/text/${MUX_TRACK}.m3u8"`,
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio",SUBTITLES="sub1"',
  'video.m3u8',
].join('\n');

test('mux manifest parse: subtitle playlist listed, audio rendition candidate', () => {
  const result = parseMuxManifest(MUX_MASTER, `https://stream.mux.com/${MUX_ID}.m3u8`);
  assert.equal(result.identity, `mux:${MUX_ID}`);
  assert.equal(result.captions[0].playlist, true);
  assert.ok(!result.candidates.includes(result.captions[0]));
  assert.equal(result.manifests[0].audioOnly, true);
  assert.ok(result.warnings.includes('mux_subtitle_playlist'));
  assert.throws(() => parseMuxManifest('<html>', `https://stream.mux.com/${MUX_ID}.m3u8`),
    (e) => e.code === 'mux_manifest_invalid');
});

test('mux resolve: probe merges, audio.m4a verified:false, captionLanguages honest', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(MUX_MASTER));
  const result = await resolveProvider(`https://stream.mux.com/${MUX_ID}.m3u8`,
    {fetch: fetchFn, captionTracks: [{id: MUX_TRACK, lang: 'en'}]});
  assert.equal(calls[0].url, `https://stream.mux.com/${MUX_ID}.m3u8`);
  assert.equal(result.identity, `mux:${MUX_ID}`);
  assert.equal(result.captions.find((c) => c.trackId === MUX_TRACK).verified, false);
  assert.equal(result.audio[0].url, `https://stream.mux.com/${MUX_ID}/audio.m4a`);
  assert.equal(result.audio[0].verified, false);
  assert.ok(result.warnings.includes('mux_audio_static_rendition_unverified'));
  assert.deepEqual(result.candidates.map((c) => c.kind), ['subtitle', 'audio', 'hls', 'hls']);
  assert.equal(result.manifests[0].audioOnly, true);

  const noProbe = mockFetch(() => { throw new Error('must not fetch'); });
  const bare = await resolveProvider(`https://player.mux.com/${MUX_ID}`,
    {fetch: noProbe.fetchFn, probeManifest: false, captionLanguages: ['en']});
  assert.equal(noProbe.calls.length, 0);
  assert.equal(bare.captions.length, 0); // no /text/en.vtt invention
  assert.ok(bare.warnings.includes('mux_caption_track_id_unknown'));

  const noStatic = await resolveProvider(`https://stream.mux.com/${MUX_ID}.m3u8`,
    {probeManifest: false, staticRendition: false});
  assert.equal(noStatic.audio.length, 0);
  assert.deepEqual(noStatic.candidates.map((c) => c.kind), ['hls']);
});

test('mux signed: token on candidates, never in identity/warnings; probe failure degrades', async () => {
  const failing = mockFetch(() => jsonResponse('denied', 403));
  const result = await resolveProvider(
    `https://stream.mux.com/${MUX_ID}.m3u8?token=JWTTOKEN`,
    {fetch: failing.fetchFn});
  assert.ok(result.candidates.every((c) => c.url.includes('token=JWTTOKEN')));
  assert.equal(result.identity, `mux:${MUX_ID}`);
  assert.ok(!JSON.stringify([result.identity, result.warnings]).includes('JWTTOKEN'));
  assert.ok(result.warnings.some((w) => w.startsWith('mux_manifest_probe_mux_http_403')));
  assert.ok(result.candidates.some((c) => c.kind === 'hls')); // survives probe failure
});

// -------------------------------------------------------------- Bunny Stream

const BUNNY_ID = 'dc48a09e-d9bb-420a-83d7-72dc2304c034';
const BUNNY_HOST = 'vz-45ea0377-829.b-cdn.net';

test('detect: Bunny embed/play/api/b-cdn; generic b-cdn and bad guid rejected', () => {
  const embed = detectProvider(`https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}`);
  assert.deepEqual(
    {provider: embed.provider, id: embed.id, libraryId: embed.libraryId},
    {provider: 'bunny', id: BUNNY_ID, libraryId: '197133'});
  assert.equal(detectProvider(`https://player.mediadelivery.net/play/197133/${BUNNY_ID}`).id,
    BUNNY_ID);
  assert.equal(
    detectProvider(`https://video.bunnycdn.com/library/197133/videos/${BUNNY_ID}`).libraryId,
    '197133');
  const cdn = detectProvider(`https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`);
  assert.equal(cdn.host, BUNNY_HOST);
  const cap = detectProvider(`https://${BUNNY_HOST}/${BUNNY_ID}/captions/pt-BR.vtt`);
  assert.equal(cap.captionLang, 'pt-br');
  assert.equal(detectProvider(`https://${BUNNY_HOST}/some-file.jpg`), null);
  assert.equal(detectProvider('https://iframe.mediadelivery.net/embed/197133/not-a-guid'), null);
});

test('bunny urls: playlist + captions/{lang}.vtt; embed-only has no derivable host', () => {
  const urls = buildBunnyUrls(
    detectProvider(`https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`),
    {captionLanguages: ['en'], captionTracks: [{lang: 'ja', version: 3}]});
  assert.equal(urls.hls, `https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`);
  assert.deepEqual(urls.captions.map((c) => c.url), [
    `https://${BUNNY_HOST}/${BUNNY_ID}/captions/ja.vtt?v=3`,
    `https://${BUNNY_HOST}/${BUNNY_ID}/captions/en.vtt`,
  ]);
  const embedOnly = buildBunnyUrls(
    detectProvider(`https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}`),
    {captionLanguages: ['en']});
  assert.equal(embedOnly.hls, '');
  assert.deepEqual(embedOnly.captions, []);
  assert.equal(embedOnly.embed,
    `https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}`);
});

const BUNNY_MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="captions/en.vtt"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Japanese",LANGUAGE="ja",DEFAULT=NO,URI="captions/ja/playlist.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
  '720p/video.m3u8',
].join('\n');

test('bunny manifest parse: direct vtt candidate, playlist rendition listed only', () => {
  const result = parseBunnyManifest(
    BUNNY_MASTER, `https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`);
  assert.equal(result.identity, `bunny:${BUNNY_ID}`);
  const en = result.captions.find((c) => c.lang === 'en');
  assert.equal(en.url, `https://${BUNNY_HOST}/${BUNNY_ID}/captions/en.vtt`);
  assert.ok(result.candidates.includes(en));
  const ja = result.captions.find((c) => c.lang === 'ja');
  assert.equal(ja.playlist, true);
  assert.ok(!result.candidates.includes(ja));
});

test('bunny resolve: host known -> probe merges; caller langs verified:false', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse(BUNNY_MASTER));
  const result = await resolveProvider(
    `https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`,
    {fetch: fetchFn, captionLanguages: ['fr']});
  assert.equal(calls[0].url, `https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`);
  assert.equal(result.host, BUNNY_HOST);
  assert.equal(result.captions.find((c) => c.lang === 'fr').verified, false);
  assert.ok(result.candidates.some((c) => c.kind === 'subtitle' && c.lang === 'en'));
  assert.ok(result.candidates.some((c) => c.kind === 'hls'));

  // Detected captions URL is observed, not verified:false, and survives dispatch.
  const observed = await resolveProvider(
    `https://${BUNNY_HOST}/${BUNNY_ID}/captions/en.vtt`, {probeManifest: false});
  assert.equal(observed.captions[0].lang, 'en');
  assert.equal(observed.captions[0].verified, undefined);
});

test('bunny resolve: embed-only recovers host from embed page; embed token not copied to CDN', async () => {
  const embedHtml = `<script>var src="https:\\/\\/${BUNNY_HOST}\\/${BUNNY_ID}\\/playlist.m3u8";</script>`;
  const {fetchFn, calls} = mockFetch((url) => (url.includes('mediadelivery')
    ? jsonResponse(embedHtml)
    : jsonResponse(BUNNY_MASTER)));
  const result = await resolveProvider(
    `https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}?token=EMBEDTOKEN&expires=9999999999`,
    {fetch: fetchFn});
  assert.ok(calls[0].url.startsWith('https://iframe.mediadelivery.net/embed/197133/'));
  assert.ok(calls[0].url.includes('token=EMBEDTOKEN'));
  assert.equal(result.identity, `bunny:197133:${BUNNY_ID}`);
  assert.equal(result.host, BUNNY_HOST);
  assert.ok(result.candidates.every((c) => !c.url.includes('EMBEDTOKEN')));
  assert.ok(!JSON.stringify([result.identity, result.warnings]).includes('EMBEDTOKEN'));

  assert.deepEqual(parseBunnyEmbed(embedHtml, BUNNY_ID),
    {host: BUNNY_HOST, id: BUNNY_ID, hls: `https://${BUNNY_HOST}/${BUNNY_ID}/playlist.m3u8`});
  assert.equal(parseBunnyEmbed('<html>no player</html>', BUNNY_ID), null);
});

test('bunny resolve: no host + no embed probe = coded; opts.host skips embed fetch', async () => {
  const {fetchFn, calls} = mockFetch(() => jsonResponse('<html>no player</html>'));
  await assert.rejects(
    resolveProvider(`https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}`,
      {fetch: fetchFn, probeEmbed: false}),
    (e) => e.code === 'bunny_cdn_host_unknown');
  assert.equal(calls.length, 0);
  await assert.rejects(
    resolveProvider(`https://iframe.mediadelivery.net/embed/197133/${BUNNY_ID}`,
      {fetch: fetchFn}),
    (e) => e.code === 'bunny_cdn_host_unknown');

  const noFetch = mockFetch(() => { throw new Error('must not fetch'); });
  const result = await resolveProvider(
    {provider: 'bunny', libraryId: '197133', videoId: BUNNY_ID},
    {fetch: noFetch.fetchFn, host: BUNNY_HOST, probeManifest: false,
      captionLanguages: ['en']});
  assert.equal(noFetch.calls.length, 0);
  assert.equal(result.candidates[0].url,
    `https://${BUNNY_HOST}/${BUNNY_ID}/captions/en.vtt`);
});

test('wistia + dailymotion embed resolution rejects muxed video, keeps captions + HLS', async () => {
  const {fetchFn} = mockFetch((url) => {
    if (url.includes('fast.wistia.com/embed/medias/abc123def4.json')) {
      return jsonResponse({
        media: {
          hashedId: 'abc123def4',
          name: 'Demo Talk',
          duration: 95,
          captions: [{language: 'en', label: 'English', url: 'https://cdn.example/wistia-en.vtt', isDefault: true}],
          assets: [
            {type: 'mp4_video', ext: 'mp4', contentType: 'video/mp4', url: 'https://embed.wistia.com/deliveries/v.bin'},
            {type: 'hls_video', ext: 'm3u8', contentType: 'application/x-mpegURL', url: 'https://embed.wistia.com/deliveries/master.m3u8'}
          ]
        }
      });
    }
    if (url.includes('dailymotion.com/player/metadata/video/x8abcde')) {
      return jsonResponse({
        id: 'x8abcde',
        title: 'DM Sample',
        duration: 140,
        subtitles: {data: {ja: {label: 'Japanese', urls: ['https://cdn.example/dm-ja.srt']}}},
        qualities: {auto: [{type: 'application/x-mpegURL', url: 'https://vod.example/dm.m3u8'}]}
      });
    }
    return jsonResponse({}, 404);
  });

  const w = await resolveProvider('https://fast.wistia.net/embed/iframe/abc123def4', {fetch: fetchFn});
  assert.equal(w.provider, 'wistia');
  assert.equal(w.identity, 'wistia:abc123def4');
  assert.equal(w.rejected.muxedVideo, 1);
  assert.equal(w.captions[0].url, 'https://cdn.example/wistia-en.vtt');
  assert.equal(w.manifests[0].url, 'https://embed.wistia.com/deliveries/master.m3u8');

  const d = await resolveProvider('https://www.dailymotion.com/embed/video/x8abcde', {fetch: fetchFn});
  assert.equal(d.provider, 'dailymotion');
  assert.equal(d.captions[0].url, 'https://cdn.example/dm-ja.srt');
  assert.equal(d.manifests[0].url, 'https://vod.example/dm.m3u8');
});

test('providers list includes mux + bunny + wistia + dailymotion', () => {
  assert.deepEqual([...PROVIDERS],
    ['jw', 'vimeo', 'cloudflare', 'brightcove', 'mux', 'bunny', 'wistia', 'dailymotion']);
});
