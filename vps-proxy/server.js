import express from 'express';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT || 3002);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20000);
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024; // 5 MB

const DEFAULT_ALLOWED_ORIGINS = [
  'https://netipflix.startapp.net.br',
  'http://localhost:8080',
  'http://localhost:5173',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:5173',
];

const EXTRA_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ORIGINS]);

const USER_AGENTS = [
  'VLC/3.0.20 LibVLC/3.0.20',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
];

let activeStreams = 0;

// --- CORS restrito ---
function applyCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');

  if (!origin) {
    // Requisições diretas (<img>, <video> sem CORS, curl /health)
    return true;
  }

  const normalized = origin.replace(/\/+$/, '');
  if (!ALLOWED_ORIGINS.has(normalized)) {
    return false;
  }

  res.setHeader('Access-Control-Allow-Origin', normalized);
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Content-Type, Accept-Ranges, X-Stream-Type'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  return true;
}

// --- Proteção anti-SSRF (bloqueia redes internas/privadas/metadata) ---
function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr(ipInt, baseStr, prefix) {
  const base = ipv4ToInt(baseStr);
  if (base === null || ipInt === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const family = net.isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    return (
      inCidr(n, '0.0.0.0', 8) ||
      inCidr(n, '10.0.0.0', 8) ||
      inCidr(n, '100.64.0.0', 10) ||
      inCidr(n, '127.0.0.0', 8) ||
      inCidr(n, '169.254.0.0', 16) ||
      inCidr(n, '172.16.0.0', 12) ||
      inCidr(n, '192.0.0.0', 24) ||
      inCidr(n, '192.0.2.0', 24) ||
      inCidr(n, '192.168.0.0', 16) ||
      inCidr(n, '198.18.0.0', 15) ||
      inCidr(n, '224.0.0.0', 4) ||
      inCidr(n, '240.0.0.0', 4)
    );
  }

  if (family === 6) {
    const lower = ip.toLowerCase();
    // IPv4 mapeado em IPv6 (::ffff:127.0.0.1)
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIp(mapped);
    }
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }

  return true;
}

function isBlockedHostname(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    !h ||
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  );
}

async function resolveAndValidate(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL inválida');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protocolo não permitido');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(hostname)) {
    throw new Error('Host bloqueado');
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateIp(hostname)) {
      throw new Error('Endereço IP privado bloqueado');
    }
    return { parsed, address: hostname, family: net.isIP(hostname) };
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Não foi possível resolver o host');
  }

  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('Destino aponta para rede privada bloqueada');
    }
  }

  return { parsed, address: records[0].address, family: records[0].family };
}

function encodeBase64Url(value) {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64Url(value) {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    return Buffer.from(padded, 'base64').toString('utf8').trim();
  } catch {
    return '';
  }
}

function unwrapNestedUrl(rawUrl, ownHosts) {
  let current = rawUrl;
  for (let i = 0; i < 3; i++) {
    try {
      const parsed = new URL(current);
      const isProxyPath =
        ownHosts.has(parsed.host.toLowerCase()) || parsed.pathname.includes('stream-proxy');
      if (!isProxyPath) break;

      const nestedB = parsed.searchParams.get('b');
      const nestedUrl = parsed.searchParams.get('url');
      if (nestedB) {
        const decoded = decodeBase64Url(nestedB);
        if (!decoded) break;
        current = decoded;
      } else if (nestedUrl) {
        current = nestedUrl;
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return current;
}

function getProxyBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = req.protocol || 'http';
  const host = req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

// --- Reescrita completa de playlists HLS (.m3u8) usando Base64url (?b=) ---
function rewriteM3u8(content, baseUrl, proxyBaseUrl) {
  const wrap = (rawRef) => {
    const trimmed = rawRef.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
      return trimmed;
    }
    let resolved;
    try {
      resolved = new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
    if (resolved.startsWith(proxyBaseUrl)) return resolved;
    return `${proxyBaseUrl}/?b=${encodeBase64Url(resolved)}`;
  };

  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Reescreve atributos URI="..." (ex.: #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA)
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_match, uri) => `URI="${wrap(uri)}"`);
      }

      return wrap(trimmed);
    })
    .join('\n');
}

