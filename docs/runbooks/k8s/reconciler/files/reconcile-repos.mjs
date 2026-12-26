#!/usr/bin/env node
/**
 * Declarative Forgejo repository reconciler and read-only drift auditor.
 *
 * Zero-dependency Node.js ESM (Node >= 20 native fetch + parseArgs) so it runs
 * identically locally, in CI, and in minimal `node:22-alpine` K8s Jobs.
 * Modes:
 *   - reconcile (default): create missing repos and remediate declared drift.
 *   - audit: read-only check; exits 0 if in sync, 2 if drift is detected, 1 on error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s);
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => parseScalar(item));
  }
  if (s === "{}") return {};
  return s;
}

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitKeyVal(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && text[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble && (i + 1 === text.length || text[i + 1] === " ")) {
      const rawKey = text.slice(0, i).trim();
      const key =
        (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
          ? parseScalar(rawKey)
          : rawKey;
      return [String(key), text.slice(i + 1).trim()];
    }
  }
  return null;
}

/** Zero-dependency YAML subset parser for human-friendly `repos.yaml` specs. */
function parseYaml(src) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let idx = 0;

  function nextNonEmpty(start) {
    for (let i = start; i < lines.length; i++) {
      const cleaned = stripComment(lines[i]);
      if (cleaned.trim() !== "") return { i, indent: cleaned.search(/\S/), text: cleaned.trim() };
    }
    return null;
  }

  function parseBlock(minIndent) {
    const first = nextNonEmpty(idx);
    if (!first || first.indent < minIndent) return null;
    const isSeq = first.text === "-" || first.text.startsWith("- ");
    return isSeq ? parseSeq(first.indent) : parseMap(first.indent);
  }

  function parseLiteral(parentIndent) {
    const buf = [];
    let blockIndent = null;
    while (idx < lines.length) {
      const raw = lines[idx];
      if (raw.trim() === "") {
        buf.push("");
        idx++;
        continue;
      }
      const ind = raw.search(/\S/);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      buf.push(raw.slice(Math.min(blockIndent, ind)));
      idx++;
    }
    while (buf.length > 0 && buf[buf.length - 1] === "") buf.pop();
    return buf.join("\n") + "\n";
  }

  function parseSeq(seqIndent) {
    const arr = [];
    while (true) {
      const cur = nextNonEmpty(idx);
      if (!cur || cur.indent !== seqIndent || !(cur.text === "-" || cur.text.startsWith("- "))) break;
      idx = cur.i + 1;
      const rest = cur.text.slice(1).trim();
      if (!rest) {
        arr.push(parseBlock(seqIndent + 1));
      } else {
        const kv = splitKeyVal(rest);
        if (kv) {
          const [k, v] = kv;
          const obj = {};
          const itemIndent = seqIndent + 2;
          if (v === "|") obj[k] = parseLiteral(itemIndent);
          else if (v === "") obj[k] = parseBlock(itemIndent + 1);
          else obj[k] = parseScalar(v);
          const extra = nextNonEmpty(idx);
          if (extra && extra.indent >= itemIndent && !(extra.indent === itemIndent && extra.text.startsWith("- "))) {
            Object.assign(obj, parseMap(extra.indent));
          }
          arr.push(obj);
        } else {
          arr.push(parseScalar(rest));
        }
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (true) {
      const cur = nextNonEmpty(idx);
      if (!cur || cur.indent !== mapIndent) break;
      if (cur.text === "-" || cur.text.startsWith("- ")) break;
      const kv = splitKeyVal(cur.text);
      if (!kv) throw new Error(`Invalid YAML mapping at line ${cur.i + 1}: ${cur.text}`);
      const [k, v] = kv;
      idx = cur.i + 1;
      if (v === "|") obj[k] = parseLiteral(mapIndent);
      else if (v === "") obj[k] = parseBlock(mapIndent + 1) ?? {};
      else obj[k] = parseScalar(v);
    }
    return obj;
  }

  return parseBlock(0) ?? {};
}

function loadSpecDoc(specPath) {
  const raw = fs.readFileSync(specPath, "utf-8");
  if (/\.ya?ml$/i.test(specPath)) return parseYaml(raw);
  return JSON.parse(raw);
}

async function api(baseUrl, token, method, apiPath, payload = null, allow404 = false) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/v1${apiPath}`;
  const headers = { Accept: "application/json", Authorization: `token ${token}` };
  const init = { method, headers, signal: AbortSignal.timeout(15_000) };
  if (payload !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  const resp = await fetch(url, init);
  if (allow404 && resp.status === 404) return null;
  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`Forgejo API ${method} ${apiPath} failed (${resp.status}): ${raw}`);
  }
  return raw ? JSON.parse(raw) : null;
}

function mergeByKey(defaultsList, repoList, keyFn) {
  const byKey = new Map();
  for (const item of defaultsList ?? []) {
    byKey.set(keyFn(item), { ...item });
  }
  for (const item of repoList ?? []) {
    const k = keyFn(item);
    byKey.set(k, { ...(byKey.get(k) ?? {}), ...item });
  }
  return [...byKey.values()];
}

function applyLayer(base, layer) {
  if (!layer) return base;
  const merged = { ...base, ...layer };
  if (base.files || layer.files) {
    merged.files = { ...(base.files ?? {}), ...(layer.files ?? {}) };
  }
  if (base.file_refs || layer.file_refs) {
    merged.file_refs = { ...(base.file_refs ?? {}), ...(layer.file_refs ?? {}) };
  }
  if (base.seed_files || layer.seed_files) {
    merged.seed_files = { ...(base.seed_files ?? {}), ...(layer.seed_files ?? {}) };
  }
  if (base.seed_file_refs || layer.seed_file_refs) {
    merged.seed_file_refs = { ...(base.seed_file_refs ?? {}), ...(layer.seed_file_refs ?? {}) };
  }
  if (base.extra_allowed_workflows || layer.extra_allowed_workflows) {
    merged.extra_allowed_workflows = [
      ...new Set([
        ...(base.extra_allowed_workflows ?? []),
        ...(layer.extra_allowed_workflows ?? []),
      ]),
    ];
  }
  if (base.trusted_workflow_hosts || layer.trusted_workflow_hosts) {
    merged.trusted_workflow_hosts = [
      ...new Set([
        ...(base.trusted_workflow_hosts ?? []),
        ...(layer.trusted_workflow_hosts ?? []),
      ]),
    ];
  }
  if (base.actions_variables || layer.actions_variables) {
    merged.actions_variables = { ...(base.actions_variables ?? {}), ...(layer.actions_variables ?? {}) };
  }
  if (base.pinned_workflows || layer.pinned_workflows) {
    merged.pinned_workflows = { ...(base.pinned_workflows ?? {}), ...(layer.pinned_workflows ?? {}) };
  }
  if (base.labels || layer.labels) {
    merged.labels = mergeByKey(base.labels, layer.labels, (l) => l.name);
  }
  if (base.branch_protection || layer.branch_protection) {
    merged.branch_protection = {
      ...(base.branch_protection ?? {}),
      ...(layer.branch_protection ?? {}),
    };
  }
  if (base.branch_protections || layer.branch_protections) {
    merged.branch_protections = mergeByKey(
      base.branch_protections,
      layer.branch_protections,
      (bp) => bp.rule_name ?? bp.branch_name
    );
  }
  if (base.tag_protections || layer.tag_protections) {
    merged.tag_protections = mergeByKey(
      base.tag_protections,
      layer.tag_protections,
      (tp) => tp.name_pattern
    );
  }
  if (base.workflow_concurrency || layer.workflow_concurrency) {
    const mergedWc = { ...(base.workflow_concurrency ?? {}) };
    for (const [wf, policy] of Object.entries(layer.workflow_concurrency ?? {})) {
      if (policy === null || policy === false) {
        // Keep explicit false tombstone so exact opt-outs override wildcard policies like "cron-*".
        mergedWc[wf] = false;
      } else {
        const prev = mergedWc[wf] && typeof mergedWc[wf] === "object" ? mergedWc[wf] : {};
        mergedWc[wf] = { ...prev, ...policy };
      }
    }
    merged.workflow_concurrency = mergedWc;
  }
  if (base.pinned_workflows || layer.pinned_workflows) {
    const mergedPins = { ...(base.pinned_workflows ?? {}) };
    for (const [ref, pin] of Object.entries(layer.pinned_workflows ?? {})) {
      if (pin === null || pin === false || pin === "") {
        mergedPins[ref] = false;
      } else {
        mergedPins[ref] = String(pin);
      }
    }
    merged.pinned_workflows = mergedPins;
  }
  return merged;
}

function mergeSpec(defaults, repo, profiles = {}) {
  const profileName = repo.profile ?? defaults.profile ?? null;
  let profile = null;
  if (profileName) {
    profile = profiles[profileName];
    if (!profile) {
      throw new Error(`Unknown profile "${profileName}" referenced by repo "${repo.name ?? "defaults"}"`);
    }
  }
  let merged = applyLayer({}, defaults);
  merged = applyLayer(merged, profile);
  merged = applyLayer(merged, repo);
  return merged;
}

function normalizeList(val) {
  if (Array.isArray(val)) return [...val].sort();
  return val == null ? [] : [val];
}

function listsEqual(a, b) {
  const na = normalizeList(a);
  const nb = normalizeList(b);
  return na.length === nb.length && na.every((v, i) => v === nb[i]);
}

function formatYamlScalar(val) {
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const s = String(val);
  if (s === "" || /[:#]/.test(s) || /^[\s{\[\*&!|>'"%@`]/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

