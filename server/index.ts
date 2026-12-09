import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { join, resolve } from 'node:path';

const purify = createDOMPurify(new JSDOM('').window as unknown as Window & typeof globalThis);
const DIST = resolve(import.meta.dir, '..', 'dist');
const PORT = Number(process.env.PORT ?? 8100);
const MAX_BYTES = 3_000_000;
const MAX_REDIRECTS = 4;

// Never let the reader proxy reach private/internal addresses (docker net, tailscale, metadata).
// ponytail: checks DNS before fetch; a DNS-rebinding race remains, pin the IP if this ever goes public-facing beyond the app.
const blocked = new BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(a, p, 'ipv6');

async function assertPublic(u: URL) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
  if (u.port && u.port !== '80' && u.port !== '443') throw new Error('bad port');
  const addrs = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
  for (const { address, family } of addrs) {
    if (/^::ffff:/i.test(address)) throw new Error('blocked address'); // v4-mapped
    if (blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')) throw new Error('blocked address');
  }
}

async function fetchHtml(start: URL): Promise<string> {
  let u = start;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    await assertPublic(u);
    const res = await fetch(u, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; read-hn)', Accept: 'text/html,application/xhtml+xml' },
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      u = new URL(loc, u);
      continue;
    }
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    if (!/html/i.test(res.headers.get('content-type') ?? '')) throw new Error('not html');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += c.length;
      if (size > MAX_BYTES) throw new Error('too large');
      chunks.push(c);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }
  throw new Error('too many redirects');
}

const json = (status: number, error: string) =>
  Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

async function reader(req: Request, url: URL) {
  // Browsers send this on same-origin fetch(); blocks casual bots/curl using us as a free proxy.
  if (req.headers.get('sec-fetch-site') !== 'same-origin') return json(403, 'forbidden');
  let target: URL;
  try {
    target = new URL(url.searchParams.get('url') ?? '');
  } catch {
    return json(400, 'invalid url');
  }
  try {
    const html = await fetchHtml(target);
    const article = new Readability(new JSDOM(html, { url: target.href }).window.document).parse();
    if (!article?.content) return json(422, 'unreadable');
    return new Response(purify.sanitize(article.content), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
    });
  } catch (e) {
    return json(400, (e as Error).message);
  }
}

async function serveStatic(pathname: string) {
  const path = resolve(join(DIST, decodeURIComponent(pathname)));
  if (path.startsWith(DIST)) {
    const file = Bun.file(path);
    if (pathname !== '/' && (await file.exists()) && file.size > 0) {
      const hashed = pathname.startsWith('/assets/');
      return new Response(file, {
        headers: { 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' },
      });
    }
  }
  // SPA fallback
  return new Response(Bun.file(join(DIST, 'index.html')), { headers: { 'Cache-Control': 'no-cache' } });
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api/handler') return reader(req, url);
    if (url.pathname.startsWith('/api/')) return json(404, 'not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, 'method not allowed');
    return serveStatic(url.pathname);
  },
});
console.log(`read-hn listening on :${PORT}`);
