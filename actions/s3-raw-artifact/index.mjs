// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIME = {
  ".json": "application/json; charset=utf-8",
  ".har": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/** @param {string | Buffer} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** @param {string | Buffer} key @param {string} data */
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
/** @param {string} v */
const enc = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Emit a Forgejo/GitHub runner mask directive to stdout (never stderr).
 * @param {string} value
 * @param {NodeJS.WritableStream} [out]
 */
export function emitMask(value, out = process.stdout) {
  if (value) out.write(`::add-mask::${value}\n`);
}

/**
 * Enforce prefix jailing: block traversal, absolute paths, public `pages/` writes, and out-of-prefix keys.
 * @param {string} key
 * @param {string} [allowedPrefix]
 * @returns {string}
 */
export function validateScopedKey(key, allowedPrefix = "") {
  const clean = String(key ?? "").replace(/^\/+/, "");
  if (!clean) throw new Error("Object key is required.");
  const segments = clean.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid object key "${key}": empty or traversal segment.`);
  }
  if (segments[0] === "pages") {
    throw new Error(`Refusing artifact key under public "pages/" prefix: "${clean}".`);
  }
  if (allowedPrefix) {
    const cleanPrefix = String(allowedPrefix).replace(/^\/+/, "");
    const prefixSegs = cleanPrefix.replace(/\/+$/, "").split("/");
    if (!cleanPrefix || prefixSegs.some((s) => s === "" || s === "." || s === "..") || prefixSegs[0] === "pages") {
      throw new Error(`Invalid allowed_prefix "${allowedPrefix}".`);
    }
    const exactMatch = clean === cleanPrefix;
    const prefixWithSlash = cleanPrefix.endsWith("/") ? cleanPrefix : `${cleanPrefix}/`;
    if (!exactMatch && !clean.startsWith(prefixWithSlash)) {
      throw new Error(`Key "${clean}" escapes allowed_prefix "${cleanPrefix}".`);
    }
  }
  return clean;
}

/**
 * Mint a SigV4 query-string presigned S3 URL for one exact object key.
 * @param {{ endpoint: string, accessKey: string, secretKey: string, bucket: string, key: string, allowedPrefix?: string, method?: string, expiresSeconds?: number, region?: string, now?: Date }} opts
 */
export function presignS3Url(opts) {
  const method = String(opts.method ?? "PUT").toUpperCase();
  if (method !== "GET" && method !== "PUT" && method !== "HEAD") {
    throw new Error(`Unsupported presign method "${method}".`);
  }
  const bucket = String(opts.bucket ?? "").replace(/^\/+|\/+$/g, "");
  if (!bucket) throw new Error("Bucket is required.");
  if (!opts.endpoint || !opts.accessKey || !opts.secretKey) {
    throw new Error("endpoint, accessKey, and secretKey are required to presign.");
  }
  const key = validateScopedKey(opts.key, opts.allowedPrefix);
  const expires = Math.max(1, Math.min(604800, Math.floor(Number(opts.expiresSeconds) || 3600)));
  const region = opts.region || "us-east-1";
  const now = opts.now ?? new Date();

  const pathname = `/${enc(bucket)}/${key.split("/").map(enc).join("/")}`;
  const url = new URL(pathname, opts.endpoint);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalQuery = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${opts.accessKey}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
  ]
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .sort()
    .join("&");

  const canonicalReq = [method, url.pathname, canonicalQuery, `host:${url.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalReq)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${opts.secretKey}`, dateStamp), region), "s3"), "aws4_request");
  const sig = crypto.createHmac("sha256", kSigning).update(sts).digest("hex");
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

/**
 * Bounded fetch with per-attempt timeout and exponential backoff + jitter on 429/5xx.
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ fetchImpl?: typeof fetch, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 */
export async function fetchWithRetry(url, init, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || (res.status < 500 && res.status !== 429) || attempt === maxRetries) return res;
      const delay = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
      await sleep(delay);
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
      const delay = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
      await sleep(delay);
    }
  }
  throw lastErr ?? new Error("fetchWithRetry exhausted attempts.");
}

/**
 * Upload a raw uncompressed file or buffer to a presigned S3 URL. Fails closed on non-OK HTTP status.
 * @param {{ url: string, body: Buffer | string, contentType?: string, fetchImpl?: typeof fetch, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function putRawArtifact(opts) {
  const payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf-8");
  const res = await fetchWithRetry(
    opts.url,
    {
      method: "PUT",
      headers: { "content-type": opts.contentType || "application/octet-stream" },
      body: new Uint8Array(payload),
    },
    opts,
  );
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`S3 raw PUT failed with HTTP ${res.status}: ${snippet}`);
  }
  return { status: res.status, bytes: payload.length, sha256: sha256(payload) };
}

/**
 * Download a raw uncompressed artifact from a presigned S3 URL. Fails closed on non-OK HTTP status.
 * @param {{ url: string, fetchImpl?: typeof fetch, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function getRawArtifact(opts) {
  const res = await fetchWithRetry(opts.url, { method: "GET" }, opts);
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`S3 raw GET failed with HTTP ${res.status}: ${snippet}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, bytes: buf.length, sha256: sha256(buf), body: buf };
}