/** Match a workflow stem (e.g. "cron-fleet-audit") against exact or `*` glob patterns (e.g. "cron-*"). */
export function workflowMatchesPattern(stem, pattern) {
  const cleanPattern = String(pattern).replace(/\.(ya?ml)$/i, "");
  if (!cleanPattern.includes("*")) return stem === cleanPattern;
  const escaped = cleanPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(stem);
}

/** Read a ref file strictly contained under specDir (rejects `..` traversal, symlinks escaping specDir, directories, and missing files). */
export function readContainedSpecFile(specDir, refName) {
  const realBase = fs.realpathSync(specDir);
  const candidate = path.resolve(realBase, refName);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Referenced file "${refName}" does not exist under ${specDir}`);
  }
  const realTarget = fs.realpathSync(candidate);
  const rel = path.relative(realBase, realTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Referenced file "${refName}" escapes spec directory ${specDir}`);
  }
  if (!fs.statSync(realTarget).isFile()) {
    throw new Error(`Referenced file "${refName}" is not a regular file`);
  }
  return fs.readFileSync(realTarget, "utf-8");
}

/**
 * Inspect and optionally update the top-level `concurrency:` block of a Forgejo
 * Actions workflow YAML without disturbing comments or job definitions.
 */
export function reconcileWorkflowConcurrencyContent(yamlText, policy) {
  const wantGroup = String(policy.group);
  const rawCancel = policy["cancel-in-progress"] ?? policy.cancel_in_progress ?? false;
  const wantCancel =
    typeof rawCancel === "boolean"
      ? rawCancel
      : rawCancel === "true"
        ? true
        : rawCancel === "false"
          ? false
          : String(rawCancel);
  const desiredBlock = [
    "concurrency:",
    `  group: ${formatYamlScalar(wantGroup)}`,
    `  cancel-in-progress: ${formatYamlScalar(wantCancel)}`,
  ];

  const hasTrailingNewline = yamlText.endsWith("\n");
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  if (hasTrailingNewline) lines.pop();

  let concStart = -1;
  let concEnd = -1;
  let nameEndIdx = -1;
  let docSepIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripComment(lines[i]);
    const trimmed = cleaned.trim();
    if (trimmed === "") continue;
    const indent = cleaned.search(/\S/);
    if (indent === 0) {
      if (trimmed === "---" && docSepIdx === -1 && i === 0) {
        docSepIdx = i;
        continue;
      }
      const kv = splitKeyVal(trimmed);
      if (kv) {
        if (kv[0] === "name" && nameEndIdx === -1) {
          let end = i;
          if (/^[>|][-+]?$/.test(kv[1]) || kv[1] === "") {
            let j = i + 1;
            while (j < lines.length) {
              const c = stripComment(lines[j]);
              if (c.trim() !== "" && c.search(/\S/) === 0) break;
              j++;
            }
            end = j - 1;
            while (end > i && stripComment(lines[end]).trim() === "") end--;
          }
          nameEndIdx = end;
        }
        if (kv[0] === "concurrency" && concStart === -1) {
          concStart = i;
          let j = i + 1;
          while (j < lines.length) {
            const c = stripComment(lines[j]);
            if (c.trim() !== "" && c.search(/\S/) === 0) break;
            j++;
          }
          // Preserve trailing blank and comment-only lines belonging to the next section
          let end = j;
          while (end > concStart + 1 && stripComment(lines[end - 1]).trim() === "") end--;
          concEnd = end;
          break;
        }
      }
    }
  }

  if (concStart !== -1) {
    let existingGroup = null;
    let existingCancel = null;
    for (let i = concStart + 1; i < concEnd; i++) {
      const cleaned = stripComment(lines[i]);
      if (cleaned.trim() === "") continue;
      const kv = splitKeyVal(cleaned.trim());
      if (!kv) continue;
      if (kv[0] === "group") existingGroup = parseScalar(kv[1]);
      if (kv[0] === "cancel-in-progress") existingCancel = parseScalar(kv[1]);
    }
    const existingGroupStr = existingGroup == null ? null : String(existingGroup);
    if (existingGroupStr === wantGroup && existingCancel === wantCancel) {
      return { status: "in_sync", content: yamlText };
    }
    const updated = [...lines.slice(0, concStart), ...desiredBlock, ...lines.slice(concEnd)];
    return { status: "drifted", content: updated.join("\n") + "\n" };
  }

  const insertAt = nameEndIdx !== -1 ? nameEndIdx + 1 : docSepIdx !== -1 ? docSepIdx + 1 : 0;
  const updated = [...lines.slice(0, insertAt), ...desiredBlock, ...lines.slice(insertAt)];
  return { status: "missing", content: updated.join("\n") + "\n" };
}

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]\d*|\d+[+-]?)?$/;

