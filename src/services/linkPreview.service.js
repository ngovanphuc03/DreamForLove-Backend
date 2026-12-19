const dns = require('dns');
const net = require('net');
const { URL } = require('url');

const MAX_REDIRECT_HOPS = 4;
const MAX_HTML_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 6000;

function createInvalidUrlError(message) {
    const err = new Error(message || 'URL sản phẩm không hợp lệ hoặc không được phép truy cập');
    err.code = 'INVALID_URL';
    return err;
}

function isPrivateIpv4(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return true;
    const octets = parts.map((p) => Number(p));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b, c] = octets;

    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // 224.0.0.0+ multicast & reserved
    return false;
}

function expandIpv6(ip) {
    const clean = ip.toLowerCase().split('%')[0];
    // Handle IPv4-embedded suffix (e.g., ::ffff:127.0.0.1)
    const lastColon = clean.lastIndexOf(':');
    let working = clean;
    if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
        const ipv4Part = clean.slice(lastColon + 1);
        const octets = ipv4Part.split('.').map((n) => Number(n));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
            return null;
        }
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = working.split('::');
    if (halves.length > 2) return null;

    let hextets;
    if (halves.length === 2) {
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const missing = 8 - (left.length + right.length);
        if (missing < 0) return null;
        hextets = [...left, ...Array(missing).fill('0'), ...right];
    } else {
        hextets = working.split(':');
    }

    if (hextets.length !== 8) return null;
    const nums = [];
    for (const h of hextets) {
        if (!/^[0-9a-f]{1,4}$/i.test(h)) return null;
        nums.push(parseInt(h, 16));
    }
    return nums;
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, multicast, or otherwise reserved network range.
 */
function isPrivateOrReservedIp(ip) {
    if (!ip || typeof ip !== 'string') return true;
    const clean = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
    const ipType = net.isIP(clean);
    if (ipType === 4) {
        return isPrivateIpv4(clean);
    }
    if (ipType === 6) {
        const hextets = expandIpv6(clean);
        if (!hextets) return true;

        // :: (unspecified) and ::1 (loopback)
        const firstSevenZero = hextets.slice(0, 7).every((h) => h === 0);
        if (firstSevenZero && (hextets[7] === 0 || hextets[7] === 1)) {
            return true;
        }

        // IPv4-mapped ::ffff:0:0/96 or deprecated IPv4-compatible ::/96
        const firstFiveZero = hextets.slice(0, 5).every((h) => h === 0);
        if (firstFiveZero && (hextets[5] === 0xffff || hextets[5] === 0x0000)) {
            const hi = hextets[6];
            const lo = hextets[7];
            const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            return isPrivateIpv4(ipv4);
        }

        // 64:ff9b::/96 NAT64 well-known prefix embedding IPv4
        if (
            hextets[0] === 0x0064 &&
            hextets[1] === 0xff9b &&
            hextets[2] === 0 &&
            hextets[3] === 0 &&
            hextets[4] === 0 &&
            hextets[5] === 0
        ) {
            const hi = hextets[6];
            const lo = hextets[7];
            const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            return isPrivateIpv4(ipv4);
        }

        // fc00::/7 Unique Local Address (fc00..fdff)
        if ((hextets[0] & 0xfe00) === 0xfc00) return true;
        // fe80::/10 Link-local
        if ((hextets[0] & 0xffc0) === 0xfe80) return true;
        // ff00::/8 Multicast
        if ((hextets[0] & 0xff00) === 0xff00) return true;

        return false;
    }

    return true;
}

/**
 * Parses and validates that a URL uses http/https, has no embedded credentials,
 * is not a local hostname, and resolves strictly to public IP addresses.
 */
