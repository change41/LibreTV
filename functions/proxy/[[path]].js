// functions/proxy/[[path]].js
// Cloudflare Pages Functions proxy entry — shares 100% logic with Cloudflare Workers via lib/proxy.mjs
import { handleProxyOptions, handleProxyRequest } from '../../lib/proxy.mjs';

export async function onRequest(context) {
  return handleProxyRequest(context.request, context.env, context.waitUntil);
}

export async function onOptions() {
  return handleProxyOptions();
}