function tryParseHttpUrl(raw) {
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeTrustedHost(entry) {
  const s = String(entry ?? "").trim();
  if (!s) return null;
  const parsed = tryParseHttpUrl(s);
  if (parsed) return parsed.host.toLowerCase();
  const hostOnly = s.replace(/\/+$/, "").toLowerCase();
  return /^[a-z0-9.-]+(?::\d+)?$/.test(hostOnly) ? hostOnly : null;
}

/**
 * Filter active `pinned_workflows` entries and enforce strict 40-character
 * lowercase hex commit SHAs.
 */
export function normalizePinnedWorkflows(pinnedWorkflows = {}) {
  const entries = [];
  for (const [rawTarget, rawPin] of Object.entries(pinnedWorkflows ?? {})) {
    if (rawPin === false || rawPin === null || rawPin === undefined) continue;
    const pin = String(rawPin).trim();
    if (pin === "") continue;
    if (!FULL_COMMIT_SHA_RE.test(pin)) {
      throw new Error(
        `Invalid pinned_workflows SHA for "${rawTarget}": "${pin}" (expected a 40-character lowercase hex commit SHA)`
      );
    }
    const target = rawTarget.trim().replace(/^\/+|\/+$/g, "");
    if (!target) {
      throw new Error(`Invalid pinned_workflows target: "${rawTarget}"`);
    }
    entries.push([target, pin]);
  }
  return entries;
}

/**
 * Detect whether a YAML line opens a block scalar (`|`, `>`, `|-`, `>-`, etc.)
 * and return the parent indentation column whose children belong to the scalar.
 */
function detectBlockScalarIndent(line) {
  const cleaned = stripComment(line);
  if (cleaned.trim() === "") return null;

  const seqScalar = cleaned.match(/^(\s*)-\s+([|>](?:[+-]\d*|\d+[+-]?)?)\s*$/);
  if (seqScalar) return seqScalar[1].length;

  const leadMatch = cleaned.match(/^(\s*(?:-\s+)*)/);
  const keyIndent = leadMatch ? leadMatch[1].length : 0;
  const afterLead = cleaned.slice(keyIndent);
  const kv = splitKeyVal(afterLead);
  if (kv && BLOCK_SCALAR_HEADER_RE.test(kv[1])) {
    return keyIndent;
  }
  return null;
}

/**
 * Inspect and optionally update `uses: <target>@<ref>` references in a workflow
 * YAML for both reusable workflows (`jobs.<id>.uses`) and composite actions
 * (`steps[].uses`), preserving list markers, quoting, and inline comments.
 *
 * Skips YAML multiline block scalars (`run: |`, `run: >-`, etc.) so shell
 * scripts containing `uses:` strings are never rewritten. Bare `<owner>/<repo>`
 * pin keys match only bare local refs or explicitly trusted hostnames passed
 * via `options.trustedHosts`; arbitrary external hostnames are never rewritten.
 */
export function reconcilePinnedWorkflowsContent(yamlText, pinnedWorkflows = {}, options = {}) {
  const activePins = normalizePinnedWorkflows(pinnedWorkflows);

  if (activePins.length === 0) {
    return { status: "in_sync", content: yamlText, drifted: [] };
  }

  const trustedHosts = new Set();
  for (const hostEntry of options?.trustedHosts ?? []) {
    const normalized = normalizeTrustedHost(hostEntry);
    if (normalized) trustedHosts.add(normalized);
  }

  const compiledPins = activePins.map(([pinKey, wantPin]) => {
    const pinUrl = tryParseHttpUrl(pinKey);
    return {
      pinKey,
      wantPin,
      pinUrl,
      pinUrlPath: pinUrl ? pinUrl.pathname.replace(/^\/+|\/+$/g, "") : null,
    };
  });

  const hasTrailingNewline = yamlText.endsWith("\n");
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  if (hasTrailingNewline) lines.pop();

  const drifted = [];
  let blockScalarIndent = null;

  const updated = lines.map((line) => {
    if (blockScalarIndent !== null) {
      if (line.trim() === "") return line;
      const indent = line.search(/\S/);
      if (indent > blockScalarIndent) return line;
      blockScalarIndent = null;
    }

    const nextBlockIndent = detectBlockScalarIndent(line);
    if (nextBlockIndent !== null) {
      blockScalarIndent = nextBlockIndent;
      return line;
    }

    const match = line.match(/^(\s*(?:-\s+)?)uses:\s+(.+?)\s*$/);
    if (!match) return line;
    const prefix = match[1];
    const rest = match[2];
    const withoutComment = stripComment(rest);
    const commentSuffix = rest.slice(withoutComment.length);
    const rawVal = withoutComment.trim();
    if (!rawVal) return line;

    let quote = "";
    let val = rawVal;
    if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      quote = rawVal[0];
      val = rawVal.slice(1, -1);
    }

    const atIdx = val.lastIndexOf("@");
    if (atIdx <= 0) return line;
    const refTarget = val.slice(0, atIdx);
    const currentPin = val.slice(atIdx + 1);
    const refUrl = tryParseHttpUrl(refTarget);
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(refTarget);

    let matchedPin = null;
    for (const pin of compiledPins) {
      if (pin.pinUrl) {
        if (
          refUrl &&
          refUrl.protocol === pin.pinUrl.protocol &&
          refUrl.host.toLowerCase() === pin.pinUrl.host.toLowerCase() &&
          refUrl.search === "" &&
          refUrl.hash === "" &&
          refUrl.pathname.replace(/^\/+|\/+$/g, "") === pin.pinUrlPath
        ) {
          matchedPin = pin;
          break;
        }
      } else if (refUrl) {
        if (
          trustedHosts.has(refUrl.host.toLowerCase()) &&
          refUrl.search === "" &&
          refUrl.hash === "" &&
          refUrl.pathname.replace(/^\/+|\/+$/g, "") === pin.pinKey
        ) {
          matchedPin = pin;
          break;
        }
      } else if (!hasScheme && refTarget.replace(/^\/+|\/+$/g, "") === pin.pinKey) {
        matchedPin = pin;
        break;
      }
    }

    if (!matchedPin) return line;
    if (currentPin === matchedPin.wantPin) return line;

    drifted.push({ ref: matchedPin.pinKey, from: currentPin, to: matchedPin.wantPin });
    const nextVal = `${refTarget}@${matchedPin.wantPin}`;
    return `${prefix}uses: ${quote}${nextVal}${quote}${commentSuffix}`;
  });

  if (drifted.length === 0) {
    return { status: "in_sync", content: yamlText, drifted: [] };
  }
  return { status: "drifted", content: updated.join("\n") + (hasTrailingNewline ? "\n" : ""), drifted };
}

