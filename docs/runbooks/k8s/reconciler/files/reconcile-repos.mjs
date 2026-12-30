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

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]\d*|\d+[+-]?)?$/;
const FULL_COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LEGACY_SETTING_KEYS = ["description", "private", "default_branch", "has_actions"];
const ALLOWED_TOP_LEVEL_KEYS = new Set(["profiles", "teams", "defaults", "organizations", "users", "repositories"]);
const ALLOWED_SCOPE_KEYS = new Set(["actions_variables", "delete_actions_variables"]);
const ACTIONS_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOGIN_RE = /^[a-z0-9][a-z0-9_.-]*$/i;
const VALID_TEAM_PERMISSIONS = new Set(["read", "write", "admin"]);
const TEAM_PERMISSION_RANK = { read: 1, write: 2, admin: 3 };
const VALID_UNIT_PERMISSIONS = new Set(["none", "read", "write", "admin", "owner"]);
const ALLOWED_TEAM_KEYS = new Set([
  "members",
  "permission",
  "description",
  "forgejo_team",
  "includes_all_repositories",
  "units_map",
  "codeowners_mode",
  "prune_members",
]);
const ALLOWED_CODEOWNERS_KEYS = new Set([
  "path",
  "delivery",
  "pr_fallback",
  "preserve_unmanaged",
  "rules",
]);
const ALLOWED_CODEOWNERS_RULE_KEYS = new Set(["pattern", "teams", "owners"]);
const CODEOWNERS_BEGIN = "# BEGIN FOUNDRY MANAGED CODEOWNERS";
const CODEOWNERS_END = "# END FOUNDRY MANAGED CODEOWNERS";
const DEFAULT_TEAM_UNITS = ["repo.code", "repo.issues", "repo.pulls", "repo.actions"];
const ALLOWED_LAYER_KEYS = new Set([
  "name",
  "owner",
  "profile",
  "object_format_name",
  "auto_init",
  "description",
  "private",
  "default_branch",
  "has_actions",
  "settings",
  "files",
  "file_refs",
  "collaborators",
  "teams",
  "codeowners",
  "seed_files",
  "seed_file_refs",
  "delivery",
  "labels",
  "branch_protection",
  "branch_protections",
  "tag_protections",
  "actions_variables",
  "delete_actions_variables",
  "allowed_workflows",
  "extra_allowed_workflows",
  "prune_disallowed_workflows",
  "single_cron_workflow",
  "reconcile_workflow_files",
  "workflow_concurrency",
  "pinned_workflows",
  "trusted_workflow_hosts",
  "fail_on_drift_warnings",
  "allow_unconfigured_signing_key",
  "required_signing_users",
  "audit",
]);

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function deepMergePlain(base, layer) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(layer)) return out;
  for (const [k, v] of Object.entries(layer)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMergePlain(out[k], v);
    } else if (isPlainObject(v)) {
      out[k] = deepMergePlain({}, v);
    } else if (Array.isArray(v)) {
      out[k] = [...v];
    } else {
      out[k] = v;
    }
  }
  return out;
}

function splitFlowList(inner, lineNo) {
  const items = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += inner[i + 1];
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "\\" && i + 1 < inner.length) {
        current += inner[i + 1];
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "[") {
      bracketDepth++;
      current += ch;
    } else if (ch === "]") {
      if (bracketDepth === 0) {
        throw new Error(`Unexpected "]" in YAML flow sequence at line ${lineNo}`);
      }
      bracketDepth--;
      current += ch;
    } else if (ch === "{") {
      braceDepth++;
      current += ch;
    } else if (ch === "}") {
      if (braceDepth === 0) {
        throw new Error(`Unexpected "}" in YAML flow sequence at line ${lineNo}`);
      }
      braceDepth--;
      current += ch;
    } else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed === "") {
        throw new Error(`Empty element in YAML flow sequence at line ${lineNo}`);
      }
      items.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }

  if (inSingle || inDouble) {
    throw new Error(`Unterminated quoted string in YAML flow sequence at line ${lineNo}`);
  }
  if (bracketDepth !== 0 || braceDepth !== 0) {
    throw new Error(`Unclosed nested bracket in YAML flow sequence at line ${lineNo}`);
  }
  const tail = current.trim();
  if (tail === "") {
    throw new Error(`Trailing comma in YAML flow sequence at line ${lineNo}`);
  }
  items.push(tail);
  return items;
}

function parseScalar(raw, lineNo = 0) {
  const s = raw.trim();
  const at = lineNo > 0 ? ` at line ${lineNo}` : "";
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;

  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new Error(`Unterminated double-quoted string${at}: ${s}`);
    }
    return JSON.parse(s);
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new Error(`Unterminated single-quoted string${at}: ${s}`);
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }

  if (s === "{}") return {};
  if (s.startsWith("{")) {
    throw new Error(`Unsupported YAML flow mapping${at}: ${s}; use block mappings or canonical JSON`);
  }
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) {
      throw new Error(`Unclosed YAML flow sequence${at}: ${s}`);
    }
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowList(inner, lineNo).map((item) => parseScalar(item, lineNo));
  }

  if (s.startsWith("&") || s.startsWith("*")) {
    throw new Error(`Unsupported YAML anchor or alias "${s}"${at}; expand values explicitly or use JSON`);
  }
  if (BLOCK_SCALAR_HEADER_RE.test(s) && s !== "|") {
    throw new Error(`Unsupported YAML block scalar "${s}"${at}; use "|" or canonical JSON`);
  }

  if (/^-?\d+$/.test(s)) {
    // Preserve 40/64-char all-digit commit SHAs, leading-zero identifiers, and unsafe integers as strings
    if (s.length === 40 || s.length === 64 || /^-?0\d+$/.test(s)) return s;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : s;
  }
  if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && ch === '"' && line[i - 1] === "\\") {
        let backslashes = 0;
        for (let b = i - 1; b >= 0 && line[b] === "\\"; b--) backslashes++;
        if (backslashes % 2 === 1) continue;
      }
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitKeyVal(text, lineNo = 0) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && text[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && text[i - 1] === "\\") {
        let backslashes = 0;
        for (let b = i - 1; b >= 0 && text[b] === "\\"; b--) backslashes++;
        if (backslashes % 2 === 1) continue;
      }
      inDouble = !inDouble;
    } else if (ch === ":" && !inSingle && !inDouble && (i + 1 === text.length || text[i + 1] === " ")) {
      const rawKey = text.slice(0, i).trim();
      const key =
        (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
          ? parseScalar(rawKey, lineNo)
          : rawKey;
      return [String(key), text.slice(i + 1).trim()];
    }
  }
  return null;
}

/**
 * Fail-closed zero-dependency YAML subset parser for declarative repo specs.
 * Rejects unsupported YAML features (`|-`, `>-`, `&`, `*`, `<<:`, flow maps `{...}`,
 * multi-document streams, tab indentation, and unparsed/mis-indented lines).
 */
export function parseYaml(src) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let idx = 0;

  function nextNonEmpty(start) {
    for (let i = start; i < lines.length; i++) {
      const rawLine = lines[i];
      const cleaned = stripComment(rawLine);
      if (cleaned.trim() !== "") {
        const leading = cleaned.match(/^\s*/)?.[0] ?? "";
        if (leading.includes("\t")) {
          throw new Error(`Invalid tab indentation in YAML at line ${i + 1}`);
        }
        return { i, indent: leading.length, text: cleaned.trim() };
      }
    }
    return null;
  }

  function assertSupportedValue(v, lineNo) {
    if (v === "|") return;
    if (BLOCK_SCALAR_HEADER_RE.test(v)) {
      throw new Error(`Unsupported YAML block scalar "${v}" at line ${lineNo}; use "|" or canonical JSON`);
    }
    if (v.startsWith("&") || v.startsWith("*")) {
      throw new Error(`Unsupported YAML anchor or alias "${v}" at line ${lineNo}; expand values explicitly or use JSON`);
    }
    if (v.startsWith("{") && v !== "{}") {
      throw new Error(`Unsupported YAML flow mapping at line ${lineNo}: ${v}; use block mappings or canonical JSON`);
    }
  }

  function parseBlock(minIndent) {
    const first = nextNonEmpty(idx);
    if (!first || first.indent < minIndent) return null;
    if (first.text === "---" || first.text === "...") {
      throw new Error(`Unsupported multi-document YAML marker "${first.text}" at line ${first.i + 1}`);
    }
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
      if (!cur) break;
      if (cur.indent > seqIndent) {
        throw new Error(`Unexpected indentation at line ${cur.i + 1}: expected ${seqIndent}, got ${cur.indent}`);
      }
      if (cur.indent < seqIndent) break;
      if (!(cur.text === "-" || cur.text.startsWith("- "))) break;

      const lineNo = cur.i + 1;
      idx = cur.i + 1;
      const afterDash = cur.text.slice(1);
      const rest = afterDash.trim();
      if (!rest) {
        arr.push(parseBlock(seqIndent + 1));
      } else {
        if (rest.startsWith("&") || rest.startsWith("*")) {
          throw new Error(`Unsupported YAML anchor or alias "${rest}" at line ${lineNo}`);
        }
        const kv = splitKeyVal(rest, lineNo);
        if (kv) {
          const [k, v] = kv;
          if (k === "<<") {
            throw new Error(`Unsupported YAML merge key "<<" at line ${lineNo}`);
          }
          const obj = {};
          const offsetInAfterDash = afterDash.search(/\S/);
          const itemIndent = cur.indent + 1 + (offsetInAfterDash >= 0 ? offsetInAfterDash : 1);
          assertSupportedValue(v, lineNo);
          if (v === "|") obj[k] = parseLiteral(itemIndent);
          else if (v === "") {
            const peek = nextNonEmpty(idx);
            if (peek && peek.indent === itemIndent && (peek.text === "-" || peek.text.startsWith("- "))) {
              obj[k] = parseSeq(itemIndent);
            } else {
              obj[k] = parseBlock(itemIndent + 1) ?? {};
            }
          } else {
            obj[k] = parseScalar(v, lineNo);
          }

          const extra = nextNonEmpty(idx);
          if (extra && extra.indent > seqIndent) {
            if (extra.indent !== itemIndent) {
              throw new Error(
                `Unexpected indentation in sequence mapping at line ${extra.i + 1}: expected ${itemIndent}, got ${extra.indent}`
              );
            }
            if (extra.text === "-" || extra.text.startsWith("- ")) {
              throw new Error(`Unexpected sequence item inside mapping at line ${extra.i + 1}`);
            }
            Object.assign(obj, parseMap(itemIndent));
          }
          arr.push(obj);
        } else {
          assertSupportedValue(rest, lineNo);
          if (rest === "|") arr.push(parseLiteral(seqIndent));
          else arr.push(parseScalar(rest, lineNo));
        }
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (true) {
      const cur = nextNonEmpty(idx);
      if (!cur) break;
      if (cur.indent > mapIndent) {
        throw new Error(`Unexpected indentation at line ${cur.i + 1}: expected ${mapIndent}, got ${cur.indent}`);
      }
      if (cur.indent < mapIndent) break;
      if (cur.text === "---" || cur.text === "...") {
        throw new Error(`Unsupported multi-document YAML marker "${cur.text}" at line ${cur.i + 1}`);
      }
      if (cur.text === "-" || cur.text.startsWith("- ")) {
        throw new Error(`Unexpected sequence item in mapping at line ${cur.i + 1}: ${cur.text}`);
      }
      const lineNo = cur.i + 1;
      const kv = splitKeyVal(cur.text, lineNo);
      if (!kv) throw new Error(`Invalid YAML mapping at line ${lineNo}: ${cur.text}`);
      const [k, v] = kv;
      if (k === "<<") {
        throw new Error(`Unsupported YAML merge key "<<" at line ${lineNo}`);
      }
      assertSupportedValue(v, lineNo);
      idx = cur.i + 1;
      if (v === "|") {
        obj[k] = parseLiteral(mapIndent);
      } else if (v === "") {
        const peek = nextNonEmpty(idx);
        if (peek && peek.indent === mapIndent && (peek.text === "-" || peek.text.startsWith("- "))) {
          obj[k] = parseSeq(mapIndent);
        } else {
          obj[k] = parseBlock(mapIndent + 1) ?? {};
        }
      } else {
        obj[k] = parseScalar(v, lineNo);
      }
    }
    return obj;
  }

  // Allow a single optional leading `---` document start marker
  const first = nextNonEmpty(idx);
  if (first && first.indent === 0 && first.text === "---") {
    idx = first.i + 1;
  }

  const result = parseBlock(0) ?? {};
  const trailing = nextNonEmpty(idx);
  if (trailing) {
    throw new Error(`Unparsed or mis-indented YAML at line ${trailing.i + 1}: ${trailing.text}`);
  }
  return result;
}

