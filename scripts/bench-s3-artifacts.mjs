#!/usr/bin/env node
/**
 * Benchmarks Foundry artifact upload & DuckDB httpfs query modes against real
 * Playwright HARs, ATIF-v1.8 JSONs, screenshots, and traces on local RustFS:
 *   1. raw (`ASSET_COMPRESS_TEXT=none`)  — optimal for ZFS zstd datasets
 *   2. gzip (`ASSET_COMPRESS_TEXT=gzip`) — selective text gzip, raw media
 *   3. tar.gz (traditional single archive) — baseline comparison
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request, uploadDir } from "./s3-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENDPOINT = process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000";
const ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry-pages";

function collectRealCorpus(destDir) {
  fs.mkdirSync(path.join(destDir, "atif"), { recursive: true });
  fs.mkdirSync(path.join(destDir, "har"), { recursive: true });
  fs.mkdirSync(path.join(destDir, "media"), { recursive: true });

  // 1. Copy example ATIFs + any real ATIFs from ncrmro/evals if present
  const atifDir = path.join(REPO_ROOT, "examples", "atif");
  for (const f of fs.readdirSync(atifDir).filter((n) => n.endsWith(".json"))) {
    fs.copyFileSync(path.join(atifDir, f), path.join(destDir, "atif", f));
  }

  // 2. Copy all real HARs, screenshots, and traces from e2e/evidence/latest
  const evDir = path.join(REPO_ROOT, "e2e", "evidence", "latest");
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "pages-demo" || e.name === "temp-pages") continue;
        walk(full);
      } else if (e.isFile()) {
        const relSlug = path.relative(evDir, full).replace(/[^a-zA-Z0-9._-]+/g, "_");
        if (e.name.endsWith(".har")) {
          fs.copyFileSync(full, path.join(destDir, "har", relSlug));
        } else if (e.name.endsWith(".png") || e.name.endsWith(".webm") || e.name === "trace.zip") {
          fs.copyFileSync(full, path.join(destDir, "media", relSlug));
        }
      }
    }
  };
  walk(evDir);
}

function sizeByCategory(dir) {
  const out = { textFiles: 0, textBytes: 0, mediaFiles: 0, mediaBytes: 0 };
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const sz = fs.statSync(full).size;
        if (/\.(json|har|html|svg|css|js|md|txt)$/i.test(e.name)) {
          out.textFiles += 1;
          out.textBytes += sz;
        } else {
          out.mediaFiles += 1;
          out.mediaBytes += sz;
        }
      }
    }
  };
  walk(dir);
  return out;
}

function benchDuckdbQuery(s3HarGlob, s3AtifGlob, compression = "auto") {
  const host = new URL(ENDPOINT).host;
  const compOpt = compression === "auto" ? "" : `, compression='${compression}'`;
  const sql = `
INSTALL httpfs; LOAD httpfs;
CREATE SECRET rustfs (TYPE S3, KEY_ID '${ACCESS_KEY}', SECRET '${SECRET_KEY}', ENDPOINT '${host}', URL_STYLE 'path', USE_SSL false);
SELECT
  (SELECT COUNT(*) FROM (SELECT unnest(log.entries) FROM read_json_auto('${s3HarGlob}', maximum_object_size=67108864${compOpt}))) AS har_entries,
  (SELECT COUNT(*) FROM read_json_auto('${s3AtifGlob}', union_by_name=true${compOpt})) AS atif_docs;
`;
  const started = Date.now();
  try {
    const out = execFileSync("duckdb", ["-jsonlines", ":memory:"], { input: sql, encoding: "utf-8" }).trim();
    const row = out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((r) => "har_entries" in r);
    return { ok: true, durationMs: Date.now() - started, ...row };
  } catch (err) {
    return { ok: false, durationMs: Date.now() - started, error: String(err.stderr || err.message).slice(0, 160) };
  }
}

async function main() {
  await ensureBucket({ endpoint: ENDPOINT, accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, publicRead: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-s3-bench-"));
  try {
    const corpusDir = path.join(tmp, "corpus");
    collectRealCorpus(corpusDir);
    const stats = sizeByCategory(corpusDir);

    // Mode 1: raw (ASSET_COMPRESS_TEXT=none)
    const rawRes = await uploadDir({
      endpoint: ENDPOINT,
      accessKey: ACCESS_KEY,
      secretKey: SECRET_KEY,
      bucket: BUCKET,
      prefix: "bench/raw",
      localDir: corpusDir,
      compressText: "none",
    });
    const rawQuery = benchDuckdbQuery(
      `s3://${BUCKET}/bench/raw/har/*.har`,
      `s3://${BUCKET}/bench/raw/atif/*.atif.json`
    );

    // Mode 2: selective gzip (ASSET_COMPRESS_TEXT=gzip)
    const gzipRes = await uploadDir({
      endpoint: ENDPOINT,
      accessKey: ACCESS_KEY,
      secretKey: SECRET_KEY,
      bucket: BUCKET,
      prefix: "bench/gzip",
      localDir: corpusDir,
      compressText: "gzip",
    });
    const gzipQuery = benchDuckdbQuery(
      `s3://${BUCKET}/bench/gzip/har/*.har`,
      `s3://${BUCKET}/bench/gzip/atif/*.atif.json`,
      "gzip"
    );

    // Mode 3: single tar.gz archive baseline
    const tgzPath = path.join(tmp, "bundle.tar.gz");
    const tgzStart = Date.now();
    execFileSync("tar", ["-czf", tgzPath, "-C", corpusDir, "."]);
    const tgzBuf = fs.readFileSync(tgzPath);
    const tgzPut = await s3Request({
      endpoint: ENDPOINT,
      accessKey: ACCESS_KEY,
      secretKey: SECRET_KEY,
      method: "PUT",
      pathname: `/${BUCKET}/bench/archive/bundle.tar.gz`,
      body: tgzBuf,
      contentType: "application/gzip",
    });
    if (!tgzPut.ok) throw new Error(`tar.gz PUT failed: ${tgzPut.status}`);
    const tgzDurationMs = Date.now() - tgzStart;

    console.log(
      JSON.stringify(
        {
          corpus: stats,
          modes: {
            raw_for_zfs: {
              files: rawRes.count,
              rawBytes: rawRes.rawBytes,
              wireBytes: rawRes.wireBytes,
              uploadMs: rawRes.durationMs,
              duckdbDirectQuery: rawQuery,
              browserDirectRender: true,
            },
            selective_gzip: {
              files: gzipRes.count,
              rawBytes: gzipRes.rawBytes,
              wireBytes: gzipRes.wireBytes,
              savedPct: Number((((gzipRes.rawBytes - gzipRes.wireBytes) / gzipRes.rawBytes) * 100).toFixed(1)),
              uploadMs: gzipRes.durationMs,
              duckdbDirectQuery: gzipQuery,
              browserDirectRender: true,
            },
            single_tar_gz: {
              files: 1,
              rawBytes: rawRes.rawBytes,
              wireBytes: tgzBuf.length,
              savedPct: Number((((rawRes.rawBytes - tgzBuf.length) / rawRes.rawBytes) * 100).toFixed(1)),
              uploadMs: tgzDurationMs,
              duckdbDirectQuery: { ok: false, reason: "requires download + untar before SQL" },
              browserDirectRender: false,
            },
          },
        },
        null,
        2
      )
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
