import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import webp from 'node-webpmux';
import { extractXStatusUrl, fetchMediaFromX } from './xExtractor.js';

const execFileAsync = promisify(execFile);

const HTTP_URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BOT_USER_AGENT = 'whatsapp-sticker-bot/1.0';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const YTDLP_TIMEOUT_MS = 45_000;

const STATIC_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'bmp',
  'tiff',
  'tif',
  'avif',
]);
const ANIMATABLE_IMAGE_EXTENSIONS = new Set(['gif', 'webp', 'apng']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi']);
const DIRECT_MEDIA_EXTENSIONS = new Set([
  ...STATIC_IMAGE_EXTENSIONS,
  ...ANIMATABLE_IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
]);

const CONTENT_TYPE_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/apng': 'apng',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-m4v': 'm4v',
  'video/x-msvideo': 'avi',
  'video/avi': 'avi',
};

const KNOWN_DIRECT_CDN_HOSTS = [
  'pbs.twimg.com',
  'video.twimg.com',
  'cdn.discordapp.com',
  'media.discordapp.net',
  'i.pinimg.com',
  'i.imgflip.com',
];

const GIPHY_HOSTS = ['giphy.com', 'gph.is'];
const TENOR_HOSTS = ['tenor.com'];
const IMGUR_HOSTS = ['imgur.com'];
const YTDLP_PRIMARY_HOSTS = [
  'instagram.com',
  'instagr.am',
  'tiktok.com',
  'reddit.com',
  'redd.it',
  'v.redd.it',
  'streamable.com',
  'redgifs.com',
  'fb.watch',
  'threads.net',
  'threads.com',
  'bsky.app',
  'coub.com',
];
const OTHER_HTML_MEDIA_HOSTS = ['imgflip.com', 'pin.it', 'pinterest.com'];

/**
 * Check whether a hostname matches a domain or any of its subdomains.
 * @param {string} hostname
 * @param {string} domain
 * @returns {boolean}
 */
function matchesDomain(hostname, domain) {
  const host = hostname.toLowerCase();
  const target = domain.toLowerCase();
  return host === target || host.endsWith(`.${target}`);
}

/**
 * Strip trailing punctuation that commonly wraps URLs inside chat messages.
 * Preserves balanced parentheses in URLs.
 * @param {string} rawUrl
 * @returns {string}
 */
