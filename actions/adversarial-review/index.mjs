// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callGatewayWithRetry, parseCellJudgment, sanitizeCellId } from "../agent-cell/index.mjs";
import { buildHarnessCommand, normalizeHarness, runCliHarness } from "../agent-cell/harness.mjs";
import {
  VALID_BOUNDARIES,
  VALID_MODES,
  VALID_PURPOSES,
  computePayloadManifestSha256,
  estimateTokens,
  normalizeSafeRelPath,
  resolveBoundaryLattice,
  runN2kPreflight,
} from "../n2k-preflight/index.mjs";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const TARGET_REF_RE = /^[a-zA-Z0-9._/@#:-]*$/;
const RUBRIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TOKEN_KEY_RE = /^[A-Z][A-Z0-9_]{2,23}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,47}$/;

const ALLOWED_ROOT_KEYS = new Set([
  "$schema",
  "schema_version",
  "run_id",
  "use_case",
  "data_boundary",
  "execution_mode",
  "purpose",
  "subject",
  "n2k",
  "models",
  "verification",
]);
const ALLOWED_SUBJECT_KEYS = new Set(["prompt", "target_ref", "rubric", "workspace_files"]);
const ALLOWED_RUBRIC_KEYS = new Set(["id", "label", "weight"]);
const ALLOWED_N2K_KEYS = new Set([
  "tier",
  "stage2_prompt",
  "allowlisted_files",
  "allowlisted_env",
  "forbidden_terms",
  "token_map",
  "allowed_delegated_models",
  "purpose_model_allowlists",
]);
const ALLOWED_MODELS_KEYS = new Set([
  "proposer",
  "critic",
  "judge",
  "proposer_harness",
  "critic_harness",
  "judge_harness",
  "model_tier",
  "semantic_guard",
]);
const ALLOWED_MODEL_TIERS = new Set(["local-small", "local-medium", "local-large", "hosted-frontier"]);
const ALLOWED_VERIFICATION_KEYS = new Set(["require_live", "min_score", "fail_closed_on_leak", "deterministic_verifier"]);
const ALLOWED_N2K_TIERS = new Set(["tier1-narrowed", "tier2-deidentified"]);
const ALLOWED_VERIFIERS = new Set(["none", "assembly-lint", "json-schema"]);
const VAULT_ENVELOPE_SCHEMA = "adversarial-stage1-vault-aead-v1";
const MIN_VAULT_KEY_BYTES = 16;

/**
 * Derive a 32-byte per-run AES-256-GCM key from FOUNDRY_VAULT_KEY via HKDF-SHA256.
 * @param {string} vaultKey
 * @param {Buffer} salt
 * @param {string} runId
 * @returns {Buffer}
 */
function deriveVaultKey(vaultKey, salt, runId) {
  const keyStr = String(vaultKey ?? "");
  if (Buffer.byteLength(keyStr, "utf-8") < MIN_VAULT_KEY_BYTES) {
    throw new Error(
      `FOUNDRY_VAULT_KEY must be at least ${MIN_VAULT_KEY_BYTES} bytes for AEAD Stage 1 vault encryption (fail-closed).`
    );
  }
  const derived = crypto.hkdfSync(
    "sha256",
    Buffer.from(keyStr, "utf-8"),
    salt,
    Buffer.from(`foundry:adversarial-review:stage1-vault-v1:${runId}`, "utf-8"),
    32
  );
  return Buffer.from(derived);
}

/**
 * Encrypt stage1-vault.json into an authenticated AES-256-GCM envelope bound via AAD to
 * (run_id, manifest_sha256) so ephemeral K8s Stage 3 runners can decrypt without exposing
 * plaintext PII or token maps in Forgejo artifacts.
 * @param {any} vault
 * @param {string} vaultKey
 */
export function encryptStage1Vault(vault, vaultKey) {
  const runId = String(vault?.run_id ?? "").trim();
  const manifestSha256 = String(vault?.preflight?.manifest_sha256 ?? "").trim();
  if (!runId || !manifestSha256) {
    throw new Error("Cannot encrypt Stage 1 vault without run_id and preflight.manifest_sha256.");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveVaultKey(vaultKey, salt, runId);
  const aad = Buffer.from(`${VAULT_ENVELOPE_SCHEMA}:${runId}:${manifestSha256}`, "utf-8");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(vault), "utf-8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    schema_version: VAULT_ENVELOPE_SCHEMA,
    alg: "aes-256-gcm",
    kdf: "hkdf-sha256",
    run_id: runId,
    manifest_sha256: manifestSha256,
    salt_b64: salt.toString("base64"),
    iv_b64: iv.toString("base64"),
    tag_b64: tag.toString("base64"),
    ciphertext_b64: ciphertext.toString("base64"),
  };
}

/**
 * Decrypt and verify an authenticated AES-256-GCM Stage 1 vault envelope.
 * Fails closed on missing/short key, auth-tag mismatch, or run_id/manifest_sha256 mismatch.
 * @param {any} envelope
 * @param {string} vaultKey
 * @param {{ runId?: string, manifestSha256?: string }} [expected]
 */
export function decryptStage1Vault(envelope, vaultKey, expected = {}) {
  if (!isPlainObject(envelope) || envelope.schema_version !== VAULT_ENVELOPE_SCHEMA) {
    throw new Error("Invalid Stage 1 vault envelope schema_version (fail-closed).");
  }
  if (envelope.alg !== "aes-256-gcm" || envelope.kdf !== "hkdf-sha256") {
    throw new Error(`Unsupported Stage 1 vault envelope cipher/kdf: ${envelope.alg}/${envelope.kdf} (fail-closed).`);
  }
  const runId = String(envelope.run_id ?? "").trim();
  const manifestSha256 = String(envelope.manifest_sha256 ?? "").trim();
  if (!runId || !manifestSha256) {
    throw new Error("Stage 1 vault envelope missing run_id or manifest_sha256 (fail-closed).");
  }
  if (expected.runId && runId !== expected.runId) {
    throw new Error(
      `Stage 1 vault envelope run_id mismatch (expected=${expected.runId}, actual=${runId}); failing closed.`
    );
  }
  if (expected.manifestSha256 && manifestSha256 !== expected.manifestSha256) {
    throw new Error(
      `Stage 1 vault envelope manifest_sha256 mismatch (expected=${expected.manifestSha256}, actual=${manifestSha256}); failing closed.`
    );
  }
  if (!vaultKey) {
    throw new Error("Encrypted Stage 1 vault envelope present but FOUNDRY_VAULT_KEY is missing (fail-closed).");
  }
  const salt = Buffer.from(String(envelope.salt_b64 ?? ""), "base64");
  const iv = Buffer.from(String(envelope.iv_b64 ?? ""), "base64");
  const tag = Buffer.from(String(envelope.tag_b64 ?? ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext_b64 ?? ""), "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Malformed Stage 1 vault AEAD parameters (fail-closed).");
  }
  const key = deriveVaultKey(vaultKey, salt, runId);
  const aad = Buffer.from(`${VAULT_ENVELOPE_SCHEMA}:${runId}:${manifestSha256}`, "utf-8");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Stage 1 vault AEAD authentication/decryption failed (wrong key or tampered ciphertext; fail-closed).");
  }
  const vault = JSON.parse(plaintext.toString("utf-8"));
  if (
    !isPlainObject(vault) ||
    vault.schema_version !== "adversarial-stage1-vault-v1" ||
    vault.run_id !== runId ||
    vault.preflight?.manifest_sha256 !== manifestSha256
  ) {
    throw new Error("Decrypted Stage 1 vault failed internal consistency verification (fail-closed).");
  }
  return vault;
}

/** @param {string} s */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @param {unknown} v */
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validate an adversarial-review-v1 request payload with 1:1 parity against
 * schemas/workflows/adversarial-review.schema.json.
 * @param {any} doc
 * @returns {string[]}
 */
