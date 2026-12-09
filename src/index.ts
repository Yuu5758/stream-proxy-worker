import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { Buffer } from 'node:buffer'
import { bingeapi } from './bingeapi'

type Bindings = {
	DEFAULT_REFERER?: string
}

const app = new Hono<{ Bindings: Bindings }>()

const CORS_HEADERS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Range, Authorization, Cookie, Content-Type, X-Requested-With, Origin, Accept',
	'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
}

// Global Hono CORS Middleware
app.use(
	'*',
	cors({
		origin: (origin) => origin || '*',
		allowMethods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
		allowHeaders: ['Range', 'Authorization', 'Cookie', 'Content-Type', 'X-Requested-With', 'Origin', 'Accept', 'X-BB-Player', 'X-BB-Ticket'],
		exposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type'],
		maxAge: 86400,
	})
)

/**
 * Unwrap recursive proxy layers while preserving exact raw query encoding (e.g. Google-Edge-Cache signatures).
 */
function isAnimeInHost(host: string): boolean {
	return (
		host.includes('animein.net') ||
		host.includes('kitasan.my.id') ||
		host.includes('kdrive') ||
		host.includes('iino.my.id')
	)
}

function isVidriftHost(host: string): boolean {
	return (
		host.includes('vidrift.net') ||
		host.includes('bigbang') ||
		host.includes('milkyway.cymru') ||
		host.includes('saltmeadow.link')
	)
}

function isBlockedPrivateHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '')
	if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true
	const ipv4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
	if (!ipv4) return false
	const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
	return (
		a === 10 ||
		a === 127 ||
		a === 0 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168)
	)
}

function isProxyWrapperUrl(raw: string): boolean {
	try {
		const u = new URL(raw.startsWith('http') ? raw : `https://dummy.local${raw.startsWith('/') ? '' : '/'}${raw}`)
		const host = u.hostname.toLowerCase()
		return (
			host === 'proxy.nonton.blog' ||
			u.pathname.endsWith('/api/proxy') ||
			u.pathname.endsWith('/proxy')
		)
	} catch {
		return raw.includes('proxy.nonton.blog') || raw.includes('/api/proxy')
	}
}

function stripQueryParamsRaw(rawUrl: string, names: string[]): { url: string; extracted: Record<string, string> } {
	const extracted: Record<string, string> = {}
	const qIdx = rawUrl.indexOf('?')
	if (qIdx < 0) return { url: rawUrl, extracted }

	const hashIdx = rawUrl.indexOf('#', qIdx)
	const base = rawUrl.slice(0, qIdx)
	const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1)
	const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ''
	const kept: string[] = []

	for (const part of query.split('&')) {
		if (!part) continue
		const eqIdx = part.indexOf('=')
		const key = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).toLowerCase()
		const val = eqIdx >= 0 ? part.slice(eqIdx + 1) : ''
		if (names.includes(key)) {
			if (!extracted[key] && val) {
				try {
					extracted[key] = decodeURIComponent(val)
				} catch {
					extracted[key] = val
				}
			}
		} else {
			kept.push(part)
		}
	}

	const rebuiltQuery = kept.length > 0 ? `?${kept.join('&')}` : ''
	return { url: `${base}${rebuiltQuery}${hash}`, extracted }
}

function cleanTargetUrlAndExtractParams(targetUrl: string): {
	cleanUrl: string
	ref?: string
	origin?: string
	cookie?: string
} {
	let current = targetUrl.trim()
	let extractedRef: string | undefined
	let extractedOrigin: string | undefined
	let extractedCookie: string | undefined

	for (let depth = 0; depth < 5 && isProxyWrapperUrl(current); depth++) {
		const { url: withoutProxyMeta, extracted } = stripQueryParamsRaw(current, ['ref', 'referer', 'origin', 'cookie'])
		if (!extractedRef && (extracted.ref || extracted.referer)) extractedRef = extracted.ref || extracted.referer
		if (!extractedOrigin && extracted.origin) extractedOrigin = extracted.origin
		if (!extractedCookie && extracted.cookie) extractedCookie = extracted.cookie

		const match = withoutProxyMeta.match(/[?&]url=([^&]+)/)
		if (match && match[1]) {
			try {
				current = decodeURIComponent(match[1])
			} catch {
				current = match[1]
			}
		} else {
			break
		}
	}

	if (!current.includes('?') && current.includes('&')) {
		current = current.replace('&', '?')
	}

	if (!current.startsWith('http://') && !current.startsWith('https://')) {
		current = 'https://' + current
	}

	// Only strip proxy metadata params if leaked unencoded; never re-serialize valid CDN params via URL.toString()
	const { url: finalUrl, extracted } = stripQueryParamsRaw(current, ['ref', 'referer', 'origin'])
	if (!extractedRef && (extracted.ref || extracted.referer)) extractedRef = extracted.ref || extracted.referer
	if (!extractedOrigin && extracted.origin) extractedOrigin = extracted.origin

	return {
		cleanUrl: finalUrl,
		ref: extractedRef,
		origin: extractedOrigin,
		cookie: extractedCookie,
	}
}

