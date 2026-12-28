/**
 * Prefix-jailed S3 SigV4 capability worker.
 *
 * Only this worker holds S3 credentials and private network egress (`internal-s3`).
 * App and preview workers call it via an in-process Service Binding and can never
 * read credentials or escape the configured `env.PREFIX`.
 */

const enc = new TextEncoder();
const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}

async function hmacSha256(key, data) {
  const rawKey = typeof key === "string" ? enc.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data)));
}

export function sanitizeRelativePath(pathname) {
  const raw = pathname === "/" ? "/index.html" : pathname;
  if (!raw || raw.includes("\\") || /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|%00|%25/i.test(raw)) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0") || /(?:^|\/)\.\.(?:\/|$)/.test(decoded)) {
    return null;
  }
  const normalized = raw.startsWith("/") ? raw : `/${raw}`;
  return normalized.endsWith("/") ? `${normalized}index.html` : normalized;
}

export function sanitizePrefix(prefix) {
  const trimmed = (prefix || "").replace(/^\/+|\/+$/g, "");
  if (!trimmed || !/^[a-z0-9/_-]+$/i.test(trimmed) || trimmed.includes("..")) {
    return null;
  }
  return trimmed;
}

export async function signS3Request({ url, method, region, accessKeyId, secretAccessKey, now = new Date() }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeaders =
    `host:${target.host}\n` +
    `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    method,
    target.pathname,
    target.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    EMPTY_PAYLOAD_SHA256,
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const kDate = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export default {
  async fetch(request, env, ctx, fetchImpl = fetch) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed\n", { status: 405 });
    }

    const prefix = sanitizePrefix(env.PREFIX);
    if (!prefix || !env.S3_STATIC_BASE_URL || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      return new Response("Authenticated RustFS credentials not configured\n", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const url = new URL(request.url);
    const safePath = sanitizeRelativePath(url.pathname);
    if (!safePath) {
      return new Response("Bad Request\n", { status: 400 });
    }

    const base = env.S3_STATIC_BASE_URL.replace(/\/+$/, "");
    const objectUrl = `${base}/${prefix}${safePath}`;
    const method = request.method === "HEAD" ? "HEAD" : "GET";
    const headers = await signS3Request({
      url: objectUrl,
      method,
      region: env.S3_REGION || "us-east-1",
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    });

    return fetchImpl(objectUrl, { method, headers });
  },
};