function cleanMatchedUrl(rawUrl) {
  let url = rawUrl.replace(/[.,!?;:'">\]]+$/g, '');
  while (url.endsWith(')')) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (closes > opens) {
      url = url.slice(0, -1).replace(/[.,!?;:'">\]]+$/g, '');
    } else {
      break;
    }
  }
  return url;
}

/**
 * Extract all unique HTTP(S) URLs from message text in order of appearance.
 * @param {string} text
 * @returns {string[]}
 */
export function extractCandidateUrls(text) {
  if (!text) return [];
  const matches = text.match(HTTP_URL_REGEX) || [];
  const seen = new Set();
  const urls = [];

  for (const raw of matches) {
    const cleaned = cleanMatchedUrl(raw);
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (!seen.has(parsed.href)) {
        seen.add(parsed.href);
        urls.push(parsed.href);
      }
    } catch {
      // Ignore malformed URLs
    }
  }

  return urls;
}

/**
 * Check if an IPv4 address belongs to a private, loopback, or reserved range.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIPv4(ip) {
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Check if an IPv6 address belongs to a loopback, link-local, unique-local, or mapped-private range.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIPv6(ip) {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(normalized)) return true;

  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIPv4(ipv4);
      }
    }
  }
  return false;
}

/**
 * Reject localhost, private, loopback, and internal network hostnames to prevent SSRF.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isDisallowedHost(hostname) {
  if (!hostname) return true;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) return isPrivateIPv4(host);
  if (ipVersion === 6) return isPrivateIPv6(host);
  return false;
}

/**
 * Extract the normalized file extension (without leading dot) from a URL path or filename.
 * @param {string} urlOrPath
 * @returns {string}
 */
function getExtensionFromUrl(urlOrPath) {
  try {
    const pathname = new URL(urlOrPath).pathname;
    const ext = extname(pathname).toLowerCase().replace(/^\./, '');
    return ext;
  } catch {
    return extname(urlOrPath).toLowerCase().replace(/^\./, '');
  }
}

/**
 * Check if a URL path or query parameters clearly point to a direct image/GIF/video resource.
 * @param {string} url
 * @returns {boolean}
 */
export function isKnownDirectMediaUrl(url) {
  try {
    const parsed = new URL(url);
    const ext = getExtensionFromUrl(parsed.href);
    if (DIRECT_MEDIA_EXTENSIONS.has(ext)) {
      return true;
    }

    const formatParam = (parsed.searchParams.get('format') || '').toLowerCase();
    if (DIRECT_MEDIA_EXTENSIONS.has(formatParam)) {
      return true;
    }

    if (KNOWN_DIRECT_CDN_HOSTS.some((d) => matchesDomain(parsed.hostname, d))) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Check whether a URL belongs to a known GIF/image/video hosting platform.
 * @param {string} url
 * @returns {boolean}
 */
export function isKnownMediaHostUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (GIPHY_HOSTS.some((d) => matchesDomain(host, d))) return true;
    if (TENOR_HOSTS.some((d) => matchesDomain(host, d))) return true;
    if (IMGUR_HOSTS.some((d) => matchesDomain(host, d))) return true;
    if (YTDLP_PRIMARY_HOSTS.some((d) => matchesDomain(host, d))) return true;
    if (OTHER_HTML_MEDIA_HOSTS.some((d) => matchesDomain(host, d))) {
      if (matchesDomain(host, 'pinterest.com')) {
        return path.startsWith('/pin/');
      }
      return true;
    }

    if (matchesDomain(host, 'youtube.com') || matchesDomain(host, 'youtu.be')) {
      if (matchesDomain(host, 'youtube.com')) {
        return path.startsWith('/shorts/') || path.startsWith('/clip/');
      }
      return false;
    }

    if (matchesDomain(host, 'facebook.com')) {
      return (
        path.startsWith('/reel') ||
        path.startsWith('/share/r') ||
        path.startsWith('/share/v') ||
        path.includes('/videos/')
      );
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Inspect message text and return a non-Twitter URL candidate if present.
 * Prefers confident direct-media or known media-host URLs when multiple URLs exist.
 * @param {string} text
 * @returns {{ url: string, urls: string[], confident: boolean } | null}
 */
export function extractMediaUrlCandidate(text) {
  const urls = extractCandidateUrls(text);
  if (urls.length === 0) return null;

  for (const url of urls) {
    if (isKnownDirectMediaUrl(url) || isKnownMediaHostUrl(url)) {
      return { url, urls, confident: true };
    }
  }

  return {
    url: urls[0],
    urls: urls.slice(0, 3),
    confident: false,
  };
}

/**
 * Validate URL protocol and ensure host is not on an internal/private network.
 * @param {string} url
 * @param {{ allowPrivateNetwork?: boolean }} [options]
 */
function assertAllowedUrl(url, options = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!options.allowPrivateNetwork && isDisallowedHost(parsed.hostname)) {
    throw new Error(`Blocked request to private or local host: ${parsed.hostname}`);
  }
}

/**
 * Perform an HTTP fetch while validating each redirect target against SSRF rules.
 * @param {string} url
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   headers?: Record<string, string>,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   allowPrivateNetwork?: boolean,
 * }} [options]
 * @returns {Promise<{ res: Response, finalUrl: string }>}
 */
async function safeFetch(url, options = {}) {
  const {
    fetchImpl = fetch,
    headers = { 'User-Agent': BROWSER_USER_AGENT },
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    allowPrivateNetwork = false,
  } = options;

  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    assertAllowedUrl(currentUrl, { allowPrivateNetwork });
    const res = await fetchImpl(currentUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!location) {
        return { res, finalUrl: res.url || currentUrl };
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    const finalUrl = res.url || currentUrl;
    if (finalUrl !== currentUrl) {
      assertAllowedUrl(finalUrl, { allowPrivateNetwork });
    }
    return { res, finalUrl };
  }

  throw new Error(`Too many redirects fetching ${url}`);
}

/**
 * Read a Response body into a Buffer, enforcing a maximum byte limit.
 * @param {Response} res
 * @param {number} [maxBytes]
 * @returns {Promise<Buffer>}
 */
async function readBoundedBuffer(res, maxBytes = DEFAULT_MAX_BYTES) {
  const rawLength = res.headers.get('content-length');
  if (rawLength) {
    const contentLength = Number.parseInt(rawLength, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(
        `Media file is too large (${Math.round(contentLength / (1024 * 1024))}MB max ${Math.round(maxBytes / (1024 * 1024))}MB)`,
      );
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error('Media file exceeds maximum allowed size');
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Media file exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))}MB)`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }

  return Buffer.concat(chunks, total);
}

/**
 * Check if a PNG buffer contains an APNG animation control (`acTL`) chunk before `IDAT`.
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function isAnimatedPngBuffer(buffer) {
  if (buffer.length < 24) return false;
  let offset = 8; // skip 8-byte PNG signature
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += 12 + length;
  }
  return false;
}

/**
 * Detect media extension from binary file signatures (magic bytes).
 * @param {Buffer} buffer
 * @returns {string | null}
 */
export function detectExtFromMagicBytes(buffer) {
  if (!buffer || buffer.length < 4) return null;

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return isAnimatedPngBuffer(buffer) ? 'apng' : 'png';
  }

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }

  if (
    buffer.length >= 6 &&
    (buffer.toString('ascii', 0, 6) === 'GIF87a' ||
      buffer.toString('ascii', 0, 6) === 'GIF89a')
  ) {
    return 'gif';
  }

  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }

  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'AVI '
  ) {
    return 'avi';
  }

  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'bmp';
  }

  if (
    (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
    (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
  ) {
    return 'tiff';
  }

  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 4, 8) === 'ftyp'
  ) {
    const brand = buffer.toString('ascii', 8, 12).toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (brand === 'qt  ') return 'mov';
    return 'mp4';
  }

  if (
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return 'webm';
  }

  return null;
}

/**
 * Parse filename extension from a Content-Disposition header if present.
 * @param {string | null} headerValue
 * @returns {string}
 */
function getExtensionFromContentDisposition(headerValue) {
  if (!headerValue) return '';
  const match = headerValue.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)/i);
  if (!match) return '';
  const filename = match[1].trim().replace(/["']/g, '');
  return extname(filename).toLowerCase().replace(/^\./, '');
}

/**
 * Normalize Content-Type header (lowercase MIME without parameters).
 * @param {string | null} contentType
 * @returns {string}
 */
function parseMimeType(contentType) {
  if (!contentType) return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

/**
 * Check if a MIME type represents directly convertible image or video media.
 * Excludes image/svg+xml to prevent converting webpage SVG icons/logos.
 * @param {string} mime
 * @returns {boolean}
 */
function isConvertibleMime(mime) {
  if (!mime) return false;
  if (mime === 'image/svg+xml') return false;
  return mime.startsWith('image/') || mime.startsWith('video/');
}

/**
 * Determine media item descriptor ({ kind, buffer, ext }) from downloaded buffer & metadata.
 * @param {Buffer} buffer
 * @param {{ mime?: string, url?: string, disposition?: string | null }} [meta]
 * @returns {Promise<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>}
 */
export async function buildMediaItem(buffer, meta = {}) {
  if (!buffer || buffer.length === 0) {
    throw new Error('Downloaded media is empty.');
  }

  const magicExt = detectExtFromMagicBytes(buffer);
  const mimeExt = meta.mime ? CONTENT_TYPE_TO_EXT[meta.mime] : '';
  const urlExt = meta.url ? getExtensionFromUrl(meta.url) : '';
  const dispExt = getExtensionFromContentDisposition(meta.disposition || null);

  const ext =
    magicExt ||
    mimeExt ||
    (DIRECT_MEDIA_EXTENSIONS.has(dispExt) ? dispExt : '') ||
    (DIRECT_MEDIA_EXTENSIONS.has(urlExt) ? urlExt : '') ||
    (meta.mime?.startsWith('video/') ? 'mp4' : 'png');

  let kind = 'image';
  if (VIDEO_EXTENSIONS.has(ext) || ext === 'gif' || ext === 'apng') {
    kind = 'video';
  } else if (ext === 'webp') {
    try {
      const img = new webp.Image();
      await img.load(buffer);
      kind = img.hasAnim ? 'video' : 'image';
    } catch {
      kind = 'image';
    }
  } else if (ext === 'png' && isAnimatedPngBuffer(buffer)) {
    kind = 'video';
  }

  return { kind, buffer, ext };
}

/**
 * Decode common HTML entities found inside attribute values.
 * @param {string} value
 * @returns {string}
 */
function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&#x0*26;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * Extract an attribute value from an HTML tag string regardless of quoting style.
 * @param {string} tag
 * @param {string} attrName
 * @returns {string | null}
 */
function getHtmlAttr(tag, attrName) {
  const regex = new RegExp(
    `\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const match = tag.match(regex);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? '';
  return decodeHtmlEntities(raw.trim());
}

/**
 * Extract prioritized candidate media URLs from an HTML document's meta/video tags.
 * @param {string} html
 * @param {string} baseUrl
 * @returns {Array<{ url: string, kindHint: 'video' | 'image' }>}
 */
export function extractHtmlMediaCandidates(html, baseUrl) {
  if (!html) return [];

  const videoCandidates = [];
  const gifCandidates = [];
  const imageCandidates = [];
  const seen = new Set();

  const pushUnique = (list, rawUrl, kindHint) => {
    if (!rawUrl) return;
    try {
      const resolved = new URL(rawUrl, baseUrl).toString();
      if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
        if (seen.has(resolved)) return;
        seen.add(resolved);
        list.push({ url: resolved, kindHint });
      }
    } catch {
      // Ignore malformed candidate URLs
    }
  };

  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const key = (getHtmlAttr(tag, 'property') || getHtmlAttr(tag, 'name') || '').toLowerCase();
    const content = getHtmlAttr(tag, 'content');
    if (!key || !content) continue;

    if (
      key === 'twitter:player:stream' ||
      key === 'og:video:secure_url' ||
      key === 'og:video:url' ||
      key === 'og:video'
    ) {
      pushUnique(videoCandidates, content, 'video');
    } else if (
      key === 'og:image:secure_url' ||
      key === 'og:image:url' ||
      key === 'og:image' ||
      key === 'twitter:image:src' ||
      key === 'twitter:image'
    ) {
      const lower = content.toLowerCase();
      if (lower.includes('s.imgur.com/images/logo-')) continue;
      if (lower.includes('.mp4')) {
        pushUnique(videoCandidates, content, 'video');
      } else if (lower.includes('.gif')) {
        pushUnique(gifCandidates, content, 'video');
      } else {
        pushUnique(imageCandidates, content, 'image');
      }
    }
  }

  const sourceTags = html.match(/<source\b[^>]*>/gi) || [];
  for (const tag of sourceTags) {
    const src = getHtmlAttr(tag, 'src');
    const type = (getHtmlAttr(tag, 'type') || '').toLowerCase();
    if (src && (!type || type.startsWith('video/'))) {
      pushUnique(videoCandidates, src, 'video');
    }
  }

  return [...videoCandidates, ...gifCandidates, ...imageCandidates];
}

