import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config } from './config.js';
import {
  extractMediaUrlCandidate,
  fetchMediaFromUrl,
  probeAndFetchMediaFromUrls,
} from './mediaUrlExtractor.js';
import { convertToSticker } from './stickerConverter.js';
import { extractXStatusUrl, fetchMediaFromX } from './xExtractor.js';

const logger = pino({ level: 'warn' });
const groupSubjectCache = new Map();

// Never run two sockets against the same auth_info folder: both would consume
// the same Signal ratchets and corrupt each other's sessions.
let activeSocket = null;
let reconnectTimer = null;
let authResetTimer = null;
let startPromise = null;
let stopPromise = null;
let authResetInProgress = false;
let shuttingDown = false;

const pendingMessages = new Set();
const pendingAuthWrites = new Set();

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
export const AUTH_DIR = path.join(PROJECT_ROOT, 'auth_info');

function trackAuthWrite(promise) {
  const tracked = Promise.resolve(promise);
  pendingAuthWrites.add(tracked);
  const cleanup = () => {
    pendingAuthWrites.delete(tracked);
  };
  tracked.then(cleanup, cleanup);
  return tracked;
}

async function waitWithTimeout(promise, timeoutMs) {
  if (timeoutMs <= 0) return;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * WhatsApp only sends a pairing QR when creds.me is empty. After the device is
 * unlinked from the phone, the stored `me` identity is dead but still present,
 * so Baileys keeps logging in with it, gets a 401, and never generates a QR.
 * Move the stale auth folder aside so the next start begins a fresh pairing.
 */
async function resetAuthState(authDir = AUTH_DIR) {
  const backup = `${authDir}.logged-out-${new Date()
    .toISOString()
    .replace(/[:.]/g, '-')}`;
  try {
    await rename(authDir, backup);
    console.log(`[StickerBot] Moved stale auth state to ${backup}`);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
}

export const botState = {
  status: 'starting',
  qr: null,
};

/**
 * Unwrap nested ephemeral/view-once message wrappers from Baileys.
 * @param {import('@whiskeysockets/baileys').proto.IMessage | undefined} message
 */
function unwrapMessage(message) {
  let current = message;
  while (current) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current;
}

/**
 * Extract plain text or caption from an unwrapped message.
 * @param {import('@whiskeysockets/baileys').proto.IMessage} content
 * @returns {string}
 */
function extractText(content) {
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim();
}

/**
 * Resolve and cache a WhatsApp group's subject name.
 * @param {ReturnType<typeof makeWASocket>} sock
 * @param {string} jid
 * @returns {Promise<string>}
 */
async function getGroupSubject(sock, jid) {
  if (groupSubjectCache.has(jid)) {
    return groupSubjectCache.get(jid);
  }
  try {
    const meta = await sock.groupMetadata(jid);
    const subject = meta?.subject || '';
    groupSubjectCache.set(jid, subject);
    return subject;
  } catch {
    return '';
  }
}

/**
 * Check whether a chat JID is authorized to use the bot.
 * Restricts access strictly to the configured group ("Sticka") and nowhere else.
 * @param {ReturnType<typeof makeWASocket>} sock
 * @param {string} remoteJid
 * @returns {Promise<boolean>}
 */
async function isAuthorizedChat(sock, remoteJid) {
  if (!remoteJid || remoteJid === 'status@broadcast') return false;

  const normalized = jidNormalizedUser(remoteJid);

  // Strictly block all direct messages (DMs) — only work in group
  if (!normalized.endsWith('@g.us')) {
    return false;
  }

  // Check if group JID is explicitly allowed
  if (config.allowedGroupJids.includes(normalized)) {
    return true;
  }

  // Check if group name matches allowed group names (e.g. "Sticka")
  if (config.allowedGroupNames.length > 0) {
    const subject = await getGroupSubject(sock, normalized);
    return config.allowedGroupNames.includes(subject);
  }

  return false;
}

/**
 * Send a reaction emoji to a message (best-effort).
 * @param {ReturnType<typeof makeWASocket>} sock
 * @param {string} jid
 * @param {import('@whiskeysockets/baileys').proto.IMessageKey} key
 * @param {string} emoji
 */
async function react(sock, jid, key, emoji) {
  try {
    await sock.sendMessage(jid, { react: { text: emoji, key } });
  } catch {
    // Reactions are non-critical
  }
}

/**
 * Convert extracted media items into stickers and send them in chat.
 * @param {ReturnType<typeof makeWASocket>} sock
 * @param {string} remoteJid
 * @param {import('@whiskeysockets/baileys').proto.IWebMessageInfo} msg
 * @param {Array<{ kind: 'image' | 'video', buffer: Buffer, ext: string }>} items
 * @param {typeof convertToSticker} convertFn
 */
async function convertAndSendItems(sock, remoteJid, msg, items, convertFn) {
  if (!items || items.length === 0) {
    throw new Error('No convertible media found at that link.');
  }
  for (const item of items) {
    const sticker = await convertFn(item.buffer, {
      isAnimated: item.kind === 'video',
      ext: item.ext,
      packName: config.packName,
      author: config.author,
      maxVideoSeconds: config.maxVideoSeconds,
      videoSpeed: config.videoSpeed,
    });
    try {
      await sock.sendMessage(remoteJid, { sticker }, { quoted: msg });
    } catch {
      await sock.sendMessage(remoteJid, { sticker });
    }
  }
}

/**
 * Check whether a message quotes another convertible media message.
 * @param {import('@whiskeysockets/baileys').proto.IMessage} content
 * @param {string} remoteJid
 */
function resolveQuotedMedia(content, remoteJid) {
  const quoted = content.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!quoted) return null;
  const quotedContent = unwrapMessage(quoted);
  if (!quotedContent) return null;
  const quotedSpec = detectMediaInput(quotedContent, '');
  if (!quotedSpec) return null;
  return {
    mediaSpec: quotedSpec,
    mediaMsg: {
      key: {
        remoteJid,
        id: content.extendedTextMessage?.contextInfo?.stanzaId,
        participant: content.extendedTextMessage?.contextInfo?.participant,
      },
      message: quoted,
    },
  };
}

/**
 * Process a single incoming WhatsApp message.
 * @param {ReturnType<typeof makeWASocket>} sock
 * @param {import('@whiskeysockets/baileys').proto.IWebMessageInfo} msg
 * @param {{
 *   fetchX?: typeof fetchMediaFromX,
 *   fetchUrl?: typeof fetchMediaFromUrl,
 *   probeUrls?: typeof probeAndFetchMediaFromUrls,
 *   convert?: typeof convertToSticker,
 *   downloadMedia?: typeof downloadMediaMessage,
 *   isAuthorized?: (sock: ReturnType<typeof makeWASocket>, jid: string) => Promise<boolean> | boolean,
 * }} [deps]
 */
export async function handleMessage(sock, msg, deps = {}) {
  const {
    fetchX = fetchMediaFromX,
    fetchUrl = fetchMediaFromUrl,
    probeUrls = probeAndFetchMediaFromUrls,
    convert = convertToSticker,
    downloadMedia = downloadMediaMessage,
    isAuthorized = isAuthorizedChat,
  } = deps;

  const remoteJid = msg.key?.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast') return;

  // Log if the message arrived but failed to decrypt (session key mismatch)
  if (!msg.message) {
    if (msg.messageStubType) {
      console.warn(`[StickerBot] ⚠ Message from ${remoteJid} failed to decrypt (stubType=${msg.messageStubType}). Session out of sync — restart the bot or clear auth_info.`);
    }
    return;
  }

  const content = unwrapMessage(msg.message);
  if (!content) return;

  // Prevent infinite loop on stickers sent by the bot itself
  if (msg.key.fromMe && content.stickerMessage) return;

  const text = extractText(content);
  const normalizedJid = jidNormalizedUser(remoteJid);

  console.log(
    `[StickerBot] Message from ${normalizedJid} (fromMe=${Boolean(msg.key?.fromMe)}): "${text || '[media]'}"`,
  );

  // Helper command to discover the JID during initial setup
  if (text === '!id') {
    const subject = groupSubjectCache.get(normalizedJid) || '';
    const label = normalizedJid.endsWith('@g.us')
      ? `Group JID${subject ? ` "${subject}"` : ''}:\n${normalizedJid}`
      : `Your user JID is:\n${normalizedJid}`;
    try {
      await sock.sendMessage(remoteJid, { text: label }, { quoted: msg });
    } catch {
      await sock.sendMessage(remoteJid, { text: label });
    }
    return;
  }

  const authorized = await isAuthorized(sock, remoteJid);
  if (!authorized) {
    const subject = normalizedJid.endsWith('@g.us')
      ? await getGroupSubject(sock, normalizedJid)
      : '';
    console.log(
      `[StickerBot] Message ignored from unauthorized chat: ${normalizedJid}` +
        (subject ? ` ("${subject}")` : ''),
    );
    return;
  }

  let mediaSpec = detectMediaInput(content, text);
  let mediaMsg = msg;

  // If direct message has no convertible media, check if it quotes a media message
  if (!mediaSpec) {
    const quotedResolved = resolveQuotedMedia(content, remoteJid);
    if (quotedResolved) {
      mediaSpec = quotedResolved.mediaSpec;
      mediaMsg = quotedResolved.mediaMsg;
    }
  }

  if (!mediaSpec) return;

  let reactedPending = false;
  const markPending = async () => {
    if (reactedPending) return;
    reactedPending = true;
    await react(sock, remoteJid, msg.key, '⏳');
  };

  try {
    if (mediaSpec.type === 'media-url' && !mediaSpec.confident) {
      const items = await probeUrls(mediaSpec.urls, {
        ytdlpPath: config.ytdlpPath,
        onMatch: async () => {
          console.log(`[StickerBot] Processing sticker (media-url) for ${normalizedJid}...`);
          await markPending();
        },
      });
      if (items) {
        await convertAndSendItems(sock, remoteJid, msg, items, convert);
        await react(sock, remoteJid, msg.key, '✅');
        return;
      }

      // Non-media link in text; still check if the message quoted convertible media
      const quotedResolved = resolveQuotedMedia(content, remoteJid);
      if (!quotedResolved) return;
      mediaSpec = quotedResolved.mediaSpec;
      mediaMsg = quotedResolved.mediaMsg;
    }

    console.log(`[StickerBot] Processing sticker (${mediaSpec.type}) for ${normalizedJid}...`);
    await markPending();

    if (mediaSpec.type === 'x-url') {
      const items = await fetchX(mediaSpec.url || mediaSpec.text, {
        ytdlpPath: config.ytdlpPath,
      });
      await convertAndSendItems(sock, remoteJid, msg, items, convert);
    } else if (mediaSpec.type === 'media-url') {
      const items = await fetchUrl(mediaSpec.url, {
        ytdlpPath: config.ytdlpPath,
      });
      await convertAndSendItems(sock, remoteJid, msg, items, convert);
    } else {
      const buffer = await downloadMedia(
        mediaMsg,
        'buffer',
        {},
        { logger, reuploadRequest: sock.updateMediaMessage },
      );
      const sticker = await convert(buffer, {
        isAnimated: mediaSpec.isAnimated,
        ext: mediaSpec.ext,
        packName: config.packName,
        author: config.author,
        maxVideoSeconds: config.maxVideoSeconds,
        videoSpeed: config.videoSpeed,
      });
      try {
        await sock.sendMessage(remoteJid, { sticker }, { quoted: msg });
      } catch {
        await sock.sendMessage(remoteJid, { sticker });
      }
    }

    await react(sock, remoteJid, msg.key, '✅');
  } catch (err) {
    console.error('[StickerBot] Error processing message:', err);
    await react(sock, remoteJid, msg.key, '❌');
    await sock.sendMessage(
      remoteJid,
      { text: `Could not convert that to a sticker: ${err.message}` },
      { quoted: msg },
    );
  }
}

/**
 * Determine whether an incoming message contains convertible media, an X link, or another media URL.
 * @param {import('@whiskeysockets/baileys').proto.IMessage} content
 * @param {string} text
 */
export function detectMediaInput(content, text) {
  if (content.imageMessage) {
    return { type: 'media', isAnimated: false, ext: 'jpg' };
  }
  if (content.videoMessage) {
    return { type: 'media', isAnimated: true, ext: 'mp4' };
  }
  if (content.documentMessage) {
    const mime = content.documentMessage.mimetype || '';
    if (mime.startsWith('image/')) {
      const isGif = mime === 'image/gif';
      return { type: 'media', isAnimated: isGif, ext: isGif ? 'gif' : 'png' };
    }
    if (mime.startsWith('video/')) {
      return { type: 'media', isAnimated: true, ext: 'mp4' };
    }
  }
  const xMatch = extractXStatusUrl(text);
  if (xMatch) {
    return { type: 'x-url', url: xMatch.url, text };
  }
  const mediaUrlMatch = extractMediaUrlCandidate(text);
  if (mediaUrlMatch) {
    return {
      type: 'media-url',
      url: mediaUrlMatch.url,
      urls: mediaUrlMatch.urls,
      confident: mediaUrlMatch.confident,
    };
  }
  return null;
}

/**
 * Start the WhatsApp socket client with auto-reconnect.
 * @param {{
 *   authDir?: string,
 *   createSocket?: typeof makeWASocket,
 *   useAuthState?: typeof useMultiFileAuthState,
 *   fetchVersion?: typeof fetchLatestBaileysVersion,
 * }} [options]
 */
export async function startBot(options = {}) {
  if (stopPromise) {
    await stopPromise;
  }
  if (startPromise) return startPromise;

  shuttingDown = false;
  const {
    authDir = AUTH_DIR,
    createSocket = makeWASocket,
    useAuthState = useMultiFileAuthState,
    fetchVersion = fetchLatestBaileysVersion,
    messageDeps,
  } = options;

  startPromise = (async () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const { state, saveCreds } = await useAuthState(authDir);
    if (shuttingDown) return;

    const { version } = await fetchVersion();
    if (shuttingDown) return;

    const trackedSaveCreds = () =>
      trackAuthWrite(Promise.resolve().then(() => saveCreds())).catch(
        (err) => {
          console.error('[StickerBot] Failed to save credentials:', err);
        },
      );

    const trackedKeys = {
      get: (type, ids) => state.keys.get(type, ids),
      set: (data) =>
        trackAuthWrite(Promise.resolve().then(() => state.keys.set(data))),
      ...(typeof state.keys.clear === 'function'
        ? {
            clear: () =>
              trackAuthWrite(Promise.resolve().then(() => state.keys.clear())),
          }
        : {}),
    };

    const sock = createSocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(trackedKeys, logger),
      },
      printQRInTerminal: false,
      fireInitQueries: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
    });
    if (shuttingDown) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore errors when aborting startup socket
      }
      return;
    }
    activeSocket = sock;

    sock.ev.on('creds.update', () => {
      trackedSaveCreds();
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (shuttingDown) return;

      if (qr) {
        botState.qr = qr;
        botState.status = 'waiting_for_qr';
        console.log('\nScan this QR code with WhatsApp (Linked Devices):');
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'close') {
        botState.status = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.warn(
          `[StickerBot] Connection closed (code=${statusCode}). Reconnect: ${shouldReconnect}`,
        );

        if (activeSocket === sock) activeSocket = null;
        if (shuttingDown) return;

        // The phone unlinked this device, or WhatsApp rejected the stored
        // identity. Drop the dead credentials and start pairing again so the
        // QR flow can actually run.
        if (statusCode === DisconnectReason.loggedOut) {
          if (!authResetInProgress) {
            authResetInProgress = true;
            console.warn(
              '[StickerBot] Device was unlinked. Clearing stale credentials; a new QR code will be generated.',
            );
            authResetTimer = setTimeout(async () => {
              authResetTimer = null;
              if (shuttingDown) {
                authResetInProgress = false;
                return;
              }
              try {
                await resetAuthState(authDir);
                if (!shuttingDown) {
                  await startBot(options);
                }
              } catch (err) {
                console.error('[StickerBot] Failed to reset auth state:', err);
              } finally {
                authResetInProgress = false;
              }
            }, 1000);
          }
          return;
        }

        // Schedule at most one reconnect. Multiple sockets sharing auth_info
        // would corrupt the Signal sessions.
        if (shouldReconnect && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (shuttingDown) return;
            startBot(options).catch((err) => {
              console.error('[StickerBot] Reconnect failed:', err);
            });
          }, 3000);
        }
      } else if (connection === 'open') {
        botState.qr = null;
        botState.status = 'connected';
        console.log('[StickerBot] Connected to WhatsApp successfully.');

        // Mark the bot presence as unavailable/offline so your account doesn't stay "Online" 24/7
        sock.sendPresenceUpdate('unavailable').catch(() => {});

        if (
          config.allowedGroupJids.length === 0 &&
          config.allowedGroupNames.length === 0
        ) {
          console.log(
            '[StickerBot] No groups configured yet. Send "!id" in your group to get its JID.',
          );
        }

        if (process.env.DIAG === '1') {
          for (const jid of config.allowedGroupJids) {
            try {
              const meta = await sock.groupMetadata(jid);
              console.log(
                `[StickerBot][diag] configured group ${jid} => "${meta.subject}" (${meta.participants?.length ?? 0} participants)`,
              );
            } catch (err) {
              console.warn(
                `[StickerBot][diag] configured group ${jid} metadata failed: ${err.message}`,
              );
            }
          }
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (shuttingDown) return;

      if (process.env.DIAG === '1') {
        for (const msg of messages) {
          console.log(
            `[StickerBot][diag] upsert type=${type} chat=${msg.key?.remoteJid} ` +
              `fromMe=${Boolean(msg.key?.fromMe)} participant=${msg.key?.participant || '-'} ` +
              `stub=${msg.messageStubType ?? '-'} hasContent=${Boolean(msg.message)}`,
          );
        }
      }

      for (const msg of messages) {
        if (shuttingDown) break;
        const task = handleMessage(sock, msg, messageDeps);
        pendingMessages.add(task);
        try {
          await task;
        } finally {
          pendingMessages.delete(task);
        }
      }
    });
  })();

  try {
    await startPromise;
  } finally {
    startPromise = null;
  }
}

