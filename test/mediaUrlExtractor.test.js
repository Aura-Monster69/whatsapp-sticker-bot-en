import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import webp from 'node-webpmux';
import { detectMediaInput, handleMessage } from '../src/bot.js';
import {
  buildMediaItem,
  detectExtFromMagicBytes,
  extractCandidateUrls,
  extractHtmlMediaCandidates,
  extractMediaUrlCandidate,
  fetchMediaFromUrl,
  isDisallowedHost,
  probeAndFetchMediaFromUrls,
} from '../src/mediaUrlExtractor.js';
import { convertToSticker } from '../src/stickerConverter.js';

const execFileAsync = promisify(execFile);

const GIPHY_SAMPLE_URL =
  'https://media4.giphy.com/media/v1.Y2lkPTc5MGI3NjExcGNodHFncm82NjV0MWswa2RlYmlvY2N3MDNvODAzdjZ6Nm1qNmdkeSZlcD12MV9pbnRlcm5hbF9naWZfYnlfaWQmY3Q9Zw/6PKD2dFPJnh5Cu4CkX/giphy.gif';

test('extractCandidateUrls extracts URLs cleanly and strips wrapping punctuation', () => {
  const urls = extractCandidateUrls(
    `Look (${GIPHY_SAMPLE_URL}), and https://example.com/a_(1).png! Not ftp://bad.example/a.gif`,
  );
  assert.deepEqual(urls, [
    GIPHY_SAMPLE_URL,
    'https://example.com/a_(1).png',
  ]);
});