function validateLayer(layer, context) {
  if (!isPlainObject(layer)) {
    throw new Error(`Expected an object for ${context}`);
  }
  for (const key of Object.keys(layer)) {
    if (!ALLOWED_LAYER_KEYS.has(key)) {
      throw new Error(`Unknown config key "${key}" in ${context}`);
    }
  }
  if (layer.settings !== undefined && !isPlainObject(layer.settings)) {
    throw new Error(`"settings" must be an object in ${context}`);
  }
  if (layer.audit !== undefined && !isPlainObject(layer.audit)) {
    throw new Error(`"audit" must be an object in ${context}`);
  }
  if (layer.delivery !== undefined && layer.delivery !== "direct" && layer.delivery !== "pr") {
    throw new Error(`Invalid "delivery" value "${layer.delivery}" in ${context} (expected "direct" or "pr")`);
  }
  if (
    layer.object_format_name !== undefined &&
    layer.object_format_name !== "sha1" &&
    layer.object_format_name !== "sha256"
  ) {
    throw new Error(
      `Invalid "object_format_name" value "${layer.object_format_name}" in ${context} (expected "sha1" or "sha256")`
    );
  }
  for (const mapKey of [
    "files",
    "file_refs",
    "collaborators",
    "seed_files",
    "seed_file_refs",
    "actions_variables",
    "workflow_concurrency",
    "branch_protection",
    "pinned_workflows",
  ]) {
    if (layer[mapKey] !== undefined && !isPlainObject(layer[mapKey])) {
      throw new Error(`"${mapKey}" must be an object in ${context}`);
    }
  }
  for (const listKey of [
    "labels",
    "teams",
    "branch_protections",
    "tag_protections",
    "delete_actions_variables",
    "allowed_workflows",
    "extra_allowed_workflows",
    "trusted_workflow_hosts",
    "required_signing_users",
  ]) {
    if (layer[listKey] !== undefined && !Array.isArray(layer[listKey])) {
      throw new Error(`"${listKey}" must be an array in ${context}`);
    }
  }
  if (layer.single_cron_workflow !== undefined && typeof layer.single_cron_workflow !== "boolean") {
    throw new Error(`"single_cron_workflow" must be a boolean in ${context}`);
  }
  if (layer.teams !== undefined) {
    for (const t of layer.teams) {
      if (typeof t !== "string" || t.trim() === "") {
        throw new Error(`"teams" entries must be non-empty strings in ${context}`);
      }
    }
  }
  if (layer.codeowners !== undefined) {
    validateCodeownersConfig(layer.codeowners, `${context}.codeowners`);
  }
  if (layer.actions_variables !== undefined) {
    validateActionsVariablesMap(layer.actions_variables, `${context}.actions_variables`);
  }
  if (layer.delete_actions_variables !== undefined) {
    validateDeleteActionsVariablesList(
      layer.delete_actions_variables,
      `${context}.delete_actions_variables`
    );
  }
  if (layer.pinned_workflows !== undefined) {
    normalizePinnedWorkflows(layer.pinned_workflows);
  }
  if (layer.branch_protection !== undefined) {
    validateBranchProtectionSpec(layer.branch_protection, `${context}.branch_protection`);
  }
  if (layer.branch_protections !== undefined) {
    layer.branch_protections.forEach((bp, idx) => {
      validateBranchProtectionSpec(bp, `${context}.branch_protections[${idx}]`);
    });
  }
}

const BP_BOOLEAN_KEYS = [
  "apply_to_admins",
  "enable_push",
  "enable_push_whitelist",
  "enable_merge_whitelist",
  "enable_approvals_whitelist",
  "ignore_stale_approvals",
  "dismiss_stale_approvals",
  "block_on_rejected_reviews",
  "block_on_outdated_branch",
  "block_on_official_review_requests",
  "enable_status_check",
  "require_signed_commits",
];

const BP_STRING_KEYS = [
  "branch_name",
  "rule_name",
  "protected_file_patterns",
  "unprotected_file_patterns",
];

const BP_STRING_ARRAY_KEYS = [
  "push_whitelist_usernames",
  "merge_whitelist_usernames",
  "approvals_whitelist_username",
  "approvals_whitelist_teams",
  "status_check_contexts",
];

function validateBranchProtectionSpec(bp, context) {
  if (!isPlainObject(bp)) {
    throw new Error(`Expected an object for ${context}`);
  }
  for (const key of BP_BOOLEAN_KEYS) {
    if (bp[key] !== undefined && typeof bp[key] !== "boolean") {
      throw new Error(`"${key}" must be a boolean in ${context}`);
    }
  }
  if (bp.required_approvals !== undefined) {
    if (
      typeof bp.required_approvals !== "number" ||
      !Number.isInteger(bp.required_approvals) ||
      bp.required_approvals < 0
    ) {
      throw new Error(`"required_approvals" must be a non-negative integer in ${context}`);
    }
  }
  for (const key of BP_STRING_KEYS) {
    if (bp[key] !== undefined && typeof bp[key] !== "string") {
      throw new Error(`"${key}" must be a string in ${context}`);
    }
  }
  for (const key of BP_STRING_ARRAY_KEYS) {
    if (bp[key] !== undefined) {
      if (!Array.isArray(bp[key]) || bp[key].some((v) => typeof v !== "string")) {
        throw new Error(`"${key}" must be an array of strings in ${context}`);
      }
    }
  }
}

function validateTeamSpec(teamName, teamSpec, context) {
  if (!teamName || !LOGIN_RE.test(teamName)) {
    throw new Error(`Invalid team name "${teamName}" in ${context}`);
  }
  if (!isPlainObject(teamSpec)) {
    throw new Error(`Expected an object for ${context}`);
  }
  for (const key of Object.keys(teamSpec)) {
    if (!ALLOWED_TEAM_KEYS.has(key)) {
      throw new Error(`Unknown team key "${key}" in ${context}`);
    }
  }
  if (teamSpec.members !== undefined) {
    if (!Array.isArray(teamSpec.members)) {
      throw new Error(`"members" must be an array in ${context}`);
    }
    for (const member of teamSpec.members) {
      if (typeof member !== "string" || !LOGIN_RE.test(member)) {
        throw new Error(`Invalid member login "${member}" in ${context}.members`);
      }
    }
  }
  if (teamSpec.permission !== undefined && !VALID_TEAM_PERMISSIONS.has(teamSpec.permission)) {
    throw new Error(
      `Invalid "permission" value "${teamSpec.permission}" in ${context} (expected "read", "write", or "admin")`
    );
  }
  if (
    teamSpec.codeowners_mode !== undefined &&
    !["auto", "team", "members"].includes(teamSpec.codeowners_mode)
  ) {
    throw new Error(
      `Invalid "codeowners_mode" value "${teamSpec.codeowners_mode}" in ${context} (expected "auto", "team", or "members")`
    );
  }
  if (teamSpec.forgejo_team !== undefined && (typeof teamSpec.forgejo_team !== "string" || teamSpec.forgejo_team.trim() === "")) {
    throw new Error(`"forgejo_team" must be a non-empty string in ${context}`);
  }
  if (teamSpec.description !== undefined && typeof teamSpec.description !== "string") {
    throw new Error(`"description" must be a string in ${context}`);
  }
  for (const boolKey of ["includes_all_repositories", "prune_members"]) {
    if (teamSpec[boolKey] !== undefined && typeof teamSpec[boolKey] !== "boolean") {
      throw new Error(`"${boolKey}" must be a boolean in ${context}`);
    }
  }
  if (teamSpec.units_map !== undefined) {
    if (!isPlainObject(teamSpec.units_map)) {
      throw new Error(`"units_map" must be an object in ${context}`);
    }
    for (const [unit, perm] of Object.entries(teamSpec.units_map)) {
      if (!VALID_UNIT_PERMISSIONS.has(perm)) {
        throw new Error(`Invalid units_map permission "${perm}" for "${unit}" in ${context}`);
      }
    }
  }
}

function validateCodeownersConfig(cfg, context) {
  if (!isPlainObject(cfg)) {
    throw new Error(`Expected an object for ${context}`);
  }
  for (const key of Object.keys(cfg)) {
    if (!ALLOWED_CODEOWNERS_KEYS.has(key)) {
      throw new Error(`Unknown codeowners key "${key}" in ${context}`);
    }
  }
  if (cfg.path !== undefined) {
    if (typeof cfg.path !== "string" || cfg.path.trim() === "" || cfg.path.includes("..")) {
      throw new Error(`Invalid "path" value "${cfg.path}" in ${context}`);
    }
  }
  if (cfg.delivery !== undefined && cfg.delivery !== "direct" && cfg.delivery !== "pr") {
    throw new Error(`Invalid "delivery" value "${cfg.delivery}" in ${context} (expected "direct" or "pr")`);
  }
  for (const boolKey of ["pr_fallback", "preserve_unmanaged"]) {
    if (cfg[boolKey] !== undefined && typeof cfg[boolKey] !== "boolean") {
      throw new Error(`"${boolKey}" must be a boolean in ${context}`);
    }
  }
  if (cfg.rules !== undefined) {
    if (!Array.isArray(cfg.rules)) {
      throw new Error(`"rules" must be an array in ${context}`);
    }
    cfg.rules.forEach((rule, idx) => {
      const ruleCtx = `${context}.rules[${idx}]`;
      if (!isPlainObject(rule)) {
        throw new Error(`Expected an object for ${ruleCtx}`);
      }
      for (const k of Object.keys(rule)) {
        if (!ALLOWED_CODEOWNERS_RULE_KEYS.has(k)) {
          throw new Error(`Unknown codeowners rule key "${k}" in ${ruleCtx}`);
        }
      }
      if (typeof rule.pattern !== "string" || rule.pattern.trim() === "") {
        throw new Error(`Missing non-empty "pattern" in ${ruleCtx}`);
      }
      if (rule.teams !== undefined) {
        if (!Array.isArray(rule.teams)) {
          throw new Error(`"teams" must be an array in ${ruleCtx}`);
        }
        for (const t of rule.teams) {
          if (typeof t !== "string" || t.trim() === "") {
            throw new Error(`Invalid team name "${t}" in ${ruleCtx}.teams`);
          }
        }
      }
      if (rule.owners !== undefined) {
        if (!Array.isArray(rule.owners)) {
          throw new Error(`"owners" must be an array in ${ruleCtx}`);
        }
        for (const o of rule.owners) {
          if (typeof o !== "string" || !o.startsWith("@") || o.trim().length < 2) {
            throw new Error(`Invalid CODEOWNERS owner "${o}" in ${ruleCtx}.owners (must start with "@")`);
          }
        }
      }
    });
  }
}

function validateActionsVariablesMap(varsMap, context) {
  if (!isPlainObject(varsMap)) {
    throw new Error(`"actions_variables" must be an object in ${context}`);
  }
  for (const [varName, rawVal] of Object.entries(varsMap)) {
    if (!ACTIONS_VAR_NAME_RE.test(varName)) {
      throw new Error(`Invalid Actions variable name "${varName}" in ${context}`);
    }
    if (
      rawVal !== null &&
      rawVal !== undefined &&
      typeof rawVal !== "string" &&
      typeof rawVal !== "number" &&
      typeof rawVal !== "boolean"
    ) {
      throw new Error(
        `Actions variable "${varName}" must be a string, number, boolean, or null in ${context}`
      );
    }
  }
}

function validateDeleteActionsVariablesList(list, context) {
  if (!Array.isArray(list)) {
    throw new Error(`"delete_actions_variables" must be an array in ${context}`);
  }
  for (const item of list) {
    if (typeof item !== "string" || !ACTIONS_VAR_NAME_RE.test(item)) {
      throw new Error(`Invalid Actions variable name "${item}" in ${context}`);
    }
  }
}

function validateScopeSpec(scopeSpec, context) {
  if (!isPlainObject(scopeSpec)) {
    throw new Error(`Expected mapping/object for ${context}`);
  }
  for (const key of Object.keys(scopeSpec)) {
    if (!ALLOWED_SCOPE_KEYS.has(key)) {
      throw new Error(`Unknown scope key "${key}" in ${context}`);
    }
  }
  if (scopeSpec.actions_variables !== undefined) {
    validateActionsVariablesMap(scopeSpec.actions_variables, `${context}.actions_variables`);
  }
  if (scopeSpec.delete_actions_variables !== undefined) {
    validateDeleteActionsVariablesList(
      scopeSpec.delete_actions_variables,
      `${context}.delete_actions_variables`
    );
  }
}