function buildWorkerProxyUrl(
	proxyOrigin: string,
	targetUri: string,
	referer: string,
	origin?: string
): string {
	let qs = `${proxyOrigin}/proxy?url=${encodeURIComponent(targetUri)}`
	if (referer) qs += `&ref=${encodeURIComponent(referer)}`
	if (origin) qs += `&origin=${encodeURIComponent(origin)}`
	return qs
}

/**
 * Rewrite HLS (.m3u8) playlists so all segments and keys route through this proxy
 */
function rewriteHlsManifest(
	manifestText: string,
	manifestUrl: string,
	proxyOrigin: string,
	referer: string,
	origin?: string
): string {
	const lines = manifestText.split('\n')
	const rewrittenLines: string[] = []

	const buildProxyUrl = (targetUri: string) => {
		try {
			const resolved = new URL(targetUri, manifestUrl).toString()
			return buildWorkerProxyUrl(proxyOrigin, resolved, referer, origin)
		} catch {
			return targetUri
		}
	}

	for (const rawLine of lines) {
		const line = rawLine.replace(/\r$/, '')
		const trimmed = line.trim()
		if (!trimmed) {
			rewrittenLines.push('')
			continue
		}

		if (trimmed.startsWith('#')) {
			if (trimmed.includes('URI="')) {
				const replaced = line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${buildProxyUrl(uri)}"`)
				rewrittenLines.push(replaced)
			} else {
				rewrittenLines.push(line)
			}
		} else {
			rewrittenLines.push(buildProxyUrl(trimmed))
		}
	}

	return rewrittenLines.join('\n')
}

/**
 * Rewrite DASH (.mpd) manifests so media segments route through this proxy
 */
function rewriteDashManifest(
	mpdXml: string,
	mpdUrl: string,
	proxyOrigin: string,
	referer: string
): string {
	const refB64 = Buffer.from(referer).toString('base64url')
	const dashPrefix = `${proxyOrigin}/dash/${refB64}/`

	// Find the MPD base directory
	const mpdBase = mpdUrl.substring(0, mpdUrl.lastIndexOf('/') + 1)

	let modified = mpdXml

	// 1. Rewrite existing <BaseURL> tags
	if (/<BaseURL>/i.test(modified)) {
		modified = modified.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (_, baseVal) => {
			try {
				const resolved = new URL(baseVal.trim(), mpdUrl).toString()
				return `<BaseURL>${dashPrefix}${encodeURIComponent(resolved)}/</BaseURL>`
			} catch {
				return `<BaseURL>${dashPrefix}${encodeURIComponent(baseVal.trim())}/</BaseURL>`
			}
		})
	} else {
		// 2. Insert <BaseURL> tag right after <MPD ...>
		const mpdTagMatch = modified.match(/<MPD[^>]*>/i)
		if (mpdTagMatch) {
			const mpdTag = mpdTagMatch[0]
			const insertion = `\n  <BaseURL>${dashPrefix}${encodeURIComponent(mpdBase)}</BaseURL>`
			modified = modified.replace(mpdTag, mpdTag + insertion)
		}
	}

	// 3. Rewrite absolute URLs in media="..." or initialization="..." attributes
	modified = modified.replace(/(media|initialization)="(https?:\/\/[^"]+)"/gi, (_, attr, absUrl) => {
		const proxied = `${dashPrefix}${encodeURIComponent(absUrl)}`
		return `${attr}="${proxied}"`
	})

	return modified
}

/**
 * Core Proxy Handler (No cookies required)
 */
