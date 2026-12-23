#!/usr/bin/env node
/**
 * Ports legacy zipped/gzipped CI run artifacts into Foundry's single-bucket
 * RustFS layout (`foundry/pages/<owner>/<repo>/runs/<run_id>/`) by
 * UNCOMPRESSING them first (`ASSET_COMPRESS_TEXT=none`), so ZFS `zstd` handles
 * at-rest compression cleanly and DuckDB `httpfs` / browsers read them directly.
 *
 * Also captures optional before/after ZFS dataset block characteristics
 * (`compression`, `recordsize`, `compressratio`, `used`, `logicalused`) to
 * empirically evaluate ZFS block efficiency after porting.
 *
 * Usage:
 *   pnpm assets:port -- --owner <o> --repo <r> --run-id <id> --src <dir-or-file> [--zfs-dataset <ds>]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import { ensureBucket, resolvePagesPrefix, uploadDir } from "./s3-assets.mjs";

const rawArgs = process.argv.slice(2);
const cleanArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

const { values: opts } = parseArgs({
  args: cleanArgs,
  options: {
    owner: { type: "string", default: "foundry-admin" },
    repo: { type: "string", default: "research" },
    "run-id": { type: "string", default: "" },
    src: { type: "string", default: "" },
    "zfs-dataset": { type: "string", default: "" },
  },
  allowPositionals: true,
});

if (!opts.src || !opts["run-id"]) {
  console.error(
    "Usage: pnpm assets:port -- --owner <owner> --repo <repo> --run-id <id> --src <dir-or-archive> [--zfs-dataset <dataset>]"
  );
  process.exit(1);
}

function readZfsDataset(ds) {
  if (!ds) return null;
  try {
    const raw = execFileSync(
      "zfs",
      ["list", "-H", "-p", "-o", "name,compression,recordsize,compressratio,used,logicalused", ds],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    const [name, compression, recordsize, compressratio, used, logicalused] = raw.split("\t");
    return {
      dataset: name,
      compression,
      recordsize: Number(recordsize) || recordsize,
      compressratio,
      used_bytes: Number(used) || 0,
      logical_bytes: Number(logicalused) || 0,
    };
  } catch {
    return null;
  }
}

function unpackSource(srcPath, destDir) {
  let legacyBytes = 0;
  let unpackedFiles = 0;
  let archivesUnpacked = 0;

  const handleFile = (filePath, relDir) => {
    const stat = fs.statSync(filePath);
    legacyBytes += stat.size;
    const base = path.basename(filePath);
    const outDir = path.join(destDir, relDir);
    fs.mkdirSync(outDir, { recursive: true });

    if (base.endsWith(".gz") && !base.endsWith(".tar.gz")) {
      const gunzipped = zlib.gunzipSync(fs.readFileSync(filePath));
      const outName = base.slice(0, -3);
      fs.writeFileSync(path.join(outDir, outName), gunzipped);
      archivesUnpacked += 1;
      unpackedFiles += 1;
    } else if (base.endsWith(".tar.gz") || base.endsWith(".tgz")) {
      const sub = path.join(outDir, base.replace(/\.(tar\.gz|tgz)$/, ""));
      fs.mkdirSync(sub, { recursive: true });
      execFileSync("tar", ["-xzf", filePath, "-C", sub]);
      archivesUnpacked += 1;
    } else if (base.endsWith(".zip")) {
      const sub = path.join(outDir, base.slice(0, -4));
      fs.mkdirSync(sub, { recursive: true });
      execFileSync("unzip", ["-oq", filePath, "-d", sub]);
      archivesUnpacked += 1;
    } else {
      fs.copyFileSync(filePath, path.join(outDir, base));
      unpackedFiles += 1;
    }
  };

  const walk = (p, rel = "") => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        walk(path.join(p, e.name), path.join(rel, e.isDirectory() ? e.name : ""));
      }
    } else if (st.isFile()) {
      handleFile(p, rel);
    }
  };

  walk(path.resolve(srcPath));
  return { legacyBytes, unpackedFiles, archivesUnpacked };
}

async function main() {
  const endpoint = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
  const accessKey = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
  const secretKey = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
  const bucket = process.env.RUSTFS_BUCKET ?? process.env.RUSTFS_ASSETS_BUCKET ?? "foundry";
  const pagesPrefix = process.env.RUSTFS_PAGES_PREFIX ?? "pages";

  await ensureBucket({
    endpoint,
    accessKey,
    secretKey,
    bucket,
    publicReadPrefix: pagesPrefix,
  });

  const zfsBefore = readZfsDataset(opts["zfs-dataset"]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-port-assets-"));
  try {
    const unpackStats = unpackSource(opts.src, tmpDir);
    const prefix = resolvePagesPrefix({
      owner: opts.owner,
      repo: opts.repo,
      kind: "runs",
      ref: opts["run-id"],
      pagesBasePrefix: pagesPrefix,
    });
    const uploaded = await uploadDir({
      endpoint,
      accessKey,
      secretKey,
      bucket,
      prefix,
      localDir: tmpDir,
      compressText: "none",
    });
    const zfsAfter = readZfsDataset(opts["zfs-dataset"]);
    console.log(
      JSON.stringify(
        {
          status: "ok",
          bucket,
          prefix,
          url: uploaded.url,
          legacy_input_bytes: unpackStats.legacyBytes,
          archives_unpacked: unpackStats.archivesUnpacked,
          ported_files: uploaded.count,
          ported_raw_bytes: uploaded.rawBytes,
          compression_mode: uploaded.compressText,
          upload_ms: uploaded.durationMs,
          zfs_before: zfsBefore,
          zfs_after: zfsAfter,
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