async function validatePublicUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        throw createInvalidUrlError('Thiếu đường dẫn sản phẩm');
    }
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch (_) {
        throw createInvalidUrlError('Đường dẫn sản phẩm không đúng định dạng URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw createInvalidUrlError('Chỉ hỗ trợ liên kết http:// hoặc https://');
    }

    if (parsed.username || parsed.password) {
        throw createInvalidUrlError('Liên kết không hợp lệ');
    }

    const hostname = (parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (
        !hostname ||
        hostname === 'localhost' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.arpa')
    ) {
        throw createInvalidUrlError('Không được phép truy cập địa chỉ nội bộ');
    }

    if (net.isIP(hostname) !== 0) {
        if (isPrivateOrReservedIp(hostname)) {
            throw createInvalidUrlError('Không được phép truy cập địa chỉ IP nội bộ');
        }
        return parsed.toString();
    }

    let records;
    try {
        records = await dns.promises.lookup(hostname, { all: true });
    } catch (_) {
        throw createInvalidUrlError('Không phân giải được tên miền của liên kết');
    }

    if (!Array.isArray(records) || records.length === 0) {
        throw createInvalidUrlError('Không tìm thấy địa chỉ mạng cho liên kết');
    }

    for (const rec of records) {
        if (!rec || isPrivateOrReservedIp(rec.address)) {
            throw createInvalidUrlError('Liên kết trỏ tới địa chỉ mạng nội bộ bị từ chối');
        }
    }

    return parsed.toString();
}

function detectSiteName(urlString) {
    try {
        const host = new URL(urlString).hostname.toLowerCase().replace(/^www\./, '');
        if (host.includes('shopee') || host === 'shp.ee' || host.endsWith('.shp.ee')) return 'Shopee';
        if (host.includes('tiktok')) return 'TikTok Shop';
        if (host.includes('lazada')) return 'Lazada';
        if (host.includes('tiki.vn')) return 'Tiki';
        if (host.includes('hasaki.vn')) return 'Hasaki';
        if (host.includes('cellphones.com.vn')) return 'CellphoneS';
        if (host.includes('fptshop.com.vn')) return 'FPT Shop';
        if (host.includes('thegioididong.com')) return 'Thế Giới Di Động';
        if (host.includes('uniqlo.com')) return 'Uniqlo';
        if (host.includes('apple.com')) return 'Apple';
        return host;
    } catch (_) {
        return null;
    }
}

function isKnownAntiBotHost(urlString) {
    try {
        const host = new URL(urlString).hostname.toLowerCase();
        return (
            host.includes('shopee') ||
            host === 'shp.ee' ||
            host.endsWith('.shp.ee') ||
            host.includes('tiktok')
        );
    } catch (_) {
        return false;
    }
}

function decodeHtmlEntities(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
            const cp = parseInt(hex, 16);
            return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/&#(\d+);/g, (_, dec) => {
            const cp = parseInt(dec, 10);
            return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        })
        .replace(/&(amp|quot|apos|lt|gt|nbsp);/gi, (match, name) => {
            switch (name.toLowerCase()) {
                case 'amp':
                    return '&';
                case 'quot':
                    return '"';
                case 'apos':
                    return "'";
                case 'lt':
                    return '<';
                case 'gt':
                    return '>';
                case 'nbsp':
                    return ' ';
                default:
                    return match;
            }
        })
        .replace(/&#039;/g, "'");
}

function parseAttributes(tag) {
    const attrs = {};
    const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let m;
    while ((m = attrRegex.exec(tag)) !== null) {
        const key = m[1].toLowerCase();
        const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] || ''));
        attrs[key] = decodeHtmlEntities(val.trim());
    }
    return attrs;
}

function resolvePublicHttpUrl(candidate, baseUrl) {
    if (!candidate || typeof candidate !== 'string') return null;
    const trimmed = decodeHtmlEntities(candidate.trim());
    if (!trimmed) return null;
    try {
        const resolved = new URL(trimmed, baseUrl);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
            return null;
        }
        const host = (resolved.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
        if (
            !host ||
            host === 'localhost' ||
            host.endsWith('.local') ||
            host.endsWith('.internal') ||
            (net.isIP(host) !== 0 && isPrivateOrReservedIp(host))
        ) {
            return null;
        }
        return resolved.toString();
    } catch (_) {
        return null;
    }
}

function parseNumericPrice(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw > 0 ? raw : null;
    }
    const str = String(raw).trim();
    if (!str) return null;
    // Strip currency labels/spaces, keep digits, dot, comma
    const cleaned = str.replace(/[^\d.,]/g, '');
    if (!cleaned) return null;

    let normalized = cleaned;
    // Handle Vietnamese thousands formatting like "350.000" or "1.250.000"
    if (/^\d{1,3}(\.\d{3})+$/.test(cleaned)) {
        normalized = cleaned.replace(/\./g, '');
    } else if (/^\d{1,3}(,\d{3})+$/.test(cleaned)) {
        normalized = cleaned.replace(/,/g, '');
    } else if (cleaned.includes(',') && !cleaned.includes('.')) {
        normalized = cleaned.replace(',', '.');
    } else {
        normalized = cleaned.replace(/,/g, '');
    }

    const val = parseFloat(normalized);
    return Number.isFinite(val) && val > 0 ? val : null;
}

