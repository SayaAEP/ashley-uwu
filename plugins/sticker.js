/**
 * Plugin: Sticker — convert images/videos/GIFs to WhatsApp stickers.
 *
 * Usage: send/reply to an image/video/GIF with !s or !sticker, or use !s <Tenor/Klipy/Giphy URL>
 *
 * Media details (FFmpeg, queue, temp files) live in utils/media; this plugin
 * only handles WhatsApp-specific concerns.
 */

const { MessageMedia } = require('whatsapp-web.js');
const config = require('../config');
const logger = require('../utils/logger');
const mediaToolkit = require('../utils/media');
const { describeError, getQuotedMessageWithRetry } = require('../utils/whatsapp');

const URL_TIMEOUT_MS = 20_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const PROVIDER_HOSTS = ['tenor.com', 'klipy.com', 'giphy.com', 'discordapp.net'];

function isProviderHost(hostname) {
    const host = hostname.toLowerCase();
    return PROVIDER_HOSTS.some((root) => host === root || host.endsWith(`.${root}`));
}

function parseProviderUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }

    if (url.protocol !== 'https:' || !isProviderHost(url.hostname)) return null;
    return url;
}

function decodeHtml(value) {
    return value
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#x27;/gi, "'")
        .replace(/&#39;/gi, "'")
        .replace(/&#x2F;/gi, '/')
        .trim();
}

function extractMediaUrls(html) {
    const animated = [];
    const staticImages = [];
    const tags = html.match(/<meta\b[^>]*>/gi) || [];

    for (const tag of tags) {
        const key = tag.match(/(?:property|name)=["']([^"']+)["']/i)?.[1]?.toLowerCase();
        const content = tag.match(/content=["']([^"']+)["']/i)?.[1];
        if (!key || !content) continue;

        const url = decodeHtml(content);
        if (!/^https:\/\//i.test(url)) continue;
        if (key === 'og:video' || key === 'og:video:url' || key === 'og:video:secure_url') {
            animated.push(url);
        } else if (key === 'og:image' || key === 'twitter:image') {
            staticImages.push(url);
        }
    }

    return { animated, staticImages };
}

function giphyMediaUrl(pageUrl) {
    if (pageUrl.hostname !== 'giphy.com' || !pageUrl.pathname.startsWith('/gifs/')) return null;
    const id = pageUrl.pathname.split('/').filter(Boolean).at(-1)?.split('-').at(-1);
    return id && /^[A-Za-z0-9]+$/.test(id)
        ? `https://media.giphy.com/media/${id}/giphy.mp4`
        : null;
}

function isDirectMediaUrl(url) {
    return /\.(?:gif|mp4|webm|webp|png|jpe?g)(?:$|[?#])/i.test(url.pathname);
}

async function fetchLimited(url, maxBytes, accept) {
    let current = url;
    for (let redirects = 0; redirects <= 4; redirects++) {
        if (!isProviderHost(new URL(current).hostname)) {
            throw new Error('The media link points outside a supported provider.');
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), URL_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(current, {
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    accept,
                    referer: 'https://klipy.com/',
                    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
                },
            });
        } finally {
            clearTimeout(timer);
        }

        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            if (!location) throw new Error('The provider returned an invalid redirect.');
            current = new URL(location, current).toString();
            continue;
        }
        if (!response.ok) {
            if (response.status === 403) {
                throw new Error('The provider blocked automated access (HTTP 403); use a direct CDN URL or provider API instead.');
            }
            throw new Error(`Provider returned HTTP ${response.status}.`);
        }

        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            throw new Error('The downloaded media is too large.');
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error('The provider returned an empty response.');
        const chunks = [];
        let total = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new Error('The downloaded media is too large.');
            }
            chunks.push(Buffer.from(value));
        }
        return { buffer: Buffer.concat(chunks), contentType: response.headers.get('content-type') || '', url: current };
    }
    throw new Error('The provider redirected too many times.');
}

