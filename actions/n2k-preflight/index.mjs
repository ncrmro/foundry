// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_BOUNDARIES = new Set(["local-only", "sanitized-external-ok"]);
export const VALID_MODES = new Set(["local-only", "n2k-delegated"]);
export const VALID_PURPOSES = new Set(["usage", "eval"]);

/**
 * Compute the effective boundary under the most-restrictive-wins lattice:
 *   local-only < sanitized-external-ok
 * Unknown or empty boundaries fail closed to "local-only".
 * @param {string[]} boundaries
 * @returns {"local-only" | "sanitized-external-ok"}
 */
export function resolveBoundaryLattice(boundaries) {
  if (!Array.isArray(boundaries) || boundaries.length === 0) return "local-only";
  for (const raw of boundaries) {
    const normalized = String(raw ?? "").trim().toLowerCase();
    if (normalized !== "sanitized-external-ok") {
      return "local-only";
    }
  }
  return "sanitized-external-ok";
}

/** @type {Array<{ id: string, scope: "all" | "delegated", regex: RegExp }>} */
const BUILTIN_PATTERNS = [
  { id: "private_key", scope: "all", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: "bearer_token", scope: "all", regex: /\bBearer\s+[A-Za-z0-9._\-]{20,}/ },
  { id: "api_key_prefix", scope: "all", regex: /\b(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_\-]{12,}/ },
  { id: "jwt_token", scope: "all", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { id: "internal_svc_dns", scope: "delegated", regex: /\b[a-z0-9.-]+\.(?:svc\.cluster\.local|internal|localhost)\b/i },
  { id: "tailscale_cgnat_ip", scope: "delegated", regex: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { id: "rfc1918_private_ip", scope: "delegated", regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { id: "email_address", scope: "delegated", regex: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { id: "dag_stage_metadata", scope: "delegated", regex: /\b(?:stage\s+[123]\s+of|foundry-actions|agentic\s+dag|stage1-vault)\b/i },
];

const BLOCKED_ENV_KEY_RE =
  /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE|FORGEJO_|GITHUB_|AWS_|S3_|ACTIONS_ID_TOKEN|OPENAI_API|AI_GATEWAY_TOKEN|DATABASE_URL|SSH_)/i;

/** @param {string} s */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @param {string} text */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

/**
 * Validate a relative file path for safe staging (no traversal, no absolute path, no dotfiles).
 * @param {string} rel
 * @returns {string}
 */
export function normalizeSafeRelPath(rel) {
  const cleaned = String(rel ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..") || cleaned.includes("://")) {
    throw new Error(`Unsafe relative path "${rel}".`);
  }
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`Disallowed hidden or empty path segment in "${rel}".`);
    }
  }
  return segments.join("/");
}

/**
 * Recursively list regular files inside dir, rejecting symlinks and dotfiles.
 * @param {string} rootDir
 * @param {string} [prefix]
 * @returns {{ files: string[], violations: Array<{ surface: string, target: string, rule: string, detail: string }> }}
 */
function walkPayloadDir(rootDir, prefix = "") {
  /** @type {string[]} */
  const files = [];
  /** @type {Array<{ surface: string, target: string, rule: string, detail: string }>} */
  const violations = [];
  const entries = fs.readdirSync(path.join(rootDir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, rel);
    const lstat = fs.lstatSync(abs);
    if (entry.name.startsWith(".")) {
      violations.push({
        surface: "file",
        target: rel,
        rule: "hidden_file_blocked",
        detail: `Hidden file or directory "${rel}" is forbidden inside N2K payload_dir.`,
      });
      continue;
    }
    if (lstat.isSymbolicLink()) {
      violations.push({
        surface: "file",
        target: rel,
        rule: "symlink_blocked",
        detail: `Symlink "${rel}" is forbidden inside N2K payload_dir (prevents workspace escape).`,
      });
      continue;
    }
    if (lstat.isDirectory()) {
      const sub = walkPayloadDir(rootDir, rel);
      files.push(...sub.files);
      violations.push(...sub.violations);
    } else if (lstat.isFile()) {
      files.push(rel);
    } else {
      violations.push({
        surface: "file",
        target: rel,
        rule: "special_file_blocked",
        detail: `Non-regular file "${rel}" is forbidden inside N2K payload_dir.`,
      });
    }
  }
  return { files, violations };
}

