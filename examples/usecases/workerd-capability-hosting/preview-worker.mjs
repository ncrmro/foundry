/**
 * Ephemeral PR preview isolate.
 * Holds ZERO raw credentials and ZERO ambient network egress; scopes reads to `/pr/<num>/...`
 * and marks responses non-indexable and non-cacheable.
 */

const PR_NUMBER_RE = /^[1-9][0-9]{0,6}$/;

export default {
  async fetch(request, env) {
    const prNumber = request.headers.get("x-foundry-preview-pr") || "";
    if (!PR_NUMBER_RE.test(prNumber)) {
      return new Response("Missing or invalid preview PR header\n", { status: 400 });
    }

    const url = new URL(request.url);
    const scopedPath = `/pr/${prNumber}${url.pathname}`;
    const assetRequest = new Request(`https://preview.internal${scopedPath}`, {
      method: request.method,
    });
    const upstream = await env.PREVIEW_ASSETS.fetch(assetRequest);
    const headers = new Headers(upstream.headers);
    headers.set("x-foundry-worker", "preview-app");
    headers.set("x-foundry-preview-pr", prNumber);
    headers.set("x-robots-tag", "noindex, nofollow");
    headers.set("cache-control", "no-store");
    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  },
};
