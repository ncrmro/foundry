#!/usr/bin/env node
/**
 * Check upstream vendor image digests in config/images.json and update pins across
 * compose/, docs/runbooks/k8s/, and examples/.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const manifestPath = "config/images.json";
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const scanDirs = ["compose", "docs/runbooks/k8s", "examples"];
const changes = [];

function walkYaml(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git") continue;
    const full = path.join(dir, entry);
    const st = fs.statSync(full);
    if (st.isDirectory()) walkYaml(full, acc);
    else if (entry.endsWith(".yaml") || entry.endsWith(".yml")) acc.push(full);
  }
  return acc;
}

function resolveDigest(ref) {
  try {
    const out = execFileSync("crane", ["digest", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (/^sha256:[a-f0-9]{64}$/.test(out)) return out;
  } catch {}
  const raw = execFileSync(
    "docker",
    ["buildx", "imagetools", "inspect", "--format", "{{json .Manifest.Digest}}", ref],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
  const parsed = JSON.parse(raw);
  if (!/^sha256:[a-f0-9]{64}$/.test(parsed)) {
    throw new Error(`Unexpected digest for ${ref}: ${raw}`);
  }
  return parsed;
}

const yamlFiles = scanDirs.flatMap((d) => walkYaml(d));

for (const img of manifest.images) {
  if ((img.policy || "retag-only") !== "retag-only") continue;
  const ref = `${img.upstream_repo}:${img.upstream_tag}`;
  const latestDigest = resolveDigest(ref);
  if (latestDigest === img.digest) {
    console.log(`unchanged: ${img.oci_path || img.name} (${img.digest})`);
    continue;
  }
  const oldPinned = img.pinned_ref;
  const newPinned =
    img.upstream_tag === "latest" && !oldPinned.includes(":latest@")
      ? `${img.upstream_repo}@${latestDigest}`
      : `${img.upstream_repo}:${img.upstream_tag}@${latestDigest}`;

  img.digest = latestDigest;
  img.pinned_ref = newPinned;
  changes.push({ name: img.oci_path || img.name, oldDigest: oldPinned.split("@")[1], newDigest: latestDigest });

  for (const file of yamlFiles) {
    const content = fs.readFileSync(file, "utf8");
    if (content.includes(oldPinned)) {
      fs.writeFileSync(file, content.split(oldPinned).join(newPinned));
    }
  }
  console.log(`updated: ${img.oci_path || img.name} -> ${latestDigest}`);
}

if (changes.length > 0) {
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    "/tmp/vendor-digest-changes.md",
    `${changes.map((c) => `- \`${c.name}\`: \`${c.oldDigest}\` -> \`${c.newDigest}\``).join("\n")}\n`,
  );
}