async function handleStreamProxy(
	c: any,
	targetUrl: string,
	explicitReferer?: string,
	explicitOrigin?: string,
	explicitCookie?: string
) {
	let targetParsed: URL
	try {
		targetParsed = new URL(targetUrl)
	} catch {
		return c.json({ error: 'Bad Request', message: 'Invalid target URL' }, 400, CORS_HEADERS)
	}

	if ((targetParsed.protocol !== 'http:' && targetParsed.protocol !== 'https:') || isBlockedPrivateHost(targetParsed.hostname)) {
		return c.json({ error: 'Forbidden', message: 'Disallowed target URL' }, 403, CORS_HEADERS)
	}

	const host = targetParsed.hostname.toLowerCase()
	const animeIn = isAnimeInHost(host)
	const vidrift = isVidriftHost(host)

	const effectiveReferer = animeIn
		? 'https://animein.net/'
		: vidrift
			? 'https://embed.vidrift.net/'
			: explicitReferer || c.env?.DEFAULT_REFERER || `${targetParsed.origin}/`

	const effectiveUa = animeIn
		? 'okhttp/4.12.0'
		: vidrift
			? 'curl/8.5.0'
			: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

	const fetchHeaders: Record<string, string> = {
		'Referer': effectiveReferer,
		'User-Agent': effectiveUa,
	}

	if (explicitOrigin) {
		fetchHeaders['Origin'] = explicitOrigin
	}

	// Forward video seeking Range header
	const rangeHeader = c.req.header('range') || c.req.header('Range')
	if (rangeHeader) {
		fetchHeaders['Range'] = rangeHeader
	}

	// Only forward upstream cookie when explicitly requested via proxy query
	if (explicitCookie) {
		fetchHeaders['Cookie'] = explicitCookie
	}

	try {
		const response = await fetch(targetUrl, {
			method: c.req.method,
			headers: fetchHeaders,
			redirect: 'follow'
		})

		const finalUrl = response.url || targetUrl
		const contentType = (response.headers.get('content-type') || '').toLowerCase()
		const urlLower = finalUrl.toLowerCase()
		const isHls = contentType.includes('mpegurl') || contentType.includes('application/x-mpegurl') || urlLower.includes('.m3u8')
		const isDash = contentType.includes('dash+xml') || urlLower.includes('.mpd')

		const proxyOrigin = new URL(c.req.url).origin

		// Rewrite HLS manifest on GET
		if (c.req.method !== 'HEAD' && isHls && response.ok) {
			const text = await response.text()
			if (text.trimStart().startsWith('#EXTM3U')) {
				const rewritten = rewriteHlsManifest(text, finalUrl, proxyOrigin, effectiveReferer, explicitOrigin)
				return new Response(rewritten, {
					status: response.status,
					headers: {
						...CORS_HEADERS,
						'Content-Type': 'application/vnd.apple.mpegurl',
						'Cache-Control': 'no-cache, no-store, must-revalidate',
					}
				})
			}
			return new Response(text, {
				status: response.status,
				headers: {
					...CORS_HEADERS,
					'Content-Type': contentType || 'text/plain; charset=utf-8',
				}
			})
		}

		// Rewrite DASH manifest on GET
		if (c.req.method !== 'HEAD' && isDash && response.ok) {
			const text = await response.text()
			const rewritten = rewriteDashManifest(text, finalUrl, proxyOrigin, effectiveReferer)
			return new Response(rewritten, {
				status: response.status,
				headers: {
					...CORS_HEADERS,
					'Content-Type': 'application/dash+xml',
					'Cache-Control': 'no-cache, no-store, must-revalidate',
				}
			})
		}

		// Passthrough standard media chunks / MP4 streaming
		const headers = new Headers()
		const passThrough = [
			'content-type',
			'content-length',
			'content-range',
			'accept-ranges',
			'cache-control',
			'last-modified',
			'etag',
			'content-disposition'
		]

		passThrough.forEach(header => {
			const value = response.headers.get(header)
			if (value) headers.set(header, value)
		})

		for (const [key, value] of Object.entries(CORS_HEADERS)) {
			headers.set(key, value)
		}

		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers
		})
	} catch (error: any) {
		return c.json({
			error: 'Stream fetch failed',
			message: error instanceof Error ? error.message : 'Unknown upstream error'
		}, 502, CORS_HEADERS)
	}
}

// ---------------------------
// ROUTES
// ---------------------------