/**
 * Gracefully stop the WhatsApp socket, cancel reconnects, and flush pending auth writes.
 * @param {{ timeoutMs?: number }} [options]
 */
export async function stopBot({ timeoutMs = 5000 } = {}) {
  if (stopPromise) return stopPromise;

  stopPromise = (async () => {
    const deadline = Date.now() + timeoutMs;
    shuttingDown = true;
    botState.qr = null;
    botState.status = 'stopped';

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (authResetTimer) {
      clearTimeout(authResetTimer);
      authResetTimer = null;
    }
    authResetInProgress = false;

    if (startPromise) {
      await waitWithTimeout(
        startPromise.catch(() => {}),
        Math.max(0, deadline - Date.now()),
      );
    }

    if (pendingMessages.size > 0) {
      await waitWithTimeout(
        Promise.allSettled([...pendingMessages]),
        Math.max(0, deadline - Date.now()),
      );
    }

    const sock = activeSocket;
    activeSocket = null;
    if (sock) {
      try {
        sock.end(undefined);
      } catch (err) {
        console.warn('[StickerBot] Error closing WhatsApp socket:', err.message);
      }
    }

    if (pendingAuthWrites.size > 0) {
      await waitWithTimeout(
        Promise.allSettled([...pendingAuthWrites]),
        Math.max(1000, deadline - Date.now()),
      );
    }
  })();

  try {
    await stopPromise;
  } finally {
    stopPromise = null;
  }
}