// --- Requisição upstream segura (com validação de IP em cada redirect) ---
function requestOnce({ parsed, address, family, method, headers }) {
  const isHttps = parsed.protocol === 'https:';
  const client = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: REQUEST_TIMEOUT_MS,
        // Fixa o IP já validado para impedir ataque de DNS rebinding (compatível com Node 18/20/22)
        lookup: (_hostname, options, callback) => {
          if (typeof options === 'function') {
            options(null, address, family);
            return;
          }
          if (options && options.all) {
            callback(null, [{ address, family }]);
            return;
          }
          callback(null, address, family);
        },
        servername: isHttps && net.isIP(parsed.hostname) === 0 ? parsed.hostname : undefined,
      },
      (res) => resolve({ req, res })
    );

    req.on('timeout', () => {
      req.destroy(new Error('Tempo limite esgotado ao conectar no servidor de vídeo'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchUpstreamWithRedirects(initialUrl, method, baseHeaders, clientClosedRef) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (clientClosedRef.closed) {
      throw new Error('CLIENT_CLOSED');
    }

    const { parsed, address, family } = await resolveAndValidate(currentUrl);
    const { req, res } = await requestOnce({
      parsed,
      address,
      family,
      method,
      headers: baseHeaders,
    });

    const status = res.statusCode || 0;
    const location = res.headers.location;

    if ([301, 302, 303, 307, 308].includes(status) && location) {
      res.resume();
      req.destroy();
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    return { req, res, finalUrl: currentUrl };
  }

  throw new Error('Muitos redirecionamentos');
}

function readStreamLimited(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error('Playlist excedeu o tamanho máximo permitido'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function copySafeHeaders(upstreamHeaders, res, { isPlaylist }) {
  // Allowlist estrita: evita repassar headers problemáticos de Cloudflare/HTTP3
  // (ex.: alt-svc, report-to, nel, cf-ray, vary duplicado) que causam ERR_HTTP2_PROTOCOL_ERROR no Chrome
  const allowed = isPlaylist
    ? new Set([])
    : new Set([
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'last-modified',
        'etag',
      ]);

  for (const [key, value] of Object.entries(upstreamHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'content-length' && upstreamHeaders['content-encoding']) {
      continue;
    }
    if (allowed.has(lower) && value !== undefined) {
      res.setHeader(key, value);
    }
  }

  // Garante que o Nginx/OpenResty não faça buffering de live stream nem de VOD
  res.setHeader('X-Accel-Buffering', 'no');
  if (isPlaylist) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('X-Stream-Type', 'hls');
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
}

// --- Rotas ---
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'netipflix-stream-proxy',
    uptime: Math.round(process.uptime()),
    activeStreams,
  });
});

app.options('/', (req, res) => {
  const allowed = applyCors(req, res);
  if (!allowed) {
    return res.status(403).end();
  }
  return res.status(204).end();
});

async function handleProxy(req, res) {
  const corsAllowed = applyCors(req, res);
  if (!corsAllowed) {
    return res.status(403).json({ error: 'Origem não autorizada' });
  }

  const bParam = typeof req.query.b === 'string' ? req.query.b.trim() : '';
  const urlParam = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  const rawMode = req.query.raw === '1' || req.query.raw === 'true';
  const rawParam = bParam ? decodeBase64Url(bParam) : urlParam;

  if (!rawParam) {
    return res.status(400).json({ error: 'Parâmetro "b" ou "url" ausente/inválido' });
  }

  const proxyBaseUrl = getProxyBaseUrl(req);
  const ownHosts = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
  if (req.get('host')) ownHosts.add(req.get('host').toLowerCase());
  if (PUBLIC_BASE_URL) {
    try {
      ownHosts.add(new URL(PUBLIC_BASE_URL).host.toLowerCase());
    } catch {
      // ignora
    }
  }

  const targetUrl = unwrapNestedUrl(rawParam, ownHosts);
  const looksLikeTs = /\.ts(\?|$)/i.test(targetUrl);
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';

  const clientClosedRef = { closed: false };
  let activeUpstreamReq = null;
  let activeUpstreamRes = null;

  const cleanupUpstream = () => {
    clientClosedRef.closed = true;
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) {
      activeUpstreamRes.destroy();
    }
    if (activeUpstreamReq && !activeUpstreamReq.destroyed) {
      activeUpstreamReq.destroy();
    }
  };

  res.on('close', () => {
    if (!res.writableEnded) {
      cleanupUpstream();
    }
  });

  activeStreams++;
  try {
    let result = null;

    // Tenta com User-Agent VLC; se receber 403, tenta uma segunda vez com Chrome
    for (let i = 0; i < USER_AGENTS.length; i++) {
      const headers = {
        'User-Agent': USER_AGENTS[i],
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
        'Connection': 'keep-alive',
      };

      // Nunca envia Range para streams .ts ao vivo
      if (req.headers.range && !looksLikeTs) {
        headers.Range = req.headers.range;
      }

      const attempt = await fetchUpstreamWithRedirects(targetUrl, method, headers, clientClosedRef);
      if (attempt.res.statusCode === 403 && i < USER_AGENTS.length - 1) {
        attempt.res.resume();
        attempt.req.destroy();
        continue;
      }

      result = attempt;
      break;
    }

    if (!result || clientClosedRef.closed) {
      return;
    }

    activeUpstreamReq = result.req;
    activeUpstreamRes = result.res;

    const status = result.res.statusCode || 502;
    const contentType = String(result.res.headers['content-type'] || '').toLowerCase();
    const isM3u8 =
      /mpegurl/i.test(contentType) ||
      /\.m3u8(\?|$)/i.test(targetUrl) ||
      /\.m3u8(\?|$)/i.test(result.finalUrl);

    if (method === 'HEAD') {
      copySafeHeaders(result.res.headers, res, { isPlaylist: isM3u8 });
      result.res.resume();
      return res.status(status).end();
    }

    // Playlist HLS (.m3u8): reescreve todas as URLs internas para passar por HTTPS neste proxy
    // Em modo raw=1 (ex.: importação de listas M3U no /admin), repassa o arquivo puro sem reescrever nem limitar tamanho
    if (!rawMode && isM3u8 && status >= 200 && status < 300) {
      const buffer = await readStreamLimited(result.res, MAX_PLAYLIST_BYTES);
      const text = buffer.toString('utf8');
      if (text.trimStart().startsWith('#EXTM3U') || text.includes('#EXT-X-')) {
        const rewritten = rewriteM3u8(text, result.finalUrl, proxyBaseUrl);
        copySafeHeaders(result.res.headers, res, { isPlaylist: true });
        return res.status(status).send(rewritten);
      }
      copySafeHeaders(result.res.headers, res, { isPlaylist: false });
      return res.status(status).send(buffer);
    }

    // Streams binários (.ts, .mp4, .mkv, imagens etc.): repasse direto sem buffering
    copySafeHeaders(result.res.headers, res, { isPlaylist: false });
    res.status(status);
    result.res.pipe(res);

    result.res.on('error', () => {
      if (!res.writableEnded) res.end();
    });
  } catch (err) {
    if (err?.message === 'CLIENT_CLOSED' || clientClosedRef.closed) {
      return;
    }

    const msg = err?.message || 'Falha ao conectar no servidor de vídeo';
    const isBlocked =
      /inválida|não permitido|bloqueado|privada/i.test(msg);

    console.error(`[proxy] ${isBlocked ? 'BLOQUEADO' : 'ERRO'}: ${msg}`);

    if (!res.headersSent) {
      res.status(isBlocked ? 403 : 502).json({ error: msg });
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    activeStreams = Math.max(0, activeStreams - 1);
  }
}

app.get('/', handleProxy);
app.head('/', handleProxy);

app.listen(PORT, HOST, () => {
  console.log(`Netipflix Stream Proxy rodando em http://${HOST}:${PORT}`);
  if (PUBLIC_BASE_URL) {
    console.log(`URL pública para reescrita HLS: ${PUBLIC_BASE_URL}`);
  }
  console.log(`Origens CORS permitidas: ${Array.from(ALLOWED_ORIGINS).join(', ')}`);
});