test('extractMediaUrlCandidate classifies direct media, media hosts, and generic links', () => {
  const giphy = extractMediaUrlCandidate(`check this ${GIPHY_SAMPLE_URL}`);
  assert.equal(giphy?.url, GIPHY_SAMPLE_URL);
  assert.equal(giphy?.confident, true);

  const tenor = extractMediaUrlCandidate('https://tenor.com/view/cat-nodding-gif-123');
  assert.equal(tenor?.confident, true);

  const imgurGifv = extractMediaUrlCandidate('https://i.imgur.com/abc123.gifv');
  assert.equal(imgurGifv?.confident, true);

  const ytShorts = extractMediaUrlCandidate('https://www.youtube.com/shorts/dQw4w9WgXcQ');
  assert.equal(ytShorts?.confident, true);

  const ytWatch = extractMediaUrlCandidate('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(ytWatch?.confident, false);

  const pbs = extractMediaUrlCandidate('https://pbs.twimg.com/media/AbCdEf?format=jpg&name=large');
  assert.equal(pbs?.confident, true);

  const prioritized = extractMediaUrlCandidate(
    'saw https://google.com and then https://example.com/pic.webp',
  );
  assert.equal(prioritized?.url, 'https://example.com/pic.webp');
  assert.equal(prioritized?.confident, true);

  const generic = extractMediaUrlCandidate('https://google.com/search?q=cats');
  assert.equal(generic?.confident, false);
});

test('isDisallowedHost blocks loopback, private, and link-local addresses', () => {
  for (const host of [
    'localhost',
    'sub.localhost',
    'service.internal',
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '::1',
    'fe80::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isDisallowedHost(host), true, `expected ${host} to be disallowed`);
  }

  for (const host of ['media4.giphy.com', 'tenor.com', 'example.com', '8.8.8.8']) {
    assert.equal(isDisallowedHost(host), false, `expected ${host} to be allowed`);
  }
});

test('detectExtFromMagicBytes and buildMediaItem identify media accurately including WebP animation', async () => {
  const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
  assert.equal(detectExtFromMagicBytes(gifBuf), 'gif');
  const gifItem = await buildMediaItem(gifBuf, { mime: 'image/gif', url: GIPHY_SAMPLE_URL });
  assert.equal(gifItem.kind, 'video');
  assert.equal(gifItem.ext, 'gif');

  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  assert.equal(detectExtFromMagicBytes(pngBuf), 'png');
  // Imgur sometimes serves PNG at a .jpeg URL
  const pngItem = await buildMediaItem(pngBuf, {
    mime: 'image/png',
    url: 'https://i.imgur.com/4AiXzf8.jpeg',
  });
  assert.equal(pngItem.kind, 'image');
  assert.equal(pngItem.ext, 'png');

  // Verify animated vs static WebP distinction using real FFmpeg-generated WebPs
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-webp-detect-'));
  try {
    const staticPng = join(workDir, 's.png');
    const mp4 = join(workDir, 'a.mp4');
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1', '-frames:v', '1', staticPng]);
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=10', mp4]);

    const staticSticker = await convertToSticker(await readFile(staticPng), { isAnimated: false, ext: 'png' });
    const animSticker = await convertToSticker(await readFile(mp4), { isAnimated: true, ext: 'mp4' });

    const staticItem = await buildMediaItem(staticSticker, { mime: 'image/webp' });
    assert.equal(staticItem.ext, 'webp');
    assert.equal(staticItem.kind, 'image');

    const animItem = await buildMediaItem(animSticker, { mime: 'image/webp' });
    assert.equal(animItem.ext, 'webp');
    assert.equal(animItem.kind, 'video');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('extractHtmlMediaCandidates parses unordered/unquoted meta tags and decodes HTML entities', () => {
  const html = `
    <html>
      <head>
        <meta class="dynamic" property="og:image" content="https://media1.tenor.com/m/abc/cat.gif?a=1&amp;b=2">
        <meta class="dynamic" name="twitter:player:stream" content="https://media.tenor.com/abc/cat.mp4">
        <meta property=og:image content=https://s.imgur.com/images/logo-1200-630.png data-react-helmet=true />
      </head>
    </html>
  `;
  const candidates = extractHtmlMediaCandidates(html, 'https://tenor.com/view/cat-123');
  assert.deepEqual(candidates, [
    { url: 'https://media.tenor.com/abc/cat.mp4', kindHint: 'video' },
    { url: 'https://media1.tenor.com/m/abc/cat.gif?a=1&b=2', kindHint: 'video' },
  ]);
});

test('fetchMediaFromUrl handles direct Giphy GIF, Giphy oEmbed, Tenor HTML, Imgur gifv, and yt-dlp fallback', async () => {
  const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
  const mp4Buf = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

  // 1. Direct Giphy CDN GIF link
  const directItems = await fetchMediaFromUrl(GIPHY_SAMPLE_URL, {
    fetchImpl: async (url) => {
      assert.equal(url, GIPHY_SAMPLE_URL);
      return new Response(gifBuf, { status: 200, headers: { 'content-type': 'image/gif' } });
    },
  });
  assert.equal(directItems.length, 1);
  assert.equal(directItems[0].kind, 'video');
  assert.equal(directItems[0].ext, 'gif');

  // 2. Giphy page URL -> oEmbed -> GIF
  const giphyPageItems = await fetchMediaFromUrl('https://giphy.com/gifs/madoka-6PKD2dFPJnh5Cu4CkX', {
    fetchImpl: async (url) => {
      if (url.startsWith('https://giphy.com/services/oembed')) {
        return new Response(JSON.stringify({ url: 'https://media4.giphy.com/media/6PKD2dFPJnh5Cu4CkX/giphy.gif' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://media4.giphy.com/media/6PKD2dFPJnh5Cu4CkX/giphy.gif') {
        return new Response(gifBuf, { status: 200, headers: { 'content-type': 'image/gif' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.equal(giphyPageItems[0].ext, 'gif');
  assert.equal(giphyPageItems[0].kind, 'video');

  // 3. Tenor page URL -> twitter:player:stream MP4
  const tenorItems = await fetchMediaFromUrl('https://tenor.com/view/cat-gif-123', {
    fetchImpl: async (url) => {
      if (url === 'https://tenor.com/view/cat-gif-123') {
        return new Response(
          '<meta name="twitter:player:stream" content="https://media.tenor.com/xyz/cat.mp4"><meta property="og:image" content="https://media1.tenor.com/m/xyz/cat.gif">',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://media.tenor.com/xyz/cat.mp4') {
        return new Response(mp4Buf, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.equal(tenorItems[0].ext, 'mp4');
  assert.equal(tenorItems[0].kind, 'video');

  // 4. Imgur .gifv -> .mp4
  const gifvItems = await fetchMediaFromUrl('https://i.imgur.com/abc123.gifv', {
    fetchImpl: async (url) => {
      if (url === 'https://i.imgur.com/abc123.mp4') {
        return new Response(mp4Buf, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.equal(gifvItems[0].ext, 'mp4');
  assert.equal(gifvItems[0].kind, 'video');

  // 5. yt-dlp platform URL (mocked execFileImpl)
  const ytdlpItems = await fetchMediaFromUrl('https://www.instagram.com/reel/CxYz123/', {
    execFileImpl: async (_bin, args) => {
      const outIdx = args.indexOf('-o');
      const template = args[outIdx + 1];
      const outPath = template.replace('%(autonumber)s.%(ext)s', '00001.mp4');
      await writeFile(outPath, mp4Buf);
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(ytdlpItems.length, 1);
  assert.equal(ytdlpItems[0].kind, 'video');
  assert.equal(ytdlpItems[0].ext, 'mp4');
});

test('fetchMediaFromUrl blocks SSRF redirects and oversized payloads', async () => {
  await assert.rejects(
    () =>
      fetchMediaFromUrl('https://public.example/redirect.gif', {
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:3000/health' },
          }),
      }),
    /Blocked request to private or local host/,
  );

  await assert.rejects(
    () =>
      fetchMediaFromUrl('https://example.com/huge.gif', {
        maxBytes: 1024,
        fetchImpl: async () =>
          new Response(Buffer.alloc(2048), {
            status: 200,
            headers: { 'content-type': 'image/gif', 'content-length': '2048' },
          }),
      }),
    /too large/,
  );
});

test('probeAndFetchMediaFromUrls ignores HTML/SVG webpages and converts extensionless image links', async () => {
  let matched = 0;
  const ignored = await probeAndFetchMediaFromUrls(
    ['https://google.com', 'https://example.com/icon.svg'],
    {
      onMatch: () => {
        matched += 1;
      },
      fetchImpl: async (url) => {
        if (url.startsWith('https://google.com')) {
          return new Response('<html>hi</html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('<svg></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      },
    },
  );
  assert.equal(ignored, null);
  assert.equal(matched, 0);

  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const found = await probeAndFetchMediaFromUrls(['https://example.com/random-meme'], {
    onMatch: () => {
      matched += 1;
    },
    fetchImpl: async () =>
      new Response(pngBuf, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
  });
  assert.equal(matched, 1);
  assert.equal(found?.length, 1);
  assert.equal(found?.[0].ext, 'png');
  assert.equal(found?.[0].kind, 'image');
});

test('detectMediaInput keeps X/Twitter priority and routes other media links to media-url', () => {
  const xSpec = detectMediaInput(
    { conversation: 'https://x.com/user/status/12345' },
    'https://x.com/user/status/12345',
  );
  assert.equal(xSpec?.type, 'x-url');

  const giphySpec = detectMediaInput(
    { extendedTextMessage: { text: GIPHY_SAMPLE_URL } },
    GIPHY_SAMPLE_URL,
  );
  assert.deepEqual(giphySpec, {
    type: 'media-url',
    url: GIPHY_SAMPLE_URL,
    urls: [GIPHY_SAMPLE_URL],
    confident: true,
  });
});

test('handleMessage preserves X/Twitter flow, processes media links, and ignores non-media URLs', async () => {
  const groupJid = '120363000000000000@g.us';

  const makeMockSock = () => {
    const sent = [];
    return {
      sent,
      sendMessage: async (jid, payload, opts) => {
        sent.push({ jid, payload, opts });
      },
    };
  };

  // 1. X/Twitter URL must continue using fetchX untouched
  {
    const sock = makeMockSock();
    let fetchXCalled = false;
    let fetchUrlCalled = false;
    await handleMessage(
      sock,
      {
        key: { remoteJid: groupJid, id: 'm1' },
        message: { conversation: 'https://x.com/user/status/999' },
      },
      {
        isAuthorized: async () => true,
        fetchX: async () => {
          fetchXCalled = true;
          return [{ kind: 'image', buffer: Buffer.from('x-img'), ext: 'jpg' }];
        },
        fetchUrl: async () => {
          fetchUrlCalled = true;
          return [];
        },
        convert: async () => Buffer.from('sticker-bytes'),
      },
    );
    assert.equal(fetchXCalled, true);
    assert.equal(fetchUrlCalled, false);
    assert.deepEqual(
      sock.sent.map((s) => s.payload.react?.text || (s.payload.sticker ? 'STICKER' : 'TEXT')),
      ['⏳', 'STICKER', '✅'],
    );
  }

  // 2. Direct Giphy .gif URL uses fetchUrl and sends animated sticker
  {
    const sock = makeMockSock();
    let receivedIsAnimated = null;
    await handleMessage(
      sock,
      {
        key: { remoteJid: groupJid, id: 'm2' },
        message: { extendedTextMessage: { text: GIPHY_SAMPLE_URL } },
      },
      {
        isAuthorized: async () => true,
        fetchUrl: async (url) => {
          assert.equal(url, GIPHY_SAMPLE_URL);
          return [{ kind: 'video', buffer: Buffer.from('gif-bytes'), ext: 'gif' }];
        },
        convert: async (_buf, opts) => {
          receivedIsAnimated = opts.isAnimated;
          return Buffer.from('anim-sticker');
        },
      },
    );
    assert.equal(receivedIsAnimated, true);
    assert.deepEqual(
      sock.sent.map((s) => s.payload.react?.text || (s.payload.sticker ? 'STICKER' : 'TEXT')),
      ['⏳', 'STICKER', '✅'],
    );
  }

  // 3. Plain webpage URL (e.g. google.com) does NOT react or send error text
  {
    const sock = makeMockSock();
    await handleMessage(
      sock,
      {
        key: { remoteJid: groupJid, id: 'm3' },
        message: { conversation: 'Check https://google.com' },
      },
      {
        isAuthorized: async () => true,
        probeUrls: async () => null,
      },
    );
    assert.equal(sock.sent.length, 0);
  }

  // 4. Plain webpage URL quoting an image still converts the quoted image
  {
    const sock = makeMockSock();
    await handleMessage(
      sock,
      {
        key: { remoteJid: groupJid, id: 'm4' },
        message: {
          extendedTextMessage: {
            text: 'source https://google.com',
            contextInfo: {
              stanzaId: 'q1',
              quotedMessage: { imageMessage: { mimetype: 'image/jpeg' } },
            },
          },
        },
      },
      {
        isAuthorized: async () => true,
        probeUrls: async () => null,
        downloadMedia: async () => Buffer.from('quoted-img'),
        convert: async () => Buffer.from('quoted-sticker'),
      },
    );
    assert.deepEqual(
      sock.sent.map((s) => s.payload.react?.text || (s.payload.sticker ? 'STICKER' : 'TEXT')),
      ['⏳', 'STICKER', '✅'],
    );
  }

  // 5. Broken confident media link reacts ❌ and reports error
  {
    const sock = makeMockSock();
    await handleMessage(
      sock,
      {
        key: { remoteJid: groupJid, id: 'm5' },
        message: { conversation: 'https://example.com/missing.gif' },
      },
      {
        isAuthorized: async () => true,
        fetchUrl: async () => {
          throw new Error('HTTP 404 downloading https://example.com/missing.gif');
        },
      },
    );
    assert.deepEqual(
      sock.sent.map((s) => s.payload.react?.text || (s.payload.text ? 'ERROR' : 'OTHER')),
      ['⏳', '❌', 'ERROR'],
    );
    assert.match(sock.sent[2].payload.text, /HTTP 404/);
  }
});

test('convertToSticker converts a GIF file into a 512x512 animated WebP sticker', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-gif-'));
  try {
    const sampleGif = join(workDir, 'anim.gif');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1.5:size=320x240:rate=12',
      sampleGif,
    ]);
    const gifBuf = await readFile(sampleGif);
    const stickerBuf = await convertToSticker(gifBuf, {
      isAnimated: true,
      ext: 'gif',
      packName: 'dcss-stickers',
      author: 'dcss',
    });

    assert.ok(stickerBuf.length > 0 && stickerBuf.length <= 500 * 1024);
    const img = new webp.Image();
    await img.load(stickerBuf);
    assert.equal(img.width, 512);
    assert.equal(img.height, 512);
    assert.ok(img.hasAnim);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