function extractProductFromJsonLd(node, depth = 0) {
    if (!node || depth > 5) return null;
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = extractProductFromJsonLd(item, depth + 1);
            if (found) return found;
        }
        return null;
    }
    if (typeof node !== 'object') return null;

    const rawType = node['@type'];
    const types = Array.isArray(rawType) ? rawType : (rawType ? [rawType] : []);
    const isProduct = types.some((t) => typeof t === 'string' && t.toLowerCase().includes('product'));

    if (isProduct) {
        let imageCandidate = null;
        const img = node.image;
        if (typeof img === 'string') {
            imageCandidate = img;
        } else if (Array.isArray(img) && img.length > 0) {
            const first = img[0];
            imageCandidate = typeof first === 'string' ? first : (first?.url || first?.contentUrl || null);
        } else if (img && typeof img === 'object') {
            imageCandidate = img.url || img.contentUrl || null;
        }

        let priceCandidate = null;
        const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
        if (offers && typeof offers === 'object') {
            priceCandidate = offers.price ?? offers.lowPrice ?? offers.highPrice ?? null;
        }

        return {
            name: typeof node.name === 'string' ? decodeHtmlEntities(node.name.trim()) : null,
            image: imageCandidate,
            price: parseNumericPrice(priceCandidate),
        };
    }

    if (node['@graph']) {
        return extractProductFromJsonLd(node['@graph'], depth + 1);
    }

    return null;
}

function hasBotChallengeMarkers(htmlLower) {
    const markers = [
        'cf-browser-verification',
        'cf_chl_opt',
        'challenges.cloudflare.com/turnstile',
        '/cdn-cgi/challenge-platform',
        'just a moment...',
        'verify you are human',
        'g-recaptcha',
        'h-captcha',
        'captcha-verify',
        'xác minh bạn không phải robot',
        'access denied',
    ];
    return markers.some((marker) => htmlLower.includes(marker));
}

/**
 * Extracts OpenGraph, Twitter Card, image_src, title, price, and JSON-LD
 * product metadata from HTML without executing scripts or bypassing anti-bot gates.
 */
function parseHtmlMetadata(html, baseUrl) {
    const siteName = detectSiteName(baseUrl);
    if (!html || typeof html !== 'string') {
        return {
            ok: false,
            title: null,
            image_url: null,
            price: null,
            site_name: siteName,
            blocked: false,
            reason: 'empty',
        };
    }

    const metaMap = new Map();
    const metaRegex = /<meta\b[^>]*>/gi;
    let m;
    while ((m = metaRegex.exec(html)) !== null) {
        const attrs = parseAttributes(m[0]);
        const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
        const content = attrs.content || '';
        if (key && content && !metaMap.has(key)) {
            metaMap.set(key, content);
        }
    }

    let linkImageSrc = null;
    const linkRegex = /<link\b[^>]*>/gi;
    while ((m = linkRegex.exec(html)) !== null) {
        const attrs = parseAttributes(m[0]);
        const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
        if (rel.includes('image_src') && attrs.href) {
            linkImageSrc = attrs.href;
            break;
        }
    }

    let jsonLdProduct = null;
    const ldRegex = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    while ((m = ldRegex.exec(html)) !== null) {
        const rawJson = (m[1] || '').trim();
        if (!rawJson) continue;
        try {
            const parsed = JSON.parse(rawJson);
            const found = extractProductFromJsonLd(parsed);
            if (found) {
                jsonLdProduct = found;
                break;
            }
        } catch (_) {
            // ignore malformed JSON-LD blocks
        }
    }

    const rawImageCandidates = [
        metaMap.get('og:image:secure_url'),
        metaMap.get('og:image'),
        metaMap.get('og:image:url'),
        metaMap.get('twitter:image'),
        metaMap.get('twitter:image:src'),
        linkImageSrc,
        jsonLdProduct?.image,
    ];

    let imageUrl = null;
    for (const candidate of rawImageCandidates) {
        const resolved = resolvePublicHttpUrl(candidate, baseUrl);
        if (resolved) {
            imageUrl = resolved;
            break;
        }
    }

    let htmlTitleTag = null;
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (titleMatch && titleMatch[1]) {
        htmlTitleTag = decodeHtmlEntities(titleMatch[1]);
    }

    const rawTitle =
        metaMap.get('og:title') ||
        metaMap.get('twitter:title') ||
        jsonLdProduct?.name ||
        htmlTitleTag ||
        null;

    let cleanTitle = null;
    if (rawTitle) {
        const normalizedTitle = rawTitle.replace(/\s+/g, ' ').trim();
        if (normalizedTitle) {
            cleanTitle = normalizedTitle.slice(0, 180);
        }
    }

    const price =
        parseNumericPrice(metaMap.get('product:price:amount')) ||
        parseNumericPrice(metaMap.get('og:price:amount')) ||
        jsonLdProduct?.price ||
        null;

    // Detect bot/CAPTCHA gates when no product image was found
    if (!imageUrl && hasBotChallengeMarkers(html.slice(0, 24000).toLowerCase())) {
        return {
            ok: false,
            title: null,
            image_url: null,
            price: null,
            site_name: siteName,
            blocked: true,
            reason: 'blocked',
        };
    }

    const ok = Boolean(imageUrl || cleanTitle);
    return {
        ok,
        title: cleanTitle,
        image_url: imageUrl,
        price,
        site_name: siteName,
        blocked: false,
        reason: ok ? null : 'empty',
    };
}