async function mediaFromProviderUrl(value) {
    const pageUrl = parseProviderUrl(value);
    if (!pageUrl) throw new Error('Only HTTPS Tenor, Klipy, and Giphy links are supported.');

    // A direct CDN/file URL is explicitly allowed to use static media.
    let mediaUrl = isDirectMediaUrl(pageUrl) ? pageUrl.toString() : giphyMediaUrl(pageUrl);
    if (!mediaUrl) {
        const page = await fetchLimited(pageUrl.toString(), MAX_PAGE_BYTES, 'text/html,application/xhtml+xml');
        const sources = extractMediaUrls(page.buffer.toString('utf8'));
        mediaUrl = sources.animated[0];
        if (!mediaUrl) {
            throw new Error('This page only exposed a static preview; an animated media source was not available.');
        }
    }

    const resolvedUrl = parseProviderUrl(mediaUrl);
    if (!resolvedUrl) throw new Error('The provider returned a media link outside the supported providers.');

    const media = await fetchLimited(resolvedUrl.toString(), MAX_MEDIA_BYTES, 'image/gif,image/webp,video/*;q=0.9,*/*;q=0.1');
    let mimetype = media.contentType.split(';', 1)[0].toLowerCase();
    if (!/^((image\/(gif|webp|png|jpeg))|(video\/(mp4|webm|quicktime)))$/.test(mimetype)) {
        throw new Error('The provider link did not return a supported image or video.');
    }
    const extension = mimetype.split('/')[1] || 'bin';
    return new MessageMedia(mimetype, media.buffer.toString('base64'), `sticker-source.${extension}`);
}

// ═══════════════════════════════════════════════════════
//  CONFIGURATION — Edit values below to customize
// ═══════════════════════════════════════════════════════
let stickerAuthor = config.botName;
let stickerName = config.stickerName;
// ═══════════════════════════════════════════════════════

/**
 * Find the image/video to convert: the message itself first, then the quoted
 * message. Throws only when the quoted message cannot be read at all.
 *
 * @returns {Promise<object|null>} MessageMedia or null
 */
async function getInputMedia(message) {
    if (message.hasMedia) {
        try {
            const media = await message.downloadMedia();
            if (media) return media;
        } catch (err) {
            logger.error(`[sticker] Could not download attached media: ${describeError(err)}`);
        }
    }

    if (!message.hasQuotedMsg) return null;

    logger.debug('[sticker] Fetching quoted message...');
    const quoted = await getQuotedMessageWithRetry(message);

    if (!quoted || !quoted.hasMedia) return null;

    logger.debug(`[sticker] Downloading media from quoted message (${quoted.type})...`);
    return quoted.downloadMedia();
}

module.exports = {
    name: 'sticker',
    aliases: ['s', 'stiker'],
    description: 'Convert an image or video to a sticker',
    usage: `${config.prefix}sticker [URL] — send/reply to media or use a Tenor, Klipy, Giphy, or Discord CDN link`,
    category: 'Media',
    ownerOnly: false,
    groupOnly: false,

    async handler(client, message, args = []) {
        let input;
        const requestedUrl = args.length === 1 ? args[0] : null;

        try {
            input = requestedUrl ? await mediaFromProviderUrl(requestedUrl) : await getInputMedia(message);
        } catch (err) {
            logger.error(`[sticker] Error fetching ${requestedUrl ? 'provider media' : 'quoted message'}: ${describeError(err)}`);
            await message.reply(
                requestedUrl
                    ? `Could not download that GIF/media link: ${describeError(err)}`
                    : 'Failed to read replied message. Please send the image/video directly with the command in the caption.',
            );
            return;
        }

        if (!input) {
            await message.reply('Send an image or video with the command, or reply to one.');
            return;
        }

        try {
            const sticker = await mediaToolkit.toSticker(input);

            logger.debug(`[sticker] Sending media as sticker to ${message.from}...`);
            await client.sendMessage(message.from, sticker, {
                sendMediaAsSticker: true,
                stickerAuthor: stickerAuthor,
                stickerName: stickerName,
            });
            logger.success(`[sticker] Sticker sent successfully to ${message.from}`);
        } catch (err) {
            if (err.code === mediaToolkit.CODES.BUSY) {
                await message.reply('Media queue is busy right now. Please try again in a moment.');
                return;
            }

            if (err.code === mediaToolkit.CODES.UNSUPPORTED) {
                await message.reply('Only images and videos can be converted to stickers.');
                return;
            }

            if (err.code === mediaToolkit.CODES.FFMPEG_MISSING) {
                await message.reply(
                    'FFmpeg is not installed, so video stickers cannot be created. Please install FFmpeg.',
                );
                return;
            }

            logger.error('[sticker] Failed to create sticker:', describeError(err));
            throw err;
        }
    },
};