// CORS Preflight
app.options('*', (c) => {
	return new Response(null, {
		headers: CORS_HEADERS
	})
})

function extractRawQueryParam(reqUrl: string, key: string): string | undefined {
	const qIdx = reqUrl.indexOf('?')
	if (qIdx < 0) return undefined
	const query = reqUrl.slice(qIdx + 1)
	const re = new RegExp(`(?:^|&)${key}\\??=([^&]*)`, 'i')
	const m = query.match(re)
	if (!m || !m[1]) return undefined
	try {
		return decodeURIComponent(m[1])
	} catch {
		return m[1]
	}
}

function handleQueryProxy(c: any) {
	const rawTarget = c.req.query('url') || extractRawQueryParam(c.req.url, 'url')
	if (!rawTarget) {
		return c.json({
			error: 'Bad Request',
			message: 'Parameter "url" wajib diisi. Contoh: /?url=https://cdn.anime.net/stream.m3u8'
		}, 400, CORS_HEADERS)
	}

	const parsed = cleanTargetUrlAndExtractParams(rawTarget)
	const referer = c.req.query('referer') || c.req.query('ref') || parsed.ref
	const origin = c.req.query('origin') || parsed.origin
	const cookie = c.req.query('cookie') || parsed.cookie

	return handleStreamProxy(c, parsed.cleanUrl, referer, origin, cookie)
}

/**
 * Main proxy route:
 * - Query format: /?url=https://cdn.anime.net/video.mp4
 * - Handles typo: ?url?=...
 */
app.get('/', handleQueryProxy)
app.get('/proxy', handleQueryProxy)

function handleDashSegmentRoute(c: any, prefix: string, refB64: string) {
	let referer: string | undefined
	try {
		referer = Buffer.from(refB64, 'base64url').toString('utf8')
	} catch {}

	const u = new URL(c.req.url)
	const rawPathWithQuery = u.pathname + u.search
	const targetRaw = rawPathWithQuery.substring(rawPathWithQuery.indexOf(prefix) + prefix.length)
	if (!targetRaw) {
		return c.json({ error: 'Target URL missing' }, 400, CORS_HEADERS)
	}

	let targetUrl = targetRaw
	try {
		targetUrl = decodeURIComponent(targetRaw)
	} catch {}

	if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
		targetUrl = 'https://' + targetUrl
	}

	return handleStreamProxy(c, targetUrl, referer)
}

/**
 * DASH segment route: /dash/:refB64/*
 */
app.get('/dash/:refB64/*', (c) => {
	const refB64 = c.req.param('refB64')
	return handleDashSegmentRoute(c, `/dash/${refB64}/`, refB64)
})

/**
 * Legacy DASH segment route with token parameter: /dash/:tokB64/:refB64/*
 */
app.get('/dash/:tokB64/:refB64/*', (c) => {
	const tokB64 = c.req.param('tokB64')
	const refB64 = c.req.param('refB64')
	return handleDashSegmentRoute(c, `/dash/${tokB64}/${refB64}/`, refB64)
})

/**
 * Legacy base64 stream key route: /stream/:stream_key
 */
app.get('/stream/:stream_key', async (c) => {
	const stream_key = c.req.param('stream_key')
	if (!stream_key) {
		return c.text('stream_key is required', 400, CORS_HEADERS)
	}

	try {
		const streamKeyObj = JSON.parse(
			Buffer.from(stream_key, 'base64url').toString('utf8')
		) as { directUrl: string; referer: string }

		const { directUrl, referer } = streamKeyObj
		return handleStreamProxy(c, directUrl, referer || 'https://nonton.blog/')
	} catch (error: any) {
		return c.json({
			error: 'Invalid stream_key',
			message: error instanceof Error ? error.message : 'Unknown decode error'
		}, 400, CORS_HEADERS)
	}
})

/**
 * BingeAPI relay routes (self-host player): /bingeapi/challenge,
 * /bingeapi/bootstrap, /bingeapi/api/player/* (+ bare /api/player/*),
 * /bingeapi/seg/ (off by default), /bingeapi/health.
 * Mounted before the catch-all so the relay paths are reachable.
 * See src/bingeapi.ts — the global CORS middleware above applies here too.
 */
app.route('/', bingeapi)

app.all('*', (c) => {
	return c.text('Not Found', 404, CORS_HEADERS)
})

export default app
