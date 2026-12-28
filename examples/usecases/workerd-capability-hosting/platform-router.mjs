/**
 * Trusted platform router worker (zero raw S3 credentials, zero ambient egress).
 * Dispatches incoming hosts to capability-scoped downstream isolates via Service Bindings.
 */

const PR_SUBDOMAIN_RE = /^pr-([1-9][0-9]{0,6})$/;

export function parsePreviewPr(hostname, previewDomain) {
  const host = (hostname || "").toLowerCase();
  const suffix = `.${(previewDomain || "").toLowerCase()}`;
  if (!previewDomain || !host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (label.includes(".")) return null;
  const match = PR_SUBDOMAIN_RE.exec(label);
  return match ? match[1] : null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    if (url.pathname === "/_workerd/healthz") {
      const ready = Boolean(env.WIKI_APP && env.PREVIEW_APP);
      return new Response(
        JSON.stringify({
          ok: ready,
          mode: "capability-router",
          prodHost: env.PROD_HOST || null,
          previewDomain: env.PREVIEW_DOMAIN || null,
        }),
        {
          status: ready ? 200 : 503,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    }

    if (env.PROD_HOST && host === env.PROD_HOST.toLowerCase()) {
      return env.WIKI_APP.fetch(request);
    }

    const prNumber = parsePreviewPr(host, env.PREVIEW_DOMAIN);
    if (prNumber) {
      const headers = new Headers(request.headers);
      headers.set("x-foundry-preview-pr", prNumber);
      const forwarded = new Request(request.url, {
        method: request.method,
        headers,
      });
      return env.PREVIEW_APP.fetch(forwarded);
    }

    return new Response("Unknown host\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
