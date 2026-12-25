#!/usr/bin/env node
/**
 * OCI image digest verifier, mirror helper, and per-release BOM generator.
 * Supports both retag-only vendor images (`vendor/<name>`) and first-party
 * built images (`containers/<name>`) under the 4-bucket OCI taxonomy.
 *
 * Usage:
 *   node scripts/images-bom.mjs --check
 *   node scripts/images-bom.mjs --bom [--release v0.1.0] [--owner ncrmro] [--out dist/foundry-images-bom.json]
 *   node scripts/images-bom.mjs --mirror [--release v0.1.0] [--owner ncrmro] [--attest] [--dry-run]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'config/images.json');
const SCAN_DIRS = ['compose', 'docs/runbooks/k8s', 'examples'];
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function parseArgs(argv) {
  const opts = { check: false, bom: false, mirror: false, attest: false, dryRun: false, release: null, owner: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--bom') opts.bom = true;
    else if (a === '--mirror') opts.mirror = true;
    else if (a === '--attest') opts.attest = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--release') opts.release = argv[++i];
    else if (a === '--owner') opts.owner = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
  }
  return opts;
}

function walkYaml(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkYaml(full, acc);
    else if (entry.endsWith('.yaml') || entry.endsWith('.yml')) acc.push(full);
  }
  return acc;
}

function imagePolicy(img) {
  return img.policy || 'retag-only';
}

function imageOciPath(img) {
  if (img.oci_path) return img.oci_path;
  const bucket = img.bucket || (imagePolicy(img) === 'first-party' ? 'containers' : 'vendor');
  return `${bucket}/${img.name}`;
}

function validateManifest(manifest) {
  const errors = [];
  const seenNames = new Set();
  const seenPaths = new Set();
  for (const img of manifest.images || []) {
    const policy = imagePolicy(img);
    const ociPath = imageOciPath(img);
    if (!img.name) {
      errors.push('config/images.json: image entry missing name');
      continue;
    }
    if (seenNames.has(img.name)) {
      errors.push(`config/images.json: duplicate image name '${img.name}'`);
    }
    seenNames.add(img.name);
    if (seenPaths.has(ociPath)) {
      errors.push(`config/images.json: duplicate oci_path '${ociPath}'`);
    }
    seenPaths.add(ociPath);

    if (policy === 'retag-only') {
      if (!ociPath.startsWith('vendor/')) {
        errors.push(`config/images.json: retag-only image '${img.name}' must use vendor/<name> oci_path (got '${ociPath}')`);
      }
      if (!img.upstream_repo || !img.upstream_tag) {
        errors.push(`config/images.json: retag-only image '${img.name}' must declare upstream_repo and upstream_tag`);
      }
      if (!img.digest || !DIGEST_RE.test(img.digest)) {
        errors.push(`config/images.json: retag-only image '${img.name}' has invalid digest '${img.digest || ''}'`);
      }
      if (!img.pinned_ref || !img.pinned_ref.includes(`@${img.digest}`)) {
        errors.push(`config/images.json: retag-only image '${img.name}' pinned_ref must include '@${img.digest}'`);
      }
    } else if (policy === 'first-party') {
      if (!ociPath.startsWith('containers/')) {
        errors.push(`config/images.json: first-party image '${img.name}' must use containers/<name> oci_path (got '${ociPath}')`);
      }
      if (!img.target_repo) {
        errors.push(`config/images.json: first-party image '${img.name}' must declare target_repo`);
      }
      if (img.source_dir && !existsSync(join(ROOT, img.source_dir))) {
        errors.push(`config/images.json: first-party image '${img.name}' source_dir '${img.source_dir}' does not exist`);
      }
      if (img.containerfile && !existsSync(join(ROOT, img.containerfile))) {
        errors.push(`config/images.json: first-party image '${img.name}' containerfile '${img.containerfile}' does not exist`);
      }
      if (img.digest && !DIGEST_RE.test(img.digest)) {
        errors.push(`config/images.json: first-party image '${img.name}' has invalid digest '${img.digest}'`);
      }
    } else {
      errors.push(`config/images.json: image '${img.name}' has unsupported policy '${policy}'`);
    }
  }
  return errors;
}

function runCheck(manifest) {
  const errors = validateManifest(manifest);
  const allowed = new Set(manifest.images.map((i) => i.pinned_ref).filter(Boolean));
  let checked = 0;
  for (const relDir of SCAN_DIRS) {
    const absDir = join(ROOT, relDir);
    for (const file of walkYaml(absDir)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        const m = line.match(/^\s*(?:-\s*)?image:\s*["']?([^\s"'#]+)/);
        if (!m) return;
        const ref = m[1];
        if (ref.startsWith('$') || ref.startsWith('{')) return;
        checked++;
        if (!ref.includes('@sha256:')) {
          errors.push(`${relative(ROOT, file)}:${idx + 1}: unpinned image '${ref}' (must pin @sha256:)`);
        } else if (!allowed.has(ref)) {
          errors.push(`${relative(ROOT, file)}:${idx + 1}: image '${ref}' is not registered in config/images.json`);
        }
      });
    }
  }
  if (errors.length) {
    console.error('Image pinning check FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'));
    process.exit(1);
  }
  const vendorCount = manifest.images.filter((i) => imagePolicy(i) === 'retag-only').length;
  const firstPartyCount = manifest.images.filter((i) => imagePolicy(i) === 'first-party').length;
  console.log(
    `images:check passed (${checked} image refs verified against config/images.json; ${vendorCount} retag-only vendor, ${firstPartyCount} first-party containers; 0 floating tags)`
  );
}

function gitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function buildBom(manifest, releaseTag, owner) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const rel = releaseTag || `v${pkg.version}`;
  const ghcrOwner = owner || manifest.default_ghcr_owner || manifest.default_owner || 'ncrmro';
  const sha = gitSha();

  const entries = manifest.images.map((img) => {
    const policy = imagePolicy(img);
    const ociPath = imageOciPath(img);
    const bucket = img.bucket || (policy === 'first-party' ? 'containers' : 'vendor');
    const ghcrPath = `ghcr.io/${ghcrOwner}/foundry/${ociPath}`;

    if (policy === 'first-party') {
      const targetTag = (img.tags && img.tags[0]) || 'main';
      const forgejoTagRef = `${img.target_repo}:${targetTag}`;
      const ghcrTagRef = `${ghcrPath}:${rel}`;
      return {
        name: img.name,
        bucket,
        oci_path: ociPath,
        role: img.role,
        policy: 'first-party',
        source_dir: img.source_dir || null,
        source_repo: img.source_repo || null,
        containerfile: img.containerfile || null,
        target_repo: img.target_repo,
        forgejo_tag_ref: forgejoTagRef,
        digest: img.digest || null,
        pinned_ref: img.pinned_ref || null,
        ghcr_tag_ref: ghcrTagRef,
        ghcr_pinned_ref: img.digest ? `${ghcrTagRef}@${img.digest}` : null,
      };
    }

    const ghcrTag = img.upstream_tag === 'latest' ? rel : img.upstream_tag;
    const ghcrRef = `${ghcrPath}:${ghcrTag}@${img.digest}`;
    const forgejoTagRef = `git.ncrmro.com/${ghcrOwner}/${ociPath}:${ghcrTag}`;
    return {
      name: img.name,
      bucket,
      oci_path: ociPath,
      role: img.role,
      policy: 'retag-only',
      upstream_ref: img.pinned_ref,
      digest: img.digest,
      forgejo_tag_ref: forgejoTagRef,
      ghcr_tag_ref: `${ghcrPath}:${ghcrTag}`,
      ghcr_pinned_ref: ghcrRef,
      kustomize_override: {
        name: img.upstream_repo,
        newName: ghcrPath,
        digest: img.digest,
      },
    };
  });

  return {
    schema_version: 'foundry-images-bom-v2',
    policy: manifest.policy || 'retag-only-vendor+first-party-containers',
    release: rel,
    source_commit: sha,
    generated_at: new Date().toISOString(),
    ghcr_owner: ghcrOwner,
    images: entries,
  };
}

function runMirror(bom, opts) {
  for (const img of bom.images) {
    if (img.policy !== 'retag-only') {
      console.log(`[images-bom:mirror] skipping first-party image '${img.oci_path}' (built and pushed via cron-update-images.yml)`);
      continue;
    }
    const copyArgs = ['copy', img.upstream_ref, img.ghcr_tag_ref];
    if (opts.dryRun) {
      console.log(`[dry-run] crane ${copyArgs.join(' ')}`);
    } else {
      execFileSync('crane', copyArgs, { stdio: 'inherit' });
    }
    if (opts.attest) {
      const pred = JSON.stringify({
        upstream_ref: img.upstream_ref,
        digest: img.digest,
        foundry_release: bom.release,
        source_commit: bom.source_commit,
        policy: 'retag-only',
      });
      const cosignKey = process.env.COSIGN_KEY || '';
      const cosignArgs = [
        'attest', '--yes',
        ...(cosignKey ? ['--key', cosignKey, '--tlog-upload=false'] : []),
        '--type', 'https://foundry.ks.systems/mirror-provenance/v1',
        '--predicate', '-',
        img.ghcr_pinned_ref,
      ];
      if (opts.dryRun) {
        console.log(`[dry-run] cosign ${cosignArgs.join(' ')} <<< '${pred}'`);
      } else if (!cosignKey) {
        console.log(`[images-bom:attest] STUB: set COSIGN_KEY (e.g. hashivault://foundry-container-signer) to sign ${img.ghcr_pinned_ref} privately from Forgejo Actions.`);
      } else {
        execFileSync('cosign', cosignArgs, { input: pred, stdio: ['pipe', 'inherit', 'inherit'] });
      }
    }
  }
}

const opts = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

if (opts.check || (!opts.bom && !opts.mirror)) {
  runCheck(manifest);
}
if (opts.bom || opts.mirror) {
  const bom = buildBom(manifest, opts.release, opts.owner);
  if (opts.bom) {
    const json = JSON.stringify(bom, null, 2) + '\n';
    if (opts.out) {
      const outPath = resolve(ROOT, opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, json);
      const sum = createHash('sha256').update(json).digest('hex');
      writeFileSync(`${outPath}.sha256`, `${sum}  ${relative(dirname(outPath), outPath)}\n`);
      console.log(`Wrote ${relative(ROOT, outPath)} (sha256:${sum.slice(0, 12)}...)`);
    } else {
      process.stdout.write(json);
    }
  }
  if (opts.mirror) {
    runMirror(bom, opts);
  }
}
