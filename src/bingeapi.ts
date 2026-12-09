import { Hono } from 'hono'

/**
 * BingeAPI relay — Hono router, mounted on the stream-proxy worker.
 *
 * Why this exists: bingeapi.st sends NO Access-Control-Allow-Origin header
 * on any response, so a browser on nonton.blog (or any other origin) cannot
 * call its API or fetch its pages directly. This router runs server-side
 * (no CORS there), forwards the request, and the worker's global CORS
 * middleware adds the CORS headers so the self-host player can read it.
 *
 * What goes through here (all tiny: HTML + JSON, a few KB each):
 *   - GET  /bingeapi/challenge?type=movie&id=1595124
 *        Fetch the welcome shell, extract the Turnstile sitekey + CDATA +
 *        VISIBLE flag, return them so the browser can render Turnstile
 *        with the exact values the server issued.
 *   - POST /bingeapi/bootstrap {type, id, season, episode, turnstileToken}
 *        POST the Turnstile token to the embed URL, parse the player HTML,
 *        XOR-decode the config script, return {ticket, imdb, mediaType,
 *        mediaId, title, ...}. The ticket is the per-visitor session secret.
 *   - ANY  /bingeapi/api/player/*   (also accepted bare as /api/player/*)
 *        Forward method + headers + body to bingeapi.st and return the
 *        response as-is (still {"enc": "..."} — the browser decrypts it;
 *        this router NEVER sees or needs the decryption secret).
 *   - GET  /bingeapi/ticket
 *        Return the currently stored shared ticket (or an error if none
 *        is stored / it expired). The player auto-fetches this on play,
 *        so visitors never touch Turnstile or a ticket URL.
 *   - POST /bingeapi/ticket {ticket, secret}
 *        Store a fresh ticket (owner only; secret must match the
 *        BB_ADMIN_SECRET Worker Secret). The owner harvests the ticket
 *        from their own BingeAPI tab (bookmarklet) and posts it here;
 *        it stays valid ~6h (sessionTtl) and is shared by all visitors.
 *        KV binding: BB_TICKET_KV (see wrangler.jsonc). If KV is not
 *        bound yet, both endpoints return a clear "not configured"
 *        error instead of crashing.
 *   - GET  /bingeapi/seg/?u=<encoded upstream URL>
 *        OPTIONAL segment proxy, OFF by default (ENABLE_SEG_PROXY = false).
 *        Only enable it if direct segment fetches fail in the browser
 *        (the obf hosts send ACAO for bingeapi.st only). Proxying video
 *        burns YOUR bandwidth — that is exactly what the user wants to
 *        avoid, so keep it off unless playback proves impossible otherwise.
 *
 * IP binding: the HLS URLs bingeapi.st returns embed the caller's IP.
 * The router therefore forwards the visitor's IP (CF-Connecting-IP) as
 * X-Forwarded-For on bootstrap + API calls, so the ticket and the HLS
 * URLs are bound to the VISITOR's IP, not the Worker's egress IP.
 * Whether bingeapi.st honours X-Forwarded-For is UNVERIFIED — if live
 * testing shows HLS URLs failing with 403/404 in the browser, this is
 * the first thing to check (and the segment proxy is the fallback).
 *
 * This router does NOT decrypt anything and does NOT hold the secret.
 * It never logs tickets.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// Set to true ONLY if direct HLS segment fetches fail in the browser.
// Video proxied through this Worker counts against YOUR bandwidth.
const ENABLE_SEG_PROXY = false

// Hosts the segment proxy is allowed to fetch from (when enabled).
const SEG_ALLOW_HOSTS = [
	'brewerynearyou.cfd',
	'9199c425.uda7w02y.workers.dev',
	'reliablephonerepairs.website',
]
// ...plus any *.quske451vub.com CDN host (checked by suffix below).

const BINGEAPI = 'https://bingeapi.st'
const BROWSER_UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
	'(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

type BingeApiBindings = {
	BB_TICKET_KV?: KVNamespace
	BB_ADMIN_SECRET?: string
}

export const bingeapi = new Hono<{ Bindings: BingeApiBindings }>()

// ---------------------------------------------------------------------------
// Embed URL + config parsing
// ---------------------------------------------------------------------------
function embedPath(type: string, id: string, season: number, episode: number): string {
	if (type === 'tv') {
		return `/embed/tv/${encodeURIComponent(id)}/${season || 1}/${episode || 1}`
	}
	return `/embed/movie/${encodeURIComponent(id)}`
}

function embedUrl(type: string, id: string, season: number, episode: number): string {
	return BINGEAPI + embedPath(type, id, season, episode)
}

// The player HTML carries the config as an XOR-encoded inline script:
// a self-invoking function holding a key array and a data array; XOR-ing
// the data bytes with the repeating key yields exactly the text:
//   window.__BB_PLAYER__ = { ticket: "...", ... }
// (The arrays are extracted with a regex below; the live ticket is never
// stored anywhere — it is returned to the browser that requested it.)
function xorDecodeConfig(html: string): string | null {
	const m = html.match(/var k=\[([0-9,\s]+)\],d=\[([0-9,\s]+)\]/)
	if (!m) return null
	const k = m[1].split(',').map((s) => parseInt(s.trim(), 10))
	const d = m[2].split(',').map((s) => parseInt(s.trim(), 10))
	if (!k.length || !d.length) return null
	let s = ''
	for (let i = 0; i < d.length; i++) s += String.fromCharCode(d[i] ^ k[i % k.length])
	return s
}

// Pull the fields the player needs out of the decoded config text.
// (Full JSON.parse is impossible: the literal contains a resolve() function.)
function parseConfigFields(text: string) {
	const pick = (re: RegExp): string | null => {
		const m = text.match(re)
		return m ? m[1] : null
	}
	const pickInt = (re: RegExp): number | null => {
		const v = pick(re)
		return v === null ? null : parseInt(v, 10)
	}
	const obf = text.match(/obfHosts:\s*\[([^\]]*)\]/)
	const obfHosts = obf
		? [...obf[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
		: ['brewerynearyou.cfd', '9199c425.uda7w02y.workers.dev']
	return {
		ticket: pick(/ticket:\s*"([^"]+)"/),
		imdb: pick(/imdb:\s*"([^"]+)"/),
		mediaType: pick(/mediaType:\s*"([^"]+)"/),
		mediaId: pickInt(/mediaId:\s*(\d+)/),
		title: pick(/title:\s*"((?:[^"\\]|\\.)*)"/),
		season: pickInt(/season:\s*(\d+)/),
		episode: pickInt(/episode:\s*(\d+)/),
		segmentsTmdb: pick(/segmentsTmdb:\s*"([^"]+)"/),
		sessionTtl: pickInt(/sessionTtl:\s*(\d+)/) || 21600,
		obfHosts,
	}
}

function visitorIp(c: any): string {
	return (
		c.req.header('cf-connecting-ip') ||
		c.req.header('x-forwarded-for') ||
		''
	)
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
bingeapi.get('/bingeapi/challenge', async (c) => {
	const url = new URL(c.req.url)
	const type = url.searchParams.get('type') || 'movie'
	const id = url.searchParams.get('id')
	const season = url.searchParams.get('season') || '1'
	const episode = url.searchParams.get('episode') || '1'
	if (!id) return c.json({ ok: false, error: 'missing id' }, 400)
	const target = embedUrl(type, id, Number(season), Number(episode))
	const res = await fetch(target, {
		headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml' },
	})
	const html = await res.text()
	// The welcome shell declares: var KEY = "...", CDATA = "...", VISIBLE = false;
	const m = html.match(
		/var KEY\s*=\s*"([^"]+)",\s*CDATA\s*=\s*"([^"]+)",\s*VISIBLE\s*=\s*(true|false)/
	)
	if (!m) {
		// The shell may already be a player page (valid session cookie path) or
		// its format changed. Surface it plainly instead of guessing.
		return c.json(
			{
				ok: false,
				error: 'challenge values not found in welcome shell',
				hint: 'The embed page format may have changed, or it returned the player page directly.',
			},
			502
		)
	}
	return c.json({
		ok: true,
		sitekey: m[1],
		cdata: m[2],
		visible: m[3] === 'true',
		embedUrl: target,
	})
})

bingeapi.post('/bingeapi/bootstrap', async (c) => {
	let body: any
	try {
		body = await c.req.json()
	} catch {
		return c.json({ ok: false, error: 'invalid JSON body' }, 400)
	}
	const type = body.type || 'movie'
	const id = body.id
	const season = body.season || 1
	const episode = body.episode || 1
	const token = body.turnstileToken
	if (!id) return c.json({ ok: false, error: 'missing id' }, 400)
	if (!token) return c.json({ ok: false, error: 'missing turnstileToken' }, 400)

	const target = embedUrl(type, id, season, episode)
	const form = new URLSearchParams()
	form.set('cf-turnstile-response', token)
	form.set('eh', '')
	const headers: Record<string, string> = {
		'User-Agent': BROWSER_UA,
		'Content-Type': 'application/x-www-form-urlencoded',
		Accept: 'text/html,application/xhtml+xml',
		Referer: target,
	}
	const ip = visitorIp(c)
	if (ip) headers['X-Forwarded-For'] = ip

	const res = await fetch(target, { method: 'POST', headers, body: form.toString() })
	const html = await res.text()
	const decoded = xorDecodeConfig(html)
	if (!decoded) {
		// Turnstile rejected (or the token expired) -> the server re-serves the
		// welcome shell, which has no config script.
		return c.json(
			{
				ok: false,
				error:
					'no player config in response — Turnstile token was probably rejected or expired',
				hint: 'Re-render Turnstile and retry with a fresh token.',
			},
			502
		)
	}
	const fields = parseConfigFields(decoded)
	if (!fields.ticket) {
		return c.json({ ok: false, error: 'ticket not found in decoded config' }, 502)
	}
	return c.json({ ok: true, ...fields })
})

async function handleApiProxy(c: any) {
	// Accept both /bingeapi/api/player/* and bare /api/player/*.
	const pathname: string = new URL(c.req.url).pathname
	const path = pathname.replace(/^\/bingeapi/, '')
	if (!path.startsWith('/api/player/')) {
		return c.json({ ok: false, error: 'not an api/player path' }, 404)
	}
	const url = new URL(c.req.url)
	const target = BINGEAPI + path + url.search
	const headers = new Headers()
	for (const name of ['x-bb-player', 'x-bb-ticket', 'content-type', 'accept']) {
		const v = c.req.header(name)
		if (v) headers.set(name, v)
	}
	headers.set('User-Agent', BROWSER_UA)
	const ip = visitorIp(c)
	if (ip) headers.set('X-Forwarded-For', ip)

	const init: RequestInit = { method: c.req.method, headers }
	if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
		init.body = await c.req.arrayBuffer()
	}
	const res = await fetch(target, init)
	const outHeaders = new Headers()
	const ct = res.headers.get('content-type')
	if (ct) outHeaders.set('Content-Type', ct)
	const ra = res.headers.get('retry-after')
	if (ra) outHeaders.set('Retry-After', ra)
	// CORS headers come from the worker's global CORS middleware.
	return new Response(res.body, { status: res.status, headers: outHeaders })
}

bingeapi.on(['GET', 'POST'], '/bingeapi/api/player/*', handleApiProxy)
bingeapi.on(['GET', 'POST'], '/api/player/*', handleApiProxy)

bingeapi.get('/bingeapi/seg/', async (c) => {
	if (!ENABLE_SEG_PROXY) {
		return c.json(
			{
				ok: false,
				error: 'segment proxy is disabled (ENABLE_SEG_PROXY = false)',
				hint: 'Segments are meant to be fetched directly by the browser. Enable the proxy only if direct fetches fail with CORS errors.',
			},
			403
		)
	}
	const url = new URL(c.req.url)
	const u = url.searchParams.get('u')
	if (!u) return c.json({ ok: false, error: 'missing u parameter' }, 400)
	let upstream: URL
	try {
		upstream = new URL(u)
	} catch {
		return c.json({ ok: false, error: 'invalid u parameter' }, 400)
	}
	if (upstream.protocol !== 'https:') {
		return c.json({ ok: false, error: 'only https upstream URLs' }, 400)
	}
	const host = upstream.hostname
	const allowed = SEG_ALLOW_HOSTS.includes(host) || host.endsWith('.quske451vub.com')
	if (!allowed) return c.json({ ok: false, error: 'upstream host not allowed' }, 403)

	const headers = new Headers()
	const range = c.req.header('range')
	if (range) headers.set('Range', range)
	headers.set('User-Agent', BROWSER_UA)
	const res = await fetch(upstream.toString(), { headers })
	const outHeaders = new Headers()
	for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
		const v = res.headers.get(name)
		if (v) outHeaders.set(name, v)
	}
	return new Response(res.body, { status: res.status, headers: outHeaders })
})

// ---------------------------------------------------------------------------
// Shared ticket store (KV) — auto-fetch on play
// ---------------------------------------------------------------------------
// Turnstile is domain-locked to bingeapi.st (error 110200), so the player
// can never solve it off-origin. Instead the owner harvests ONE ticket
// from their own BingeAPI tab (bookmarklet) and stores it here; the player
// auto-fetches it on play. The ticket is a session secret (~6h); the HLS
// URLs are still bound per-visitor because the relay forwards each
// visitor's IP (X-Forwarded-For) on resolve.
const TICKET_KV_KEY = 'current'
const TICKET_DEFAULT_TTL_S = 21600 // 6h, matches BingeAPI sessionTtl

function ticketStore(c: any): KVNamespace | null {
	return (c.env && c.env.BB_TICKET_KV) || null
}

bingeapi.get('/bingeapi/ticket', async (c) => {
	const kv = ticketStore(c)
	if (!kv) {
		return c.json(
			{
				ok: false,
				error: 'ticket store not configured',
				hint: 'Bind a KV namespace as BB_TICKET_KV in wrangler.jsonc.',
			},
			503
		)
	}
	let raw: string | null = null
	try {
		raw = await kv.get(TICKET_KV_KEY)
	} catch (e: any) {
		return c.json({ ok: false, error: 'ticket store read failed: ' + (e && e.message) }, 502)
	}
	if (!raw) {
		return c.json(
			{
				ok: false,
				error: 'no ticket stored',
				hint: 'The owner needs to refresh the ticket from their BingeAPI tab (bookmarklet).',
			},
			404
		)
	}
	let rec: any
	try {
		rec = JSON.parse(raw)
	} catch {
		return c.json({ ok: false, error: 'stored ticket is corrupt' }, 502)
	}
	const ttl = rec.sessionTtl || TICKET_DEFAULT_TTL_S
	const expiresAt = (rec.updatedAt || 0) + ttl * 1000
	if (!rec.ticket || Date.now() >= expiresAt) {
		return c.json(
			{
				ok: false,
				error: 'ticket expired',
				hint: 'The owner needs to refresh the ticket from their BingeAPI tab (bookmarklet).',
				expiresAt,
			},
			410
		)
	}
	return c.json({ ok: true, ticket: rec.ticket, updatedAt: rec.updatedAt, expiresAt })
})

bingeapi.post('/bingeapi/ticket', async (c) => {
	const kv = ticketStore(c)
	if (!kv) {
		return c.json(
			{
				ok: false,
				error: 'ticket store not configured',
				hint: 'Bind a KV namespace as BB_TICKET_KV in wrangler.jsonc.',
			},
			503
		)
	}
	const adminSecret = c.env && c.env.BB_ADMIN_SECRET
	if (!adminSecret) {
		return c.json(
			{
				ok: false,
				error: 'admin secret not configured',
				hint: 'Set BB_ADMIN_SECRET as a Worker Secret in the Cloudflare dashboard.',
			},
			503
		)
	}
	let body: any
	try {
		body = await c.req.json()
	} catch {
		return c.json({ ok: false, error: 'invalid JSON body' }, 400)
	}
	if (body.secret !== adminSecret) {
		return c.json({ ok: false, error: 'wrong admin secret' }, 403)
	}
	const ticket = body.ticket
	if (
		typeof ticket !== 'string' ||
		ticket.length < 100 ||
		ticket.length > 200 ||
		!/^[A-Za-z0-9_-]+$/.test(ticket)
	) {
		return c.json(
			{ ok: false, error: 'ticket looks invalid (expected a 167-char session ticket)' },
			400
		)
	}
	const sessionTtl = Number(body.sessionTtl) || TICKET_DEFAULT_TTL_S
	const updatedAt = Date.now()
	const rec = { ticket, updatedAt, sessionTtl }
	try {
		await kv.put(TICKET_KV_KEY, JSON.stringify(rec))
	} catch (e: any) {
		return c.json({ ok: false, error: 'ticket store write failed: ' + (e && e.message) }, 502)
	}
	return c.json({ ok: true, updatedAt, expiresAt: updatedAt + sessionTtl * 1000 })
})

bingeapi.get('/bingeapi/health', (c) => {
	return c.json({ ok: true, service: 'bingeapi-relay' })
})
