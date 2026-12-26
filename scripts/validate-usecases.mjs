#!/usr/bin/env node
/**
 * Discovers and validates every self-contained use-case folder under `examples/usecases/`.
 * Zero-dependency Node.js ESM so static fixture checks run in <100ms outside Playwright.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAdversarialReviewRequest } from "./validate-adversarial-review.mjs";
import { validateEvalRequest } from "./validate-eval-request.mjs";
import { validateMapReducePayload } from "./validate-map-reduce.mjs";
import { validatePersonaPanelPayload } from "./validate-persona-panel.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USECASES_DIR = path.join(REPO_ROOT, "examples", "usecases");

const folders = fs
  .readdirSync(USECASES_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

if (folders.length === 0) {
  console.error("FAIL: No use-case folders found under examples/usecases/");
  process.exit(1);
}

const errors = [];

for (const slug of folders) {
  const dir = path.join(USECASES_DIR, slug);
  const readmePath = path.join(dir, "README.md");
  if (!fs.existsSync(readmePath) || fs.readFileSync(readmePath, "utf-8").trim().length < 20) {
    errors.push(`${slug}: missing or empty README.md`);
  }

  const wfPath = path.join(dir, "workflow.yaml");
  if (fs.existsSync(wfPath)) {
    const wf = fs.readFileSync(wfPath, "utf-8");
    if (!/^name:\s+/m.test(wf) || !/^on:\s*$/m.test(wf) || !/^jobs:\s*$/m.test(wf)) {
      errors.push(`${slug}/workflow.yaml: missing required top-level name/on/jobs keys`);
    }
  }

  const payloadPath = path.join(dir, "payload.json");
  if (fs.existsSync(payloadPath)) {
    const payload = JSON.parse(fs.readFileSync(payloadPath, "utf-8"));
    const errs = validateMapReducePayload(payload);
    for (const e of errs) errors.push(`${slug}/payload.json: ${e}`);
  }

  const sourcesPath = path.join(dir, "sources.yaml");
  if (fs.existsSync(sourcesPath)) {
    const src = fs.readFileSync(sourcesPath, "utf-8");
    const urls = [...src.matchAll(/^\s*(?:-\s*)?(?:release_)?url:\s*(.+)$/gm)].map((m) => m[1].trim());
    const shas = [...src.matchAll(/^\s*(?:-\s*)?sha256:\s*"?([0-9a-fA-F]+)"?\s*$/gm)].map((m) => m[1]);
    if (urls.length === 0 || urls.length !== shas.length) {
      errors.push(`${slug}/sources.yaml: expected paired url/sha256 entries (urls=${urls.length}, shas=${shas.length})`);
    }
    for (const u of urls) {
      if (!u.includes("/releases/download/")) {
        errors.push(`${slug}/sources.yaml: url must use /releases/download/<tag>/<file>: ${u}`);
      }
    }
    for (const s of shas) {
      if (!/^[0-9a-f]{64}$/.test(s)) {
        errors.push(`${slug}/sources.yaml: sha256 must be 64-char lowercase hex: ${s}`);
      }
    }
  }

  for (const entry of fs.readdirSync(dir)) {
    if (/^wave\d+.*\.json$/.test(entry)) {
      const wavePayload = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf-8"));
      const errs = validatePersonaPanelPayload(wavePayload);
      for (const e of errs) errors.push(`${slug}/${entry}: ${e}`);
    }
  }

  const genPersonasPath = path.join(dir, "generated-personas.json");
  if (fs.existsSync(genPersonasPath)) {
    const gp = JSON.parse(fs.readFileSync(genPersonasPath, "utf-8"));
    if (gp.schema_version !== "foundry-persona-set-v1") {
      errors.push(`${slug}/generated-personas.json: unexpected schema_version`);
    }
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#[0-9]+$/.test(gp.source_issue ?? "")) {
      errors.push(`${slug}/generated-personas.json: invalid source_issue`);
    }
    if (gp.blind_node_stripped !== true) {
      errors.push(`${slug}/generated-personas.json: blind_node_stripped must be true`);
    }
    if (!Array.isArray(gp.personas) || gp.personas.length < 3) {
      errors.push(`${slug}/generated-personas.json: expected >= 3 personas`);
    } else {
      for (const p of gp.personas) {
        if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(p.slug ?? "")) {
          errors.push(`${slug}/generated-personas.json: invalid slug "${p.slug}"`);
        }
        if (p.frontmatter?.facsimile !== undefined) {
          errors.push(`${slug}/generated-personas.json: facsimile must be stripped for "${p.slug}"`);
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(p.frontmatter?.birthday ?? "")) {
          errors.push(`${slug}/generated-personas.json: invalid birthday for "${p.slug}"`);
        }
      }
    }
  }

  const reactionsPath = path.join(dir, "social-reactions.json");
  if (fs.existsSync(reactionsPath)) {
    const sr = JSON.parse(fs.readFileSync(reactionsPath, "utf-8"));
    if (!sr.shares?.hacker_news?.title || !/^r\//.test(sr.shares?.reddit?.subreddit ?? "")) {
      errors.push(`${slug}/social-reactions.json: invalid shares metadata`);
    }
    if (!Array.isArray(sr.persona_reactions) || sr.persona_reactions.length < 3) {
      errors.push(`${slug}/social-reactions.json: expected >= 3 persona_reactions`);
    }
  }

  const evalReqPath = path.join(dir, "eval-request.json");
  if (fs.existsSync(evalReqPath)) {
    const evalReq = JSON.parse(fs.readFileSync(evalReqPath, "utf-8"));
    const errs = validateEvalRequest(evalReq);
    for (const e of errs) errors.push(`${slug}/eval-request.json: ${e}`);
    // Fail-closed negative check: malformed eval_id and unknown tool_surface must be rejected
    if (validateEvalRequest({ ...evalReq, eval_id: "BAD-1", tool_surfaces: ["unknown-cli"] }).length < 2) {
      errors.push(`${slug}/eval-request.json: validator failed to reject invalid eval_id/tool_surface`);
    }
  }

  const botBootPath = path.join(dir, "bot-bootstrap.yaml");
  if (fs.existsSync(botBootPath)) {
    const boot = fs.readFileSync(botBootPath, "utf-8");
    for (const token of ["bootstrap_admin:", "runtime_bot:", "role: admin", "role: member", "default_forgejo_assignee: foundry-bot"]) {
      if (!boot.includes(token)) errors.push(`${slug}/bot-bootstrap.yaml: missing "${token}"`);
    }
  }

  const ablationPath = path.join(dir, "ablation-cases.json");
  if (fs.existsSync(ablationPath)) {
    const ac = JSON.parse(fs.readFileSync(ablationPath, "utf-8"));
    const hasPos = ac.cases?.some((c) => c.expected_action === "create_and_assign_issue" && c.expected_assignee === "foundry-bot");
    const hasNeg = ac.cases?.some((c) => c.expected_action === "none" && c.expected_assignee === null);
    if (!hasPos || !hasNeg) {
      errors.push(`${slug}/ablation-cases.json: must include both positive delegation and negative read-only control`);
    }
  }

  const faqPath = path.join(dir, "faq.md");
  if (fs.existsSync(faqPath) && !fs.readFileSync(faqPath, "utf-8").includes("### Q:")) {
    errors.push(`${slug}/faq.md: missing "### Q:" entries`);
  }

  for (const entry of fs.readdirSync(dir)) {
    if (/^adversarial-review.*\.json$/.test(entry)) {
      const advReq = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf-8"));
      const errs = validateAdversarialReviewRequest(advReq);
      for (const e of errs) errors.push(`${slug}/${entry}: ${e}`);
    }
  }

  // Validate USC-0022 prd-requirements.json & pull-request.json fixtures against canonical schemas
  const prdReqPath = path.join(dir, "prd-requirements.json");
  if (fs.existsSync(prdReqPath)) {
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/product/prd-requirements.schema.json"), "utf-8"));
    const inst = JSON.parse(fs.readFileSync(prdReqPath, "utf-8"));
    for (const k of schema.required ?? []) {
      if (!(k in inst)) errors.push(`${slug}/prd-requirements.json: missing required key "${k}"`);
    }
    for (const k of Object.keys(inst)) {
      if (!(k in (schema.properties ?? {}))) errors.push(`${slug}/prd-requirements.json: unknown property "${k}"`);
    }
    if (inst.schema_version !== 1) errors.push(`${slug}/prd-requirements.json: schema_version must be 1`);
  }

  const projPath = path.join(dir, "project.json");
  if (fs.existsSync(projPath)) {
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/workshop/project.schema.json"), "utf-8"));
    const inst = JSON.parse(fs.readFileSync(projPath, "utf-8"));
    for (const k of schema.required ?? []) {
      if (!(k in inst)) errors.push(`${slug}/project.json: missing required key "${k}"`);
    }
    for (const k of Object.keys(inst)) {
      if (!(k in (schema.properties ?? {}))) errors.push(`${slug}/project.json: unknown property "${k}"`);
    }
    if (inst.schema_version !== 1) errors.push(`${slug}/project.json: schema_version must be 1`);
  }

  const prBodyPath = path.join(dir, "pull-request.json");
  if (fs.existsSync(prBodyPath)) {
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/forgejo/pull-request.schema.json"), "utf-8"));
    const inst = JSON.parse(fs.readFileSync(prBodyPath, "utf-8"));
    for (const k of schema.required ?? []) {
      if (!(k in inst)) errors.push(`${slug}/pull-request.json: missing required key "${k}"`);
    }
    for (const k of Object.keys(inst)) {
      if (!(k in (schema.properties ?? {}))) errors.push(`${slug}/pull-request.json: unknown property "${k}"`);
    }
    if (inst.schema_version !== 1) errors.push(`${slug}/pull-request.json: schema_version must be 1`);
  }
}

// Validate USC-0022 canonical domain JSON Schemas + agentic contract schemas under schemas/
for (const relSchema of [
  "schemas/agent-cell-output.schema.json",
  "schemas/map-reduce-conclusion.schema.json",
  "schemas/forgejo/issue-form.schema.json",
  "schemas/forgejo/pull-request.schema.json",
  "schemas/product/prd-requirements.schema.json",
  "schemas/workshop/project.schema.json",
  "schemas/workflows/adversarial-review.schema.json",
  "schemas/workflows/adversarial-review-result.schema.json",
]) {
  const full = path.join(REPO_ROOT, relSchema);
  if (!fs.existsSync(full)) {
    errors.push(`missing canonical schema ${relSchema}`);
    continue;
  }
  const s = JSON.parse(fs.readFileSync(full, "utf-8"));
  if (s.$schema !== "https://json-schema.org/draft/2020-12/schema") {
    errors.push(`${relSchema}: must declare Draft 2020-12 $schema`);
  }
  if (!String(s.$id ?? "").startsWith("https://foundry.example.com/schemas/")) {
    errors.push(`${relSchema}: $id must use https://foundry.example.com/schemas/...`);
  }
  if (s.additionalProperties !== false) {
    errors.push(`${relSchema}: must set additionalProperties: false`);
  }
  for (const [k, v] of Object.entries(s.properties ?? {})) {
    if (!v.title || !v.description) {
      errors.push(`${relSchema}: property "${k}" missing UI title/description`);
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(`FAIL ${err}`);
  process.exit(1);
}

// Validate root .forgejo/ISSUE_TEMPLATE/eval-run.yaml matches eval-request schema fields
const evalTplPath = path.join(REPO_ROOT, ".forgejo", "ISSUE_TEMPLATE", "eval-run.yaml");
if (!fs.existsSync(evalTplPath)) {
  console.error("FAIL missing .forgejo/ISSUE_TEMPLATE/eval-run.yaml");
  process.exit(1);
}
const evalTpl = fs.readFileSync(evalTplPath, "utf-8");
for (const reqToken of ['assignees: ["foundry-bot"]', "mcp (Forgejo MCP)", "tea (tea CLI)", "fj (fj CLI)", "id: arms", "id: models"]) {
  if (!evalTpl.includes(reqToken)) {
    console.error(`FAIL .forgejo/ISSUE_TEMPLATE/eval-run.yaml missing "${reqToken}"`);
    process.exit(1);
  }
}

console.log(`OK   Validated ${folders.length} use-case folders (${folders.join(", ")})`);
