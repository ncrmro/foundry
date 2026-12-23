#!/usr/bin/env node
/**
 * Captures a reproducible Before/After migration baseline snapshot for any
 * downstream cluster adopting Foundry's storage, Envoy edge compression,
 * RustFS OCI/Buildx/Nix caching, and ZFS `-nosnap` defaults.
 *
 * Usage:
 *   # 1. Capture BEFORE switching a downstream overlay
 *   pnpm bench:baseline -- --phase before \
 *     --http-url https://forgejo.example.internal/explore/repos \
 *     --oci-url  https://forgejo.example.internal/v2/ \
 *     --nix-url  https://s3.example.internal/foundry-cache/nix/nix-cache-info \
 *     --out .local/baseline-before.json
 *
 *   # 2. Capture AFTER switching and print Before vs. After Markdown delta
 *   pnpm bench:baseline -- --phase after \
 *     --http-url https://forgejo.example.internal/explore/repos \
 *     --oci-url  https://forgejo.example.internal/v2/ \
 *     --nix-url  https://s3.example.internal/foundry-cache/nix/nix-cache-info \
 *     --out .local/baseline-after.json \
 *     --compare .local/baseline-before.json
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const rawArgs = process.argv.slice(2);
const cleanArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

const { values: opts } = parseArgs({
  args: cleanArgs,
  options: {
    phase: { type: "string", default: "snapshot" },
    "http-url": { type: "string", default: "http://127.0.0.1:3000/explore/repos" },
    "oci-url": { type: "string", default: "http://127.0.0.1:3000/v2/" },
    "nix-url": { type: "string", default: "" },
    "include-zfs": { type: "boolean", default: false },
    out: { type: "string", default: "" },
    compare: { type: "string", default: "" },
  },
  allowPositionals: true,
});

function probeHttp(url, encoding = null) {
  const args = [
    "-sS",
    "-o",
    "/dev/null",
    "--max-time",
    "15",
    "-w",
    "%{http_code}\t%header{content-encoding}\t%{size_download}\t%{time_starttransfer}\t%{time_total}",
  ];
  if (encoding) args.push("-H", `Accept-Encoding: ${encoding}`);
  args.push(url);
  try {
    const raw = execFileSync("curl", args, { encoding: "utf-8" }).trim();
    const [code, ce, bytes, ttfb, total] = raw.split("\t");
    return {
      ok: true,
      http_code: Number(code),
      content_encoding: ce || "none",
      wire_bytes: Number(bytes),
      ttfb_ms: Number((Number(ttfb) * 1000).toFixed(1)),
      total_ms: Number((Number(total) * 1000).toFixed(1)),
    };
  } catch (err) {
    return { ok: false, error: String(err.message).slice(0, 140) };
  }
}

function probeZfs() {
  try {
    const raw = execFileSync(
      "zfs",
      ["list", "-H", "-p", "-o", "name,compression,recordsize,compressratio,used,logicalused"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (!raw) return [];
    return raw.split(/\r?\n/).map((line) => {
      const [name, compression, recordsize, compressratio, usedBytes, logicalBytes] =
        line.split("\t");
      return {
        dataset: name,
        compression,
        recordsize: Number(recordsize) || recordsize,
        compressratio,
        used_bytes: Number(usedBytes) || 0,
        logical_bytes: Number(logicalBytes) || 0,
      };
    });
  } catch {
    return [];
  }
}

function pctDelta(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before === 0) return "n/a";
  const pct = ((after - before) / before) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function formatComparison(before, after) {
  const lines = [
    `### Migration Delta (${before.phase} → ${after.phase})`,
    "",
    "| Probe | Before | After | Delta |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const enc of ["identity", "gzip", "br", "zstd"]) {
    const b = before.http_compression?.[enc];
    const a = after.http_compression?.[enc];
    if (b?.ok && a?.ok) {
      lines.push(
        `| HTTP \`Accept-Encoding: ${enc}\` bytes | ${b.wire_bytes} B (\`${b.content_encoding}\`) | ${a.wire_bytes} B (\`${a.content_encoding}\`) | ${pctDelta(b.wire_bytes, a.wire_bytes)} |`
      );
      lines.push(
        `| HTTP \`Accept-Encoding: ${enc}\` total | ${b.total_ms} ms | ${a.total_ms} ms | ${pctDelta(b.total_ms, a.total_ms)} |`
      );
    }
  }
  if (before.oci_v2?.ok && after.oci_v2?.ok) {
    lines.push(
      `| OCI \`/v2/\` TTFB | ${before.oci_v2.ttfb_ms} ms (HTTP ${before.oci_v2.http_code}) | ${after.oci_v2.ttfb_ms} ms (HTTP ${after.oci_v2.http_code}) | ${pctDelta(before.oci_v2.ttfb_ms, after.oci_v2.ttfb_ms)} |`
    );
  }
  if (before.nix_cache_info?.ok && after.nix_cache_info?.ok) {
    lines.push(
      `| Nix \`nix-cache-info\` TTFB | ${before.nix_cache_info.ttfb_ms} ms | ${after.nix_cache_info.ttfb_ms} ms | ${pctDelta(before.nix_cache_info.ttfb_ms, after.nix_cache_info.ttfb_ms)} |`
    );
  }
  return lines.join("\n");
}

const snapshot = {
  schema_version: "foundry-migration-baseline-v1",
  phase: opts.phase,
  captured_at: new Date().toISOString(),
  targets: {
    http_url: opts["http-url"],
    oci_url: opts["oci-url"],
    nix_url: opts["nix-url"] || null,
  },
  http_compression: {
    identity: probeHttp(opts["http-url"], "identity"),
    gzip: probeHttp(opts["http-url"], "gzip"),
    br: probeHttp(opts["http-url"], "br"),
    zstd: probeHttp(opts["http-url"], "zstd"),
  },
  oci_v2: probeHttp(opts["oci-url"]),
  nix_cache_info: opts["nix-url"] ? probeHttp(opts["nix-url"]) : null,
  zfs: opts["include-zfs"] ? probeZfs() : [],
};

if (opts.out) {
  const outPath = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`);
}

if (opts.compare) {
  const before = JSON.parse(fs.readFileSync(path.resolve(opts.compare), "utf-8"));
  console.log(formatComparison(before, snapshot));
} else {
  console.log(JSON.stringify(snapshot, null, 2));
}
