import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

/**
 * GET of a URL a member pasted, guarded against server-side request forgery:
 * http(s) on the default ports only, and every address the host resolves to (checked inside
 * the socket's own DNS lookup, so a rebinding answer cannot slip in afterwards) must be public.
 * Redirects are followed by hand, each hop checked again. The body is size-capped.
 */

export class FetchBlocked extends Error {}

export type SafeResponse = { url: URL; status: number; contentType: string; body: Buffer };

const USER_AGENT = 'Mozilla/5.0 (compatible; bouffe-center/1.0; +https://github.com/fre3x/bouffecenter)';

function ipv4Private(ip: string) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return ipv4Private(ip);
  const v6 = ip.toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]);
  return (
    v6 === '::' ||
    v6 === '::1' ||
    v6.startsWith('fc') ||
    v6.startsWith('fd') ||
    /^fe[89ab]/.test(v6) ||
    v6.startsWith('ff') ||
    v6.startsWith('64:ff9b') ||
    v6.startsWith('2001:db8')
  );
}

const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    const list = addresses as unknown as dns.LookupAddress[];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error('Adresse non autorisée'), { code: 'EBLOCKED' }), '', 0);
    }
    if ((options as dns.LookupAllOptions).all) (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    else callback(null, list[0].address, list[0].family);
  });
};

export function checkUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new FetchBlocked('Lien invalide');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchBlocked('Seuls les liens http(s) sont acceptés');
  if (url.port && url.port !== '80' && url.port !== '443') throw new FetchBlocked('Port non autorisé');
  if (url.username || url.password) throw new FetchBlocked('Lien non autorisé');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new FetchBlocked('Adresse non autorisée');
  }
  if (net.isIP(host) && isPrivateAddress(host)) throw new FetchBlocked('Adresse non autorisée');
  return url;
}

type Options = {
  maxBytes: number;
  timeout?: number;
  accept?: string;
  /** Stops before requesting a hop for which this returns true (e.g. a Google Maps URL that already says it all). */
  stopAt?: (url: URL) => boolean;
  maxRedirects?: number;
};

function once(url: URL, opts: Options, signal: AbortSignal): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup,
        signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: opts.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.6',
          'Accept-Encoding': 'gzip, deflate, br',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
        }
        const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
        const stream =
          encoding === 'gzip'
            ? res.pipe(zlib.createGunzip())
            : encoding === 'deflate'
              ? res.pipe(zlib.createInflate())
              : encoding === 'br'
                ? res.pipe(zlib.createBrotliDecompress())
                : res;
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          // Pages: keep what fits (the head says the most). Images: too big is an error.
          if (size > opts.maxBytes) {
            req.destroy();
            if (opts.accept?.startsWith('image/')) reject(new FetchBlocked('Image trop lourde'));
            else resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        stream.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export async function safeGet(input: string | URL, opts: Options): Promise<SafeResponse> {
  let url = checkUrl(input);
  const signal = AbortSignal.timeout(opts.timeout ?? 10_000);
  for (let hop = 0; hop <= (opts.maxRedirects ?? 6); hop++) {
    if (opts.stopAt?.(url)) return { url, status: 0, contentType: '', body: Buffer.alloc(0) };
    let res;
    try {
      res = await once(url, opts, signal);
    } catch (e) {
      if (e instanceof FetchBlocked) throw e;
      if ((e as { code?: string }).code === 'EBLOCKED') throw new FetchBlocked('Adresse non autorisée');
      if ((e as Error).name === 'AbortError' || (e as Error).name === 'TimeoutError') throw new FetchBlocked('Le site met trop de temps à répondre');
      throw new FetchBlocked('Le site ne répond pas');
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      url = checkUrl(new URL(res.headers.location, url));
      continue;
    }
    return { url, status: res.status, contentType: String(res.headers['content-type'] ?? ''), body: res.body };
  }
  throw new FetchBlocked('Trop de redirections');
}

/** Decodes a page body with the charset its headers (or <meta charset>) declare. */
export function decodeText(res: SafeResponse): string {
  const head = res.body.subarray(0, 2048).toString('latin1');
  const charset =
    res.contentType.match(/charset=["']?([\w-]+)/i)?.[1] ?? head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset.toLowerCase()).decode(res.body);
  } catch {
    return new TextDecoder('utf-8').decode(res.body);
  }
}
