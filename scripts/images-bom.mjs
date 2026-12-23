#!/usr/bin/env node
/**
 * Retag-only image digest verifier, GHCR mirror helper, and per-release BOM generator.
 *
 * Usage:
 *   node scripts/images-bom.mjs --check
 *   node scripts/images-bom.mjs --bom [--release v0.1.0] [--owner ncrmro] [--out dist/foundry-images-bom.json]
 *   node scripts/images-bom.mjs --mirror [--release v0.1.0] [--owner ncrmro] [--attest] [--dry-run]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'config/images.json');
const SCAN_DIRS = ['compose', 'docs/runbooks/k8s', 'examples'];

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

function runCheck(manifest) {
  const allowed = new Set(manifest.images.map((i) => i.pinned_ref));
  const errors = [];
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
  console.log(`images:check passed (${checked} image refs verified against config/images.json; 0 floating tags)`);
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
  const ghcrOwner = owner || manifest.default_ghcr_owner;
  const sha = gitSha();

  const entries = manifest.images.map((img) => {
    const ghcrPath = `ghcr.io/${ghcrOwner}/foundry/${img.upstream_repo}`;
    const ghcrTag = img.upstream_tag === 'latest' ? rel : img.upstream_tag;
    const ghcrRef = `${ghcrPath}:${ghcrTag}@${img.digest}`;
    return {
      name: img.name,
      role: img.role,
      policy: 'retag-only',
      upstream_ref: img.pinned_ref,
      digest: img.digest,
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
    schema_version: 'foundry-images-bom-v1',
    policy: 'retag-only',
    release: rel,
    source_commit: sha,
    generated_at: new Date().toISOString(),
    ghcr_owner: ghcrOwner,
    images: entries,
  };
}

function runMirror(bom, opts) {
  for (const img of bom.images) {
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
        console.log(`[images-bom:attest] STUB: set COSIGN_KEY (e.g. hashivault://foundry-ci-signer) to sign ${img.ghcr_pinned_ref} privately from Forgejo Actions, or use .github/workflows/release-images-bom.yml (actions/attest@v4) on GitHub.`);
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