/** Validate a parsed YAML or JSON spec document before any Forgejo API call or mutation. */
export function validateSpecDoc(doc, sourceLabel = "<spec>") {
  if (!isPlainObject(doc)) {
    throw new Error(`Spec document ${sourceLabel} must be a top-level mapping/object`);
  }
  for (const key of Object.keys(doc)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Unknown top-level spec key "${key}" in ${sourceLabel}`);
    }
  }
  if (doc.defaults !== undefined) {
    validateLayer(doc.defaults, `${sourceLabel}:defaults`);
  }
  if (doc.profiles !== undefined) {
    if (!isPlainObject(doc.profiles)) {
      throw new Error(`"profiles" must be an object in ${sourceLabel}`);
    }
    for (const [profileName, profileLayer] of Object.entries(doc.profiles)) {
      validateLayer(profileLayer, `${sourceLabel}:profiles.${profileName}`);
    }
  }
  if (doc.teams !== undefined) {
    if (!isPlainObject(doc.teams)) {
      throw new Error(`"teams" must be an object in ${sourceLabel}`);
    }
    for (const [teamName, teamSpec] of Object.entries(doc.teams)) {
      validateTeamSpec(teamName, teamSpec, `${sourceLabel}:teams.${teamName}`);
    }
  }
  for (const scopeKind of ["organizations", "users"]) {
    if (doc[scopeKind] !== undefined) {
      if (!isPlainObject(doc[scopeKind])) {
        throw new Error(`"${scopeKind}" must be an object in ${sourceLabel}`);
      }
      for (const [scopeName, scopeSpec] of Object.entries(doc[scopeKind])) {
        if (!scopeName || scopeName.trim() === "") {
          throw new Error(`Empty name in ${sourceLabel}:${scopeKind}`);
        }
        validateScopeSpec(scopeSpec, `${sourceLabel}:${scopeKind}.${scopeName}`);
      }
    }
  }
  if (doc.repositories !== undefined) {
    if (!Array.isArray(doc.repositories)) {
      throw new Error(`"repositories" must be an array in ${sourceLabel}`);
    }
    doc.repositories.forEach((repo, idx) => {
      const label = `${sourceLabel}:repositories[${idx}]`;
      validateLayer(repo, label);
      if (typeof repo.name !== "string" || repo.name.trim() === "") {
        throw new Error(`Missing non-empty "name" in ${label}`);
      }
    });
  }
  return doc;
}

function loadSpecDoc(specPath) {
  const raw = fs.readFileSync(specPath, "utf-8");
  const doc = /\.ya?ml$/i.test(specPath) ? parseYaml(raw) : JSON.parse(raw);
  return validateSpecDoc(doc, specPath);
}

function extractLayerSettings(layer) {
  if (!layer) return null;
  const out = {};
  let hasAny = false;
  for (const k of LEGACY_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(layer, k) && layer[k] !== undefined) {
      out[k] = layer[k];
      hasAny = true;
    }
  }
  if (isPlainObject(layer.settings)) {
    for (const [k, v] of Object.entries(layer.settings)) {
      if (v !== undefined) {
        out[k] = v;
        hasAny = true;
      }
    }
  }
  return hasAny ? out : null;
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

export function applyLayer(base, layer) {
  if (!layer) return base;
  const merged = { ...base, ...layer };

  const baseSettings = extractLayerSettings(base);
  const layerSettings = extractLayerSettings(layer);
  if (baseSettings || layerSettings) {
    merged.settings = { ...(baseSettings ?? {}), ...(layerSettings ?? {}) };
  }
  if (base.audit || layer.audit) {
    merged.audit = deepMergePlain(base.audit ?? {}, layer.audit ?? {});
  }
  if (base.files || layer.files) {
    merged.files = { ...(base.files ?? {}), ...(layer.files ?? {}) };
  }
  if (base.file_refs || layer.file_refs) {
    merged.file_refs = { ...(base.file_refs ?? {}), ...(layer.file_refs ?? {}) };
  }
  if (base.collaborators || layer.collaborators) {
    merged.collaborators = { ...base.collaborators, ...layer.collaborators };
  }
  if (base.teams || layer.teams) {
    merged.teams = [...new Set([...(base.teams ?? []), ...(layer.teams ?? [])])];
  }
  if (base.codeowners || layer.codeowners) {
    const nextCodeowners = { ...(base.codeowners ?? {}), ...(layer.codeowners ?? {}) };
    if (base.codeowners?.rules || layer.codeowners?.rules) {
      nextCodeowners.rules = mergeByKey(
        base.codeowners?.rules,
        layer.codeowners?.rules,
        (r) => r.pattern
      );
    }
    merged.codeowners = nextCodeowners;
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
  if (base.required_signing_users || layer.required_signing_users) {
    merged.required_signing_users = [
      ...new Set([
        ...(base.required_signing_users ?? []),
        ...(layer.required_signing_users ?? []),
      ]),
    ];
  }
  if (base.actions_variables || layer.actions_variables) {
    merged.actions_variables = { ...(base.actions_variables ?? {}), ...(layer.actions_variables ?? {}) };
  }
  if (base.delete_actions_variables || layer.delete_actions_variables) {
    merged.delete_actions_variables = [
      ...new Set([
        ...(base.delete_actions_variables ?? []),
        ...(layer.delete_actions_variables ?? []),
      ]),
    ];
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

export function resolveRepoSpec(defaults, repo, profiles = {}) {
  const profileName = repo.profile ?? defaults?.profile ?? null;
  let profile = null;
  if (profileName) {
    profile = profiles[profileName];
    if (!profile) {
      throw new Error(`Unknown profile "${profileName}" referenced by repo "${repo.name ?? "defaults"}"`);
    }
  }
  let merged = applyLayer({}, defaults ?? {});
  merged = applyLayer(merged, profile);
  merged = applyLayer(merged, repo);
  return merged;
}

export const mergeSpec = resolveRepoSpec;

/**
 * Load a single spec file (`.yaml`/`.yml`/`.json`) or a directory of lexically
 * layered `*.spec.{yaml,yml,json}` files (with legacy `repos.{yaml,yml,json}` fallback).
 *
 * Resolves `specDir` via `fs.realpathSync` on the first layer file so Kubernetes
 * ConfigMap `..data/` symlinks resolve cleanly inside `readContainedSpecFile`.
 */
export function loadSpecs(specPath) {
  const stat = fs.statSync(specPath);
  let layerFiles = [];
  let specDir;

  if (stat.isFile()) {
    const realFile = fs.realpathSync(specPath);
    layerFiles = [realFile];
    specDir = path.dirname(realFile);
  } else if (stat.isDirectory()) {
    const entries = fs
      .readdirSync(specPath)
      .filter((name) => !name.startsWith("."))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const matched = entries.filter((name) => /\.spec\.(?:ya?ml|json)$/i.test(name));
    if (matched.length > 0) {
      layerFiles = matched.map((name) => path.join(specPath, name));
    } else {
      for (const fallback of ["repos.yaml", "repos.yml", "repos.json"]) {
        if (entries.includes(fallback)) {
          layerFiles = [path.join(specPath, fallback)];
          break;
        }
      }
    }
    if (layerFiles.length === 0) {
      throw new Error(`No *.spec.{yaml,yml,json} or repos.{yaml,yml,json} files found in ${specPath}`);
    }
    // Resolve realpath of the first layer file so K8s ConfigMap `..data/` symlinks
    // resolve to the timestamped backing directory containing sibling ref files.
    specDir = path.dirname(fs.realpathSync(layerFiles[0]));
  } else {
    throw new Error(`Spec path is neither a file nor a directory: ${specPath}`);
  }

  let defaults = {};
  const profiles = {};
  const teams = {};
  const organizations = {};
  const users = {};
  const repoOrder = [];
  const reposByKey = new Map();

  const mergeTeamMap = (target, incoming) => {
    for (const [teamName, teamSpec] of Object.entries(incoming ?? {})) {
      const prev = target[teamName] ?? {};
      const next = { ...prev, ...teamSpec };
      if (teamSpec.members !== undefined) {
        next.members = [...new Set(teamSpec.members)];
      } else if (prev.members !== undefined) {
        next.members = [...prev.members];
      }
      if (prev.units_map || teamSpec.units_map) {
        next.units_map = { ...(prev.units_map ?? {}), ...(teamSpec.units_map ?? {}) };
      }
      target[teamName] = next;
    }
  };

  const mergeScopeMap = (target, incoming) => {
    for (const [scopeName, scopeSpec] of Object.entries(incoming ?? {})) {
      const prev = target[scopeName] ?? {};
      const next = { ...prev };
      if (prev.actions_variables || scopeSpec.actions_variables) {
        next.actions_variables = {
          ...(prev.actions_variables ?? {}),
          ...(scopeSpec.actions_variables ?? {}),
        };
      }
      if (prev.delete_actions_variables || scopeSpec.delete_actions_variables) {
        next.delete_actions_variables = [
          ...new Set([
            ...(prev.delete_actions_variables ?? []),
            ...(scopeSpec.delete_actions_variables ?? []),
          ]),
        ];
      }
      target[scopeName] = next;
    }
  };

  for (const filePath of layerFiles) {
    const doc = loadSpecDoc(filePath);
    if (doc.defaults) {
      defaults = applyLayer(defaults, doc.defaults);
    }
    for (const [profileName, profileLayer] of Object.entries(doc.profiles ?? {})) {
      profiles[profileName] = applyLayer(profiles[profileName] ?? {}, profileLayer);
    }
    mergeTeamMap(teams, doc.teams);
    mergeScopeMap(organizations, doc.organizations);
    mergeScopeMap(users, doc.users);
    for (const repo of doc.repositories ?? []) {
      const ownerKey = repo.owner ?? defaults.owner ?? "";
      const key = `${ownerKey}::${repo.name}`;
      if (reposByKey.has(key)) {
        reposByKey.set(key, applyLayer(reposByKey.get(key), repo));
      } else {
        // Also check if an earlier layer registered the repo without an explicit owner
        const ownerlessKey = `::${repo.name}`;
        if (ownerKey && reposByKey.has(ownerlessKey)) {
          const prev = reposByKey.get(ownerlessKey);
          reposByKey.delete(ownerlessKey);
          const idx = repoOrder.indexOf(ownerlessKey);
          if (idx !== -1) repoOrder[idx] = key;
          reposByKey.set(key, applyLayer(prev, repo));
        } else {
          repoOrder.push(key);
          reposByKey.set(key, applyLayer({}, repo));
        }
      }
    }
  }

  const repositories = repoOrder.map((key) => resolveRepoSpec(defaults, reposByKey.get(key), profiles));
  return {
    specDir,
    files: layerFiles,
    defaults,
    profiles,
    teams,
    organizations,
    users,
    repositories,
  };
}

/**
 * Create a lightweight Forgejo REST API client with request timeout, structured
 * HTTP status errors, and automatic pagination for list endpoints.
 *
 * Accepts either `(baseUrl, token, options?)` or `({ baseUrl, token, fetchImpl?, timeoutMs? })`.
 */
export function createClient(urlOrOpts, tokenArg = "", extraOpts = {}) {
  const opts =
    typeof urlOrOpts === "string"
      ? { baseUrl: urlOrOpts, token: tokenArg, ...extraOpts }
      : { ...(urlOrOpts ?? {}) };
  const baseUrl = String(opts.baseUrl ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("createClient requires a non-empty baseUrl");
  }
  const token = String(opts.token ?? "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15_000;

  async function request(method, apiPath, payload = null, reqOpts = {}) {
    const allow404 = typeof reqOpts === "boolean" ? reqOpts : Boolean(reqOpts.allow404);
    const rawText = typeof reqOpts === "object" && Boolean(reqOpts.rawText);
    const allowErrorStatus = typeof reqOpts === "object" && Boolean(reqOpts.allowErrorStatus);
    const url = `${baseUrl}/api/v1${apiPath}`;
    const headers = { Accept: rawText ? "*/*" : "application/json" };
    if (token) headers.Authorization = `token ${token}`;
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    const resp = await fetchImpl(url, init);
    if (allow404 && resp.status === 404) return null;
    const raw = await resp.text();
    if (allowErrorStatus) {
      return { ok: resp.ok, status: resp.status, body: raw };
    }
    if (!resp.ok) {
      const err = new Error(`Forgejo API ${method} ${apiPath} failed (${resp.status}): ${raw}`);
      err.status = resp.status;
      err.body = raw;
      throw err;
    }
    if (rawText) return raw;
    return raw ? JSON.parse(raw) : null;
  }

  async function paginate(apiPath, pageOpts = {}) {
    const limit = Number.isInteger(pageOpts.limit) && pageOpts.limit > 0 ? pageOpts.limit : 50;
    const maxPages = Number.isInteger(pageOpts.maxPages) && pageOpts.maxPages > 0 ? pageOpts.maxPages : 100;
    const allow404 = Boolean(pageOpts.allow404);
    const sep = apiPath.includes("?") ? "&" : "?";
    const all = [];

    for (let page = 1; page <= maxPages; page++) {
      const data = await request("GET", `${apiPath}${sep}page=${page}&limit=${limit}`, null, { allow404 });
      if (data === null) return [];
      if (!Array.isArray(data)) {
        throw new Error(`Expected array from paginated Forgejo API GET ${apiPath}, got ${typeof data}`);
      }
      all.push(...data);
      if (data.length < limit) break;
    }
    return all;
  }

  return { baseUrl, request, paginate };
}

/**
 * List `.forgejo/workflows/*.{yaml,yml}` files in a repository at `ref`.
 * Returns sorted `{ name, path, stem, sha }` entries (or `[]` if missing/empty).
 */
export async function listWorkflowFiles(client, owner, repo, ref = "main") {
  const rp = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const entries = await client.request(
    "GET",
    `${rp}/contents/.forgejo/workflows?ref=${encodeURIComponent(ref)}`,
    null,
    { allow404: true }
  );
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((e) => e?.type === "file" && /\.(ya?ml)$/i.test(e.name ?? ""))
    .map((e) => ({
      name: e.name,
      path: `.forgejo/workflows/${e.name}`,
      stem: e.name.replace(/\.(ya?ml)$/i, ""),
      sha: e.sha,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const signingKeyCache = new WeakMap();
const userSshKeysCache = new WeakMap();
const ownerKindCache = new WeakMap();
const orgTeamsCache = new WeakMap();
const teamMembersCache = new WeakMap();

/**
 * Probe whether a Forgejo owner is an Organization or a personal User account
 * (`GET /api/v1/orgs/{owner}` -> 200 = "organization", 404 = "user"), cached
 * per `(client, owner)` so fleet-wide team projection stays O(owners).
 */
export async function probeOwnerKind(client, owner) {
  let byOwner = ownerKindCache.get(client);
  if (!byOwner) {
    byOwner = new Map();
    ownerKindCache.set(client, byOwner);
  }
  const key = String(owner).toLowerCase();
  if (byOwner.has(key)) {
    return byOwner.get(key);
  }
  const promise = (async () => {
    const org = await client.request("GET", `/orgs/${encodeURIComponent(owner)}`, null, {
      allow404: true,
    });
    return org ? "organization" : "user";
  })();
  byOwner.set(key, promise);
  return promise;
}

function defaultUnitsMapForPermission(permission) {
  const map = {};
  for (const unit of DEFAULT_TEAM_UNITS) {
    map[unit] = permission;
  }
  return map;
}

const orgTeamLocks = new WeakMap();

async function withOrgTeamLock(client, owner, teamName, fn) {
  let locks = orgTeamLocks.get(client);
  if (!locks) {
    locks = new Map();
    orgTeamLocks.set(client, locks);
  }
  const key = `${String(owner).toLowerCase()}/${String(teamName).toLowerCase()}`;
  const prev = locks.get(key) ?? Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  locks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) {
      locks.delete(key);
    }
  }
}

async function getOrgTeamsCached(client, owner) {
  let byOrg = orgTeamsCache.get(client);
  if (!byOrg) {
    byOrg = new Map();
    orgTeamsCache.set(client, byOrg);
  }
  const key = String(owner).toLowerCase();
  if (!byOrg.has(key)) {
    const p = client
      .paginate(`/orgs/${encodeURIComponent(owner)}/teams`)
      .then((list) => (Array.isArray(list) ? list : []))
      .catch((err) => {
        byOrg.delete(key);
        throw err;
      });
    byOrg.set(key, p);
  }
  return byOrg.get(key);
}

async function getTeamMembersCached(client, teamId) {
  let byTeam = teamMembersCache.get(client);
  if (!byTeam) {
    byTeam = new Map();
    teamMembersCache.set(client, byTeam);
  }
  if (!byTeam.has(teamId)) {
    const p = client
      .paginate(`/teams/${encodeURIComponent(teamId)}/members`)
      .then(
        (list) =>
          new Set(
            (Array.isArray(list) ? list : [])
              .map((m) => String(m?.login ?? m?.username ?? "").toLowerCase())
              .filter(Boolean)
          )
      )
      .catch((err) => {
        byTeam.delete(teamId);
        throw err;
      });
    byTeam.set(teamId, p);
  }
  return byTeam.get(teamId);
}

/**
 * Pure, deterministic, least-churn CODEOWNERS reconciler.
 *
 * - Renders managed rules inside `# BEGIN FOUNDRY MANAGED CODEOWNERS` /
 *   `# END FOUNDRY MANAGED CODEOWNERS` markers.
 * - Preserves unmanaged comments and non-overlapping path rules verbatim
 *   AFTER the managed block. Note that Forgejo 17 unions owners across all
 *   matching CODEOWNERS lines (it is not last-match-wins), so managed rules
 *   and preserved repo-specific rules compose additively.
 * - Rejects malformed (unmatched or nested) managed markers fail-closed so
 *   unmanaged policy lines are never accidentally stripped.
 * - Folds duplicate unmanaged lines whose pattern is now managed so rules are
 *   never duplicated, converging in a single pass with zero churn on subsequent runs.
 */
export function reconcileCodeownersContent(existingText, desiredRules = [], options = {}) {
  const preserveUnmanaged = options.preserveUnmanaged !== false;
  const normalizedRules = desiredRules
    .map((r) => ({
      pattern: String(r.pattern).trim(),
      owners: [...new Set((r.owners ?? []).map((o) => String(o).trim()).filter(Boolean))],
    }))
    .filter((r) => r.pattern && r.owners.length > 0);

  if (normalizedRules.length === 0) {
    return { status: "in_sync", content: existingText ?? "" };
  }

  const managedPatterns = new Set(normalizedRules.map((r) => r.pattern));
  const managedLines = [
    CODEOWNERS_BEGIN,
    ...normalizedRules.map((r) => `${r.pattern} ${r.owners.join(" ")}`),
    CODEOWNERS_END,
  ];

  const preservedLines = [];
  if (existingText !== null && existingText !== undefined && preserveUnmanaged) {
    const lines = String(existingText).replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let inManagedBlock = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === CODEOWNERS_BEGIN) {
        if (inManagedBlock) {
          throw new Error("Malformed CODEOWNERS: nested BEGIN FOUNDRY MANAGED CODEOWNERS marker");
        }
        inManagedBlock = true;
        continue;
      }
      if (trimmed === CODEOWNERS_END) {
        if (!inManagedBlock) {
          throw new Error("Malformed CODEOWNERS: unmatched END FOUNDRY MANAGED CODEOWNERS marker");
        }
        inManagedBlock = false;
        continue;
      }
      if (inManagedBlock) continue;
      if (trimmed !== "" && !trimmed.startsWith("#")) {
        const firstTok = trimmed.split(/\s+/)[0];
        if (managedPatterns.has(firstTok)) {
          // Folded into the managed block to prevent duplicate/shadowing rules.
          continue;
        }
      }
      preservedLines.push(line);
    }
    if (inManagedBlock) {
      throw new Error("Malformed CODEOWNERS: unterminated BEGIN FOUNDRY MANAGED CODEOWNERS marker");
    }
    while (preservedLines.length > 0 && preservedLines[0].trim() === "") preservedLines.shift();
    while (preservedLines.length > 0 && preservedLines[preservedLines.length - 1].trim() === "") {
      preservedLines.pop();
    }
  }

  const outLines =
    preservedLines.length > 0 ? [...managedLines, "", ...preservedLines] : [...managedLines];
  const nextContent = outLines.join("\n") + "\n";

  if (existingText === null || existingText === undefined) {
    return { status: "missing", content: nextContent };
  }
  const normalizedExisting = String(existingText).replace(/\r\n/g, "\n");
  if (normalizedExisting === nextContent) {
    return { status: "in_sync", content: existingText };
  }
  return { status: "drifted", content: nextContent };
}

/**
 * Resolve CODEOWNERS rules for a repository by expanding logical team names to
 * `@<org>/<forgejo_team>` for Organization owners (when `codeowners_mode != "members"`)
 * or sorted `@<member>` logins for personal User owners.
 */
export function resolveCodeownersRules(rules = [], teamsCatalog = {}, owner = "", ownerKind = "user") {
  const resolved = [];
  for (const rule of rules ?? []) {
    const owners = [];
    const seen = new Set();
    const pushOwner = (token) => {
      const t = String(token).trim();
      if (!t) return;
      const key = t.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      owners.push(t);
    };
    for (const explicitOwner of rule.owners ?? []) {
      pushOwner(explicitOwner);
    }
    for (const teamName of rule.teams ?? []) {
      const teamDef = teamsCatalog[teamName];
      if (!teamDef) {
        throw new Error(`Unknown team "${teamName}" referenced in codeowners rule "${rule.pattern}"`);
      }
      const mode = teamDef.codeowners_mode ?? "auto";
      if (ownerKind === "organization" && mode !== "members") {
        pushOwner(`@${owner}/${teamDef.forgejo_team ?? teamName}`);
      } else {
        for (const member of teamDef.members ?? []) {
          pushOwner(`@${member}`);
        }
      }
    }
    if (owners.length > 0) {
      resolved.push({ pattern: rule.pattern, owners });
    }
  }
  return resolved;
}

/**
 * Probe a Forgejo user's registered public SSH keys (`/api/v1/users/{username}/keys`),
 * cached per `(client, username)` pair so fleet-wide signing checks stay O(users).
 */
export async function probeUserSshKeys(client, username) {
  let byUser = userSshKeysCache.get(client);
  if (!byUser) {
    byUser = new Map();
    userSshKeysCache.set(client, byUser);
  }
  if (byUser.has(username)) {
    return byUser.get(username);
  }
  const promise = (async () => {
    try {
      const keys = await client.paginate(`/users/${encodeURIComponent(username)}/keys`);
      const list = Array.isArray(keys) ? keys : [];
      const hasVerifiedField = list.some((k) => typeof k?.verified === "boolean");
      const verifiedKeys = list.filter((k) => k?.verified === true);
      return {
        username,
        exists: true,
        keys: list,
        hasKeys: list.length > 0,
        hasVerifiedField,
        verifiedKeys,
        hasVerifiedKey: verifiedKeys.length > 0,
      };
    } catch (err) {
      if (err?.status === 404) {
        return {
          username,
          exists: false,
          keys: [],
          hasKeys: false,
          hasVerifiedField: false,
          verifiedKeys: [],
          hasVerifiedKey: false,
        };
      }
      throw err;
    }
  })();
  byUser.set(username, promise);
  return promise;
}

/**
 * Probe Forgejo's instance public signing keys (`/api/v1/signing-key.gpg` and
 * `/api/v1/signing-key.ssh`), cached once per `client` instance.
 */
export async function probeServerSigningKeys(client) {
  if (signingKeyCache.has(client)) {
    return signingKeyCache.get(client);
  }
  const promise = (async () => {
    const [gpgRes, sshRes] = await Promise.all([
      client.request("GET", "/signing-key.gpg", null, { rawText: true, allowErrorStatus: true }),
      client.request("GET", "/signing-key.ssh", null, { rawText: true, allowErrorStatus: true }),
    ]);
    const gpgBody = gpgRes?.ok ? String(gpgRes.body ?? "").trim() : "";
    const sshBody = sshRes?.ok ? String(sshRes.body ?? "").trim() : "";
    const hasGpg = gpgBody.includes("-----BEGIN PGP PUBLIC KEY BLOCK-----");
    const hasSsh = /^(?:ssh-|ecdsa-sha2-|sk-ssh-|sk-ecdsa-)/m.test(sshBody);
    return {
      configured: hasGpg || hasSsh,
      gpg: hasGpg ? gpgBody : null,
      ssh: hasSsh ? sshBody : null,
    };
  })();
  signingKeyCache.set(client, promise);
  return promise;
}

/** Detect Forgejo protected-path / branch-protection write rejection errors (HTTP 403/422). */
export function isProtectedPathError(err) {
  const status = err?.status;
  const text = `${err?.body ?? ""} ${err?.message ?? ""}`;
  if (status !== 403 && status !== 422) {
    return /ErrFilePathProtected|protected file|file path.*protected/i.test(text);
  }
  return /ErrFilePathProtected|protected|cannot be edited|cannot push|cannot commit|not allowed|forbidden/i.test(text);
}

/** Run async mapper over `items` with bounded concurrency, preserving input ordering. */
export async function mapWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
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
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
 * Filter active `pinned_workflows` entries and enforce strict 40-character (SHA-1)
 * or 64-character (SHA-256) lowercase hex commit SHAs.
 */
export function normalizePinnedWorkflows(pinnedWorkflows = {}) {
  const entries = [];
  for (const [rawTarget, rawPin] of Object.entries(pinnedWorkflows ?? {})) {
    if (rawPin === false || rawPin === null || rawPin === undefined) continue;
    const pin = String(rawPin).trim();
    if (pin === "") continue;
    if (!FULL_COMMIT_SHA_RE.test(pin)) {
      throw new Error(
        `Invalid pinned_workflows SHA for "${rawTarget}": "${pin}" (expected a 40- or 64-character lowercase hex commit SHA)`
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

// Preserve path separators because gateways can reject encoded slashes.
export function encodePathSegments(value) {
  return String(value).split("/").map(encodeURIComponent).join("/");
}

async function deliverFileUpdatesViaPr(client, rp, defaultBranch, branchName, prTitle, prBody, updates) {
  const existingBranch = await client.request(
    "GET",
    `${rp}/branches/${encodePathSegments(branchName)}`,
    null,
    { allow404: true }
  );
  // Never write into a leftover branch from a closed proposal. An open
  // replacement stays authoritative even if main moves or the old ref disappears.
  const openPrs = await client.paginate(`${rp}/pulls?state=open`);
  const candidates = openPrs.filter(({ head, base }) =>
    (head?.ref === branchName ||
      (head?.ref?.startsWith(branchName + "-") && FULL_COMMIT_SHA_RE.test(head.ref.slice(branchName.length + 1)))) &&
    base?.ref === defaultBranch && head.repo_id != null && head.repo_id === base.repo_id
  );
  if (candidates.length > 1) throw Error(`Multiple open proposals for ${branchName}; resolve before retrying`);
  const [existingPr] = candidates;
  if (existingPr) {
    branchName = existingPr.head.ref;
  } else {
    let source = defaultBranch;
    if (existingBranch) {
      const base = await client.request("GET", `${rp}/branches/${encodePathSegments(defaultBranch)}`);
      source = base?.commit?.id;
      if (!FULL_COMMIT_SHA_RE.test(source)) throw Error(`Missing default branch commit for ${rp}`);
      branchName += "-" + source;
    }
    // Create only. A collision (including a concurrent run) must stop before any file writes.
    await client.request("POST", `${rp}/branches`, {
      new_branch_name: branchName,
      old_ref_name: source,
    });
  }

  const written = [];
  for (const u of updates) {
    const encodedRel = encodePathSegments(u.path);
    const branchFile = await client.request(
      "GET",
      `${rp}/contents/${encodedRel}?ref=${encodeURIComponent(branchName)}`,
      null,
      { allow404: true }
    );
    const curBranchText = branchFile?.content
      ? Buffer.from(branchFile.content.replace(/\s+/g, ""), "base64").toString("utf-8")
      : null;
    if (curBranchText === u.content) continue;

    if (branchFile === null) {
      await client.request("POST", `${rp}/contents/${encodedRel}`, {
        branch: branchName,
        content: Buffer.from(u.content, "utf-8").toString("base64"),
        message: u.message,
      });
    } else {
      await client.request("PUT", `${rp}/contents/${encodedRel}`, {
        branch: branchName,
        content: Buffer.from(u.content, "utf-8").toString("base64"),
        sha: branchFile.sha,
        message: u.message,
      });
    }
    written.push(u.path);
  }

  const safePrBody = /\bauto-merge\s*:\s*false\b/i.test(String(prBody ?? ""))
    ? prBody
    : `${prBody}\n\nAuto-merge: false`;
  let openedPr = null;
  if (!existingPr) {
    openedPr = await client.request("POST", `${rp}/pulls`, {
      title: prTitle,
      head: branchName,
      base: defaultBranch,
      body: safePrBody,
    });
  }
  return { written, openedPr };
}

// Keep verified changes visible when a later phase (for example PR delivery) fails.
export async function reconcileRepoWithReport(client, spec, currentUser, mode, specDir, options = {}) {
  const progress = {};
  try {
    return await reconcileRepo(client, spec, currentUser, mode, specDir, options, progress);
  } catch (err) {
    return {
      repo: `${spec.owner ?? "?"}/${spec.name ?? "?"}`,
      drift: [], warnings: [], actions: [],
      ...progress,
      status: "error",
      error: err?.message ?? String(err),
    };
  }
}

export async function reconcileRepo(client, spec, currentUser, mode, specDir, options = {}, result = {}) {
  const { owner, name } = spec;
  if (!owner || !name) {
    throw new Error(`Repository spec must declare both "owner" and "name" (got owner=${owner}, name=${name})`);
  }
  const rp = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const desiredSettings = {};
  for (const [k, v] of Object.entries(spec.settings ?? {})) {
    if (v !== undefined && v !== null) desiredSettings[k] = v;
  }
  const delivery = spec.delivery ?? "direct";
  const allowUnconfiguredSigningKey = Boolean(
    options.allowUnconfiguredSigningKey || spec.allow_unconfigured_signing_key
  );
  Object.assign(result, { repo: `${owner}/${name}`, drift: [], warnings: [], actions: [], status: "in_sync" });

  let repo = await client.request("GET", rp, null, { allow404: true });
  if (repo === null) {
    result.drift.push("repo_missing");
    if (mode !== "reconcile") {
      result.status = "drift_detected";
      return result;
    }
    let createPath;
    if (String(owner).toLowerCase() === String(currentUser ?? "").toLowerCase()) {
      createPath = "/user/repos";
    } else {
      const targetOwnerKind = await probeOwnerKind(client, owner);
      createPath =
        targetOwnerKind === "organization"
          ? `/orgs/${encodeURIComponent(owner)}/repos`
          : `/admin/users/${encodeURIComponent(owner)}/repos`;
    }
    const autoInit = spec.auto_init ?? true;
    const createPayload = {
      name,
      description: desiredSettings.description ?? "",
      private: Boolean(desiredSettings.private ?? false),
      auto_init: autoInit,
      default_branch: desiredSettings.default_branch ?? "main",
    };
    if (autoInit) createPayload.readme = "Default";
    if (spec.object_format_name) createPayload.object_format_name = spec.object_format_name;
    repo = await client.request("POST", createPath, createPayload);
    result.actions.push("created_repo");
  }

  // Skip archived, mirror, or empty repos cleanly without mutating them.
  const skipReasons = [];
  if (repo.archived) skipReasons.push("archived");
  if (repo.mirror) skipReasons.push("mirror");
  if (repo.empty) skipReasons.push("empty");
  if (skipReasons.length > 0) {
    result.status = "skipped";
    result.skip_reason = skipReasons.join(",");
    return result;
  }

  const defaultBranch = desiredSettings.default_branch ?? repo.default_branch ?? "main";
  const teamsCatalog = options.teams ?? {};

  // Collect all logical teams referenced by `spec.teams` or `spec.codeowners.rules`.
  const referencedTeamNames = [];
  const seenTeamNames = new Set();
  const registerTeamRef = (t) => {
    if (!t || seenTeamNames.has(t)) return;
    seenTeamNames.add(t);
    referencedTeamNames.push(t);
  };
  for (const t of spec.teams ?? []) registerTeamRef(t);
  for (const r of spec.codeowners?.rules ?? []) {
    for (const t of r.teams ?? []) registerTeamRef(t);
  }
  for (const t of referencedTeamNames) {
    if (!teamsCatalog[t]) {
      throw new Error(`Unknown team "${t}" referenced by repo "${owner}/${name}"`);
    }
  }

  let ownerKind = null;
  if (referencedTeamNames.length > 0 || (spec.codeowners?.rules?.length ?? 0) > 0) {
    ownerKind = await probeOwnerKind(client, owner);
  }

  // Team-based permissions:
  // - Organization owners: reconcile native Forgejo org teams, members, and repo attachment.
  // - Personal user owners (e.g. `ncrmro`): project team members + highest permission to
  //   direct repo collaborator grants (skipping the personal owner account itself).
  const derivedCollaborators = {};
  if (referencedTeamNames.length > 0) {
    if (ownerKind === "organization") {
      for (const logicalName of referencedTeamNames) {
        const teamDef = teamsCatalog[logicalName];
        if (!teamDef.permission) continue;
        const forgejoTeamName = teamDef.forgejo_team ?? logicalName;

        const team = await withOrgTeamLock(client, owner, forgejoTeamName, async () => {
          const orgTeams = await getOrgTeamsCached(client, owner);
          let currentTeam =
            orgTeams.find(
              (t) => String(t?.name ?? "").toLowerCase() === forgejoTeamName.toLowerCase()
            ) ?? null;

          // Forgejo's built-in `Owners` team (`permission: "owner"`, `includes_all_repositories: true`)
          // is managed by the organization itself. Never create, PATCH, prune, or attach repos to it;
          // allow referencing it in `teams:` / `codeowners.rules` for `@<org>/Owners` routing only.
          if (
            forgejoTeamName.toLowerCase() === "owners" ||
            String(currentTeam?.permission ?? "").toLowerCase() === "owner"
          ) {
            result.warnings.push(`skipped_builtin_owners_team:${owner}/${forgejoTeamName}`);
            return null;
          }

          const desiredIncludesAll = Boolean(teamDef.includes_all_repositories ?? false);
          const desiredUnitsMap = teamDef.units_map ?? defaultUnitsMapForPermission(teamDef.permission);

          const matchesUnits = (units) =>
            units != null && typeof units === "object" && !Array.isArray(units) &&
            Object.entries(desiredUnitsMap).every(([unit, perm]) => (units[unit] ?? "none") === perm);
          const matchesPolicy = (team) =>
            team?.permission === teamDef.permission &&
            team.includes_all_repositories === desiredIncludesAll &&
            matchesUnits(team.units_map);

          if (!currentTeam) {
            result.drift.push(`org_team_missing:${owner}/${forgejoTeamName}`);
            if (mode === "reconcile") {
              currentTeam = await client.request("POST", `/orgs/${encodeURIComponent(owner)}/teams`, {
                name: forgejoTeamName,
                description: teamDef.description ?? "",
                permission: teamDef.permission,
                includes_all_repositories: desiredIncludesAll,
                units_map: desiredUnitsMap,
              });
              if (currentTeam?.id == null || !matchesPolicy(currentTeam)) {
                throw Error(`Team creation not confirmed: ${owner}/${forgejoTeamName}`);
              }
              orgTeams.push(currentTeam);
              result.actions.push(`created_org_team:${owner}/${forgejoTeamName}`);
            }
          } else {
            const permissionDrifted = currentTeam.permission !== teamDef.permission;
            const includesAllDrifted = currentTeam.includes_all_repositories !== desiredIncludesAll;
            const unitsMapDrifted = !matchesUnits(currentTeam.units_map);
            if (permissionDrifted || includesAllDrifted || unitsMapDrifted) {
              if (permissionDrifted) {
                result.drift.push(
                  `org_team_permission_drifted:${owner}/${forgejoTeamName}:${teamDef.permission}`
                );
              }
              if (includesAllDrifted) {
                result.drift.push(
                  `org_team_scope_drifted:${owner}/${forgejoTeamName}:includes_all_repositories=${desiredIncludesAll}`
                );
              }
              if (unitsMapDrifted) {
                result.drift.push(`org_team_units_drifted:${owner}/${forgejoTeamName}`);
              }
              if (mode === "reconcile") {
                await client.request("PATCH", `/teams/${encodeURIComponent(currentTeam.id)}`, {
                  name: forgejoTeamName,
                  permission: teamDef.permission,
                  includes_all_repositories: desiredIncludesAll,
                  units_map: desiredUnitsMap,
                });
                const verified = await client.request("GET", `/teams/${encodeURIComponent(currentTeam.id)}`);
                if (verified?.id !== currentTeam.id || !matchesPolicy(verified)) {
                  throw Error(`Team permission not confirmed: ${owner}/${forgejoTeamName}`);
                }
                Object.assign(currentTeam, verified);
                result.actions.push(
                  `updated_org_team:${owner}/${forgejoTeamName}:${teamDef.permission}`
                );
              }
            }
          }

          if (currentTeam?.id != null) {
            const desiredMembers = teamDef.members ?? [];
            const desiredMemberSet = new Set(desiredMembers.map((m) => m.toLowerCase()));
            if (desiredMembers.length > 0 || teamDef.prune_members === true) {
              const existingMembers = await getTeamMembersCached(client, currentTeam.id);
              for (const member of desiredMembers) {
                if (!existingMembers.has(member.toLowerCase())) {
                  result.drift.push(`org_team_member_missing:${owner}/${forgejoTeamName}:${member}`);
                  if (mode === "reconcile") {
                    await client.request(
                      "PUT",
                      `/teams/${encodeURIComponent(currentTeam.id)}/members/${encodeURIComponent(member)}`
                    );
                    const members = await client.paginate(`/teams/${encodeURIComponent(currentTeam.id)}/members`);
                    if (!members.some((m) => (m.login ?? m.username ?? "").toLowerCase() === member.toLowerCase())) {
                      throw Error(`Team membership not confirmed: ${owner}/${forgejoTeamName}:${member}`);
                    }
                    existingMembers.add(member.toLowerCase());
                    result.actions.push(
                      `added_org_team_member:${owner}/${forgejoTeamName}:${member}`
                    );
                  }
                }
              }
              if (teamDef.prune_members === true) {
                for (const existingMember of [...existingMembers]) {
                  if (!desiredMemberSet.has(existingMember)) {
                    result.drift.push(
                      `org_team_member_extra:${owner}/${forgejoTeamName}:${existingMember}`
                    );
                    if (mode === "reconcile") {
                      await client.request(
                        "DELETE",
                        `/teams/${encodeURIComponent(currentTeam.id)}/members/${encodeURIComponent(existingMember)}`
                      );
                      existingMembers.delete(existingMember);
                      result.actions.push(
                        `pruned_org_team_member:${owner}/${forgejoTeamName}:${existingMember}`
                      );
                    }
                  }
                }
              }
            }
          }
          return currentTeam;
        });

        if (team?.id != null && !team.includes_all_repositories) {
          const hasRepo = await client.request(
            "GET",
            `/teams/${encodeURIComponent(team.id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
            null,
            { allow404: true }
          );
          if (!hasRepo) {
            result.drift.push(`org_team_repo_missing:${owner}/${forgejoTeamName}`);
            if (mode === "reconcile") {
              await client.request(
                "PUT",
                `/teams/${encodeURIComponent(team.id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
              );
              const attached = await client.request(
                "GET",
                `/teams/${encodeURIComponent(team.id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
              );
              if (attached?.full_name?.toLowerCase() !== result.repo.toLowerCase()) {
                throw Error(`Team repository not confirmed: ${owner}/${forgejoTeamName}:${name}`);
              }
              result.actions.push(`attached_org_team_repo:${owner}/${forgejoTeamName}`);
            }
          }
        }
      }
    } else {
      for (const logicalName of referencedTeamNames) {
        const teamDef = teamsCatalog[logicalName];
        if (!teamDef.permission) continue;
        for (const member of teamDef.members ?? []) {
          if (member.toLowerCase() === owner.toLowerCase()) continue;
          const prev = derivedCollaborators[member];
          if (!prev || TEAM_PERMISSION_RANK[teamDef.permission] > TEAM_PERMISSION_RANK[prev]) {
            derivedCollaborators[member] = teamDef.permission;
          }
        }
      }
    }
  }

  // Only explicitly managed grants (and team-derived grants on personal repos) may change.
  // Never remove unrelated owners or collaborators.
  const effectiveCollaborators = { ...derivedCollaborators, ...(spec.collaborators ?? {}) };
  for (const [login, permission] of Object.entries(effectiveCollaborators)) {
    if (!LOGIN_RE.test(login) || !VALID_TEAM_PERMISSIONS.has(permission))
      throw Error("Expected a named collaborator with read, write, or admin access");
    const endpoint = `${rp}/collaborators/${encodeURIComponent(login)}`;
    const actual = await client.request("GET", endpoint + "/permission", null, { allow404: true });
    if (actual?.permission === permission) continue;
    result.drift.push(`collaborator:${login}:${permission}`);
    if (mode === "reconcile") {
      await client.request("PUT", endpoint, { permission });
      const verified = await client.request("GET", endpoint + "/permission");
      if (verified.permission !== permission) throw Error(`Unexpected effective access for ${login}`);
      result.actions.push(`granted:${login}:${permission}`);
    }
  }

  // 1. Explicit-only repository settings passthrough (never defaults omitted keys)
  const patch = {};
  for (const [k, v] of Object.entries(desiredSettings)) {
    if (!Object.prototype.hasOwnProperty.call(repo, k)) {
      throw new Error(`Unknown Forgejo repository setting "${k}" for ${owner}/${name}`);
    }
    if (repo[k] !== v) {
      patch[k] = v;
    }
  }
  if (Object.keys(patch).length > 0) {
    const keys = Object.keys(patch).sort().join(",");
    result.drift.push(`repo_settings:${keys}`);
    if (mode === "reconcile") {
      await client.request("PATCH", rp, patch);
      result.actions.push(`updated_repo_settings:${keys}`);
    }
  }

  // 2. Managed files (`files` + `file_refs`) and seed-once files (`seed_files` + `seed_file_refs`)
  const managedFiles = { ...(spec.files ?? {}) };
  for (const [relPath, refName] of Object.entries(spec.file_refs ?? {})) {
    managedFiles[relPath] = readContainedSpecFile(specDir, refName);
  }
  const CODEOWNERS_CANDIDATE_PATHS = [
    "CODEOWNERS",
    "docs/CODEOWNERS",
    ".gitea/CODEOWNERS",
    ".forgejo/CODEOWNERS",
  ];
  const hasDeclarativeCodeowners = Boolean(
    spec.codeowners && Array.isArray(spec.codeowners.rules) && spec.codeowners.rules.length > 0
  );
  const seedFiles = {};
  for (const [relPath, rawDesired] of Object.entries(spec.seed_files ?? {})) {
    seedFiles[relPath] = rawDesired;
  }
  for (const [relPath, refName] of Object.entries(spec.seed_file_refs ?? {})) {
    if (hasDeclarativeCodeowners && CODEOWNERS_CANDIDATE_PATHS.includes(relPath)) continue;
    seedFiles[relPath] = readContainedSpecFile(specDir, refName);
  }

  const prFileUpdates = [];

  for (const [relPath, rawDesired] of Object.entries(managedFiles)) {
    const desired = String(rawDesired);
    const encodedRel = encodePathSegments(relPath);
    const ep = `${rp}/contents/${encodedRel}`;
    const existing = await client.request("GET", `${ep}?ref=${encodeURIComponent(defaultBranch)}`, null, {
      allow404: true,
    });
    if (existing === null) {
      result.drift.push(`file:${relPath}_missing`);
      if (mode === "reconcile") {
        if (delivery === "pr") {
          prFileUpdates.push({
            path: relPath,
            content: desired,
            message: `chore: seed ${relPath} via Foundry reconciler`,
          });
        } else {
          try {
            await client.request("POST", ep, {
              branch: defaultBranch,
              content: Buffer.from(desired, "utf-8").toString("base64"),
              message: `chore: seed ${relPath} via Foundry reconciler`,
            });
            result.actions.push(`created_file:${relPath}`);
          } catch (err) {
            if (isProtectedPathError(err)) {
              result.warnings.push(`file_write_blocked:${relPath} (${err.message})`);
            } else {
              throw err;
            }
          }
        }
      }
    } else {
      const actual = Buffer.from((existing.content ?? "").replace(/\s+/g, ""), "base64").toString("utf-8");
      if (actual !== desired) {
        result.drift.push(`file:${relPath}_drifted`);
        if (mode === "reconcile") {
          if (delivery === "pr") {
            prFileUpdates.push({
              path: relPath,
              content: desired,
              message: `chore: reconcile ${relPath} via Foundry reconciler`,
            });
          } else {
            try {
              await client.request("PUT", ep, {
                branch: defaultBranch,
                content: Buffer.from(desired, "utf-8").toString("base64"),
                message: `chore: reconcile ${relPath} via Foundry reconciler`,
                sha: existing.sha,
              });
              result.actions.push(`updated_file:${relPath}`);
            } catch (err) {
              if (isProtectedPathError(err)) {
                result.warnings.push(`file_write_blocked:${relPath} (${err.message})`);
              } else {
                throw err;
              }
            }
          }
        }
      }
    }
  }

  // 2a. Seed-once files: create only when missing, NEVER overwrite existing files
  for (const [relPath, rawDesired] of Object.entries(seedFiles)) {
    // A managed owner file supersedes inherited seeds, including alternate lookup paths.
    if (hasDeclarativeCodeowners &&
        CODEOWNERS_CANDIDATE_PATHS.includes(relPath)) {
      continue;
    }
    const desired = String(rawDesired);
    const encodedRel = encodePathSegments(relPath);
    const ep = `${rp}/contents/${encodedRel}`;
    const existing = await client.request("GET", `${ep}?ref=${encodeURIComponent(defaultBranch)}`, null, {
      allow404: true,
    });
    if (existing === null) {
      result.drift.push(`seed_file:${relPath}_missing`);
      if (mode === "reconcile") {
        if (delivery === "pr") {
          prFileUpdates.push({
            path: relPath,
            content: desired,
            message: `chore: seed ${relPath} via Foundry reconciler`,
          });
        } else {
          try {
            await client.request("POST", ep, {
              branch: defaultBranch,
              content: Buffer.from(desired, "utf-8").toString("base64"),
              message: `chore: seed ${relPath} via Foundry reconciler`,
            });
            result.actions.push(`seeded_file:${relPath}`);
          } catch (err) {
            if (isProtectedPathError(err)) {
              result.warnings.push(`seed_file_blocked:${relPath} (${err.message})`);
            } else {
              throw err;
            }
          }
        }
      }
    }
  }

  if (mode === "reconcile" && delivery === "pr" && prFileUpdates.length > 0) {
    const delivered = await deliverFileUpdatesViaPr(
      client,
      rp,
      defaultBranch,
      "chore/foundry-reconcile-files",
      "chore: reconcile managed repository files",
      "Automated repository file reconciliation by Foundry `reconcile-repos.mjs` (never auto-merged).",
      prFileUpdates
    );
    for (const p of delivered.written) {
      result.actions.push(`updated_pr_file:${p}`);
    }
    if (delivered.openedPr) {
      result.actions.push(`opened_files_pr:#${delivered.openedPr.number ?? "?"}`);
    }
  }

  // 2aa. Team-driven least-churn CODEOWNERS reconciliation
  if (spec.codeowners && Array.isArray(spec.codeowners.rules) && spec.codeowners.rules.length > 0) {
    const resolvedCoRules = resolveCodeownersRules(
      spec.codeowners.rules,
      teamsCatalog,
      owner,
      ownerKind ?? "user"
    );
    if (resolvedCoRules.length > 0) {
      let coPath = spec.codeowners.path ?? null;
      let existingCoFile = null;
      const foundCoFiles = [];
      for (const candidate of CODEOWNERS_CANDIDATE_PATHS) {
        const found = await client.request(
          "GET",
          `${rp}/contents/${encodePathSegments(candidate)}?ref=${encodeURIComponent(defaultBranch)}`,
          null,
          { allow404: true }
        );
        if (found !== null) {
          foundCoFiles.push({ path: candidate, file: found });
        }
      }
      if (coPath) {
        const match = foundCoFiles.find((f) => f.path === coPath);
        if (match) {
          existingCoFile = match.file;
        } else if (!CODEOWNERS_CANDIDATE_PATHS.includes(coPath)) {
          existingCoFile = await client.request(
            "GET",
            `${rp}/contents/${encodePathSegments(coPath)}?ref=${encodeURIComponent(defaultBranch)}`,
            null,
            { allow404: true }
          );
        }
      } else if (foundCoFiles.length > 0) {
        // Mirror Forgejo 17 lookup order: CODEOWNERS -> docs/CODEOWNERS -> .gitea/CODEOWNERS -> .forgejo/CODEOWNERS
        coPath = foundCoFiles[0].path;
        existingCoFile = foundCoFiles[0].file;
      } else {
        coPath = "CODEOWNERS";
      }
      for (const extra of foundCoFiles) {
        if (extra.path !== coPath) {
          result.warnings.push(`codeowners_shadow_file:${extra.path} (active=${coPath})`);
        }
      }

      const existingCoText = existingCoFile?.content
        ? Buffer.from(existingCoFile.content.replace(/\s+/g, ""), "base64").toString("utf-8")
        : null;
      // Preserve seed-specific human protections on initial creation without writing a second file.
      let initialOwners = existingCoText;
      if (!existingCoFile) {
        for (const key of CODEOWNERS_CANDIDATE_PATHS) {
          const ref = spec.seed_file_refs?.[key];
          const seed = ref == null ? seedFiles[key] : readContainedSpecFile(specDir, ref);
          if (seed == null) continue;
          if (initialOwners != null && initialOwners !== seed) {
            throw Error("Conflicting CODEOWNERS seeds: consolidate human protections before initialization");
          }
          initialOwners = seed;
        }
      }
      const coCheck = reconcileCodeownersContent(initialOwners, resolvedCoRules, {
        preserveUnmanaged: spec.codeowners.preserve_unmanaged !== false,
      });

      if (!existingCoFile || coCheck.status !== "in_sync") {
        result.drift.push(`codeowners:${coPath}_${existingCoFile ? coCheck.status : "missing"}`);
        if (mode === "reconcile") {
          const coDelivery = spec.codeowners.delivery ?? delivery;
          const coPrFallback = spec.codeowners.pr_fallback !== false;
          const coMsg = `chore: reconcile ${coPath} teams via Foundry reconciler`;
          const deliverCoPr = async () => {
            const delivered = await deliverFileUpdatesViaPr(
              client,
              rp,
              defaultBranch,
              "chore/foundry-reconcile-codeowners",
              "chore: reconcile CODEOWNERS teams",
              "Automated team-based CODEOWNERS reconciliation by Foundry `reconcile-repos.mjs`.",
              [{ path: coPath, content: coCheck.content, message: coMsg }]
            );
            for (const p of delivered.written) {
              result.actions.push(`updated_codeowners_pr_file:${p}`);
            }
            if (delivered.openedPr) {
              result.actions.push(`opened_codeowners_pr:#${delivered.openedPr.number ?? "?"}`);
            }
          };

          if (coDelivery === "pr") {
            await deliverCoPr();
          } else {
            const coEp = `${rp}/contents/${encodePathSegments(coPath)}`;
            try {
              if (existingCoFile === null) {
                await client.request("POST", coEp, {
                  branch: defaultBranch,
                  content: Buffer.from(coCheck.content, "utf-8").toString("base64"),
                  message: coMsg,
                });
                result.actions.push(`created_codeowners:${coPath}`);
              } else {
                await client.request("PUT", coEp, {
                  branch: defaultBranch,
                  content: Buffer.from(coCheck.content, "utf-8").toString("base64"),
                  message: coMsg,
                  sha: existingCoFile.sha,
                });
                result.actions.push(`updated_codeowners:${coPath}`);
              }
            } catch (err) {
              if (isProtectedPathError(err)) {
                if (coPrFallback) {
                  await deliverCoPr();
                } else {
                  result.warnings.push(`codeowners_write_blocked:${coPath} (${err.message})`);
                }
              } else {
                throw err;
              }
            }
          }
        }
      }
    }
  }

  // 2b. Repository labels (paginated)
  const desiredLabels = spec.labels ?? [];
  if (desiredLabels.length > 0) {
    const existingList = await client.paginate(`${rp}/labels`);
    const existingNames = new Set(existingList.map((l) => l.name));
    for (const lbl of desiredLabels) {
      if (!existingNames.has(lbl.name)) {
        result.drift.push(`label:${lbl.name}_missing`);
        if (mode === "reconcile") {
          await client.request("POST", `${rp}/labels`, {
            name: lbl.name,
            color: lbl.color ?? "#1d76db",
            description: lbl.description ?? "",
          });
          result.actions.push(`created_label:${lbl.name}`);
        }
      }
    }
  }

  // 3. Branch protections (paginated + /api/v1/signing-key.{gpg,ssh} preflight guard)
  const desiredBps = mergeByKey(
    spec.branch_protection ? [spec.branch_protection] : [],
    spec.branch_protections ?? [],
    (bp) => bp.rule_name ?? bp.branch_name ?? defaultBranch
  );
  if (desiredBps.length > 0) {
    const existingBps = await client.paginate(`${rp}/branch_protections`);
    for (const bpSpec of desiredBps) {
      const ruleName = bpSpec.rule_name ?? bpSpec.branch_name ?? defaultBranch;
      const existingBp =
        existingBps.find((bp) => bp.rule_name === ruleName || bp.branch_name === ruleName) ?? null;

      let effectiveBpSpec = bpSpec;
      const wantsEnableSigned =
        bpSpec.require_signed_commits === true && existingBp?.require_signed_commits !== true;

      if (wantsEnableSigned && !allowUnconfiguredSigningKey) {
        const signing = await probeServerSigningKeys(client);
        if (!signing.configured) {
          result.warnings.push(
            `signing_key_unconfigured:${ruleName} (refusing to flip require_signed_commits=true without Forgejo /api/v1/signing-key.gpg or .ssh)`
          );
          effectiveBpSpec = { ...bpSpec, require_signed_commits: false };
        }
      }

      const bpPayload = {
        ...effectiveBpSpec,
        branch_name: effectiveBpSpec.branch_name ?? ruleName,
        rule_name: ruleName,
      };

      if (existingBp === null) {
        result.drift.push(`branch_protection_missing:${ruleName}`);
        if (mode === "reconcile") {
          await client.request("POST", `${rp}/branch_protections`, bpPayload);
          result.actions.push(`created_branch_protection:${ruleName}`);
        }
      } else {
        const driftedKeys = Object.entries(effectiveBpSpec)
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
            try {
              await client.request("PATCH", bpPath, bpPayload);
              result.actions.push(`updated_branch_protection:${ruleName}:${keys}`);
            } catch (err) {
              if (ruleName.includes("/") && /\(400\)/.test(err.message || "")) {
                result.warnings.push(
                  `branch_protection_patch_blocked_encoded_slash:${ruleName} (${err.message}; run reconciler against internal Forgejo URL without Envoy %2F rejection)`
                );
              } else {
                throw err;
              }
            }
          }
        }
      }
    }
  }

  // 3b. Required bot/user SSH signing key verification (fail-closed read-only audit warning)
  const requiredSigningUsers = Array.isArray(spec.required_signing_users)
    ? spec.required_signing_users.filter(Boolean)
    : [];
  for (const signingUser of requiredSigningUsers) {
    const info = await probeUserSshKeys(client, String(signingUser));
    if (!info.exists || !info.hasKeys) {
      result.warnings.push(
        `signing_user_key_missing:${signingUser} (user has no registered SSH public keys in Forgejo)`
      );
    } else if (!info.hasVerifiedField) {
      result.warnings.push(
        `signing_user_key_verification_unknown:${signingUser} (Forgejo API omitted SSH key verification status; cannot confirm verified commit signing key)`
      );
    } else if (!info.hasVerifiedKey) {
      result.warnings.push(
        `signing_user_key_unverified:${signingUser} (registered SSH keys are not verified for commit signing)`
      );
    }
  }

  // 4. Tag protections (paginated)
  const desiredTps = spec.tag_protections ?? [];
  if (desiredTps.length > 0) {
    const existingTps = await client.paginate(`${rp}/tag_protections`);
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
          await client.request("POST", `${rp}/tag_protections`, tpPayload);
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
            await client.request("PATCH", `${rp}/tag_protections/${existingTp.id}`, tpPayload);
            result.actions.push(`updated_tag_protection:${pattern}:${keys}`);
          }
        }
      }
    }
  }

  // 5. Actions variables (repo scope)
  await reconcileActionsVariablesAtPrefix(
    client,
    rp,
    "",
    spec.actions_variables ?? {},
    spec.delete_actions_variables ?? [],
    mode,
    result
  );

  // 6. Workflow allowlist, concurrency policies, and pinned workflow SHAs
  //    Reuses a single `listWorkflowFiles()` directory listing (zero redundant 404 probes).
  const allowedPatterns = Array.isArray(spec.allowed_workflows)
    ? [
        ...new Set([
          ...spec.allowed_workflows.map((w) => String(w).replace(/\.(ya?ml)$/i, "")),
          ...(spec.extra_allowed_workflows ?? []).map((w) => String(w).replace(/\.(ya?ml)$/i, "")),
        ]),
      ]
    : null;
  const desiredWc = spec.workflow_concurrency ?? {};
  const hasWcPolicies = Object.keys(desiredWc).length > 0;
  const activePins = normalizePinnedWorkflows(spec.pinned_workflows);
  const hasPinnedWorkflows = activePins.length > 0;
  const trustedWorkflowHosts = [client.baseUrl, ...(spec.trusted_workflow_hosts ?? [])];

  let wfFiles = [];
  if (allowedPatterns !== null || spec.single_cron_workflow || hasWcPolicies || hasPinnedWorkflows) {
    wfFiles = await listWorkflowFiles(client, owner, name, defaultBranch);
  }

  if (spec.single_cron_workflow) {
    const cronFiles = wfFiles.filter((entry) => workflowMatchesPattern(entry.stem, "cron-*"));
    if (cronFiles.length > 1) {
      const finding = `workflow_multiple_cron_files:${cronFiles.map((entry) => entry.path).join(",")}`;
      result.drift.push(finding);
      result.warnings.push(finding);
    }
  }

  const canPruneDirectWorkflows =
    mode === "reconcile" &&
    Boolean(spec.prune_disallowed_workflows) &&
    delivery !== "pr" &&
    spec.reconcile_workflow_files !== false;

  if (allowedPatterns !== null) {
    const deleted = new Set();
    for (const entry of wfFiles) {
      if (!allowedPatterns.some((pat) => workflowMatchesPattern(entry.stem, pat))) {
        result.drift.push(`workflow_disallowed:${entry.path}`);
        if (canPruneDirectWorkflows) {
          const encodedRel = encodePathSegments(entry.path);
          try {
            await client.request("DELETE", `${rp}/contents/${encodedRel}`, {
              branch: defaultBranch,
              message: `chore: prune disallowed workflow ${entry.path} via Foundry reconciler`,
              sha: entry.sha,
            });
            deleted.add(entry.path);
            result.actions.push(`deleted_workflow:${entry.path}`);
          } catch (err) {
            if (isProtectedPathError(err)) {
              result.warnings.push(`workflow_prune_blocked:${entry.path} (${err.message})`);
            } else {
              throw err;
            }
          }
        } else {
          result.warnings.push(
            `workflow_disallowed:${entry.path} (migrate to a lifecycle workflow or declare a reviewed exception)`
          );
        }
      }
    }
    wfFiles = wfFiles.filter((entry) => !deleted.has(entry.path));
  }

  // Resolve exact + wildcard workflow_concurrency targets directly against listed `wfFiles`
  const excludedStems = new Set(
    Object.entries(desiredWc)
      .filter(([k, v]) => !k.includes("*") && (v === false || v === null))
      .map(([k]) => k.replace(/\.(ya?ml)$/i, ""))
  );
  const wfByName = new Map(wfFiles.map((e) => [e.name, e]));
  const wfByStem = new Map();
  for (const e of wfFiles) {
    if (!wfByStem.has(e.stem)) wfByStem.set(e.stem, e);
  }

  const wcTargets = new Map();
  for (const [wfKey, policy] of Object.entries(desiredWc)) {
    if (!policy || typeof policy !== "object" || !policy.group) continue;
    if (wfKey.includes("*")) {
      for (const entry of wfFiles) {
        if (excludedStems.has(entry.stem)) continue;
        if (workflowMatchesPattern(entry.stem, wfKey)) {
          if (!wcTargets.has(entry.path)) wcTargets.set(entry.path, policy);
        }
      }
    } else if (wfKey.includes("/")) {
      wcTargets.set(wfKey, policy);
    } else {
      const matched = /\.(ya?ml)$/i.test(wfKey) ? wfByName.get(wfKey) : wfByStem.get(wfKey);
      if (matched) {
        wcTargets.set(matched.path, policy);
      }
    }
  }

  const targetPaths = new Set(wcTargets.keys());
  if (hasPinnedWorkflows) {
    for (const entry of wfFiles) {
      targetPaths.add(entry.path);
    }
  }

  const canWriteDirectWorkflows = Boolean(spec.reconcile_workflow_files) && delivery !== "pr";
  const canDeliverPrWorkflows = delivery === "pr" && spec.reconcile_workflow_files !== false;
  const prWorkflowUpdates = [];

  for (const foundPath of targetPaths) {
    const encodedRel = encodePathSegments(foundPath);
    const ep = `${rp}/contents/${encodedRel}`;
    const existing = await client.request("GET", `${ep}?ref=${encodeURIComponent(defaultBranch)}`, null, {
      allow404: true,
    });
    if (!existing?.content) continue;

    let nextContent = Buffer.from(existing.content.replace(/\s+/g, ""), "base64").toString("utf-8");
    let changed = false;
    const reasons = [];
    const policy = wcTargets.get(foundPath) ?? null;

    if (policy !== null) {
      const check = reconcileWorkflowConcurrencyContent(nextContent, policy);
      if (check.status !== "in_sync") {
        result.drift.push(`workflow_concurrency_${check.status}:${foundPath}`);
        nextContent = check.content;
        changed = true;
        reasons.push("concurrency policy");
        if (!(mode === "reconcile" && (canWriteDirectWorkflows || canDeliverPrWorkflows))) {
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
          if (!(mode === "reconcile" && (canWriteDirectWorkflows || canDeliverPrWorkflows))) {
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

    if (changed && mode === "reconcile") {
      const commitMsg = `chore(ci): reconcile ${reasons.join(" and ")} in ${foundPath} via Foundry reconciler`;
      if (canDeliverPrWorkflows) {
        prWorkflowUpdates.push({ path: foundPath, content: nextContent, message: commitMsg });
      } else if (canWriteDirectWorkflows) {
        try {
          await client.request("PUT", ep, {
            branch: defaultBranch,
            content: Buffer.from(nextContent, "utf-8").toString("base64"),
            message: commitMsg,
            sha: existing.sha,
          });
          if (reasons.includes("concurrency policy")) {
            result.actions.push(`updated_workflow_concurrency:${foundPath}`);
          }
          if (reasons.includes("pinned workflow refs")) {
            result.actions.push(`updated_workflow_pins:${foundPath}`);
          }
        } catch (err) {
          if (isProtectedPathError(err)) {
            result.warnings.push(`workflow_update_blocked:${foundPath} (${err.message})`);
          } else {
            throw err;
          }
        }
      }
    }
  }

  if (mode === "reconcile" && canDeliverPrWorkflows && prWorkflowUpdates.length > 0) {
    const delivered = await deliverFileUpdatesViaPr(
      client,
      rp,
      defaultBranch,
      "chore/foundry-reconcile-workflows",
      "chore(ci): reconcile workflow policies and pinned SHAs",
      "Automated workflow reconciliation by Foundry `reconcile-repos.mjs` (never auto-merged).",
      prWorkflowUpdates
    );
    for (const p of delivered.written) {
      result.actions.push(`updated_workflow_pr_branch:${p}`);
    }
    if (delivered.openedPr) {
      result.actions.push(`opened_workflows_pr:#${delivered.openedPr.number ?? "?"}`);
    }
  }

  if (result.warnings.length > 0) {
    result.status = mode === "reconcile" ? "reconciled_with_warnings" : "drift_detected";
  } else if (result.drift.length > 0) {
    result.status = mode === "reconcile" ? "reconciled" : "drift_detected";
  }
  return result;
}

/**
 * Shared helper for reconciling Forgejo Actions variables at any scope prefix
 * (`/repos/{owner}/{repo}`, `/orgs/{org}`, or `/user`).
 * Supports setting/updating declared variables (`actions_variables`, with `null`
 * acting as a layer-inheritance opt-out tombstone) and removing stale overrides
 * (`delete_actions_variables`).
 */
export async function reconcileActionsVariablesAtPrefix(
  client,
  apiPrefix,
  scopePrefix,
  desiredVars = {},
  deleteVars = [],
  mode = "reconcile",
  result = { drift: [], warnings: [], actions: [] }
) {
  const activeNames = new Set();
  for (const [varName, rawVal] of Object.entries(desiredVars ?? {})) {
    if (rawVal === undefined || rawVal === null) continue;
    activeNames.add(String(varName).toUpperCase());
    const wantVal = String(rawVal);
    const vp = `${apiPrefix}/actions/variables/${encodeURIComponent(varName)}`;
    const existingVar = await client.request("GET", vp, null, { allow404: true });
    if (existingVar === null) {
      result.drift.push(`${scopePrefix}actions_var_missing:${varName}`);
      if (mode === "reconcile") {
        await client.request("POST", vp, { name: varName, value: wantVal });
        result.actions.push(`created_${scopePrefix}actions_var:${varName}`);
      }
    } else if (String(existingVar.data ?? existingVar.value ?? "") !== wantVal) {
      result.drift.push(`${scopePrefix}actions_var_drifted:${varName}`);
      if (mode === "reconcile") {
        await client.request("PUT", vp, { name: varName, value: wantVal });
        result.actions.push(`updated_${scopePrefix}actions_var:${varName}`);
      }
    }
  }

  for (const varName of deleteVars ?? []) {
    if (!varName || activeNames.has(String(varName).toUpperCase())) continue;
    const vp = `${apiPrefix}/actions/variables/${encodeURIComponent(varName)}`;
    const existingVar = await client.request("GET", vp, null, { allow404: true });
    if (existingVar !== null) {
      result.drift.push(`${scopePrefix}actions_var_unexpected:${varName}`);
      if (mode === "reconcile") {
        await client.request("DELETE", vp);
        result.actions.push(`deleted_${scopePrefix}actions_var:${varName}`);
      }
    }
  }
  return result;
}

/** Reconcile organization-scoped Forgejo Actions variables (`/orgs/{org}/actions/variables/*`). */
export async function reconcileOrg(client, orgName, orgSpec = {}, mode = "reconcile") {
  const label = `org:${orgName}`;
  const result = { repo: label, scope: "organization", drift: [], warnings: [], actions: [], status: "in_sync" };
  const orgObj = await client.request("GET", `/orgs/${encodeURIComponent(orgName)}`, null, {
    allow404: true,
  });
  if (orgObj === null) {
    result.status = "error";
    result.error = `org_missing:${orgName} (organization does not exist on Forgejo)`;
    return result;
  }
  const canonicalOrg = String(orgObj.username ?? orgObj.name ?? orgName);
  await reconcileActionsVariablesAtPrefix(
    client,
    `/orgs/${encodeURIComponent(canonicalOrg)}`,
    "org_",
    orgSpec.actions_variables ?? {},
    orgSpec.delete_actions_variables ?? [],
    mode,
    result
  );
  if (result.warnings.length > 0) {
    result.status = mode === "reconcile" ? "reconciled_with_warnings" : "drift_detected";
  } else if (result.drift.length > 0) {
    result.status = mode === "reconcile" ? "reconciled" : "drift_detected";
  }
  return result;
}

/**
 * Reconcile user-scoped Forgejo Actions variables (`/user/actions/variables/*`).
 * Forgejo only exposes `/user/actions/variables` for the authenticated token owner,
 * so mismatched usernames fail closed (`status: "error"`, CLI exit 1) rather than
 * silently skipping declared variables.
 */
export async function reconcileUser(client, username, userSpec = {}, currentUser = "", mode = "reconcile") {
  const label = `user:${username}`;
  const result = { repo: label, scope: "user", drift: [], warnings: [], actions: [], status: "in_sync" };
  if (String(username).toLowerCase() !== String(currentUser).toLowerCase()) {
    result.status = "error";
    result.error =
      `user_actions_var_owner_mismatch:${username} ` +
      `(authenticated as ${currentUser}; Forgejo /user/actions/variables only manages the authenticated user)`;
    return result;
  }
  await reconcileActionsVariablesAtPrefix(
    client,
    "/user",
    "user_",
    userSpec.actions_variables ?? {},
    userSpec.delete_actions_variables ?? [],
    mode,
    result
  );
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
      repos: { type: "string", default: process.env.RECONCILE_REPOS ?? "" },
      concurrency: { type: "string", default: process.env.RECONCILE_CONCURRENCY ?? "4" },
      "fail-on-warnings": {
        type: "boolean",
        default: process.env.RECONCILE_FAIL_ON_WARNINGS === "true",
      },
      "allow-unconfigured-signing-key": {
        type: "boolean",
        default: process.env.RECONCILE_ALLOW_UNCONFIGURED_SIGNING_KEY === "true",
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
  const concurrency = Number.parseInt(values.concurrency, 10);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`ERROR: --concurrency must be a positive integer, got "${values.concurrency}".`);
    process.exit(1);
  }

  const loaded = loadSpecs(values.spec);
  const repoFilterSet = new Set(
    String(values.repos ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const filteredRepositories =
    repoFilterSet.size > 0
      ? loaded.repositories.filter(
          (r) =>
            repoFilterSet.has(`${r.owner}/${r.name}`.toLowerCase()) ||
            repoFilterSet.has(String(r.name).toLowerCase())
        )
      : loaded.repositories;
  const orgEntries = repoFilterSet.size > 0 ? [] : Object.entries(loaded.organizations ?? {});
  const userEntries = repoFilterSet.size > 0 ? [] : Object.entries(loaded.users ?? {});
  if (filteredRepositories.length === 0 && orgEntries.length === 0 && userEntries.length === 0) {
    console.error(`ERROR: No repositories, organizations, or users matched in ${values.spec}.`);
    process.exit(1);
  }

  const client = createClient({ baseUrl: values.url, token: values.token });
  const me = await client.request("GET", "/user");
  const currentUser = me?.login ?? me?.username ?? "";
  if (!currentUser) {
    console.error("ERROR: Unable to determine authenticated Forgejo user.");
    process.exit(1);
  }

  const runOpts = {
    allowUnconfiguredSigningKey: values["allow-unconfigured-signing-key"],
    teams: loaded.teams ?? {},
  };

  const userResults = await mapWithConcurrency(userEntries, concurrency, async ([username, uSpec]) => {
    try {
      return await reconcileUser(client, username, uSpec, currentUser, values.mode);
    } catch (err) {
      return {
        repo: `user:${username}`,
        scope: "user",
        status: "error",
        error: err?.message ?? String(err),
        drift: [],
        warnings: [],
        actions: [],
      };
    }
  });

  const orgResults = await mapWithConcurrency(orgEntries, concurrency, async ([orgName, oSpec]) => {
    try {
      return await reconcileOrg(client, orgName, oSpec, values.mode);
    } catch (err) {
      return {
        repo: `org:${orgName}`,
        scope: "organization",
        status: "error",
        error: err?.message ?? String(err),
        drift: [],
        warnings: [],
        actions: [],
      };
    }
  });

  const repoResults = await mapWithConcurrency(filteredRepositories, concurrency, (repo) =>
    reconcileRepoWithReport(client, repo, currentUser, values.mode, loaded.specDir, runOpts)
  );

  const results = [...userResults, ...orgResults, ...repoResults];
  const errorCount = results.filter((r) => r.status === "error").length;
  const skippedCount = results.filter((r) => r.status === "skipped").length;
  const driftCount = results.filter((r) => r.drift.length > 0).length;
  const warningCount = results.reduce((n, r) => n + r.warnings.length, 0);
  const failOnWarnings =
    values["fail-on-warnings"] || Boolean(loaded.defaults.fail_on_drift_warnings);
  const isActions = Boolean(process.env.GITHUB_ACTIONS || process.env.FORGEJO_ACTIONS);

  console.log(
    `[foundry-reconcile] mode=${values.mode} user=${currentUser} repos=${repoResults.length} ` +
      `orgs=${orgResults.length} users=${userResults.length} ` +
      `drift=${driftCount} warnings=${warningCount} skipped=${skippedCount} errors=${errorCount} concurrency=${concurrency}`
  );
  for (const r of results) {
    const extra = r.skip_reason ? ` reason=${r.skip_reason}` : r.error ? ` error=${r.error}` : "";
    console.log(
      `  - ${r.repo}: status=${r.status}${extra} ` +
        `drift=[${r.drift.join(", ") || "none"}] ` +
        `warnings=[${r.warnings.join(", ") || "none"}] ` +
        `actions=[${r.actions.join(", ") || "none"}]`
    );
    if (r.error) {
      if (isActions) console.log(`::error title=${r.repo}::${r.error}`);
      else console.error(`ERROR [${r.repo}]: ${r.error}`);
    }
    for (const w of r.warnings) {
      if (isActions) console.log(`::warning title=${r.repo}::${w}`);
      else console.warn(`WARN [${r.repo}]: ${w}`);
    }
  }
  if (errorCount > 0) {
    process.exit(1);
  }
  if ((values.mode === "audit" && driftCount > 0) || (failOnWarnings && warningCount > 0)) {
    process.exit(2);
  }
  process.exit(0);
}

const isEntrypoint =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
