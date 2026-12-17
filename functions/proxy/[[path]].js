// functions/proxy/[[path]].js
// Cloudflare Pages Functions proxy entry — shares 100% logic with Cloudflare Workers via lib/proxy.mjs
import { handleProxyOptions, handleProxyRequest } from '../../lib/proxy.mjs';

export async function onRequest(context) {
  const waitUntilFn =
    context && typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  return handleProxyRequest(context.request, context.env, waitUntilFn);
}

export async function onOptions() {
  return handleProxyOptions();
}
