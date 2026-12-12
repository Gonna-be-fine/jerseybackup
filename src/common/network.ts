import { Logger } from '@nestjs/common';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

const logger = new Logger('Network');

/** Proxy URL for outbound AI requests (Gemini etc.), read at call time. */
export function getOutboundProxyUrl(): string | undefined {
  return (
    process.env.GEMINI_PROXY_URL?.trim() ||
    process.env.gemini_proxy_url?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    undefined
  );
}

let cachedDispatcher: { key: string; dispatcher: Dispatcher } | undefined;

/**
 * Explicit dispatcher for undici's own fetch. Do not rely on
 * setGlobalDispatcher for Node's built-in fetch: the npm undici package and
 * the undici bundled inside Node are different copies, and on some Node
 * versions the built-in fetch ignores the npm package's global dispatcher and
 * connects directly (which times out in mainland China).
 */
export function getOutboundDispatcher(): Dispatcher {
  const proxyUrl = getOutboundProxyUrl();
  const key = proxyUrl || 'direct';
  if (cachedDispatcher?.key === key) return cachedDispatcher.dispatcher;
  const connectTimeout = Number(process.env.GEMINI_CONNECT_TIMEOUT_MS) || 30_000;
  const requestTimeout = Number(process.env.GEMINI_REQUEST_TIMEOUT_MS) || 180_000;
  const options = { connectTimeout, headersTimeout: requestTimeout, bodyTimeout: requestTimeout };
  const dispatcher = proxyUrl ? new ProxyAgent({ uri: proxyUrl, ...options }) : new Agent(options);
  cachedDispatcher = { key, dispatcher };
  logger.log(proxyUrl ? `Outbound AI requests use proxy ${maskProxyUrl(proxyUrl)}` : 'Outbound AI requests connect directly (no proxy configured)');
  return dispatcher;
}

export function describeOutboundProxy(): string {
  const proxyUrl = getOutboundProxyUrl();
  return proxyUrl ? `proxy ${maskProxyUrl(proxyUrl)}` : 'no proxy (direct connection)';
}

export function configureGlobalFetchProxy() {
  const proxyUrl =
    process.env.GEMINI_PROXY_URL ||
    process.env.gemini_proxy_url ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;

  if (!proxyUrl) {
    logger.warn('Global fetch proxy is not configured. Set GEMINI_PROXY_URL, HTTPS_PROXY, or HTTP_PROXY if Gemini is unreachable directly.');
    return;
  }

  setGlobalDispatcher(new ProxyAgent(proxyUrl));
  logger.log(`Global fetch proxy enabled: ${maskProxyUrl(proxyUrl)}`);
}

function maskProxyUrl(proxyUrl: string) {
  try {
    const url = new URL(proxyUrl);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return proxyUrl;
  }
}