async function reconcileRepo(baseUrl, token, spec, currentUser, mode, specDir) {
  const { owner, name } = spec;
  const rp = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const defaultBranch = spec.default_branch ?? "main";
  const result = { repo: `${owner}/${name}`, drift: [], warnings: [], actions: [], status: "in_sync" };

  let repo = await api(baseUrl, token, "GET", rp, null, true);
  if (repo === null) {
    result.drift.push("repo_missing");
    if (mode !== "reconcile") {
      result.status = "drift_detected";
      return result;
    }
    const createPath =
      owner === currentUser ? "/user/repos" : `/admin/users/${encodeURIComponent(owner)}/repos`;
    repo = await api(baseUrl, token, "POST", createPath, {
      name,
      description: spec.description ?? "",
      private: Boolean(spec.private ?? false),
      auto_init: true,
      default_branch: defaultBranch,
      readme: "Default",
    });
    result.actions.push("created_repo");
  }

  // 1. Repository settings
  const desiredSettings = {
    description: spec.description ?? "",
    private: Boolean(spec.private ?? false),
    default_branch: defaultBranch,
    has_actions: Boolean(spec.has_actions ?? true),
  };
  const patch = Object.fromEntries(
    Object.entries(desiredSettings).filter(([k, v]) => repo[k] !== v)
  );
  if (Object.keys(patch).length > 0) {
    const keys = Object.keys(patch).sort().join(",");
    result.drift.push(`repo_settings:${keys}`);
    if (mode === "reconcile") {
      await api(baseUrl, token, "PATCH", rp, patch);
      result.actions.push(`updated_repo_settings:${keys}`);
    }
  }

  // 2. Managed files (inline `files` + relative `file_refs` strictly contained under specDir)
  const managedFiles = { ...(spec.files ?? {}) };
  for (const [relPath, refName] of Object.entries(spec.file_refs ?? {})) {
    managedFiles[relPath] = readContainedSpecFile(specDir, refName);
  }

  for (const [relPath, desired] of Object.entries(managedFiles)) {
    const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
    const ep = `${rp}/contents/${encodedRel}`;
    const existing = await api(
      baseUrl,
      token,
      "GET",
      `${ep}?ref=${encodeURIComponent(defaultBranch)}`,
      null,
      true
    );
    if (existing === null) {
      result.drift.push(`file:${relPath}_missing`);
      if (mode === "reconcile") {
        await api(baseUrl, token, "POST", ep, {
          branch: defaultBranch,
          content: Buffer.from(desired, "utf-8").toString("base64"),
          message: `chore: seed ${relPath} via Foundry reconciler`,
        });
        result.actions.push(`created_file:${relPath}`);
      }
    } else {
      const actual = Buffer.from(existing.content ?? "", "base64").toString("utf-8");
      if (actual !== desired) {
        result.drift.push(`file:${relPath}_drifted`);
        if (mode === "reconcile") {
          await api(baseUrl, token, "PUT", ep, {
            branch: defaultBranch,
            content: Buffer.from(desired, "utf-8").toString("base64"),
            message: `chore: reconcile ${relPath} via Foundry reconciler`,
            sha: existing.sha,
          });
          result.actions.push(`updated_file:${relPath}`);
        }
      }
    }
  }

  // 2a. Seed-once files (inline `seed_files` + strictly contained `seed_file_refs`; create if missing, never overwrite)
  const seedFiles = { ...(spec.seed_files ?? {}) };
  for (const [relPath, refName] of Object.entries(spec.seed_file_refs ?? {})) {
    seedFiles[relPath] = readContainedSpecFile(specDir, refName);
  }
  for (const [relPath, desired] of Object.entries(seedFiles)) {
    const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
    const ep = `${rp}/contents/${encodedRel}`;
    const existing = await api(
      baseUrl,
      token,
      "GET",
      `${ep}?ref=${encodeURIComponent(defaultBranch)}`,
      null,
      true
    );
    if (existing === null) {
      result.drift.push(`seed_file:${relPath}_missing`);
      if (mode === "reconcile") {
        try {
          await api(baseUrl, token, "POST", ep, {
            branch: defaultBranch,
            content: Buffer.from(String(desired), "utf-8").toString("base64"),
            message: `chore: seed ${relPath} via Foundry reconciler`,
          });
          result.actions.push(`seeded_file:${relPath}`);
        } catch (err) {
          result.warnings.push(`seed_file_blocked:${relPath} (${err.message})`);
        }
      }
    }
  }

  // 2b. Repository labels (used by issue templates for DAG routing)
  const desiredLabels = spec.labels ?? [];
  if (desiredLabels.length > 0) {
    const existingList = (await api(baseUrl, token, "GET", `${rp}/labels`)) ?? [];
    const existingNames = new Set(existingList.map((l) => l.name));
    for (const lbl of desiredLabels) {
      if (!existingNames.has(lbl.name)) {
        result.drift.push(`label:${lbl.name}_missing`);
        if (mode === "reconcile") {
          await api(baseUrl, token, "POST", `${rp}/labels`, {
            name: lbl.name,
            color: lbl.color ?? "#1d76db",
            description: lbl.description ?? "",
          });
          result.actions.push(`created_label:${lbl.name}`);
        }
      }
    }
  }

  // 3. Branch protections (single `branch_protection` + additional `branch_protections` rules)
  const desiredBps = mergeByKey(
    spec.branch_protection ? [spec.branch_protection] : [],
    spec.branch_protections ?? [],
    (bp) => bp.rule_name ?? bp.branch_name ?? defaultBranch
  );
  if (desiredBps.length > 0) {
    const existingBps = (await api(baseUrl, token, "GET", `${rp}/branch_protections`)) ?? [];
    for (const bpSpec of desiredBps) {
      const ruleName = bpSpec.rule_name ?? bpSpec.branch_name ?? defaultBranch;
      const bpPayload = {
        ...bpSpec,
        branch_name: bpSpec.branch_name ?? ruleName,
        rule_name: ruleName,
      };
      const existingBp =
        existingBps.find((bp) => bp.rule_name === ruleName || bp.branch_name === ruleName) ?? null;
      if (existingBp === null) {
        result.drift.push(`branch_protection_missing:${ruleName}`);
        if (mode === "reconcile") {
          await api(baseUrl, token, "POST", `${rp}/branch_protections`, bpPayload);
          result.actions.push(`created_branch_protection:${ruleName}`);
        }
      } else {
        const driftedKeys = Object.entries(bpSpec)
          .filter(([k, want]) => {
            if (k === "branch_name" || k === "rule_name") return false;
            return Array.isArray(want) ? !listsEqual(existingBp[k], want) : existingBp[k] !== want;
          })
          .map(([k]) => k)
          .sort();
        if (driftedKeys.length > 0) {
          const keys = driftedKeys.join(",");
          result.drift.push(`branch_protection_drifted:${ruleName}:${keys}`);
          if (mode === "reconcile") {
            const bpPath = `${rp}/branch_protections/${encodeURIComponent(ruleName)}`;
            await api(baseUrl, token, "PATCH", bpPath, bpPayload);
            result.actions.push(`updated_branch_protection:${ruleName}:${keys}`);
          }
        }
      }
    }
  }

  // 4. Tag protections (enforce release, hotfix, and workshop revision tag immutability)
  const desiredTps = spec.tag_protections ?? [];
  if (desiredTps.length > 0) {
    const existingTps = (await api(baseUrl, token, "GET", `${rp}/tag_protections`)) ?? [];
    for (const tpSpec of desiredTps) {
      const pattern = tpSpec.name_pattern;
      if (!pattern) continue;
      const tpPayload = {
        name_pattern: pattern,
        whitelist_usernames: tpSpec.whitelist_usernames ?? [],
        whitelist_teams: tpSpec.whitelist_teams ?? [],
      };
      const existingTp = existingTps.find((tp) => tp.name_pattern === pattern) ?? null;
      if (existingTp === null) {
        result.drift.push(`tag_protection_missing:${pattern}`);
        if (mode === "reconcile") {
          await api(baseUrl, token, "POST", `${rp}/tag_protections`, tpPayload);
          result.actions.push(`created_tag_protection:${pattern}`);
        }
      } else {
        const driftedKeys = ["whitelist_usernames", "whitelist_teams"].filter(
          (k) => !listsEqual(existingTp[k], tpPayload[k])
        );
        if (driftedKeys.length > 0) {
          const keys = driftedKeys.join(",");
          result.drift.push(`tag_protection_drifted:${pattern}:${keys}`);
          if (mode === "reconcile") {
            await api(baseUrl, token, "PATCH", `${rp}/tag_protections/${existingTp.id}`, tpPayload);
            result.actions.push(`updated_tag_protection:${pattern}:${keys}`);
          }
        }
      }
    }
  }

  // 5. Actions variables (non-secret workflow defaults like CI_RUNNER, FOUNDRY_S3_BUCKET)
  const desiredVars = spec.actions_variables ?? {};
  for (const [varName, rawVal] of Object.entries(desiredVars)) {
    if (rawVal === undefined || rawVal === null) continue;
    const wantVal = String(rawVal);
    const vp = `${rp}/actions/variables/${encodeURIComponent(varName)}`;
    const existingVar = await api(baseUrl, token, "GET", vp, null, true);
    if (existingVar === null) {
      result.drift.push(`actions_var_missing:${varName}`);
      if (mode === "reconcile") {
        await api(baseUrl, token, "POST", vp, { name: varName, value: wantVal });
        result.actions.push(`created_actions_var:${varName}`);
      }
    } else if (String(existingVar.data ?? existingVar.value ?? "") !== wantVal) {
      result.drift.push(`actions_var_drifted:${varName}`);
      if (mode === "reconcile") {
        await api(baseUrl, token, "PUT", vp, { name: varName, value: wantVal });
        result.actions.push(`updated_actions_var:${varName}`);
      }
    }
  }

  // 6a. Pinned workflow SHAs (audit & open/update a single PR advancing stale or @main refs)
  const pinnedWorkflows = spec.pinned_workflows ?? {};
  const pinnedEntries = Object.entries(pinnedWorkflows).filter(([, sha]) => typeof sha === "string" && sha.trim());
  if (pinnedEntries.length > 0) {
    const wfEntries = await api(
      baseUrl,
      token,
      "GET",
      `${rp}/contents/.forgejo/workflows?ref=${encodeURIComponent(defaultBranch)}`,
      null,
      true
    );
    const pinWfFiles = Array.isArray(wfEntries)
      ? wfEntries.filter((e) => e.type === "file" && /\.ya?ml$/i.test(e.name))
      : [];
    const pinBranch = "chore/foundry-reconcile-workflow-pins";
    const updates = [];

    for (const wf of pinWfFiles) {
      const fileObj = await api(
        baseUrl,
        token,
        "GET",
        `${rp}/contents/.forgejo/workflows/${encodeURIComponent(wf.name)}?ref=${encodeURIComponent(defaultBranch)}`,
        null,
        true
      );
      if (!fileObj?.content) continue;
      const original = Buffer.from(fileObj.content.replace(/\s+/g, ""), "base64").toString("utf8");
      let updated = original;
      for (const [wfRef, rawSha] of pinnedEntries) {
        const wantSha = rawSha.trim();
        const escapedRef = wfRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(uses:\\s*(?:https?:\\/\\/[^\\s/]+\\/)?${escapedRef}@)([^\\s#]+)`, "g");
        let driftedThisRef = false;
        updated = updated.replace(re, (match, prefix, curRef) => {
          if (curRef === wantSha) return match;
          driftedThisRef = true;
          return `${prefix}${wantSha}`;
        });
        if (driftedThisRef) {
          result.drift.push(`workflow_pin_drifted:${wf.name}:${wfRef}`);
        }
      }
      if (updated !== original) {
        updates.push({ name: wf.name, path: `.forgejo/workflows/${wf.name}`, content: updated });
      }
    }

    if (mode === "reconcile" && updates.length > 0) {
      const existingBranch = await api(
        baseUrl,
        token,
        "GET",
        `${rp}/branches/${encodeURIComponent(pinBranch)}`,
        null,
        true
      );
      if (!existingBranch) {
        await api(baseUrl, token, "POST", `${rp}/branches`, {
          new_branch_name: pinBranch,
          old_branch_name: defaultBranch,
        });
      }
      for (const u of updates) {
        const branchFile = await api(
          baseUrl,
          token,
          "GET",
          `${rp}/contents/${u.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(pinBranch)}`,
          null,
          true
        );
        const curBranchText = branchFile?.content
          ? Buffer.from(branchFile.content.replace(/\s+/g, ""), "base64").toString("utf8")
          : "";
        if (curBranchText !== u.content) {
          await api(baseUrl, token, "PUT", `${rp}/contents/${u.path.split("/").map(encodeURIComponent).join("/")}`, {
            branch: pinBranch,
            content: Buffer.from(u.content, "utf8").toString("base64"),
            sha: branchFile?.sha,
            message: `chore(ci): update pinned workflow SHA in ${u.name}`,
          });
          result.actions.push(`updated_workflow_pin_branch:${u.name}`);
        }
      }
      const openPrs = (await api(baseUrl, token, "GET", `${rp}/pulls?state=open&limit=50`)) ?? [];
      const existingPr = openPrs.find((p) => p?.head?.ref === pinBranch) ?? null;
      if (!existingPr) {
        const pr = await api(baseUrl, token, "POST", `${rp}/pulls`, {
          title: "chore(ci): update pinned workflow SHAs",
          head: pinBranch,
          base: defaultBranch,
          body: "Automated workflow SHA pin update by Foundry `reconcile-repos.mjs`.",
        });
        result.actions.push(`opened_workflow_pin_pr:#${pr?.number ?? "?"}`);
      }
    }
  }

  // 6b. Workflow allowlist & concurrency policies (standard <agent,validate,release,cron-*> workflows)
  const allowedPatterns = Array.isArray(spec.allowed_workflows)
    ? [
        ...new Set([
          ...spec.allowed_workflows.map((w) => String(w).replace(/\.(ya?ml)$/i, "")),
          ...(spec.extra_allowed_workflows ?? []).map((w) => String(w).replace(/\.(ya?ml)$/i, "")),
        ]),
      ]
    : null;
  const desiredWc = spec.workflow_concurrency ?? {};
  const hasWildcardWc = Object.keys(desiredWc).some((k) => k.includes("*"));
  const activePins = normalizePinnedWorkflows(spec.pinned_workflows);
  const hasPinnedWorkflows = activePins.length > 0;
  const trustedWorkflowHosts = [baseUrl, ...(spec.trusted_workflow_hosts ?? [])];

  let wfFiles = [];
  if (allowedPatterns !== null || hasWildcardWc || hasPinnedWorkflows) {
    const wfDir = await api(
      baseUrl,
      token,
      "GET",
      `${rp}/contents/.forgejo/workflows?ref=${encodeURIComponent(defaultBranch)}`,
      null,
      true
    );
    if (Array.isArray(wfDir)) {
      wfFiles = wfDir.filter((e) => e?.type === "file" && /\.(ya?ml)$/i.test(e.name ?? ""));
    }
  }

  if (allowedPatterns !== null) {
    for (const entry of wfFiles) {
      const stem = entry.name.replace(/\.(ya?ml)$/i, "");
      if (!allowedPatterns.some((pat) => workflowMatchesPattern(stem, pat))) {
        const relPath = `.forgejo/workflows/${entry.name}`;
        result.drift.push(`workflow_disallowed:${relPath}`);
        if (mode === "reconcile" && Boolean(spec.prune_disallowed_workflows)) {
          const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
          try {
            await api(baseUrl, token, "DELETE", `${rp}/contents/${encodedRel}`, {
              branch: defaultBranch,
              message: `chore: prune disallowed workflow ${relPath} via Foundry reconciler`,
              sha: entry.sha,
            });
            result.actions.push(`deleted_workflow:${relPath}`);
          } catch (err) {
            result.warnings.push(`workflow_prune_blocked:${relPath} (${err.message})`);
          }
        } else {
          result.warnings.push(
            `workflow_disallowed:${relPath} (for scheduled jobs rename to cron-${stem}.yaml, otherwise add "${stem}" to extra_allowed_workflows in repos.yaml)`
          );
        }
      }
    }
  }

  // Resolve exact + wildcard workflow_concurrency targets (exact match & false tombstones take precedence over glob)
  const excludedStems = new Set(
    Object.entries(desiredWc)
      .filter(([k, v]) => !k.includes("*") && (v === false || v === null))
      .map(([k]) => k.replace(/\.(ya?ml)$/i, ""))
  );
  const wcTargets = new Map();
  for (const [wfKey, policy] of Object.entries(desiredWc)) {
    if (!policy || typeof policy !== "object" || !policy.group) continue;
    if (wfKey.includes("*")) {
      for (const entry of wfFiles) {
        const stem = entry.name.replace(/\.(ya?ml)$/i, "");
        if (excludedStems.has(stem)) continue;
        if (workflowMatchesPattern(stem, wfKey)) {
          const relPath = `.forgejo/workflows/${entry.name}`;
          if (!wcTargets.has(relPath)) wcTargets.set(relPath, policy);
        }
      }
    } else {
      const candidates = /\.(ya?ml)$/i.test(wfKey)
        ? [wfKey.includes("/") ? wfKey : `.forgejo/workflows/${wfKey}`]
        : [`.forgejo/workflows/${wfKey}.yaml`, `.forgejo/workflows/${wfKey}.yml`];
      for (const relPath of candidates) {
        const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
        const ep = `${rp}/contents/${encodedRel}`;
        const res = await api(
          baseUrl,
          token,
          "GET",
          `${ep}?ref=${encodeURIComponent(defaultBranch)}`,
          null,
          true
        );
        if (res !== null) {
          wcTargets.set(relPath, { ...policy, _existing: res });
          break;
        }
      }
    }
  }

  const canWriteWorkflows = Boolean(spec.reconcile_workflow_files);
  const inspectedWorkflows = new Map();
  for (const [foundPath, policy] of wcTargets.entries()) {
    const encodedRel = foundPath.split("/").map(encodeURIComponent).join("/");
    const ep = `${rp}/contents/${encodedRel}`;
    const existing =
      policy._existing ??
      (await api(baseUrl, token, "GET", `${ep}?ref=${encodeURIComponent(defaultBranch)}`, null, true));
    if (existing === null) continue;
    inspectedWorkflows.set(foundPath, { existing, policy });
  }
  if (hasPinnedWorkflows) {
    for (const entry of wfFiles) {
      const foundPath = `.forgejo/workflows/${entry.name}`;
      if (inspectedWorkflows.has(foundPath)) continue;
      const encodedRel = foundPath.split("/").map(encodeURIComponent).join("/");
      const ep = `${rp}/contents/${encodedRel}`;
      const existing = await api(
        baseUrl,
        token,
        "GET",
        `${ep}?ref=${encodeURIComponent(defaultBranch)}`,
        null,
        true
      );
      if (existing === null) continue;
      inspectedWorkflows.set(foundPath, { existing, policy: null });
    }
  }

  for (const [foundPath, { existing, policy }] of inspectedWorkflows.entries()) {
    const encodedRel = foundPath.split("/").map(encodeURIComponent).join("/");
    const ep = `${rp}/contents/${encodedRel}`;
    let nextContent = Buffer.from(existing.content ?? "", "base64").toString("utf-8");
    let changed = false;
    const reasons = [];

    if (policy !== null) {
      const check = reconcileWorkflowConcurrencyContent(nextContent, policy);
      if (check.status !== "in_sync") {
        result.drift.push(`workflow_concurrency_${check.status}:${foundPath}`);
        nextContent = check.content;
        changed = true;
        reasons.push("concurrency policy");
        if (!(mode === "reconcile" && canWriteWorkflows)) {
          result.warnings.push(`workflow_concurrency_${check.status}:${foundPath}`);
        }
      }
    }

    if (hasPinnedWorkflows) {
      const pinCheck = reconcilePinnedWorkflowsContent(nextContent, spec.pinned_workflows, {
        trustedHosts: trustedWorkflowHosts,
      });
      if (pinCheck.status !== "in_sync") {
        for (const item of pinCheck.drifted) {
          result.drift.push(`workflow_pin_drifted:${foundPath}:${item.ref}`);
          if (!(mode === "reconcile" && canWriteWorkflows)) {
            result.warnings.push(
              `workflow_pin_drifted:${foundPath}:${item.ref} (${item.from} -> ${item.to})`
            );
          }
        }
        nextContent = pinCheck.content;
        changed = true;
        reasons.push("pinned workflow refs");
      }
    }

    if (changed && mode === "reconcile" && canWriteWorkflows) {
      try {
        await api(baseUrl, token, "PUT", ep, {
          branch: defaultBranch,
          content: Buffer.from(nextContent, "utf-8").toString("base64"),
          message: `chore: reconcile ${reasons.join(" and ")} in ${foundPath} via Foundry reconciler`,
          sha: existing.sha,
        });
        if (reasons.includes("concurrency policy")) {
          result.actions.push(`updated_workflow_concurrency:${foundPath}`);
        }
        if (reasons.includes("pinned workflow refs")) {
          result.actions.push(`updated_workflow_pins:${foundPath}`);
        }
      } catch (err) {
        result.warnings.push(`workflow_update_blocked:${foundPath} (${err.message})`);
      }
    }
  }

  if (result.warnings.length > 0) {
    result.status = mode === "reconcile" ? "reconciled_with_warnings" : "drift_detected";
  } else if (result.drift.length > 0) {
    result.status = mode === "reconcile" ? "reconciled" : "drift_detected";
  }
  return result;
}

async function main() {
  const { values } = parseArgs({
    options: {
      spec: { type: "string", default: process.env.REPOS_SPEC ?? "config/repos.json" },
      mode: { type: "string", default: process.env.RECONCILE_MODE ?? "reconcile" },
      url: { type: "string", default: process.env.FORGEJO_URL ?? "http://127.0.0.1:3000" },
      token: { type: "string", default: process.env.FORGEJO_TOKEN ?? "" },
      "fail-on-warnings": {
        type: "boolean",
        default: process.env.RECONCILE_FAIL_ON_WARNINGS === "true",
      },
    },
  });

  if (values.mode !== "reconcile" && values.mode !== "audit") {
    console.error(`ERROR: --mode must be "reconcile" or "audit", got "${values.mode}".`);
    process.exit(1);
  }
  if (!values.token) {
    console.error("ERROR: FORGEJO_TOKEN (or --token) is required.");
    process.exit(1);
  }

  const realSpec = fs.realpathSync(values.spec);
  const specDir = path.dirname(realSpec);
  const doc = loadSpecDoc(realSpec);
  const defaults = doc.defaults ?? {};
  const profiles = doc.profiles ?? {};
  const repos = (doc.repositories ?? []).map((r) => mergeSpec(defaults, r, profiles));
  if (repos.length === 0) {
    console.error(`ERROR: No repositories defined in ${values.spec}.`);
    process.exit(1);
  }

  const me = await api(values.url, values.token, "GET", "/user");
  const currentUser = me?.login ?? me?.username ?? "";
  if (!currentUser) {
    console.error("ERROR: Unable to determine authenticated Forgejo user.");
    process.exit(1);
  }

  const results = [];
  for (const r of repos) {
    results.push(await reconcileRepo(values.url, values.token, r, currentUser, values.mode, specDir));
  }

  const driftCount = results.filter((r) => r.drift.length > 0).length;
  const warningCount = results.reduce((n, r) => n + r.warnings.length, 0);
  const failOnWarnings =
    values["fail-on-warnings"] || Boolean(defaults.fail_on_drift_warnings);
  const isActions = Boolean(process.env.GITHUB_ACTIONS || process.env.FORGEJO_ACTIONS);

  console.log(
    `[foundry-reconcile] mode=${values.mode} user=${currentUser} repos=${results.length} drift=${driftCount} warnings=${warningCount}`
  );
  for (const r of results) {
    console.log(
      `  - ${r.repo}: status=${r.status} ` +
        `drift=[${r.drift.join(", ") || "none"}] ` +
        `warnings=[${r.warnings.join(", ") || "none"}] ` +
        `actions=[${r.actions.join(", ") || "none"}]`
    );
    for (const w of r.warnings) {
      if (isActions) console.log(`::warning title=${r.repo}::${w}`);
      else console.warn(`WARN [${r.repo}]: ${w}`);
    }
  }
  if ((values.mode === "audit" && driftCount > 0) || (failOnWarnings && warningCount > 0)) {
    process.exit(2);
  }
  process.exit(0);
}

export { applyLayer, mergeSpec, parseYaml };

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
