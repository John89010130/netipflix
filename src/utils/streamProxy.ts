/**
 * Helper central de proxy HTTPS para streams e imagens externas.
 * Usa Base64url (?b=) para evitar bloqueios por filtro de URL de antivírus/firewalls
 * (ex.: ESET Security inspecionando IP:porta do provedor na query string).
 */

export const PROD_PROXY_BASE = (
  import.meta.env.VITE_STREAM_PROXY_URL || 'https://stream.startapp.net.br'
)
  .trim()
  .replace(/\/+$/, '');

export const LOCAL_PROXY_PORT = (import.meta.env.VITE_PROXY_PORT || '3000').trim();

export function encodeStreamUrlBase64Url(rawUrl: string): string {
  const bytes = new TextEncoder().encode(rawUrl);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeStreamUrlBase64Url(encoded: string): string | null {
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const binary = atob(normalized + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes).trim() || null;
  } catch {
    return null;
  }
}

export function unwrapProxiedUrl(inputUrl: string): string {
  let current = inputUrl.trim();
  for (let i = 0; i < 3; i++) {
    try {
      const parsed = new URL(current);
      const isOwnProxy =
        PROD_PROXY_BASE &&
        current.startsWith(PROD_PROXY_BASE);
      const isKnownProxy =
        isOwnProxy ||
        parsed.pathname.includes('stream-proxy') ||
        parsed.hostname.startsWith('stream-proxy.');

      if (!isKnownProxy) break;

      const bParam = parsed.searchParams.get('b');
      const urlParam = parsed.searchParams.get('url');
      if (bParam) {
        const decoded = decodeStreamUrlBase64Url(bParam);
        if (!decoded) break;
        current = decoded;
      } else if (urlParam) {
        current = decodeURIComponent(urlParam);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return current.replace(/^(https?:\/\/)+(https?:\/\/)/i, '$1');
}

export function buildStreamProxyUrl(targetUrl: string): string {
  if (!targetUrl || !PROD_PROXY_BASE) return targetUrl;
  return `${PROD_PROXY_BASE}/?b=${encodeStreamUrlBase64Url(targetUrl)}`;
}

/**
 * URL do proxy em modo bruto (raw=1), ideal para baixar listas M3U no /admin
 * sem reescrever os links internos e sem limite de 5 MB.
 */
export function buildRawProxyUrl(targetUrl: string): string {
  if (!targetUrl || !PROD_PROXY_BASE) return targetUrl;
  return `${PROD_PROXY_BASE}/?b=${encodeStreamUrlBase64Url(targetUrl)}&raw=1`;
}

export function buildProxiedImageUrl(rawUrl?: string): string {
  if (!rawUrl) return '';
  const clean = unwrapProxiedUrl(rawUrl);
  // Ignora URLs malformadas/relativas quebradas (ex.: "encurtador.com.br/...")
  if (!/^https?:\/\//i.test(clean) && !clean.startsWith('data:')) {
    return '';
  }
  // Deixa HTTPS direto para poupar banda da VPS; apenas HTTP precisa passar pelo proxy HTTPS
  if (/^http:\/\//i.test(clean) && PROD_PROXY_BASE) {
    return buildStreamProxyUrl(clean);
  }
  return clean;
}