/** @param {string | undefined} outputFile @param {Record<string, string | number>} outputs */
function writeOutputs(outputFile, outputs) {
  if (!outputFile) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v).replace(/\r?\n/g, " ")}`);
  fs.appendFileSync(outputFile, `${lines.join("\n")}\n`);
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const op = String(env.INPUT_OPERATION ?? "").toLowerCase();
  /** @param {string} method */
  const resolveUrl = (method) => {
    if (env.INPUT_URL) return env.INPUT_URL;
    return presignS3Url({
      endpoint: env.INPUT_ENDPOINT ?? "",
      accessKey: env.INPUT_ACCESS_KEY ?? "",
      secretKey: env.INPUT_SECRET_KEY ?? "",
      bucket: env.INPUT_BUCKET || "foundry",
      region: env.INPUT_REGION || "us-east-1",
      key: env.INPUT_KEY ?? "",
      allowedPrefix: env.INPUT_ALLOWED_PREFIX ?? "",
      method,
      expiresSeconds: Number(env.INPUT_EXPIRES_SECONDS) || 3600,
    });
  };

  if (op === "presign") {
    const url = resolveUrl(env.INPUT_METHOD || "PUT");
    if ((env.INPUT_MASK_OUTPUT ?? "true") !== "false") emitMask(url);
    writeOutputs(env.GITHUB_OUTPUT, { url, status: "presigned", bytes: 0, sha256: "" });
    return { url, status: "presigned" };
  }
  if (op === "put") {
    const file = env.INPUT_FILE ?? "";
    if (!file) throw new Error("INPUT_FILE is required for operation=put.");
    const body = fs.readFileSync(file);
    const ext = /** @type {keyof typeof MIME} */ (path.extname(file).toLowerCase());
    const contentType = env.INPUT_CONTENT_TYPE || MIME[ext] || "application/octet-stream";
    const result = await putRawArtifact({ url: resolveUrl("PUT"), body, contentType });
    writeOutputs(env.GITHUB_OUTPUT, { ...result, url: "" });
    return result;
  }
  if (op === "get") {
    const file = env.INPUT_FILE ?? "";
    if (!file) throw new Error("INPUT_FILE is required for operation=get.");
    const result = await getRawArtifact({ url: resolveUrl("GET") });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, result.body);
    writeOutputs(env.GITHUB_OUTPUT, { status: result.status, bytes: result.bytes, sha256: result.sha256, url: "" });
    return result;
  }
  throw new Error(`Unknown operation "${op}" (expected presign, put, or get).`);
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