/**
 * Detect binary or UTF-16/NUL-byte payloads that could evade UTF-8 text scanning.
 * @param {Buffer} buf
 */
function isBinaryOrNulPayload(buf) {
  if (buf.includes(0)) return true;
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return true;
  }
  return false;
}

/**
 * Scan one text surface for secret, PII, internal DNS, or caller-declared forbidden terms.
 * Redacts raw matched literals in violation detail strings so CI logs never echo secrets or private terms.
 * @param {{ surface: "prompt" | "file" | "env", target: string, text: string, delegated: boolean, forbiddenTerms: string[] }} opts
 * @returns {Array<{ surface: string, target: string, rule: string, detail: string }>}
 */
export function scanTextSurface(opts) {
  /** @type {Array<{ surface: string, target: string, rule: string, detail: string }>} */
  const hits = [];
  const text = String(opts.text ?? "");
  for (const pat of BUILTIN_PATTERNS) {
    if (pat.scope === "delegated" && !opts.delegated) continue;
    if (pat.regex.test(text)) {
      hits.push({
        surface: opts.surface,
        target: opts.target,
        rule: pat.id,
        detail: `${opts.surface} "${opts.target}" matched blocked pattern "${pat.id}".`,
      });
    }
  }
  if (opts.delegated) {
    for (let idx = 0; idx < opts.forbiddenTerms.length; idx++) {
      const term = String(opts.forbiddenTerms[idx] ?? "").trim();
      if (term.length < 2) continue;
      const re = new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(term)}(?![a-zA-Z0-9])`, "i");
      if (re.test(text)) {
        const digest = crypto.createHash("sha256").update(term.toLowerCase()).digest("hex").slice(0, 8);
        hits.push({
          surface: opts.surface,
          target: opts.target,
          rule: `forbidden_term#${idx}:${digest}`,
          detail: `${opts.surface} "${opts.target}" leaked forbidden_terms[${idx}] (redacted sha256:${digest}).`,
        });
      }
    }
  }
  return hits;
}

/**
 * Compute deterministic canonical manifest SHA-256 over the audited Stage 2 boundary, prompt, files, and env.
 * @param {{ effectiveBoundary: string, executionMode: string, purpose: string, promptSha256: string, files: Record<string, { bytes: number, sha256: string }>, stagedEnv: Record<string, string> }} parts
 */
