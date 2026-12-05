/// <reference types="@cloudflare/workers-types" />
// Cloudflare Worker for the GMI website (deployed as the "gmi-website" Worker).
// Serves the built site from ./dist and answers a few /api routes:
//   GET  /api/youtube            latest uploads from the GMI YouTube channel (edge-cached ~10 min)
//   POST /api/give               giving form: currency, amount, name, email, note -> emailed to the church
//   POST /api/forms/<type>       other site forms (contact, membership, department, event) -> emailed
//   POST /api/subscribe          newsletter sign-up -> emailed
// Email goes out through Cloudflare Email Routing (send_email binding MAILER), to the verified church address.
import { EmailMessage } from 'cloudflare:email';
import { FEED_URL, parseFeed } from '../src/lib/youtube';

interface Env {
  ASSETS: { fetch: (req: Request) => Promise<Response> };
  MAILER?: { send: (msg: EmailMessage) => Promise<void> };
  EMAIL_FROM: string;
  EMAIL_TO: string;
}

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });

const FORM_TITLES: Record<string, string> = {
  give: 'Giving',
  enquiry: 'Contact enquiry',
  membership: 'Membership interest',
  department: 'Department interest',
  event: 'Event registration',
  testimony: 'Testimony',
  subscribe: 'Newsletter sign-up',
};
const LABELS: Record<string, string> = {
  category: 'Giving category', currency: 'Currency', amount: 'Amount', name: 'Name', email: 'Email',
  phone: 'Phone / WhatsApp', note: 'Note', message: 'Message', subject: 'Subject',
};

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

async function youtube(req: Request, ctx: ExecutionContext) {
  const cache = caches.default;
  const key = new Request(new URL('/api/youtube', req.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    const res = await fetch(FEED_URL, { headers: { 'user-agent': 'GMI website' } });
    if (!res.ok) throw new Error(`YouTube feed returned ${res.status}`);
    const videos = parseFeed(await res.text());
    if (!videos.length) throw new Error('Empty feed');
    const out = json({ updated: new Date().toISOString(), videos }, 200, { 'cache-control': 'public, max-age=300, s-maxage=600' });
    ctx.waitUntil(cache.put(key, out.clone()));
    return out;
  } catch (err) {
    return json({ error: String(err) }, 502, { 'cache-control': 'no-store' });
  }
}

async function form(type: string, req: Request, env: Env) {
  let data: FormData;
  try { data = await req.formData(); } catch { return json({ error: 'Bad form data' }, 400); }
  if (String(data.get('company') ?? '').trim()) return json({ ok: true }); // honeypot: bots fill the hidden field

  const fields: [string, string][] = [];
  for (const [k, v] of data.entries()) {
    if (k === 'company' || typeof v !== 'string') continue;
    let val = v.trim().slice(0, 5000);
    if (k === 'category') val = val.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    if (val) fields.push([k, val]);
  }
  const get = (k: string) => fields.find(([f]) => f === k)?.[1] ?? '';
  const email = clean(get('email'));
  const name = clean(get('name'));
  if (type !== 'subscribe' && !name) return json({ error: 'Name is required' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'A valid email is required' }, 400);
  if (!env.MAILER) return json({ error: 'Email is not set up yet' }, 503);

  const title = FORM_TITLES[type] ?? 'Website form';
  let subject = `${title} from ${name || email}`;
  if (type === 'give') {
    const cur = get('currency'), amt = get('amount'), cat = get('category');
    subject = `Giving (${[cat, cur, amt].filter(Boolean).join(', ')}) from ${name}`;
  }
  const body = [
    `${title} sent from the GMI website on ${new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })} (Lagos time).`,
    '',
    ...fields.map(([k, v]) => `${LABELS[k] ?? k.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase())}: ${v}`),
    '',
    'Reply to this email to answer the sender directly.',
  ].join('\r\n');

  const from = env.EMAIL_FROM;
  const raw = [
    `From: ${header('GMI Website')} <${from}>`,
    `To: <${env.EMAIL_TO}>`,
    `Reply-To: ${name ? `${header(name)} ` : ''}<${email}>`,
    `Subject: ${header(clean(subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(body).replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');

  try {
    await env.MAILER.send(new EmailMessage(from, env.EMAIL_TO, raw));
    return json({ ok: true });
  } catch (err) {
    console.error('send failed', err);
    return json({ error: 'Could not send email' }, 502);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/api/youtube' && req.method === 'GET') return youtube(req, ctx);
    if (req.method === 'POST') {
      if (path === '/api/give') return form('give', req, env);
      if (path === '/api/subscribe') return form('subscribe', req, env);
      const m = path.match(/^\/api\/forms\/([a-z-]+)$/);
      if (m) return form(m[1], req, env);
    }
    if (path.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    return env.ASSETS.fetch(req);
  },
};
