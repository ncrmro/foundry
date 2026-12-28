/**
 * First-party application isolate (for example, Astro SSR or documentation shell).
 * Holds ZERO raw S3 credentials and ZERO ambient network egress; reads strictly via `env.ASSETS`.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const assetRequest = new Request(`https://assets.internal${url.pathname}`, {
      method: request.method,
    });
    const upstream = await env.ASSETS.fetch(assetRequest);
    const headers = new Headers(upstream.headers);
    headers.set("x-foundry-worker", "wiki-app");
    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  },
};