/**
 * Download and validate a single direct media URL.
 * @param {string} url
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   allowPrivateNetwork?: boolean,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} [options]
 * @returns {Promise<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>}
 */
async function downloadDirectMedia(url, options = {}) {
  const { res, finalUrl } = await safeFetch(url, options);
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status} downloading ${finalUrl}`);
  }

  const mime = parseMimeType(res.headers.get('content-type'));
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`Expected media file at ${finalUrl}, got HTML`);
  }

  const disposition = res.headers.get('content-disposition');
  const buffer = await readBoundedBuffer(res, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const magicExt = detectExtFromMagicBytes(buffer);

  if (!isConvertibleMime(mime) && !magicExt) {
    throw new Error(
      `Unsupported content type "${mime || 'unknown'}" at ${finalUrl}`,
    );
  }

  const item = await buildMediaItem(buffer, { mime, url: finalUrl, disposition });
  return item;
}

/**
 * Extract Giphy GIF/MP4 media using Giphy oEmbed, HTML meta tags, or i.giphy.com fallback.
 * @param {string} url
 * @param {object} options
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
async function fetchFromGiphyPage(url, options) {
  const oembedUrl = `https://giphy.com/services/oembed?url=${encodeURIComponent(url)}`;
  try {
    const { res } = await safeFetch(oembedUrl, {
      ...options,
      headers: { 'User-Agent': BOT_USER_AGENT },
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.url) {
        const item = await downloadDirectMedia(data.url, options);
        return [item];
      }
    } else {
      await res.body?.cancel?.().catch(() => {});
    }
  } catch {
    // Fall through to HTML / direct ID fallback
  }

  const { res: pageRes, finalUrl } = await safeFetch(url, options);
  if (pageRes.ok) {
    const mime = parseMimeType(pageRes.headers.get('content-type'));
    if (isConvertibleMime(mime)) {
      const buf = await readBoundedBuffer(pageRes, options.maxBytes);
      return [await buildMediaItem(buf, { mime, url: finalUrl })];
    }
    const html = await pageRes.text();
    const candidates = extractHtmlMediaCandidates(html, finalUrl);
    for (const candidate of candidates) {
      try {
        return [await downloadDirectMedia(candidate.url, options)];
      } catch {
        // Try next candidate
      }
    }
  } else {
    await pageRes.body?.cancel?.().catch(() => {});
  }

  const idMatch = finalUrl.match(/\/(?:gifs|stickers)\/(?:[^/?#]+-)?([A-Za-z0-9]+)(?:[/?#]|$)/i);
  if (idMatch) {
    const fallbackUrl = `https://i.giphy.com/media/${idMatch[1]}/giphy.gif`;
    return [await downloadDirectMedia(fallbackUrl, options)];
  }

  throw new Error('Could not find convertible media on that Giphy link.');
}

/**
 * Extract Tenor MP4/GIF media from Tenor page HTML.
 * @param {string} url
 * @param {object} options
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
async function fetchFromTenorPage(url, options) {
  const { res, finalUrl } = await safeFetch(url, options);
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status} fetching Tenor link`);
  }

  const mime = parseMimeType(res.headers.get('content-type'));
  if (isConvertibleMime(mime)) {
    const buf = await readBoundedBuffer(res, options.maxBytes);
    return [await buildMediaItem(buf, { mime, url: finalUrl })];
  }

  const html = await res.text();
  const candidates = extractHtmlMediaCandidates(html, finalUrl);
  for (const candidate of candidates) {
    try {
      return [await downloadDirectMedia(candidate.url, options)];
    } catch {
      // Try next candidate
    }
  }

  throw new Error('Could not find GIF or video media on that Tenor link.');
}

/**
 * Download media from a URL using yt-dlp (supports Reddit, Instagram, TikTok, Imgur, Shorts, etc.).
 * @param {string} url
 * @param {{ ytdlpPath?: string }} [options]
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
async function downloadWithYtDlp(url, options = {}) {
  const ytdlpPath = options.ytdlpPath || 'yt-dlp';
  const execRunner = options.execFileImpl || execFileAsync;
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-media-ytdlp-'));
  const outputTemplate = join(workDir, 'media_%(autonumber)s.%(ext)s');

  try {
    await execRunner(
      ytdlpPath,
      [
        '--no-playlist',
        '--playlist-items',
        '1:4',
        '--max-filesize',
        '50M',
        '--socket-timeout',
        '15',
        '-f',
        'bestvideo[height<=720][ext=mp4]/best[height<=720][ext=mp4]/bestvideo[height<=720]/best[ext=mp4]/best',
        '-o',
        outputTemplate,
        url,
      ],
      { timeout: YTDLP_TIMEOUT_MS },
    );

    const entries = (await readdir(workDir))
      .filter((name) => !name.endsWith('.part') && !name.endsWith('.ytdl') && !name.endsWith('.temp'))
      .sort();

    const items = [];
    for (const entry of entries) {
      const filePath = join(workDir, entry);
      const buffer = await readFile(filePath);
      const item = await buildMediaItem(buffer, { url: filePath });
      items.push(item);
    }

    if (items.length === 0) {
      throw new Error('yt-dlp did not produce any media file.');
    }

    return items;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Extract Imgur `.gifv`, single post, or album media.
 * @param {string} url
 * @param {object} options
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
async function fetchFromImgur(url, options) {
  const parsed = new URL(url);
  if (/\.gifv$/i.test(parsed.pathname)) {
    const mp4Url = url.replace(/\.gifv(?=[?#]|$)/i, '.mp4');
    try {
      return [await downloadDirectMedia(mp4Url, options)];
    } catch {
      const gifUrl = url.replace(/\.gifv(?=[?#]|$)/i, '.gif');
      try {
        return [await downloadDirectMedia(gifUrl, options)];
      } catch {
        // Fall through to HTML / yt-dlp
      }
    }
  }

  try {
    return await downloadWithYtDlp(url, options);
  } catch {
    // Fall through to HTML meta extraction
  }

  const { res, finalUrl } = await safeFetch(url, options);
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status} fetching Imgur link`);
  }

  const mime = parseMimeType(res.headers.get('content-type'));
  if (isConvertibleMime(mime)) {
    const buf = await readBoundedBuffer(res, options.maxBytes);
    return [await buildMediaItem(buf, { mime, url: finalUrl })];
  }

  const html = await res.text();
  const candidates = extractHtmlMediaCandidates(html, finalUrl);
  for (const candidate of candidates) {
    try {
      return [await downloadDirectMedia(candidate.url, options)];
    } catch {
      // Try next candidate
    }
  }

  throw new Error('Could not extract media from that Imgur link.');
}

/**
 * Check whether a URL is a known yt-dlp video platform (Instagram, TikTok, Reddit, Shorts, etc.).
 * @param {string} url
 * @returns {boolean}
 */
function isYtDlpPlatformUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (YTDLP_PRIMARY_HOSTS.some((d) => matchesDomain(host, d))) return true;
    if (matchesDomain(host, 'youtube.com') && (path.startsWith('/shorts/') || path.startsWith('/clip/'))) {
      return true;
    }
    if (
      matchesDomain(host, 'facebook.com') &&
      (path.startsWith('/reel') || path.startsWith('/share/') || path.includes('/videos/'))
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Extract media items from an HTML page via yt-dlp or OpenGraph/Twitter meta tags.
 * @param {string} finalUrl
 * @param {string | null} html
 * @param {object} options
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
async function extractFromHostPage(finalUrl, html, options) {
  const host = new URL(finalUrl).hostname.toLowerCase();

  if (GIPHY_HOSTS.some((d) => matchesDomain(host, d))) {
    return fetchFromGiphyPage(finalUrl, options);
  }
  if (TENOR_HOSTS.some((d) => matchesDomain(host, d))) {
    return fetchFromTenorPage(finalUrl, options);
  }
  if (IMGUR_HOSTS.some((d) => matchesDomain(host, d))) {
    return fetchFromImgur(finalUrl, options);
  }

  if (isYtDlpPlatformUrl(finalUrl)) {
    try {
      return await downloadWithYtDlp(finalUrl, options);
    } catch (ytdlpErr) {
      // Fall back to HTML meta tags for photo-only posts (e.g. Reddit/Instagram/Bluesky photos)
      let pageHtml = html;
      if (!pageHtml) {
        try {
          const { res } = await safeFetch(finalUrl, options);
          if (res.ok && parseMimeType(res.headers.get('content-type')).includes('html')) {
            pageHtml = await res.text();
          } else {
            await res.body?.cancel?.().catch(() => {});
          }
        } catch {
          // Ignore HTML fallback fetch error and throw yt-dlp error below
        }
      }

      if (pageHtml) {
        const candidates = extractHtmlMediaCandidates(pageHtml, finalUrl);
        for (const candidate of candidates) {
          try {
            return [await downloadDirectMedia(candidate.url, options)];
          } catch {
            // Try next candidate
          }
        }
      }
      throw ytdlpErr;
    }
  }

  if (html) {
    const candidates = extractHtmlMediaCandidates(html, finalUrl);
    for (const candidate of candidates) {
      try {
        return [await downloadDirectMedia(candidate.url, options)];
      } catch {
        // Try next candidate
      }
    }
  }

  return downloadWithYtDlp(finalUrl, options);
}

/**
 * Fetch one or more convertible media items from a known media URL or media-hosting link.
 * @param {string} url
 * @param {{
 *   ytdlpPath?: string,
 *   fetchImpl?: typeof fetch,
 *   allowPrivateNetwork?: boolean,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} [options]
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>>}
 */
export async function fetchMediaFromUrl(url, options = {}) {
  assertAllowedUrl(url, options);

  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();

  // Platform URLs that routinely serve HTML or block generic fetch work fastest via their specialized path
  if (GIPHY_HOSTS.some((d) => matchesDomain(host, d)) && !isKnownDirectMediaUrl(url)) {
    return fetchFromGiphyPage(url, options);
  }
  if (TENOR_HOSTS.some((d) => matchesDomain(host, d)) && !isKnownDirectMediaUrl(url)) {
    return fetchFromTenorPage(url, options);
  }
  if (IMGUR_HOSTS.some((d) => matchesDomain(host, d)) && !isKnownDirectMediaUrl(url)) {
    return fetchFromImgur(url, options);
  }
  if (isYtDlpPlatformUrl(url) && !isKnownDirectMediaUrl(url)) {
    return extractFromHostPage(url, null, options);
  }

  const { res, finalUrl } = await safeFetch(url, options);
  if (extractXStatusUrl(finalUrl)) {
    await res.body?.cancel?.().catch(() => {});
    return fetchMediaFromX(finalUrl, { ytdlpPath: options.ytdlpPath });
  }

  const mime = parseMimeType(res.headers.get('content-type'));
  const disposition = res.headers.get('content-disposition');

  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    if (isKnownMediaHostUrl(finalUrl)) {
      return extractFromHostPage(finalUrl, null, options);
    }
    throw new Error(`HTTP ${res.status} downloading ${finalUrl}`);
  }

  if (isConvertibleMime(mime)) {
    const buffer = await readBoundedBuffer(res, options.maxBytes);
    return [await buildMediaItem(buffer, { mime, url: finalUrl, disposition })];
  }

  if (mime === 'application/octet-stream' || mime === 'binary/octet-stream' || !mime) {
    const buffer = await readBoundedBuffer(res, options.maxBytes);
    const magicExt = detectExtFromMagicBytes(buffer);
    if (magicExt) {
      return [await buildMediaItem(buffer, { mime, url: finalUrl, disposition })];
    }
  }

  if (mime.includes('html')) {
    const html = await res.text();
    if (isKnownMediaHostUrl(finalUrl)) {
      return extractFromHostPage(finalUrl, html, options);
    }
    throw new Error('Link points to a web page, not a media file.');
  }

  await res.body?.cancel?.().catch(() => {});
  throw new Error(`Unsupported media type "${mime || 'unknown'}" at ${finalUrl}`);
}

/**
 * Silently inspect unknown URLs to check whether any points directly to convertible media
 * (or redirects to X / a known media host). Calls `onMatch()` only after confirming media,
 * and returns `null` if none of the URLs are media links.
 * @param {string[]} urls
 * @param {{
 *   ytdlpPath?: string,
 *   fetchImpl?: typeof fetch,
 *   allowPrivateNetwork?: boolean,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   onMatch?: () => Promise<void> | void,
 * }} [options]
 * @returns {Promise<Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }> | null>}
 */
export async function probeAndFetchMediaFromUrls(urls, options = {}) {
  for (const url of urls) {
    let res;
    let finalUrl;
    try {
      ({ res, finalUrl } = await safeFetch(url, options));
    } catch {
      continue;
    }

    if (extractXStatusUrl(finalUrl)) {
      await res.body?.cancel?.().catch(() => {});
      await options.onMatch?.();
      return fetchMediaFromX(finalUrl, { ytdlpPath: options.ytdlpPath });
    }

    if (isKnownMediaHostUrl(finalUrl)) {
      const mime = parseMimeType(res.headers.get('content-type'));
      if (res.ok && isConvertibleMime(mime)) {
        await options.onMatch?.();
        const buffer = await readBoundedBuffer(res, options.maxBytes);
        return [
          await buildMediaItem(buffer, {
            mime,
            url: finalUrl,
            disposition: res.headers.get('content-disposition'),
          }),
        ];
      }
      const html = res.ok && mime.includes('html') ? await res.text() : null;
      if (!html) {
        await res.body?.cancel?.().catch(() => {});
      }
      await options.onMatch?.();
      return extractFromHostPage(finalUrl, html, options);
    }

    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      continue;
    }

    const mime = parseMimeType(res.headers.get('content-type'));
    const disposition = res.headers.get('content-disposition');

    if (isConvertibleMime(mime)) {
      await options.onMatch?.();
      const buffer = await readBoundedBuffer(res, options.maxBytes);
      return [await buildMediaItem(buffer, { mime, url: finalUrl, disposition })];
    }

    if (mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
      const dispExt = getExtensionFromContentDisposition(disposition);
      const urlExt = getExtensionFromUrl(finalUrl);
      if (DIRECT_MEDIA_EXTENSIONS.has(dispExt) || DIRECT_MEDIA_EXTENSIONS.has(urlExt)) {
        await options.onMatch?.();
        const buffer = await readBoundedBuffer(res, options.maxBytes);
        return [await buildMediaItem(buffer, { mime, url: finalUrl, disposition })];
      }
    }

    await res.body?.cancel?.().catch(() => {});
  }

  return null;
}