async function readBoundedText(response, maxBytes = MAX_HTML_BYTES) {
    if (!response.body || typeof response.body.getReader !== 'function') {
        const text = await response.text();
        return text.slice(0, maxBytes);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let total = 0;
    let out = '';

    try {
        while (total < maxBytes) {
            const { value, done } = await reader.read();
            if (done || !value) break;
            const remaining = maxBytes - total;
            const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            total += chunk.byteLength;
            out += decoder.decode(chunk, { stream: true });
            if (total >= maxBytes) break;
        }
        out += decoder.decode();
    } finally {
        try {
            await reader.cancel();
        } catch (_) {
            // ignore stream cancel errors
        }
    }
    return out;
}

/**
 * Fetches a public product URL with SSRF protections, manual redirect validation,
 * bounded HTML read, and passive OpenGraph/JSON-LD extraction.
 */
async function fetchLinkPreview(rawUrl) {
    let currentUrl = await validatePublicUrl(rawUrl);
    let siteName = detectSiteName(currentUrl);

    try {
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
            const response = await fetch(currentUrl, {
                method: 'GET',
                redirect: 'manual',
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: {
                    Accept: 'text/html,application/xhtml+xml,image/*;q=0.8',
                    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
                    'User-Agent': 'Mozilla/5.0 (compatible; LovePlusLinkPreview/1.0)',
                },
            });

            if (
                response.status === 301 ||
                response.status === 302 ||
                response.status === 303 ||
                response.status === 307 ||
                response.status === 308
            ) {
                const location = response.headers.get('location');
                if (!location) {
                    return {
                        ok: false,
                        title: null,
                        image_url: null,
                        price: null,
                        site_name: siteName,
                        blocked: false,
                        reason: 'empty',
                    };
                }
                const nextUrl = new URL(location, currentUrl).toString();
                currentUrl = await validatePublicUrl(nextUrl);
                siteName = detectSiteName(currentUrl);
                continue;
            }

            if (
                response.status === 401 ||
                response.status === 403 ||
                response.status === 429 ||
                response.status === 503
            ) {
                return {
                    ok: false,
                    title: null,
                    image_url: null,
                    price: null,
                    site_name: siteName,
                    blocked: true,
                    reason: 'blocked',
                };
            }

            if (!response.ok) {
                return {
                    ok: false,
                    title: null,
                    image_url: null,
                    price: null,
                    site_name: siteName,
                    blocked: isKnownAntiBotHost(currentUrl),
                    reason: isKnownAntiBotHost(currentUrl) ? 'blocked' : 'http_error',
                };
            }

            const contentType = (response.headers.get('content-type') || '').toLowerCase();
            if (
                contentType.startsWith('image/jpeg') ||
                contentType.startsWith('image/jpg') ||
                contentType.startsWith('image/png') ||
                contentType.startsWith('image/webp') ||
                contentType.startsWith('image/gif')
            ) {
                return {
                    ok: true,
                    title: null,
                    image_url: currentUrl,
                    price: null,
                    site_name: siteName,
                    blocked: false,
                    reason: null,
                };
            }

            const html = await readBoundedText(response, MAX_HTML_BYTES);
            const meta = parseHtmlMetadata(html, currentUrl);
            if (!meta.ok && !meta.blocked && isKnownAntiBotHost(currentUrl)) {
                return {
                    ...meta,
                    blocked: true,
                    reason: 'blocked',
                };
            }
            return meta;
        }

        return {
            ok: false,
            title: null,
            image_url: null,
            price: null,
            site_name: siteName,
            blocked: false,
            reason: 'too_many_redirects',
        };
    } catch (err) {
        if (err && err.code === 'INVALID_URL') {
            throw err;
        }
        return {
            ok: false,
            title: null,
            image_url: null,
            price: null,
            site_name: siteName,
            blocked: isKnownAntiBotHost(currentUrl),
            reason: err?.name === 'TimeoutError' ? 'timeout' : 'fetch_failed',
        };
    }
}

module.exports = {
    isPrivateOrReservedIp,
    validatePublicUrl,
    detectSiteName,
    decodeHtmlEntities,
    parseHtmlMetadata,
    fetchLinkPreview,
};
