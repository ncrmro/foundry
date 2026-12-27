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
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * Standardize `runs-on: ${{ vars.CI_RUNNER || '...' }}` expressions in workflow YAML
 * to `runs-on: ${{ vars.CI_RUNNER }}` by stripping hardcoded string fallback defaults.
 */
export function standardizeCiRunnerRunsOn(content) {
  return content.replace(
    /(\bruns-on:\s*['"]?\$\{\{\s*vars\.CI_RUNNER)\s*\|\|\s*(?:'[^']*'|"[^"]*")(\s*\}\}['"]?)/g,
    "$1$2"
  );
}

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
  return merged;
}

export function mergeSpec(defaults, repo, profiles = {}) {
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

export async function reconcileRepo(baseUrl, token, spec, currentUser, mode, specDir) {
  const { owner, name } = spec;
  const rp = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const defaultBranch = spec.default_branch ?? "main";
  const result = { repo: `${owner}/${name}`, drift: [], actions: [], status: "in_sync" };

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

  // 2. Managed files (inline `files` + relative `file_refs` resolved from specDir)
  const managedFiles = { ...(spec.files ?? {}) };
  for (const [relPath, refName] of Object.entries(spec.file_refs ?? {})) {
    managedFiles[relPath] = fs.readFileSync(path.join(specDir, refName), "utf-8");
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

  // 6. Workflow file reconciliation (pinned workflow SHAs + runs-on vars.CI_RUNNER standardization)
  const pinnedWorkflows = spec.pinned_workflows ?? {};
  const pinnedEntries = Object.entries(pinnedWorkflows).filter(([, sha]) => typeof sha === "string" && sha.trim());
  const standardizeCiRunner = Boolean(spec.standardize_ci_runner || spec.reconcile_workflow_files);
  if (pinnedEntries.length > 0 || standardizeCiRunner) {
    const wfEntries = await api(
      baseUrl,
      token,
      "GET",
      `${rp}/contents/.forgejo/workflows?ref=${encodeURIComponent(defaultBranch)}`,
      null,
      true
    );
    const wfFiles = Array.isArray(wfEntries)
      ? wfEntries.filter((e) => e.type === "file" && /\.ya?ml$/i.test(e.name))
      : [];
    const pinBranch = "chore/foundry-reconcile-workflow-pins";
    const updates = [];

    for (const wf of wfFiles) {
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
      let hasPinDrift = false;
      let hasRunnerDrift = false;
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
          hasPinDrift = true;
          result.drift.push(`workflow_pin_drifted:${wf.name}:${wfRef}`);
        }
      }
      if (standardizeCiRunner) {
        const standardized = standardizeCiRunnerRunsOn(updated);
        if (standardized !== updated) {
          hasRunnerDrift = true;
          updated = standardized;
          result.drift.push(`workflow_ci_runner_drifted:${wf.name}`);
        }
      }
      if (updated !== original) {
        updates.push({
          name: wf.name,
          path: `.forgejo/workflows/${wf.name}`,
          content: updated,
          hasPinDrift,
          hasRunnerDrift,
        });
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
          const msg =
            u.hasPinDrift && u.hasRunnerDrift
              ? `chore(ci): reconcile workflow pins and CI_RUNNER in ${u.name}`
              : u.hasRunnerDrift
                ? `chore(ci): standardize runs-on to vars.CI_RUNNER in ${u.name}`
                : `chore(ci): update pinned workflow SHA in ${u.name}`;
          await api(baseUrl, token, "PUT", `${rp}/contents/${u.path.split("/").map(encodeURIComponent).join("/")}`, {
            branch: pinBranch,
            content: Buffer.from(u.content, "utf8").toString("base64"),
            sha: branchFile?.sha,
            message: msg,
          });
          result.actions.push(
            u.hasRunnerDrift && !u.hasPinDrift
              ? `updated_workflow_ci_runner_branch:${u.name}`
              : `updated_workflow_pin_branch:${u.name}`
          );
        }
      }
      const openPrs = (await api(baseUrl, token, "GET", `${rp}/pulls?state=open&limit=50`)) ?? [];
      const existingPr = openPrs.find((p) => p?.head?.ref === pinBranch) ?? null;
      if (!existingPr) {
        const anyPin = updates.some((u) => u.hasPinDrift);
        const anyRunner = updates.some((u) => u.hasRunnerDrift);
        const title =
          anyPin && anyRunner
            ? "chore(ci): reconcile pinned workflow SHAs and vars.CI_RUNNER"
            : anyRunner
              ? "chore(ci): standardize runs-on to vars.CI_RUNNER"
              : "chore(ci): update pinned workflow SHAs";
        const pr = await api(baseUrl, token, "POST", `${rp}/pulls`, {
          title,
          head: pinBranch,
          base: defaultBranch,
          body: "Automated workflow reconciliation by Foundry `reconcile-repos.mjs`.",
        });
        result.actions.push(`opened_workflow_pin_pr:#${pr?.number ?? "?"}`);
      }
    }
  }

  if (result.drift.length > 0) {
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
  console.log(
    `[foundry-reconcile] mode=${values.mode} user=${currentUser} repos=${results.length} drift=${driftCount}`
  );
  for (const r of results) {
    console.log(
      `  - ${r.repo}: status=${r.status} ` +
        `drift=[${r.drift.join(", ") || "none"}] ` +
        `actions=[${r.actions.join(", ") || "none"}]`
    );
  }
  process.exit(values.mode === "audit" && driftCount > 0 ? 2 : 0);
}

const isMain =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