export function computePayloadManifestSha256(parts) {
  /** @type {Record<string, { bytes: number, sha256: string }>} */
  const sortedFiles = {};
  for (const k of Object.keys(parts.files).sort()) {
    sortedFiles[k] = parts.files[k];
  }
  /** @type {Record<string, string>} */
  const sortedEnv = {};
  for (const k of Object.keys(parts.stagedEnv).sort()) {
    sortedEnv[k] = String(parts.stagedEnv[k] ?? "");
  }
  const canonical = JSON.stringify({
    effective_boundary: parts.effectiveBoundary,
    execution_mode: parts.executionMode,
    purpose: parts.purpose,
    prompt_sha256: parts.promptSha256,
    files: sortedFiles,
    staged_env: sortedEnv,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Run the fail-closed Stage 1 Need-to-Know (N2K) preflight check across:
 *   1. Data boundary lattice (including JSON file classification tags) & execution_mode / purpose policy
 *   2. Stage 2 prompt text
 *   3. Staged payload directory (strict exact file allowlist even when empty, no symlinks/dotfiles/binary, byte scan, SHA-256 manifest)
 *   4. Staged environment variable map (allowlist + sensitive key block + value scan)
 *
 * @param {{
 *   payloadDir: string,
 *   promptText?: string,
 *   dataBoundary?: string,
 *   sourceBoundaries?: string[],
 *   executionMode?: string,
 *   purpose?: string,
 *   allowlistedFiles?: string[],
 *   allowlistedEnv?: string[],
 *   stagedEnv?: Record<string, string>,
 *   forbiddenTerms?: string[],
 *   requestedModel?: string,
 *   allowedModels?: string[],
 * }} opts
 */
export function runN2kPreflight(opts) {
  /** @type {Array<{ surface: string, target: string, rule: string, detail: string }>} */
  const violations = [];

  const rawBoundary = String(opts.dataBoundary ?? "local-only").trim();
  /** @type {string[]} */
  const collectedBoundaries =
    opts.sourceBoundaries && opts.sourceBoundaries.length > 0
      ? [rawBoundary, ...opts.sourceBoundaries]
      : [rawBoundary];

  const executionMode = String(opts.executionMode ?? "local-only").trim();
  const purpose = String(opts.purpose ?? "usage").trim();

  if (!VALID_BOUNDARIES.has(rawBoundary)) {
    violations.push({
      surface: "policy",
      target: "data_boundary",
      rule: "invalid_data_boundary",
      detail: `Unsupported data_boundary "${rawBoundary}".`,
    });
  }
  if (!VALID_MODES.has(executionMode)) {
    violations.push({
      surface: "policy",
      target: "execution_mode",
      rule: "invalid_execution_mode",
      detail: `Unsupported execution_mode "${executionMode}".`,
    });
  }
  if (!VALID_PURPOSES.has(purpose)) {
    violations.push({
      surface: "policy",
      target: "purpose",
      rule: "invalid_purpose",
      detail: `Unsupported purpose "${purpose}".`,
    });
  }

  const delegated = executionMode === "n2k-delegated";
  const forbiddenTerms = Array.isArray(opts.forbiddenTerms) ? opts.forbiddenTerms : [];

  // Surface 1: Prompt text
  const promptText = typeof opts.promptText === "string" ? opts.promptText : "";
  const promptSha256 = crypto.createHash("sha256").update(promptText).digest("hex");
  let totalChars = promptText.length;
  if (promptText.length > 0) {
    violations.push(
      ...scanTextSurface({
        surface: "prompt",
        target: "stage2_prompt",
        text: promptText,
        delegated,
        forbiddenTerms,
      })
    );
  }

  // Surface 2: Staged workspace payload directory
  /** @type {Record<string, { bytes: number, sha256: string }>} */
  const fileManifest = {};
  const payloadDir = path.resolve(opts.payloadDir);
  if (!fs.existsSync(payloadDir) || !fs.statSync(payloadDir).isDirectory()) {
    violations.push({
      surface: "file",
      target: payloadDir,
      rule: "missing_payload_dir",
      detail: `Staged payload_dir does not exist or is not a directory: ${payloadDir}`,
    });
  } else {
    const normalizedAllowlist = new Set();
    for (const f of opts.allowlistedFiles ?? []) {
      try {
        normalizedAllowlist.add(normalizeSafeRelPath(f));
      } catch (err) {
        violations.push({
          surface: "file",
          target: String(f),
          rule: "unsafe_allowlist_path",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const walked = walkPayloadDir(payloadDir);
    violations.push(...walked.violations);

    for (const rel of walked.files) {
      // Fail-closed: when delegated, EVERY file must be in allowlistedFiles (even if allowlistedFiles is empty!)
      if (delegated && !normalizedAllowlist.has(rel)) {
        violations.push({
          surface: "file",
          target: rel,
          rule: "unallowlisted_staged_file",
          detail: `File "${rel}" inside payload_dir is not in allowlisted_files.`,
        });
      }
      const abs = path.join(payloadDir, rel);
      const buf = fs.readFileSync(abs);
      fileManifest[rel] = {
        bytes: buf.length,
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      };
      if (delegated && isBinaryOrNulPayload(buf)) {
        violations.push({
          surface: "file",
          target: rel,
          rule: "binary_or_nul_payload_blocked",
          detail: `File "${rel}" contains NUL bytes or UTF-16 BOM and cannot be text-audited for N2K delegation.`,
        });
        continue;
      }
      const text = buf.toString("utf-8");
      totalChars += text.length;

      // Inspect JSON files for explicit local-only classification tags to feed the monotonic boundary lattice
      if (rel.endsWith(".json")) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (typeof parsed.classification === "string") collectedBoundaries.push(parsed.classification);
            if (typeof parsed.data_boundary === "string") collectedBoundaries.push(parsed.data_boundary);
          }
        } catch {
          // Non-JSON or malformed JSON will still be text-scanned below
        }
      }

      violations.push(
        ...scanTextSurface({
          surface: "file",
          target: rel,
          text,
          delegated,
          forbiddenTerms,
        })
      );
    }

    if (delegated) {
      for (const reqFile of normalizedAllowlist) {
        if (!(reqFile in fileManifest)) {
          violations.push({
            surface: "file",
            target: reqFile,
            rule: "missing_allowlisted_file",
            detail: `Allowlisted file "${reqFile}" was not staged in payload_dir.`,
          });
        }
      }
    }
  }

  // Evaluate most-restrictive-wins boundary lattice after inspecting all staged files
  const effectiveBoundary = resolveBoundaryLattice(collectedBoundaries);
  if (delegated && effectiveBoundary !== "sanitized-external-ok") {
    violations.push({
      surface: "policy",
      target: "data_boundary",
      rule: "local_only_blocks_delegation",
      detail: `execution_mode="n2k-delegated" is forbidden when effective data_boundary="${effectiveBoundary}".`,
    });
  }

  if (delegated && opts.requestedModel && Array.isArray(opts.allowedModels) && opts.allowedModels.length > 0) {
    if (!opts.allowedModels.includes(opts.requestedModel)) {
      violations.push({
        surface: "policy",
        target: "requested_model",
        rule: "model_not_allowlisted_for_purpose",
        detail: `Model "${opts.requestedModel}" is not in allowed_models for purpose="${purpose}".`,
      });
    }
  }

  // Surface 3: Staged environment variables
  const allowlistedEnv = new Set((opts.allowlistedEnv ?? []).map((k) => String(k).trim()).filter(Boolean));
  const stagedEnv = opts.stagedEnv ?? {};
  /** @type {string[]} */
  const auditedEnvKeys = [];
  for (const [k, rawVal] of Object.entries(stagedEnv)) {
    auditedEnvKeys.push(k);
    if (BLOCKED_ENV_KEY_RE.test(k)) {
      violations.push({
        surface: "env",
        target: k,
        rule: "sensitive_env_key_blocked",
        detail: `Sensitive environment variable "${k}" cannot be staged to Stage 2.`,
      });
    }
    if (delegated && !allowlistedEnv.has(k)) {
      violations.push({
        surface: "env",
        target: k,
        rule: "unallowlisted_env_key",
        detail: `Environment variable "${k}" is not in allowlisted_env.`,
      });
    }
    const val = String(rawVal ?? "");
    totalChars += k.length + val.length;
    violations.push(
      ...scanTextSurface({
        surface: "env",
        target: k,
        text: val,
        delegated,
        forbiddenTerms,
      })
    );
  }

  const passed = violations.length === 0;
  const egressAllowed = passed && delegated && effectiveBoundary === "sanitized-external-ok";
  const manifestSha256 = computePayloadManifestSha256({
    effectiveBoundary,
    executionMode,
    purpose,
    promptSha256,
    files: fileManifest,
    stagedEnv,
  });

  return {
    schema_version: "n2k-preflight-audit-v1",
    passed,
    egress_allowed: egressAllowed,
    effective_boundary: effectiveBoundary,
    execution_mode: executionMode,
    purpose,
    leaked_count: violations.length,
    staged_file_count: Object.keys(fileManifest).length,
    staged_env_keys: auditedEnvKeys.sort(),
    est_tokens: Math.ceil(totalChars / 4),
    prompt_sha256: promptSha256,
    manifest_sha256: manifestSha256,
    files: fileManifest,
    violations,
  };
}

/**
 * Safely parse a JSON array env input.
 * @param {string | undefined} raw
 * @param {string} name
 * @returns {string[]}
 */
function parseJsonStringArray(raw, name) {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`${name} must be a JSON array.`);
  return parsed.map((v) => String(v));
}

/** @param {NodeJS.ProcessEnv} [env] */
export function runCli(env = process.env) {
  const payloadDir = env.INPUT_PAYLOAD_DIR;
  if (!payloadDir) throw new Error("INPUT_PAYLOAD_DIR is required.");

  let promptText = "";
  if (env.INPUT_PROMPT_FILE) {
    if (!fs.existsSync(env.INPUT_PROMPT_FILE)) {
      throw new Error(`INPUT_PROMPT_FILE does not exist (fail-closed): ${env.INPUT_PROMPT_FILE}`);
    }
    promptText = fs.readFileSync(env.INPUT_PROMPT_FILE, "utf-8");
  }

  /** @type {Record<string, string>} */
  let stagedEnv = {};
  if (env.INPUT_STAGED_ENV_FILE) {
    if (!fs.existsSync(env.INPUT_STAGED_ENV_FILE)) {
      throw new Error(`INPUT_STAGED_ENV_FILE does not exist (fail-closed): ${env.INPUT_STAGED_ENV_FILE}`);
    }
    stagedEnv = JSON.parse(fs.readFileSync(env.INPUT_STAGED_ENV_FILE, "utf-8"));
  }

  const report = runN2kPreflight({
    payloadDir,
    promptText,
    dataBoundary: env.INPUT_DATA_BOUNDARY || "local-only",
    sourceBoundaries: parseJsonStringArray(env.INPUT_SOURCE_BOUNDARIES_JSON, "source_boundaries_json"),
    executionMode: env.INPUT_EXECUTION_MODE || "local-only",
    purpose: env.INPUT_PURPOSE || "usage",
    allowlistedFiles: parseJsonStringArray(env.INPUT_ALLOWLISTED_FILES_JSON, "allowlisted_files_json"),
    allowlistedEnv: parseJsonStringArray(env.INPUT_ALLOWLISTED_ENV_JSON, "allowlisted_env_json"),
    stagedEnv,
    forbiddenTerms: parseJsonStringArray(env.INPUT_FORBIDDEN_TERMS_JSON, "forbidden_terms_json"),
    requestedModel: env.INPUT_REQUESTED_MODEL || "",
    allowedModels: parseJsonStringArray(env.INPUT_ALLOWED_MODELS_JSON, "allowed_models_json"),
  });

  if (env.INPUT_AUDIT_OUT) {
    fs.mkdirSync(path.dirname(path.resolve(env.INPUT_AUDIT_OUT)), { recursive: true });
    fs.writeFileSync(env.INPUT_AUDIT_OUT, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (env.GITHUB_OUTPUT) {
    const out = [
      `passed=${report.passed}`,
      `egress_allowed=${report.egress_allowed}`,
      `leaked_count=${report.leaked_count}`,
      `staged_file_count=${report.staged_file_count}`,
      `est_tokens=${report.est_tokens}`,
      `manifest_sha256=${report.manifest_sha256}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }

  if (!report.passed) {
    console.error("ERROR: N2K preflight failed (fail-closed):");
    for (const v of report.violations) {
      console.error(`  - [${v.surface}:${v.rule}] ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `OK: N2K preflight passed (boundary=${report.effective_boundary}, mode=${report.execution_mode}, files=${report.staged_file_count}, env=${report.staged_env_keys.length}, est_tokens=${report.est_tokens})`
  );
  return report;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
