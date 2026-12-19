/**
 * Cloudflare Worker: NEA egress proxy.
 *
 * Vercel cannot reach neabilling.com (the connection times out from every
 * foreign network we tested). Cloudflare has a Kathmandu POP, so a Worker
 * invoked by a visitor's browser runs close to them and fetches NEA from a
 * Nepali IP. Route this Worker at /nea-proxy/* on the production domain.
 *
 * Deploy: npx wrangler@latest deploy
 * Then add the route billnotify.basnetsameer.com.np/nea-proxy/* in the
 * Cloudflare dashboard (Workers & Pages -> this Worker -> Triggers -> Routes).
 */

const NEA_BASE_URL = 'https://www.neabilling.com/viewonline/'
const NEA_RESULT_URL = 'https://www.neabilling.com/viewonline/viewonlineresult/'

const BROWSER_HEADERS: Record<string, string> = {
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}

interface CheckBody {
  neaLocationCode: string
  scNo: string
  consumerId: string
}

function nepalToday(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kathmandu',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('month')}/${get('day')}/${get('year')}`
}

function corsHeaders(request: Request): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': request.headers.get('Origin') ?? '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const cors = corsHeaders(request)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors })
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: cors })
    }

    try {
      const body = (await request.json()) as CheckBody
      if (!body?.neaLocationCode || !body?.scNo || !body?.consumerId) {
        return new Response(
          JSON.stringify({ error: 'Missing NEA account parameters' }),
          { status: 400, headers: { ...cors, 'Content-Type': 'application/json' } },
        )
      }

      // Classic ASP site expects a session cookie before the result POST.
      let cookie = ''
      try {
        const warmup = await fetch(NEA_BASE_URL, {
          method: 'GET',
          headers: BROWSER_HEADERS,
          redirect: 'follow',
        })
        await warmup.arrayBuffer().catch(() => undefined)
        cookie = warmup.headers.get('set-cookie')?.split(';')[0]?.trim() ?? ''
      } catch {
        // Still attempt the POST without a cookie.
      }

      const today = nepalToday()
      const form = new URLSearchParams({
        NEA_location: body.neaLocationCode,
        sc_no: body.scNo,
        consumer_id: body.consumerId,
        Fromdatepicker: today,
        Todatepicker: today,
      })

      const headers: Record<string, string> = {
        ...BROWSER_HEADERS,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://www.neabilling.com',
        Referer: NEA_BASE_URL,
      }
      if (cookie) headers.Cookie = cookie

      const response = await fetch(NEA_RESULT_URL, {
        method: 'POST',
        headers,
        body: form.toString(),
        redirect: 'follow',
      })
      const html = await response.text()

      return new Response(html, {
        status: response.status,
        headers: { ...cors, 'Content-Type': 'text/html; charset=utf-8' },
      })
    } catch (err) {
      return new Response(
        JSON.stringify({ error: err instanceof Error ? err.message : 'Proxy failed' }),
        { status: 502, headers: { ...cors, 'Content-Type': 'application/json' } },
      )
    }
  },
}