export function validateAdversarialReviewRequest(doc) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(doc)) return ["Root request must be a JSON object."];
  for (const k of Object.keys(doc)) {
    if (!ALLOWED_ROOT_KEYS.has(k)) errors.push(`Unknown top-level property "${k}".`);
  }
  if (doc.schema_version !== "adversarial-review-v1") {
    errors.push(`schema_version must be "adversarial-review-v1", got ${JSON.stringify(doc.schema_version)}.`);
  }
  if (doc.run_id !== undefined && (typeof doc.run_id !== "string" || !RUN_ID_RE.test(doc.run_id))) {
    errors.push(`Invalid run_id ${JSON.stringify(doc.run_id)}.`);
  }
  if (typeof doc.use_case !== "string" || !SLUG_RE.test(doc.use_case)) {
    errors.push(`use_case must match ${SLUG_RE} (got ${JSON.stringify(doc.use_case)}).`);
  }
  if (!VALID_BOUNDARIES.has(doc.data_boundary)) {
    errors.push(`data_boundary must be local-only|sanitized-external-ok (got ${JSON.stringify(doc.data_boundary)}).`);
  }
  if (!VALID_MODES.has(doc.execution_mode)) {
    errors.push(`execution_mode must be local-only|n2k-delegated (got ${JSON.stringify(doc.execution_mode)}).`);
  }
  if (!VALID_PURPOSES.has(doc.purpose)) {
    errors.push(`purpose must be usage|eval (got ${JSON.stringify(doc.purpose)}).`);
  }
  if (doc.data_boundary === "local-only" && doc.execution_mode === "n2k-delegated") {
    errors.push("Monotonic boundary violation: data_boundary=local-only requires execution_mode=local-only.");
  }
  if (doc.execution_mode === "n2k-delegated" && doc.data_boundary !== "sanitized-external-ok") {
    errors.push("execution_mode=n2k-delegated requires data_boundary=sanitized-external-ok.");
  }

  if (!isPlainObject(doc.subject)) {
    errors.push("subject must be an object.");
  } else {
    for (const k of Object.keys(doc.subject)) {
      if (!ALLOWED_SUBJECT_KEYS.has(k)) errors.push(`Unknown subject property "${k}".`);
    }
    if (typeof doc.subject.prompt !== "string" || doc.subject.prompt.trim().length < 10 || doc.subject.prompt.length > 8000) {
      errors.push("subject.prompt must be a string between 10 and 8000 characters.");
    }
    if (doc.subject.target_ref !== undefined && (typeof doc.subject.target_ref !== "string" || doc.subject.target_ref.length > 200 || !TARGET_REF_RE.test(doc.subject.target_ref))) {
      errors.push(`Invalid subject.target_ref ${JSON.stringify(doc.subject.target_ref)}.`);
    }
    if (doc.subject.rubric !== undefined) {
      if (!Array.isArray(doc.subject.rubric) || doc.subject.rubric.length < 1 || doc.subject.rubric.length > 8) {
        errors.push("subject.rubric must be an array of 1-8 items.");
      } else {
        for (let i = 0; i < doc.subject.rubric.length; i++) {
          const r = doc.subject.rubric[i];
          if (!isPlainObject(r)) {
            errors.push(`subject.rubric[${i}] must be an object.`);
            continue;
          }
          for (const k of Object.keys(r)) {
            if (!ALLOWED_RUBRIC_KEYS.has(k)) errors.push(`Unknown subject.rubric[${i}] property "${k}".`);
          }
          if (typeof r.id !== "string" || !RUBRIC_ID_RE.test(r.id)) errors.push(`Invalid subject.rubric[${i}].id.`);
          if (typeof r.label !== "string" || r.label.length < 3 || r.label.length > 160) errors.push(`Invalid subject.rubric[${i}].label.`);
          if (typeof r.weight !== "number" || !Number.isFinite(r.weight) || r.weight <= 0 || r.weight > 1) errors.push(`Invalid subject.rubric[${i}].weight.`);
        }
      }
    }
    if (doc.subject.workspace_files !== undefined) {
      if (!Array.isArray(doc.subject.workspace_files) || doc.subject.workspace_files.length > 32) {
        errors.push("subject.workspace_files must be an array of at most 32 relative paths.");
      } else {
        const seen = new Set();
        for (const f of doc.subject.workspace_files) {
          if (typeof f !== "string") {
            errors.push("subject.workspace_files entries must be strings.");
            continue;
          }
          try {
            const norm = normalizeSafeRelPath(f);
            if (seen.has(norm)) errors.push(`Duplicate subject.workspace_files entry "${f}".`);
            seen.add(norm);
          } catch (err) {
            errors.push(`subject.workspace_files entry invalid: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
  }

  if (!isPlainObject(doc.models)) {
    errors.push("models must be an object with proposer, critic, and judge.");
  } else {
    for (const k of Object.keys(doc.models)) {
      if (!ALLOWED_MODELS_KEYS.has(k)) errors.push(`Unknown models property "${k}".`);
    }
    for (const role of ["proposer", "critic", "judge"]) {
      if (typeof doc.models[role] !== "string" || !doc.models[role].trim() || doc.models[role].length > 120) {
        errors.push(`models.${role} must be a non-empty string (<=120 chars).`);
      }
    }
    for (const hk of ["proposer_harness", "critic_harness", "judge_harness"]) {
      if (doc.models[hk] !== undefined) {
        try {
          normalizeHarness(doc.models[hk]);
        } catch (err) {
          errors.push(`models.${hk}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (doc.models.model_tier !== undefined && !ALLOWED_MODEL_TIERS.has(doc.models.model_tier)) {
      errors.push(`Invalid models.model_tier ${JSON.stringify(doc.models.model_tier)}.`);
    }
    if (doc.models.semantic_guard !== undefined && (typeof doc.models.semantic_guard !== "string" || !doc.models.semantic_guard.trim() || doc.models.semantic_guard.length > 120)) {
      errors.push("models.semantic_guard must be a non-empty string (<=120 chars).");
    }
  }

  if (doc.execution_mode === "n2k-delegated" && !isPlainObject(doc.n2k)) {
    errors.push("n2k section is required when execution_mode=n2k-delegated.");
  }
  if (doc.n2k !== undefined) {
    const n = doc.n2k;
    if (!isPlainObject(n)) {
      errors.push("n2k must be an object.");
    } else {
      for (const k of Object.keys(n)) {
        if (!ALLOWED_N2K_KEYS.has(k)) errors.push(`Unknown n2k property "${k}".`);
      }
      if (!ALLOWED_N2K_TIERS.has(n.tier)) {
        errors.push(`n2k.tier must be tier1-narrowed|tier2-deidentified (got ${JSON.stringify(n.tier)}).`);
      }
      if (n.stage2_prompt !== undefined && (typeof n.stage2_prompt !== "string" || n.stage2_prompt.trim().length < 10 || n.stage2_prompt.length > 8000)) {
        errors.push("n2k.stage2_prompt must be a string between 10 and 8000 characters.");
      }
      if (!Array.isArray(n.allowlisted_files) || n.allowlisted_files.length > 16) {
        errors.push("n2k.allowlisted_files must be an array of at most 16 relative paths.");
      } else {
        const seen = new Set();
        for (const f of n.allowlisted_files) {
          if (typeof f !== "string") {
            errors.push("n2k.allowlisted_files entries must be strings.");
            continue;
          }
          try {
            const norm = normalizeSafeRelPath(f);
            if (seen.has(norm)) errors.push(`Duplicate n2k.allowlisted_files entry "${f}".`);
            seen.add(norm);
          } catch (err) {
            errors.push(`n2k.allowlisted_files invalid: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (!Array.isArray(n.allowlisted_env) || n.allowlisted_env.length > 16) {
        errors.push("n2k.allowlisted_env must be an array of at most 16 env keys.");
      } else {
        for (const k of n.allowlisted_env) {
          if (typeof k !== "string" || !ENV_KEY_RE.test(k)) {
            errors.push(`n2k.allowlisted_env invalid key ${JSON.stringify(k)}.`);
          }
        }
      }
      if (!Array.isArray(n.forbidden_terms) || n.forbidden_terms.length > 64) {
        errors.push("n2k.forbidden_terms must be an array of at most 64 terms.");
      } else {
        for (const t of n.forbidden_terms) {
          if (typeof t !== "string" || t.length < 2 || t.length > 120) {
            errors.push(`Invalid n2k.forbidden_terms entry ${JSON.stringify(t)}.`);
          }
        }
      }
      if (n.token_map !== undefined) {
        if (!isPlainObject(n.token_map)) {
          errors.push("n2k.token_map must be an object.");
        } else {
          for (const [tok, lit] of Object.entries(n.token_map)) {
            if (!TOKEN_KEY_RE.test(tok)) errors.push(`Invalid n2k.token_map key "${tok}".`);
            if (typeof lit !== "string" || !lit.trim() || lit.length > 200) errors.push(`Invalid n2k.token_map value for "${tok}".`);
          }
        }
      }
      if (n.allowed_delegated_models !== undefined) {
        if (!Array.isArray(n.allowed_delegated_models) || n.allowed_delegated_models.some((m) => typeof m !== "string" || !m.trim())) {
          errors.push("n2k.allowed_delegated_models must be an array of non-empty model strings.");
        }
      }
      if (n.purpose_model_allowlists !== undefined) {
        if (!isPlainObject(n.purpose_model_allowlists)) {
          errors.push("n2k.purpose_model_allowlists must be an object.");
        } else {
          for (const [pk, list] of Object.entries(n.purpose_model_allowlists)) {
            if (!VALID_PURPOSES.has(pk)) errors.push(`Unknown n2k.purpose_model_allowlists key "${pk}".`);
            if (!Array.isArray(list) || list.some((m) => typeof m !== "string" || !m.trim())) {
              errors.push(`n2k.purpose_model_allowlists.${pk} must be an array of non-empty strings.`);
            }
          }
        }
      }
    }
  }

  if (doc.verification !== undefined) {
    const v = doc.verification;
    if (!isPlainObject(v)) {
      errors.push("verification must be an object.");
    } else {
      for (const k of Object.keys(v)) {
        if (!ALLOWED_VERIFICATION_KEYS.has(k)) errors.push(`Unknown verification property "${k}".`);
      }
      if (v.require_live !== undefined && typeof v.require_live !== "boolean") {
        errors.push("verification.require_live must be a boolean.");
      }
      if (v.fail_closed_on_leak !== undefined && v.fail_closed_on_leak !== true) {
        errors.push("verification.fail_closed_on_leak must be true.");
      }
      if (v.deterministic_verifier !== undefined && !ALLOWED_VERIFIERS.has(v.deterministic_verifier)) {
        errors.push(`Unsupported deterministic_verifier "${v.deterministic_verifier}".`);
      }
      if (v.min_score !== undefined && (typeof v.min_score !== "number" || !Number.isFinite(v.min_score) || v.min_score < 0 || v.min_score > 1)) {
        errors.push("verification.min_score must be a finite number in [0, 1].");
      }
    }
  }

  return errors;
}

/**
 * Walk every path component under rootDir to reject symlinks anywhere in the path
 * AND verify realpath stays strictly inside rootDir.
 * @param {string} rootDir
 * @param {string} safeRel
 */
function assertNoSymlinkEscape(rootDir, safeRel) {
  const realRoot = fs.realpathSync(rootDir);
  let cur = rootDir;
  for (const seg of safeRel.split("/")) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      throw new Error(`Allowlisted workspace file not found: ${safeRel}`);
    }
    const lst = fs.lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`Symlink component blocked in workspace path: ${safeRel}`);
    }
  }
  const finalStat = fs.lstatSync(cur);
  if (!finalStat.isFile()) {
    throw new Error(`Allowlisted path must be a regular file: ${safeRel}`);
  }
  const realSrc = fs.realpathSync(cur);
  if (realSrc !== realRoot && !realSrc.startsWith(realRoot + path.sep)) {
    throw new Error(`Workspace path escapes root boundary: ${safeRel}`);
  }
  return cur;
}

/**
 * Deterministically replace private literals with opaque tokens (longest literal first).
 * Returns `{ text, activeMap }` recording tokens actually substituted or already present.
 * @param {string} input
 * @param {Record<string, string>} tokenMap
 */
export function deidentifyText(input, tokenMap = {}) {
  let out = String(input ?? "");
  /** @type {Record<string, string>} */
  const activeMap = {};
  const entries = Object.entries(tokenMap).sort((a, b) => b[1].length - a[1].length);
  for (const [token, literal] of entries) {
    if (!literal) continue;
    const litRe = new RegExp(escapeRegex(literal), "gi");
    const tokRe = new RegExp(`(?<![A-Z0-9_])${escapeRegex(token)}(?![A-Z0-9_])`);
    if (litRe.test(out)) {
      out = out.replace(litRe, token);
      activeMap[token] = literal;
    } else if (tokRe.test(out)) {
      activeMap[token] = literal;
    }
  }
  return { text: out, activeMap };
}

/**
 * Deterministically re-hydrate opaque tokens back to private literals in Stage 3 (local only).
 * Uses longest-first token-boundary replacement and computes exact preservation fidelity:
 *   fidelity = rehydratedRequiredTokens / requiredTokens
 * Dropping or corrupting ANY required token lowers fidelity below 1.0 so Stage 3 fails closed.
 *
 * @param {string} input
 * @param {Record<string, string>} activeMap
 * @param {string[]} [requiredTokens]
 */
export function rehydrateText(input, activeMap = {}, requiredTokens = Object.keys(activeMap)) {
  let out = String(input ?? "");
  const allTokens = Object.keys(activeMap).sort((a, b) => b.length - a.length);
  const reqList = Array.from(new Set(requiredTokens.filter((t) => t in activeMap)));

  /** @type {string[]} */
  const rehydratedTokens = [];
  for (const token of allTokens) {
    const literal = activeMap[token];
    const re = new RegExp(`(?<![A-Z0-9_])${escapeRegex(token)}(?![A-Z0-9_])`, "g");
    if (re.test(out)) {
      out = out.replace(re, literal);
      rehydratedTokens.push(token);
    }
  }

  if (reqList.length === 0) {
    return { text: out, fidelity: 1.0, rehydratedTokens, missingTokens: [] };
  }

  const rehydratedSet = new Set(rehydratedTokens);
  const missingTokens = reqList.filter((t) => !rehydratedSet.has(t));
  const leftoverTokens = allTokens.filter((t) =>
    new RegExp(`(?<![A-Z0-9_])${escapeRegex(t)}(?![A-Z0-9_])`).test(out)
  );
  const matchedCount = reqList.length - missingTokens.length;
  const rawFidelity = leftoverTokens.length > 0 ? 0.0 : matchedCount / reqList.length;
  return {
    text: out,
    fidelity: Number(rawFidelity.toFixed(3)),
    rehydratedTokens,
    missingTokens,
  };
}

/**
 * Enforce fail-closed trusted local gateway host AND local model allowlist for local-only /
 * Stage 3 re-hydrated private inference to prevent SSRF or accidental exfiltration to hosted APIs.
 * In local-only mode, BOTH a non-empty trusted host allowlist (`LOCAL_GATEWAY_ALLOWED_HOSTS` or
 * `policy.allowedHosts`) AND a non-empty trusted local model allowlist (`LOCAL_GATEWAY_ALLOWED_MODELS`
 * or `policy.allowedModels`) MUST be explicitly configured whenever a `gatewayUrl` is used — unset
 * allowlists fail closed.
 *
 * @param {string} gatewayUrl
 * @param {string} executionMode
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ model?: string, dataBoundary?: string, allowedHosts?: string[], allowedModels?: string[] }} [policy]
 */
export function assertGatewayHostAllowed(gatewayUrl, executionMode, env = process.env, policy = {}) {
  if (!gatewayUrl) return;
  const parsed = new URL(gatewayUrl);
  const isLocalOnly = executionMode === "local-only" || policy.dataBoundary === "local-only";
  if (!isLocalOnly) return;

  const rawHosts = Array.isArray(policy.allowedHosts)
    ? policy.allowedHosts
    : String(env.LOCAL_GATEWAY_ALLOWED_HOSTS ?? "").split(",");
  const allowedHosts = new Set(rawHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  if (allowedHosts.size === 0) {
    throw new Error(
      "LOCAL_GATEWAY_ALLOWED_HOSTS must be explicitly configured before sending local-only or re-hydrated private inference (fail-closed)."
    );
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase()) && !allowedHosts.has(parsed.host.toLowerCase())) {
    throw new Error(
      `Gateway host "${parsed.host}" is not in LOCAL_GATEWAY_ALLOWED_HOSTS for local-only execution (fail-closed).`
    );
  }

  const rawModels = Array.isArray(policy.allowedModels)
    ? policy.allowedModels
    : String(env.LOCAL_GATEWAY_ALLOWED_MODELS ?? "").split(",");
  const allowedModels = new Set(rawModels.map((m) => String(m).trim()).filter(Boolean));
  if (allowedModels.size === 0) {
    throw new Error(
      "LOCAL_GATEWAY_ALLOWED_MODELS must be explicitly configured before sending local-only or re-hydrated private inference (fail-closed)."
    );
  }
  const model = String(policy.model ?? "").trim();
  if (!model || !allowedModels.has(model)) {
    throw new Error(
      `Model "${model}" is not in LOCAL_GATEWAY_ALLOWED_MODELS for local-only execution (fail-closed).`
    );
  }
}

/**
 * Stage 1 (strictly local): Validate contract, enforce monotonic boundary lattice, narrow prompt/rubric/files/env,
 * write isolated `stage2-payload/` (including `stage2-bundle.json` and `stage2-env.json`), run fail-closed
 * `n2k-preflight` over EVERY staged byte, and persist `stage1-vault.json` in a separate `vaultDir`.
 *
 * @param {{
 *   request: any,
 *   workspaceRoot: string,
 *   vaultDir: string,
 *   payloadDir: string,
 *   stage2OutDir?: string,
 *   boundaryOverride?: string,
 *   vaultKey?: string,
 *   processEnv?: Record<string, string | undefined>,
 * }} opts
 */
export function runPrepareStage(opts) {
  const req = structuredClone(opts.request);
  const errors = validateAdversarialReviewRequest(req);
  if (errors.length > 0) {
    throw new Error(`Invalid adversarial-review-v1 request:\n  - ${errors.join("\n  - ")}`);
  }

  // Monotonic boundary lattice: overrides can ONLY tighten (sanitized-external-ok -> local-only), never weaken!
  const effectiveDeclaredBoundary = opts.boundaryOverride
    ? resolveBoundaryLattice([req.data_boundary, opts.boundaryOverride])
    : req.data_boundary;
  if (effectiveDeclaredBoundary === "local-only" && req.execution_mode === "n2k-delegated") {
    throw new Error(
      `Monotonic boundary violation: effective data_boundary="${effectiveDeclaredBoundary}" forbids execution_mode="n2k-delegated".`
    );
  }
  req.data_boundary = effectiveDeclaredBoundary;

  const runId = sanitizeCellId(req.run_id || `adv-${Date.now()}`);
  const startedAt = new Date().toISOString();
  const vaultDir = path.resolve(opts.vaultDir);
  const payloadDir = path.resolve(opts.payloadDir);
  const stage2OutDir = path.resolve(opts.stage2OutDir || path.join(path.dirname(payloadDir), "stage2-output"));
  const workspaceRoot = path.resolve(opts.workspaceRoot);

  // Enforce strict directory separation between private vaultDir and isolated payloadDir
  if (vaultDir === payloadDir || payloadDir.startsWith(vaultDir + path.sep) || vaultDir.startsWith(payloadDir + path.sep)) {
    throw new Error("Trust-boundary violation: vaultDir and payloadDir must be disjoint directories.");
  }

  fs.rmSync(payloadDir, { recursive: true, force: true });
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.mkdirSync(stage2OutDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const isDelegated = req.execution_mode === "n2k-delegated";
  const tier = isDelegated ? req.n2k.tier : "tier0-full-context";
  const tokenMap = isDelegated && req.n2k?.token_map ? req.n2k.token_map : {};
  const allowlistedFiles = isDelegated
    ? req.n2k.allowlisted_files ?? []
    : req.subject.workspace_files ?? [];
  const allowlistedEnv = isDelegated ? req.n2k.allowlisted_env ?? [] : [];
  const forbiddenTerms = isDelegated ? req.n2k.forbidden_terms ?? [] : [];

  // Estimate Tier 0 full-context tokens (local subject prompt + all local workspace_files)
  let tier0Chars = String(req.subject.prompt ?? "").length;
  for (const rel of req.subject.workspace_files ?? []) {
    const safeRel = normalizeSafeRelPath(rel);
    const abs = assertNoSymlinkEscape(workspaceRoot, safeRel);
    tier0Chars += fs.readFileSync(abs, "utf-8").length;
  }
  const tier0EstTokens = Math.ceil(tier0Chars / 4);

  // Build Stage 2 prompt & rubric (de-identified BEFORE preflight!)
  /** @type {Record<string, string>} */
  const activeTokenMap = {};
  let stage2Prompt = String(req.subject.prompt);
  if (isDelegated) {
    const rawStage2 = req.n2k.stage2_prompt ? String(req.n2k.stage2_prompt) : stage2Prompt;
    if (tier === "tier2-deidentified") {
      const deid = deidentifyText(rawStage2, tokenMap);
      stage2Prompt = deid.text;
      Object.assign(activeTokenMap, deid.activeMap);
    } else {
      stage2Prompt = rawStage2;
    }
  }

  const rawRubric = req.subject.rubric ?? [
    { id: "correctness", label: "Technical and dimensional correctness", weight: 0.4 },
    { id: "risks", label: "Explicit failure modes and tolerances", weight: 0.35 },
    { id: "reversibility", label: "Verifiability and minimal scope", weight: 0.25 },
  ];
  const stage2Rubric = rawRubric.map((/** @type {any} */ r) => {
    if (isDelegated && tier === "tier2-deidentified") {
      const deid = deidentifyText(String(r.label), tokenMap);
      Object.assign(activeTokenMap, deid.activeMap);
      return { id: r.id, label: deid.text, weight: r.weight };
    }
    return { id: r.id, label: String(r.label), weight: r.weight };
  });

  // Copy ONLY allowlisted regular files (walking every path component to block parent symlink escapes)
  /** @type {string[]} */
  const stagedUserFiles = [];
  for (const rel of allowlistedFiles) {
    const safeRel = normalizeSafeRelPath(rel);
    const src = assertNoSymlinkEscape(workspaceRoot, safeRel);
    const dest = path.join(payloadDir, safeRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let content = fs.readFileSync(src, "utf-8");
    if (isDelegated && tier === "tier2-deidentified") {
      const deid = deidentifyText(content, tokenMap);
      content = deid.text;
      Object.assign(activeTokenMap, deid.activeMap);
    }
    fs.writeFileSync(dest, content, "utf-8");
    stagedUserFiles.push(safeRel);
  }

  // Build scrubbed Stage 2 env containing ONLY allowlisted keys and write stage2-env.json inside payloadDir
  const srcEnv = opts.processEnv ?? process.env;
  /** @type {Record<string, string>} */
  const stagedEnv = {};
  for (const key of allowlistedEnv) {
    if (srcEnv[key] !== undefined) {
      stagedEnv[key] = String(srcEnv[key]);
    }
  }
  fs.writeFileSync(path.join(payloadDir, "stage2-env.json"), `${JSON.stringify(stagedEnv, null, 2)}\n`);

  // Write stage2-bundle.json BEFORE running n2k-preflight so EVERY byte of rubric, prompt, run_id, and use_case is audited!
  /** @type {Record<string, { bytes: number, sha256: string }>} */
  const userFileDigests = {};
  for (const rel of stagedUserFiles.sort()) {
    const buf = fs.readFileSync(path.join(payloadDir, rel));
    userFileDigests[rel] = {
      bytes: buf.length,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    };
  }
  const stage2Meta = {
    schema_version: "adversarial-stage2-bundle-v1",
    run_id: runId,
    use_case: req.use_case,
    execution_mode: req.execution_mode,
    data_boundary: req.data_boundary,
    purpose: req.purpose,
    n2k_tier: tier,
    prompt: stage2Prompt,
    rubric: stage2Rubric,
    models: {
      proposer: req.models.proposer,
      critic: req.models.critic,
    },
    harnesses: {
      proposer: normalizeHarness(req.models.proposer_harness),
      critic: normalizeHarness(req.models.critic_harness),
      judge: normalizeHarness(req.models.judge_harness),
    },
    staged_files: stagedUserFiles.sort(),
    staged_file_digests: userFileDigests,
    staged_env_keys: Object.keys(stagedEnv).sort(),
    require_live: Boolean(req.verification?.require_live),
  };
  fs.writeFileSync(path.join(payloadDir, "stage2-bundle.json"), `${JSON.stringify(stage2Meta, null, 2)}\n`);

  // Per-purpose delegated model allowlist (split usage vs eval)
  const purposeAllowlist = isDelegated
    ? req.n2k.purpose_model_allowlists?.[req.purpose] ?? req.n2k.allowed_delegated_models ?? []
    : [];

  // Audit EVERY staged file including stage2-bundle.json and stage2-env.json!
  const fullAllowlist = [...stagedUserFiles, "stage2-bundle.json", "stage2-env.json"];
  const preflight = runN2kPreflight({
    payloadDir,
    promptText: stage2Prompt,
    dataBoundary: req.data_boundary,
    executionMode: req.execution_mode,
    purpose: req.purpose,
    allowlistedFiles: fullAllowlist,
    allowlistedEnv,
    stagedEnv,
    forbiddenTerms,
    requestedModel: req.models.proposer,
    allowedModels: purposeAllowlist,
  });

  if (isDelegated && purposeAllowlist.length > 0 && !purposeAllowlist.includes(req.models.critic)) {
    preflight.passed = false;
    preflight.egress_allowed = false;
    preflight.leaked_count += 1;
    preflight.violations.push({
      surface: "policy",
      target: "models.critic",
      rule: "model_not_allowlisted_for_purpose",
      detail: `Critic model "${req.models.critic}" is not in allowed models for purpose="${req.purpose}".`,
    });
  }

  const auditPath = path.join(vaultDir, "n2k-audit.json");
  fs.writeFileSync(auditPath, `${JSON.stringify(preflight, null, 2)}\n`);

  if (!preflight.passed) {
    // Fail closed: remove staged payloadDir so zero leaked files remain on disk
    fs.rmSync(payloadDir, { recursive: true, force: true });
    const reasons = preflight.violations.map((v) => `[${v.surface}:${v.rule}] ${v.detail}`).join("; ");
    throw new Error(`Stage 1 N2K preflight failed (fail-closed, zero external egress): ${reasons}`);
  }

  // Stage 2 token budget excludes the synthetic bundle/env framing overhead for clean comparison
  let stage2ContentChars = stage2Prompt.length;
  for (const rel of stagedUserFiles) {
    stage2ContentChars += fs.readFileSync(path.join(payloadDir, rel), "utf-8").length;
  }
  const stage2EstTokens = Math.ceil(stage2ContentChars / 4);
  const tokenReductionPct =
    tier0EstTokens > 0
      ? Number((((tier0EstTokens - stage2EstTokens) / tier0EstTokens) * 100).toFixed(1))
      : 0;

  // Required tokens are tokens actually present in the Stage 2 prompt (so Stage 2 must preserve them verbatim)
  const requiredTokens = Object.keys(activeTokenMap).filter((tok) =>
    new RegExp(`(?<![A-Z0-9_])${escapeRegex(tok)}(?![A-Z0-9_])`).test(stage2Prompt)
  );

  const semanticGuardStatus = req.models.semantic_guard
    ? "skipped_offline"
    : "not_configured";

  // Private local vault lives strictly inside vaultDir (disjoint from payloadDir!)
  const vault = {
    schema_version: "adversarial-stage1-vault-v1",
    run_id: runId,
    started_at: startedAt,
    request: req,
    tier,
    stage2_prompt: stage2Prompt,
    active_token_map: activeTokenMap,
    required_tokens: requiredTokens,
    tier0_est_tokens: tier0EstTokens,
    stage2_est_tokens: stage2EstTokens,
    token_reduction_pct: tokenReductionPct,
    semantic_guard_status: semanticGuardStatus,
    staged_user_file_count: stagedUserFiles.length,
    preflight,
  };
  fs.writeFileSync(path.join(vaultDir, "stage1-vault.json"), `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o600 });

  let vaultEncrypted = false;
  let vaultEnvelopePath = "";
  let vaultEnvelopeSha256 = "";
  if (preflight.egress_allowed && opts.vaultKey) {
    const envelope = encryptStage1Vault(vault, opts.vaultKey);
    const envelopeDir = path.join(vaultDir, "envelope");
    fs.mkdirSync(envelopeDir, { recursive: true });
    vaultEnvelopePath = path.join(envelopeDir, "stage1-vault.enc.json");
    const envelopeBuf = Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, "utf-8");
    fs.writeFileSync(vaultEnvelopePath, envelopeBuf, { mode: 0o600 });
    vaultEnvelopeSha256 = crypto.createHash("sha256").update(envelopeBuf).digest("hex");
    vaultEncrypted = true;
  }

  return {
    runId,
    executionMode: req.execution_mode,
    dataBoundary: preflight.effective_boundary,
    egressAllowed: preflight.egress_allowed,
    vaultDir,
    vaultEncrypted,
    vaultEnvelopePath,
    vaultEnvelopeSha256,
    payloadDir,
    stage2OutDir,
    manifestSha256: preflight.manifest_sha256,
    tier,
    tier0EstTokens,
    stage2EstTokens,
    tokenReductionPct,
  };
}

/**
 * Load ONLY the isolated Stage 2 bundle, verifying every staged file's SHA-256 digest
 * and (when provided) the full Stage 1 manifest_sha256 before reading or invoking any LLM.
 * @param {string} payloadDir
 * @param {string} [expectedManifestSha256]
 */
export function loadStage2Bundle(payloadDir, expectedManifestSha256 = "") {
  const root = path.resolve(payloadDir);
  const bundlePath = path.join(root, "stage2-bundle.json");
  const envPath = path.join(root, "stage2-env.json");
  if (!fs.existsSync(bundlePath) || !fs.existsSync(envPath)) {
    throw new Error(`Missing isolated Stage 2 bundle or stage2-env.json in ${root}. Run prepare stage first.`);
  }
  const bundleBuf = fs.readFileSync(bundlePath);
  const envBuf = fs.readFileSync(envPath);
  const bundle = JSON.parse(bundleBuf.toString("utf-8"));
  const stagedEnv = JSON.parse(envBuf.toString("utf-8"));

  /** @type {Array<{ path: string, content: string }>} */
  const files = [];
  /** @type {Record<string, { bytes: number, sha256: string }>} */
  const actualManifestFiles = {
    "stage2-bundle.json": {
      bytes: bundleBuf.length,
      sha256: crypto.createHash("sha256").update(bundleBuf).digest("hex"),
    },
    "stage2-env.json": {
      bytes: envBuf.length,
      sha256: crypto.createHash("sha256").update(envBuf).digest("hex"),
    },
  };

  for (const rel of bundle.staged_files ?? []) {
    const safe = normalizeSafeRelPath(rel);
    const abs = assertNoSymlinkEscape(root, safe);
    const buf = fs.readFileSync(abs);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const expectedDigest = bundle.staged_file_digests?.[safe]?.sha256;
    if (expectedDigest && expectedDigest !== sha256) {
      throw new Error(`Stage 2 payload integrity violation: SHA-256 mismatch on "${safe}".`);
    }
    actualManifestFiles[safe] = { bytes: buf.length, sha256 };
    files.push({ path: safe, content: buf.toString("utf-8") });
  }

  if (expectedManifestSha256) {
    const promptSha256 = crypto.createHash("sha256").update(String(bundle.prompt ?? "")).digest("hex");
    const recomputed = computePayloadManifestSha256({
      effectiveBoundary: bundle.data_boundary,
      executionMode: bundle.execution_mode,
      purpose: bundle.purpose,
      promptSha256,
      files: actualManifestFiles,
      stagedEnv,
    });
    if (recomputed !== expectedManifestSha256) {
      throw new Error(
        `Stage 2 manifest_sha256 verification failed (expected=${expectedManifestSha256}, actual=${recomputed}).`
      );
    }
  }

  return { bundle, stagedEnv, files };
}

/**
 * Extract opaque uppercase tokens (matching schema token_map key regex with underscore) for offline preservation.
 * @param {string} text
 */
function extractOpaqueTokens(text) {
  return Array.from(new Set(String(text).match(/\b[A-Z][A-Z0-9]{1,10}_[A-Z0-9_]{1,12}\b/g) ?? []));
}

/**
 * Stage 2a (isolated local or N2K-delegated): Draft proposal from ONLY the verified Stage 2 payload bundle.
 * Writes strictly to stage2OutDir (never local vaultDir).
 * @param {{
 *   payloadDir: string,
 *   stage2OutDir: string,
 *   expectedManifestSha256?: string,
 *   gatewayUrl?: string,
 *   gatewayToken?: string,
 *   clientName?: string,
 *   priorityClass?: string,
 *   env?: NodeJS.ProcessEnv,
 *   localGatewayAllowedHosts?: string[],
 *   localGatewayAllowedModels?: string[],
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function runProposeStage(opts) {
  const { bundle, files } = loadStage2Bundle(opts.payloadDir, opts.expectedManifestSha256);
  assertGatewayHostAllowed(opts.gatewayUrl || "", bundle.execution_mode, opts.env ?? process.env, {
    model: bundle.models.proposer,
    dataBoundary: bundle.data_boundary,
    allowedHosts: opts.localGatewayAllowedHosts,
    allowedModels: opts.localGatewayAllowedModels,
  });

  const fileContext = files.map((f) => `--- ${f.path} ---\n${f.content}`).join("\n\n");
  const fullPrompt = [
    "You are Stage 2 Proposer. Answer strictly from the provided prompt and staged files.",
    "Preserve all opaque tokens (e.g. KEEP_001, PORT_A, ENT_001) verbatim.",
    "",
    bundle.prompt,
    fileContext ? `\nStaged files:\n${fileContext}` : "",
  ].join("\n");

  if (bundle.require_live && !opts.gatewayUrl) {
    throw new Error("require_live=true but no OpenAI-compatible gateway URL is configured for propose stage.");
  }

  const effectiveClientName = opts.clientName || (bundle.purpose === "eval" ? "evals" : "");
  const t0 = Date.now();
  let text = "";
  let model = bundle.models.proposer;
  const harness = normalizeHarness(bundle.harnesses?.proposer);
  let usage = null;
  let mode = "offline-deterministic";

  if (opts.gatewayUrl) {
    mode = harness === "http" ? "live-gateway" : `live-harness:${harness}`;
    if (harness === "http") {
      const res = await callGatewayWithRetry({
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        model,
        prompt: fullPrompt,
        clientName: effectiveClientName,
        priorityClass: opts.priorityClass,
        fetchImpl: opts.fetchImpl,
      });
      text = res.content;
      usage = res.usage;
    } else {
      const res = runCliHarness({
        harness,
        prompt: fullPrompt,
        model,
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        clientName: effectiveClientName,
        priorityClass: opts.priorityClass,
        readOnly: true,
      });
      text = res.content;
    }
  } else {
    if (harness !== "http") {
      buildHarnessCommand({
        harness,
        prompt: fullPrompt,
        model,
        gatewayUrl: "https://gateway.offline.invalid",
        token: "offline-dry-run-placeholder",
        clientName: effectiveClientName,
        priorityClass: opts.priorityClass,
        readOnly: true,
      });
    }
    const tokensFound = extractOpaqueTokens(bundle.prompt);
    const tokenNote = tokensFound.length > 0 ? ` Preserving interfaces: ${tokensFound.join(", ")}.` : "";
    const fileNote = files.length > 0 ? ` Grounded in ${files.length} staged file(s) (${files.map((f) => f.path).join(", ")}).` : "";
    text = `Proposed design for [${bundle.use_case}]: satisfy every explicit constraint in the staged specification with reversible geometry/interfaces, explicit tolerances, and deterministic verification.${tokenNote}${fileNote}`;
  }

  const artifact = {
    schema_version: "adversarial-proposal-v1",
    run_id: bundle.run_id,
    model,
    harness,
    mode,
    duration_ms: Date.now() - t0,
    prompt_tokens_est: estimateTokens(fullPrompt),
    completion_tokens_est: estimateTokens(text),
    usage,
    proposal: text,
    timestamp: new Date().toISOString(),
  };
  const outPath = path.join(path.resolve(opts.stage2OutDir), "stage2-proposal.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

/**
 * Stage 2b (isolated local or N2K-delegated): Independent adversarial critique of the Stage 2 proposal.
 * @param {{
 *   payloadDir: string,
 *   stage2OutDir: string,
 *   expectedManifestSha256?: string,
 *   gatewayUrl?: string,
 *   gatewayToken?: string,
 *   clientName?: string,
 *   priorityClass?: string,
 *   env?: NodeJS.ProcessEnv,
 *   localGatewayAllowedHosts?: string[],
 *   localGatewayAllowedModels?: string[],
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function runCritiqueStage(opts) {
  const { bundle, files } = loadStage2Bundle(opts.payloadDir, opts.expectedManifestSha256);
  assertGatewayHostAllowed(opts.gatewayUrl || "", bundle.execution_mode, opts.env ?? process.env, {
    model: bundle.models.critic,
    dataBoundary: bundle.data_boundary,
    allowedHosts: opts.localGatewayAllowedHosts,
    allowedModels: opts.localGatewayAllowedModels,
  });

  const propPath = path.join(path.resolve(opts.stage2OutDir), "stage2-proposal.json");
  if (!fs.existsSync(propPath)) {
    throw new Error(`Missing Stage 2 proposal at ${propPath}. Run propose stage first.`);
  }
  const proposalDoc = JSON.parse(fs.readFileSync(propPath, "utf-8"));
  const rubricLines = (bundle.rubric ?? []).map((/** @type {any} */ r) => `- ${r.id} (${r.weight}): ${r.label}`).join("\n");
  const fullPrompt = [
    'You are an independent Stage 2 Adversarial Critic. Return a single JSON object matching {"verdict": "approve"|"reject"|"needs_review"|"error", "score": number (0..1), "confidence": number (0..1), "summary": string, "findings": [{"id": string, "severity": "blocker"|"major"|"minor", "detail": string}]} (empty findings array if none).',
    "Include a general prose review alongside the supplied rubric. In summary, state the main editorial finding, or say why no reader-facing prose applies.",
    "Read as the intended audience. Does the opening explain what happened, why it matters and what prompted the work? Name vague actors, unexplained terms and missing causal steps. Separate observation, simulation and conjecture. Preserve uncertainty and the author's voice.",
    "Use Wikipedia's Signs of AI writing as editing prompts only. Look for inflated significance, vague attribution, formulaic contrasts, repetitive rhetorical questions and generic conclusions. Never infer authorship from style or penalize a pattern without a concrete reader impact.",
    "For each material prose issue, use a prose- prefixed finding id. In detail, locate the passage, explain the reader impact and supply a specific cut or rewrite supported by the visible evidence. Do not invent facts, claim to inspect unseen files or manufacture findings.",
    "Preserve all opaque tokens verbatim.",
    "",
    `Rubric:\n${rubricLines}`,
    `Task:\n${bundle.prompt}`,
    `Proposal:\n${proposalDoc.proposal}`,
    files.length > 0 ? `Staged files: ${files.map((f) => f.path).join(", ")}` : "",
  ].join("\n\n");

  if (bundle.require_live && !opts.gatewayUrl) {
    throw new Error("require_live=true but no OpenAI-compatible gateway URL is configured for critique stage.");
  }

  const effectiveClientName = opts.clientName || (bundle.purpose === "eval" ? "evals" : "");
  const t0 = Date.now();
  let text = "";
  let model = bundle.models.critic;
  const harness = normalizeHarness(bundle.harnesses?.critic);
  let usage = null;
  let mode = "offline-deterministic";
  let schemaValid = true;
  /** @type {"approve" | "reject" | "needs_review" | "error"} */
  let criticVerdict = "needs_review";
  /** @type {Array<{ id: string, severity: string, detail: string }>} */
  let findings = [];

  if (opts.gatewayUrl) {
    mode = harness === "http" ? "live-gateway" : `live-harness:${harness}`;
    if (harness === "http") {
      const res = await callGatewayWithRetry({
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        model,
        prompt: fullPrompt,
        clientName: effectiveClientName,
        priorityClass: opts.priorityClass,
        fetchImpl: opts.fetchImpl,
      });
      text = res.content;
      usage = res.usage;
    } else {
      const res = runCliHarness({
        harness,
        prompt: fullPrompt,
        model,
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        clientName: effectiveClientName,
        priorityClass: opts.priorityClass,
        readOnly: true,
      });
      text = res.content;
    }
    const parsed = parseCellJudgment(text);
    schemaValid = parsed.schemaValid;
    criticVerdict = parsed.verdict;
    if (!parsed.schemaValid) {
      findings = [
        {
          id: "critic-schema-invalid",
          severity: "blocker",
          detail:
            "Live Stage 2 critic output failed strict JSON judgment schema validation (verdict, finite score 0..1, finite confidence 0..1, non-empty summary); failing closed.",
        },
      ];
    } else if (Array.isArray(parsed.output?.findings)) {
      findings = parsed.output.findings.map((/** @type {any} */ f, /** @type {number} */ i) => ({
        id: String(f?.id ?? `finding-${i + 1}`),
        severity: String(f?.severity ?? "major"),
        detail: String(f?.detail ?? f?.message ?? f?.summary ?? JSON.stringify(f)),
      }));
      if (findings.length === 0 && parsed.verdict !== "approve") {
        findings = [
          {
            id: `live-critique-${parsed.verdict}`,
            severity: parsed.verdict === "error" ? "blocker" : "major",
            detail: parsed.summary,
          },
        ];
      }
    } else if (parsed.verdict !== "approve") {
      findings = [
        {
          id: `live-critique-${parsed.verdict}`,
          severity: parsed.verdict === "error" ? "blocker" : "major",
          detail: parsed.summary,
        },
      ];
    } else {
      findings = [];
    }
  } else {
    const tokensFound = extractOpaqueTokens(`${bundle.prompt} ${proposalDoc.proposal}`);
    const scopeRef = tokensFound.length > 0 ? ` across ${tokensFound.join(", ")}` : "";
    findings = [
      {
        id: "clearance-tolerance",
        severity: "major",
        detail: `Verify worst-case stack-up clearance and fastener/pad thickness margins${scopeRef} before freezing geometry.`,
      },
      {
        id: "missing-measurements",
        severity: "major",
        detail: "Confirm any unmeasured sub-dimensions remain explicitly listed in unknowns[] instead of assumed.",
      },
      {
        id: "boundary-verification",
        severity: "minor",
        detail: "Gate promotion on deterministic Stage 3 verification after local re-hydration rather than self-attested prose.",
      },
    ];
    text = findings.map((f, idx) => `(${idx + 1}) [${f.severity}] ${f.detail}`).join(" ");
  }

  const artifact = {
    schema_version: "adversarial-critique-v1",
    run_id: bundle.run_id,
    model,
    mode,
    schema_valid: schemaValid,
    verdict: criticVerdict,
    duration_ms: Date.now() - t0,
    risk_count: findings.length,
    findings,
    prompt_tokens_est: estimateTokens(fullPrompt),
    completion_tokens_est: estimateTokens(text),
    usage,
    critique: text,
    timestamp: new Date().toISOString(),
  };
  const outPath = path.join(path.resolve(opts.stage2OutDir), "stage2-critique.json");
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

/**
 * Stage 3 (strictly local): Re-hydrate Tier 2 opaque tokens from local vaultDir/stage1-vault.json
 * (or AEAD-encrypted stage1-vault.enc.json decrypted with FOUNDRY_VAULT_KEY on ephemeral K8s runners),
 * enforce deterministic verifier requirements, adjudicate locally, and emit result.json + summary.md + ATIF-v1.8 + eval-dag-v1.
 *
 * @param {{
 *   vaultDir: string,
 *   stage2OutDir: string,
 *   outDir?: string,
 *   vaultEnvelopePath?: string,
 *   vaultKey?: string,
 *   expectedVaultSha256?: string,
 *   expectedManifestSha256?: string,
 *   expectedRunId?: string,
 *   dryRun?: boolean,
 *   gatewayUrl?: string,
 *   gatewayToken?: string,
 *   clientName?: string,
 *   priorityClass?: string,
 *   env?: NodeJS.ProcessEnv,
 *   localGatewayAllowedHosts?: string[],
 *   localGatewayAllowedModels?: string[],
 *   verifierResult?: { passed: boolean, score?: number, summary?: string } | null,
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function runAdjudicateStage(opts) {
  const vaultDir = path.resolve(opts.vaultDir);
  const stage2OutDir = path.resolve(opts.stage2OutDir);
  const outDir = path.resolve(opts.outDir || vaultDir);
  const vaultPath = path.join(vaultDir, "stage1-vault.json");
  const propPath = path.join(stage2OutDir, "stage2-proposal.json");
  const critPath = path.join(stage2OutDir, "stage2-critique.json");

  let vault;
  if (fs.existsSync(vaultPath)) {
    vault = JSON.parse(fs.readFileSync(vaultPath, "utf-8"));
  } else if (opts.vaultEnvelopePath) {
    const resolvedEnvPath = path.resolve(opts.vaultEnvelopePath);
    if (!fs.existsSync(resolvedEnvPath)) {
      throw new Error(`Missing encrypted Stage 1 vault envelope at ${resolvedEnvPath} (fail-closed).`);
    }
    const rawBuf = fs.readFileSync(resolvedEnvPath);
    if (opts.expectedVaultSha256) {
      const actualSha = crypto.createHash("sha256").update(rawBuf).digest("hex");
      if (actualSha !== opts.expectedVaultSha256) {
        throw new Error(
          `Encrypted Stage 1 vault SHA-256 mismatch (expected=${opts.expectedVaultSha256}, actual=${actualSha}); failing closed.`
        );
      }
    }
    const envelope = JSON.parse(rawBuf.toString("utf-8"));
    vault = decryptStage1Vault(envelope, opts.vaultKey || "", {
      runId: opts.expectedRunId,
      manifestSha256: opts.expectedManifestSha256,
    });
  } else {
    throw new Error(
      `Missing local stage1-vault.json at ${vaultPath} and no encrypted Stage 1 vault envelope provided (on ephemeral K8s runners, configure secrets.FOUNDRY_VAULT_KEY for AEAD vault handoff).`
    );
  }
  if (opts.expectedManifestSha256 && vault.preflight?.manifest_sha256 !== opts.expectedManifestSha256) {
    throw new Error(
      `Stage 1 vault manifest_sha256 mismatch (expected=${opts.expectedManifestSha256}, actual=${vault.preflight?.manifest_sha256}); failing closed.`
    );
  }
  const req = vault.request;
  const dryRun = Boolean(opts.dryRun);
  const effectiveGatewayUrl = dryRun ? "" : opts.gatewayUrl || "";
  assertGatewayHostAllowed(effectiveGatewayUrl, "local-only", opts.env ?? process.env, {
    model: req.models.judge,
    dataBoundary: "local-only",
    allowedHosts: opts.localGatewayAllowedHosts,
    allowedModels: opts.localGatewayAllowedModels,
  });

  if (req.verification?.require_live && !effectiveGatewayUrl) {
    throw new Error("require_live=true but no self-hosted gateway URL is configured for Stage 3 adjudicate.");
  }

  const completedAt = new Date().toISOString();
  const missingStage2 = !fs.existsSync(propPath) || !fs.existsSync(critPath);
  const proposalDoc = fs.existsSync(propPath) ? JSON.parse(fs.readFileSync(propPath, "utf-8")) : null;
  const critiqueDoc = fs.existsSync(critPath) ? JSON.parse(fs.readFileSync(critPath, "utf-8")) : null;
  const critiqueSchemaInvalid =
    critiqueDoc !== null &&
    (critiqueDoc.schema_valid === false ||
      (Boolean(critiqueDoc.mode) &&
        critiqueDoc.mode !== "offline-deterministic" &&
        critiqueDoc.schema_valid !== true));

  const activeMap = vault.active_token_map ?? {};
  const requiredTokens = Array.isArray(vault.required_tokens) ? vault.required_tokens : Object.keys(activeMap);
  const propRehyd = rehydrateText(proposalDoc?.proposal ?? "MISSING_PROPOSAL", activeMap, requiredTokens);
  const critRehyd = rehydrateText(critiqueDoc?.critique ?? "MISSING_CRITIQUE", activeMap, requiredTokens);
  const rehydrationFidelity = Number(Math.min(propRehyd.fidelity, critRehyd.fidelity).toFixed(3));

  // Fail closed when a deterministic verifier was declared in the contract but no verifier result was supplied,
  // or when verifierResult.passed is not a strict boolean `true` (never coerce strings like "false").
  const requiredVerifier = req.verification?.deterministic_verifier ?? "none";
  const verifierMissing = requiredVerifier !== "none" && !opts.verifierResult;
  const verifierHasValidBoolean = opts.verifierResult ? typeof opts.verifierResult.passed === "boolean" : true;
  const verifierPassed = verifierMissing
    ? false
    : opts.verifierResult
      ? opts.verifierResult.passed === true
      : true;
  const verifierSummary = verifierMissing
    ? `Required deterministic verifier "${requiredVerifier}" report was not provided (fail-closed).`
    : opts.verifierResult && !verifierHasValidBoolean
      ? `Deterministic verifier result has non-boolean passed value (${JSON.stringify(opts.verifierResult.passed)}); failing closed.`
      : opts.verifierResult?.summary ?? "No external deterministic verifier required.";

  const effectiveClientName = opts.clientName || (req.purpose === "eval" ? "evals" : "");
  const judgeModel = req.models.judge;
  let adjudicationText = "";
  let judgeUsage = null;
  /** @type {{ verdict: "approve" | "reject" | "needs_review" | "error", score: number, confidence: number, schemaValid: boolean } | null} */
  let liveJudgeParsed = null;
  const t0 = Date.now();

  if (!missingStage2 && !verifierMissing && !critiqueSchemaInvalid && effectiveGatewayUrl) {
    const judgePrompt = [
      'You are the local Stage 3 Adjudicator. Return a single JSON object matching {"verdict": "approve"|"reject"|"needs_review"|"error", "score": number (0..1), "confidence": number (0..1), "summary": string} reconciling the re-hydrated proposal, critique, and deterministic verifier result.',
      `Prompt: ${req.subject.prompt}`,
      `Re-hydrated Proposal: ${propRehyd.text}`,
      `Re-hydrated Critique: ${critRehyd.text}`,
      `Deterministic Verifier: passed=${verifierPassed} (${verifierSummary})`,
    ].join("\n\n");
    const res = await callGatewayWithRetry({
      gatewayUrl: effectiveGatewayUrl,
      token: opts.gatewayToken,
      model: judgeModel,
      prompt: judgePrompt,
      clientName: effectiveClientName,
      priorityClass: opts.priorityClass,
      fetchImpl: opts.fetchImpl,
    });
    const judged = parseCellJudgment(res.content);
    liveJudgeParsed = {
      verdict: judged.verdict,
      score: judged.score,
      confidence: judged.confidence,
      schemaValid: judged.schemaValid,
    };
    if (!judged.schemaValid) {
      adjudicationText =
        "INCOMPLETE: Live Stage 3 judge output failed strict JSON judgment schema validation (verdict, finite score 0..1, finite confidence 0..1, non-empty summary); failing closed.";
    } else if (judged.verdict === "error") {
      adjudicationText = `INCOMPLETE: Live Stage 3 judge returned verdict=error (${judged.summary}).`;
    } else if (judged.verdict === "needs_review") {
      adjudicationText = `INCOMPLETE: Live Stage 3 judge returned verdict=needs_review (${judged.summary}).`;
    } else {
      adjudicationText = judged.summary;
    }
    judgeUsage = res.usage;
  } else if (missingStage2) {
    adjudicationText = "INCOMPLETE: One or more Stage 2 artifacts (proposal or critique) were missing; failing closed.";
  } else if (verifierMissing) {
    adjudicationText = `INCOMPLETE: ${verifierSummary}`;
  } else if (critiqueSchemaInvalid) {
    adjudicationText = "INCOMPLETE: Stage 2 critic output failed strict JSON judgment schema validation; failing closed.";
  } else if (rehydrationFidelity < 1.0) {
    adjudicationText = `REJECT: Stage 3 re-hydration fidelity=${rehydrationFidelity} < 1.0 (missing tokens: ${Array.from(new Set([...propRehyd.missingTokens, ...critRehyd.missingTokens])).join(", ")}).`;
  } else if (!verifierPassed) {
    adjudicationText = `REJECT: Stage 3 local deterministic verifier failed (${verifierSummary}). Proposal cannot be promoted until violations are resolved.`;
  } else {
    adjudicationText = dryRun
      ? `NEEDS_REVIEW (dry_run=true, live=false): Offline dry-run without a live Stage 3 judge cannot emit APPROVE or REVISE_APPLIED; reviewed ${critiqueDoc.risk_count} adversarial finding(s), verified Stage 3 re-hydration fidelity=${rehydrationFidelity}, and checked local verification (${verifierSummary}).`
      : `NEEDS_REVIEW (fail-closed, live=false): No live Stage 3 judge executed; cannot emit APPROVE or REVISE_APPLIED without live adjudication (risk_count=${critiqueDoc.risk_count}, rehydration_fidelity=${rehydrationFidelity}).`;
  }

  const minScore = typeof req.verification?.min_score === "number" ? req.verification.min_score : 0.75;
  let score =
    missingStage2 || verifierMissing || critiqueSchemaInvalid
      ? 0.0
      : !verifierPassed
        ? 0.25
        : liveJudgeParsed
          ? !liveJudgeParsed.schemaValid || liveJudgeParsed.verdict === "error"
            ? 0.0
            : liveJudgeParsed.score
          : (opts.verifierResult?.score ?? 0.9);
  if (rehydrationFidelity < 1.0) score = Math.min(score, 0.4);
  score = Number(Math.max(0, Math.min(1, score)).toFixed(3));

  /** @type {"APPROVE" | "REVISE_APPLIED" | "NEEDS_REVIEW" | "REJECT" | "INCOMPLETE"} */
  let verdict = "INCOMPLETE";
  if (missingStage2 || verifierMissing || critiqueSchemaInvalid) {
    verdict = "INCOMPLETE";
  } else if (!verifierPassed || rehydrationFidelity < 1.0) {
    verdict = "REJECT";
  } else if (liveJudgeParsed) {
    if (
      !liveJudgeParsed.schemaValid ||
      liveJudgeParsed.verdict === "error" ||
      liveJudgeParsed.verdict === "needs_review"
    ) {
      verdict = "INCOMPLETE";
    } else if (liveJudgeParsed.verdict === "reject" || score < minScore) {
      verdict = "REJECT";
    } else if (liveJudgeParsed.verdict === "approve") {
      verdict = (critiqueDoc?.risk_count ?? 0) === 0 ? "APPROVE" : "REVISE_APPLIED";
    } else {
      verdict = "INCOMPLETE";
    }
  } else if (score < minScore) {
    verdict = "REJECT";
  } else {
    // Offline fallback without a live Stage 3 judge MUST NEVER emit a passing live oracle
    // verdict (APPROVE or REVISE_APPLIED) regardless of risk_count.
    verdict = "NEEDS_REVIEW";
  }

  const live = Boolean(liveJudgeParsed);
  const oraclePassed = live && (verdict === "APPROVE" || verdict === "REVISE_APPLIED");

  // Stage 3 artifacts embed private subject.prompt and/or re-hydrated literals -> mark local-only whenever private data was merged!
  const mergedPrivateData =
    req.data_boundary === "local-only" ||
    Object.keys(activeMap).length > 0 ||
    req.subject.prompt !== vault.stage2_prompt;
  const artifactDataBoundary = mergedPrivateData ? "local-only" : req.data_boundary;

  const n2kAudit = {
    tier: vault.tier,
    egress_allowed: Boolean(vault.preflight.egress_allowed),
    preflight_pass: Boolean(vault.preflight.passed),
    leaked_identifiers_count: Number(vault.preflight.leaked_count ?? 0),
    staged_file_count: Number(vault.staged_user_file_count ?? 0),
    staged_env_keys: vault.preflight.staged_env_keys ?? [],
    tier0_est_tokens: Number(vault.tier0_est_tokens ?? 0),
    stage2_est_tokens: Number(vault.stage2_est_tokens ?? 0),
    token_reduction_pct: Number(vault.token_reduction_pct ?? 0),
    rehydration_fidelity: rehydrationFidelity,
    semantic_guard_status: vault.semantic_guard_status ?? "not_configured",
  };

  const result = {
    schema_version: "adversarial-review-result-v1",
    run_id: vault.run_id,
    use_case: req.use_case,
    data_boundary: artifactDataBoundary,
    stage2_data_boundary: req.data_boundary,
    execution_mode: req.execution_mode,
    purpose: req.purpose,
    verdict,
    live,
    dry_run: dryRun,
    oracle_passed: oraclePassed,
    score,
    models: {
      proposer: proposalDoc?.model ?? req.models.proposer,
      critic: critiqueDoc?.model ?? req.models.critic,
      judge: judgeModel,
    },
    n2k_audit: n2kAudit,
    stages: {
      proposal: propRehyd.text,
      critique: critRehyd.text,
      adjudication: adjudicationText,
      risk_count: Number(critiqueDoc?.risk_count ?? 0),
      verifier_pass: verifierPassed,
    },
    started_at: vault.started_at,
    completed_at: completedAt,
  };

  const totalPromptTokens =
    (proposalDoc?.usage?.prompt_tokens ?? proposalDoc?.prompt_tokens_est ?? 0) +
    (critiqueDoc?.usage?.prompt_tokens ?? critiqueDoc?.prompt_tokens_est ?? 0) +
    (judgeUsage?.prompt_tokens ?? estimateTokens(adjudicationText));
  const totalCompletionTokens =
    (proposalDoc?.usage?.completion_tokens ?? proposalDoc?.completion_tokens_est ?? 0) +
    (critiqueDoc?.usage?.completion_tokens ?? critiqueDoc?.completion_tokens_est ?? 0) +
    (judgeUsage?.completion_tokens ?? estimateTokens(adjudicationText));
  const totalDurationMs =
    Number(proposalDoc?.duration_ms ?? 0) +
    Number(critiqueDoc?.duration_ms ?? 0) +
    (Date.now() - t0);

  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `foundry-adversarial-${vault.run_id}`,
    agent: {
      name: "foundry-adversarial-review",
      version: "1.0.0",
      model_name: judgeModel,
    },
    steps: [
      {
        step_id: 1,
        timestamp: vault.started_at,
        source: "user",
        message: req.subject.prompt,
      },
      {
        step_id: 2,
        timestamp: proposalDoc?.timestamp ?? completedAt,
        source: "agent",
        model_name: result.models.proposer,
        message: propRehyd.text,
      },
      {
        step_id: 3,
        timestamp: critiqueDoc?.timestamp ?? completedAt,
        source: "agent",
        model_name: result.models.critic,
        message: critRehyd.text,
      },
      {
        step_id: 4,
        timestamp: completedAt,
        source: "agent",
        model_name: judgeModel,
        message: adjudicationText,
      },
    ],
    final_metrics: {
      total_prompt_tokens: totalPromptTokens,
      total_completion_tokens: totalCompletionTokens,
      total_cost_usd: 0,
      total_steps: 4,
    },
    extra: {
      eval_id: req.purpose === "eval" ? "EV-0250" : undefined,
      benchmark: req.use_case,
      evaluated_model: result.models.proposer,
      model_tier: req.models.model_tier ?? (req.execution_mode === "local-only" ? "local-small" : "hosted-frontier"),
      verdict,
      live,
      dry_run: dryRun,
      score,
      oracle_passed: oraclePassed,
      duration_ms: totalDurationMs,
      data_boundary: artifactDataBoundary,
      stage2_data_boundary: req.data_boundary,
      execution_mode: req.execution_mode,
      foundry: {
        flow: "adversarial-review",
        actor: "foundry-bot",
        reviewer: "foundry-reviewer",
        run_id: vault.run_id,
        purpose: req.purpose,
        live,
        dry_run: dryRun,
        data_boundary: artifactDataBoundary,
        stage2_data_boundary: req.data_boundary,
        execution_mode: req.execution_mode,
        n2k: n2kAudit,
        stages: [
          { id: "prepare", status: "ok" },
          { id: "propose", status: proposalDoc ? "ok" : "failed" },
          { id: "critique", status: critiqueDoc ? "ok" : "failed" },
          { id: "adjudicate", status: oraclePassed || (dryRun && verdict === "NEEDS_REVIEW") ? "ok" : "failed" },
        ],
      },
    },
  };

  const dag = {
    schema: "eval-dag-v1",
    v: 1,
    eval_id: `adversarial-${vault.run_id}`,
    issue: vault.run_id,
    data_boundary: artifactDataBoundary,
    stages: [
      {
        id: "prepare",
        run: `n2k-preflight(${req.execution_mode})`,
        artifact: `${vault.run_id}/n2k-audit.json`,
      },
      {
        id: "propose",
        depends_on: ["prepare"],
        run: `propose(${result.models.proposer})`,
        artifact: `${vault.run_id}/stage2-proposal.json`,
      },
      {
        id: "critique",
        depends_on: ["prepare", "propose"],
        run: `critique(${result.models.critic})`,
        artifact: `${vault.run_id}/stage2-critique.json`,
      },
      {
        id: "adjudicate",
        depends_on: ["prepare", "propose", "critique"],
        run: `adjudicate(${judgeModel})`,
        artifact: `${vault.run_id}/atif.json`,
      },
    ],
  };

  const summaryMd = [
    `# Adversarial Review: ${vault.run_id}`,
    "",
    `- **Use Case:** \`${req.use_case}\``,
    `- **Execution Mode / Boundary:** \`${req.execution_mode}\` / stage2=\`${req.data_boundary}\` / artifact=\`${artifactDataBoundary}\` (purpose: \`${req.purpose}\`)`,
    `- **N2K Audit:** tier=\`${n2kAudit.tier}\`, preflight_pass=\`${n2kAudit.preflight_pass}\`, leaks=\`${n2kAudit.leaked_identifiers_count}\`, token_reduction=\`${n2kAudit.token_reduction_pct}%\`, rehydration_fidelity=\`${n2kAudit.rehydration_fidelity}\``,
    `- **Verdict / Score:** \`${verdict}\` (\`${score}\`)`,
    `- **Models:** proposer=\`${result.models.proposer}\`, critic=\`${result.models.critic}\`, judge=\`${result.models.judge}\``,
    "",
    "## Stage 2a: Proposal (Re-hydrated)",
    propRehyd.text,
    "",
    "## Stage 2b: Adversarial Critique (Re-hydrated)",
    critRehyd.text,
    "",
    "## Stage 3: Local Adjudication",
    adjudicationText,
    "",
  ].join("\n");

  fs.mkdirSync(outDir, { recursive: true });
  const resultPath = path.join(outDir, "result.json");
  const summaryPath = path.join(outDir, "summary.md");
  const atifPath = path.join(outDir, "atif.json");
  const dagPath = path.join(outDir, "dag.json");

  fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  fs.writeFileSync(summaryPath, summaryMd);
  fs.writeFileSync(atifPath, `${JSON.stringify(atif, null, 2)}\n`);
  fs.writeFileSync(dagPath, `${JSON.stringify(dag, null, 2)}\n`);

  return { result, atif, dag, resultPath, summaryPath, atifPath, dagPath };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const stage = String(env.INPUT_STAGE || "").trim().toLowerCase();
  if (!["prepare", "propose", "critique", "adjudicate", "all"].includes(stage)) {
    throw new Error(`INPUT_STAGE must be prepare|propose|critique|adjudicate|all (got "${stage}").`);
  }

  const baseOut = env.ACT_OUT_DIR || path.join(process.cwd(), ".foundry-out");
  const runSlug = sanitizeCellId(env.INPUT_RUN_ID || env.GITHUB_RUN_ID || "default");
  const runBase = path.join(baseOut, "adversarial-review", runSlug);
  const vaultDir = env.INPUT_VAULT_DIR || path.join(runBase, "local-vault");
  const payloadDir = env.INPUT_PAYLOAD_DIR || path.join(runBase, "stage2-payload");
  const stage2OutDir = env.INPUT_STAGE2_OUT_DIR || path.join(runBase, "stage2-output");
  const finalOutDir = env.INPUT_OUT_DIR || path.join(baseOut, "adversarial-review");
  let workspaceRoot = env.INPUT_WORKSPACE_ROOT || process.cwd();
  if (
    env.ACT_OUT_DIR &&
    env.INPUT_REQUEST_FILE &&
    !fs.existsSync(path.resolve(workspaceRoot, env.INPUT_REQUEST_FILE))
  ) {
    const actRepoRoot = path.dirname(env.ACT_OUT_DIR);
    if (fs.existsSync(path.resolve(actRepoRoot, env.INPUT_REQUEST_FILE))) {
      workspaceRoot = actRepoRoot;
    }
  }

  // Never read ambient local gateway tokens or vault keys during Stage 2 unless explicitly passed
  const isStage2Only = stage === "propose" || stage === "critique";
  const dryRun = env.INPUT_DRY_RUN === "true" || env.INPUT_DRY_RUN === "1";
  const gatewayUrl = dryRun
    ? ""
    : isStage2Only
      ? env.INPUT_OPENAI_BASE_URL || ""
      : env.INPUT_OPENAI_BASE_URL || env.OPENAI_BASE_URL || env.AI_GATEWAY_URL || "";
  const gatewayToken = dryRun
    ? ""
    : isStage2Only
      ? env.INPUT_OPENAI_API_KEY || ""
      : env.INPUT_OPENAI_API_KEY || env.OPENAI_API_KEY || env.AI_GATEWAY_TOKEN || "";
  const vaultKey = isStage2Only ? "" : env.INPUT_VAULT_KEY || env.FOUNDRY_VAULT_KEY || "";

  /** @type {Record<string, string>} */
  const outputs = {};

  if (stage === "prepare" || stage === "all") {
    let rawReq = env.INPUT_REQUEST_JSON || "";
    if (!rawReq && env.INPUT_REQUEST_FILE) {
      rawReq = fs.readFileSync(path.resolve(workspaceRoot, env.INPUT_REQUEST_FILE), "utf-8");
    }
    if (!rawReq) throw new Error("Either request_file or request_json is required for prepare/all.");
    const req = JSON.parse(rawReq);
    if (env.INPUT_RUN_ID) req.run_id = env.INPUT_RUN_ID;
    if (env.INPUT_EXECUTION_MODE) req.execution_mode = env.INPUT_EXECUTION_MODE;
    if (env.INPUT_PURPOSE) req.purpose = env.INPUT_PURPOSE;

    const prep = runPrepareStage({
      request: req,
      workspaceRoot,
      vaultDir,
      payloadDir,
      stage2OutDir,
      boundaryOverride: env.INPUT_DATA_BOUNDARY || "",
      vaultKey,
      processEnv: env,
    });
    outputs.run_id = prep.runId;
    outputs.execution_mode = prep.executionMode;
    outputs.data_boundary = prep.dataBoundary;
    outputs.egress_allowed = String(prep.egressAllowed);
    outputs.vault_dir = prep.vaultDir;
    outputs.vault_encrypted = String(prep.vaultEncrypted);
    outputs.vault_envelope_path = prep.vaultEnvelopePath;
    outputs.vault_envelope_sha256 = prep.vaultEnvelopeSha256;
    outputs.payload_dir = prep.payloadDir;
    outputs.stage2_out_dir = prep.stage2OutDir;
    outputs.manifest_sha256 = prep.manifestSha256;
    console.log(
      `OK [prepare]: run_id=${prep.runId} mode=${prep.executionMode} boundary=${prep.dataBoundary} egress=${prep.egressAllowed} vault_encrypted=${prep.vaultEncrypted} reduction=${prep.tokenReductionPct}%`
    );
  }

  if (stage === "propose" || stage === "all") {
    const prop = await runProposeStage({
      payloadDir,
      stage2OutDir,
      expectedManifestSha256: env.INPUT_EXPECTED_MANIFEST_SHA256 || outputs.manifest_sha256 || "",
      gatewayUrl,
      gatewayToken,
      clientName: env.INPUT_CLIENT_NAME || "",
      priorityClass: env.INPUT_PRIORITY_CLASS || "actions-medium",
      env,
    });
    console.log(`OK [propose]: run_id=${prop.run_id} model=${prop.model} mode=${prop.mode}`);
  }

  if (stage === "critique" || stage === "all") {
    const crit = await runCritiqueStage({
      payloadDir,
      stage2OutDir,
      expectedManifestSha256: env.INPUT_EXPECTED_MANIFEST_SHA256 || outputs.manifest_sha256 || "",
      gatewayUrl,
      gatewayToken,
      clientName: env.INPUT_CLIENT_NAME || "",
      priorityClass: env.INPUT_PRIORITY_CLASS || "actions-medium",
      env,
    });
    console.log(`OK [critique]: run_id=${crit.run_id} model=${crit.model} risks=${crit.risk_count}`);
  }

  if (stage === "adjudicate" || stage === "all") {
    let verifierResult = null;
    if (env.INPUT_VERIFIER_RESULT_FILE) {
      const vPath = path.resolve(env.INPUT_VERIFIER_RESULT_FILE);
      if (!fs.existsSync(vPath)) {
        throw new Error(`INPUT_VERIFIER_RESULT_FILE does not exist (fail-closed): ${vPath}`);
      }
      verifierResult = JSON.parse(fs.readFileSync(vPath, "utf-8"));
    }
    const adj = await runAdjudicateStage({
      vaultDir,
      stage2OutDir,
      outDir: finalOutDir,
      vaultEnvelopePath: env.INPUT_VAULT_ENVELOPE_PATH || "",
      vaultKey,
      expectedVaultSha256: env.INPUT_EXPECTED_VAULT_SHA256 || "",
      expectedManifestSha256: env.INPUT_EXPECTED_MANIFEST_SHA256 || outputs.manifest_sha256 || "",
      expectedRunId: env.INPUT_RUN_ID || "",
      dryRun,
      gatewayUrl,
      gatewayToken,
      clientName: env.INPUT_CLIENT_NAME || "",
      priorityClass: env.INPUT_PRIORITY_CLASS || "actions-medium",
      env,
      verifierResult,
    });
    outputs.verdict = adj.result.verdict;
    outputs.score = String(adj.result.score);
    outputs.live = String(adj.result.live);
    outputs.oracle_passed = String(adj.result.oracle_passed);
    outputs.result_path = adj.resultPath;
    outputs.atif_path = adj.atifPath;
    outputs.dag_path = adj.dagPath;
    outputs.run_id = adj.result.run_id;
    outputs.execution_mode = adj.result.execution_mode;
    outputs.data_boundary = adj.result.data_boundary;
    console.log(
      `OK [adjudicate]: run_id=${adj.result.run_id} verdict=${adj.result.verdict} live=${adj.result.live} oracle_passed=${adj.result.oracle_passed} score=${adj.result.score} rehydration=${adj.result.n2k_audit.rehydration_fidelity}`
    );
    const failClosed =
      adj.result.verdict === "REJECT" ||
      adj.result.verdict === "INCOMPLETE" ||
      (adj.result.verdict === "NEEDS_REVIEW" && !dryRun);
    if (failClosed) {
      if (env.GITHUB_OUTPUT) {
        fs.appendFileSync(
          env.GITHUB_OUTPUT,
          `${Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join("\n")}\n`
        );
      }
      process.exit(1);
    }
  }

  if (env.GITHUB_OUTPUT && Object.keys(outputs).length > 0) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `${Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join("\n")}\n`
    );
  }
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
