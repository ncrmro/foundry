#!/usr/bin/env node
/**
 * Benchmarks compression throughput, wire ratio, RustFS PUT/GET latency, and
 * SigV4 presigned-URL GET behavior across Foundry's three object classes:
 *   1. Text / Forgejo Artifacts (real HAR + ATIF-v1.8 JSON corpus)
 *   2. Binary / Buildx OCI Layer Tarball (synthetic realistic ELF/JS/text mix)
 *   3. Nix NAR Closure (synthetic store-path archive)
 *
 * Compares:
 *   - raw (uncompressed in RustFS -> ZFS zstd at rest + Envoy zstd/br/gzip out)
 *   - gzip (-6)
 *   - zstd (-1, fast CI cache)
 *   - zstd (-3, balanced default for Buildx & Nix)
 *
 * Zero external dependencies (Node >= 20 + system `gzip` / `zstd`).
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "./s3-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const CACHE_BUCKET = process.env.RUSTFS_CACHE_BUCKET ?? "foundry-cache";
const REGION = "us-east-1";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

/**
 * Generates an AWS SigV4 presigned GET URL (path-style) for RustFS so we can
 * verify `SERVE_DIRECT=true` presigned redirect latency and headers live.
 */
function presignGetUrl({ endpoint, accessKey, secretKey, bucket, key, expiresSec = 300 }) {
  const url = new URL(`${endpoint}/${bucket}/${key}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${REGION}/s3/aws4_request`;

  const params = new URLSearchParams([
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKey}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", "host"],
  ]);
  params.sort();

  const canonicalQuery = [...params.entries()]
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const canonicalHeaders = `host:${url.host}\n`;
  const canonicalRequest = [
    "GET",
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function buildTextPayload() {
  // Concatenate real repo ATIF + USC-0001 + docs/runbook.md (realistic ~120 KB - 1 MB text/JSON)
  const parts = [];
  for (const rel of [
    "docs/usecases/USC-0001-core-use-cases.md",
    "docs/runbook.md",
    "examples/atif/deep-research.atif.json",
    "examples/atif/website-adversarial-review.atif.json",
    "docs/runbooks/k8s/base/files/research-dag.yaml",
  ]) {
    const p = path.join(REPO_ROOT, rel);
    if (fs.existsSync(p)) parts.push(fs.readFileSync(p));
  }
  const base = Buffer.concat(parts);
  // Repeat to ~2 MiB so throughput (MB/s) is cleanly above timer noise
  const reps = Math.max(1, Math.ceil((2 * 1024 * 1024) / base.length));
  return Buffer.concat(Array.from({ length: reps }, () => base));
}

function buildLayerPayload() {
  // Realistic 8 MiB OCI layer / Nix NAR mix: 70% compressible code/text + 30% incompressible entropy
  const textChunk = buildTextPayload();
  const targetText = 5_600_000;
  const textBuf = Buffer.concat(
    Array.from({ length: Math.ceil(targetText / textChunk.length) }, () => textChunk)
  ).subarray(0, targetText);
  const randBuf = crypto.randomBytes(2_400_000);
  return Buffer.concat([textBuf, randBuf]);
}

function benchCodec(tmpDir, name, rawBuf, codec) {
  const inFile = path.join(tmpDir, `${name}.in`);
  fs.writeFileSync(inFile, rawBuf);

  if (codec === "raw") {
    return {
      codec: "raw",
      rawBytes: rawBuf.length,
      wireBytes: rawBuf.length,
      ratio: 1.0,
      compressMs: 0,
      compressMBps: null,
      decompressMs: 0,
      decompressMBps: null,
      buf: rawBuf,
    };
  }

  const outFile = path.join(tmpDir, `${name}.${codec}`);
  const decFile = path.join(tmpDir, `${name}.${codec}.dec`);

  const c0 = performance.now();
  if (codec === "gzip-6") {
    const gz = execFileSync("gzip", ["-6", "-c", inFile], { maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(outFile, gz);
  } else if (codec === "zstd-1") {
    execFileSync("zstd", ["-1", "-q", "-f", inFile, "-o", outFile]);
  } else if (codec === "zstd-3") {
    execFileSync("zstd", ["-3", "-q", "-f", inFile, "-o", outFile]);
  }
  const compressMs = performance.now() - c0;
  const wireBuf = fs.readFileSync(outFile);

  const d0 = performance.now();
  if (codec === "gzip-6") {
    const raw = execFileSync("gzip", ["-d", "-c", outFile], { maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(decFile, raw);
  } else {
    execFileSync("zstd", ["-d", "-q", "-f", outFile, "-o", decFile]);
  }
  const decompressMs = performance.now() - d0;

  const rawMiB = rawBuf.length / (1024 * 1024);
  return {
    codec,
    rawBytes: rawBuf.length,
    wireBytes: wireBuf.length,
    ratio: Number((rawBuf.length / wireBuf.length).toFixed(2)),
    compressMs: Number(compressMs.toFixed(1)),
    compressMBps: Number(((rawMiB / compressMs) * 1000).toFixed(1)),
    decompressMs: Number(decompressMs.toFixed(1)),
    decompressMBps: Number(((rawMiB / decompressMs) * 1000).toFixed(1)),
    buf: wireBuf,
  };
}

async function main() {
  await ensureBucket({
    endpoint: ENDPOINT,
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    bucket: CACHE_BUCKET,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cache-bench-"));
  const results = [];

  try {
    const workloads = [
      { id: "forgejo-artifacts-text", buf: buildTextPayload() },
      { id: "oci-layer-and-nix-nar", buf: buildLayerPayload() },
    ];

    for (const w of workloads) {
      const codecRows = [];
      for (const codec of ["raw", "gzip-6", "zstd-1", "zstd-3"]) {
        const res = benchCodec(tmpDir, w.id, w.buf, codec);
        const key = `bench-compression/${w.id}-${codec}.bin`;

        const p0 = performance.now();
        const putResp = await s3Request({
          endpoint: ENDPOINT,
          accessKey: ACCESS_KEY,
          secretKey: SECRET_KEY,
          method: "PUT",
          pathname: `/${CACHE_BUCKET}/${key}`,
          body: res.buf,
          contentType: codec === "raw" ? "application/octet-stream" : "application/zstd",
        });
        const putMs = Number((performance.now() - p0).toFixed(1));
        if (!putResp.ok) {
          throw new Error(`PUT ${key} failed: ${putResp.status}`);
        }

        // Verify SigV4 presigned URL GET (simulates SERVE_DIRECT=true redirect)
        const presigned = presignGetUrl({
          endpoint: ENDPOINT,
          accessKey: ACCESS_KEY,
          secretKey: SECRET_KEY,
          bucket: CACHE_BUCKET,
          key,
        });
        const g0 = performance.now();
        const getResp = await fetch(presigned);
        const gotBuf = Buffer.from(await getResp.arrayBuffer());
        const presignedGetMs = Number((performance.now() - g0).toFixed(1));
        if (!getResp.ok || gotBuf.length !== res.buf.length) {
          throw new Error(
            `Presigned GET ${key} failed: status=${getResp.status} bytes=${gotBuf.length}/${res.buf.length}`
          );
        }

        codecRows.push({
          codec: res.codec,
          rawBytes: res.rawBytes,
          wireBytes: res.wireBytes,
          ratio: res.ratio,
          compressMs: res.compressMs,
          compressMBps: res.compressMBps,
          decompressMs: res.decompressMs,
          decompressMBps: res.decompressMBps,
          rustfsPutMs: putMs,
          presignedGetMs,
          presignedStatus: getResp.status,
          presignedContentEncoding: getResp.headers.get("content-encoding") ?? "none",
        });
      }
      results.push({ workload: w.id, rawMiB: Number((w.buf.length / (1024 * 1024)).toFixed(2)), codecs: codecRows });
    }

    console.log(
      JSON.stringify(
        {
          endpoint: ENDPOINT,
          bucket: CACHE_BUCKET,
          presignedUrlVerified: true,
          results,
        },
        null,
        2
      )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
