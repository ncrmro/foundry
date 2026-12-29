import {createHash} from "node:crypto";
import {appendFileSync} from "node:fs";
import {pathToFileURL} from "node:url";

// A maintainer approves the exact bytes, including the question, search terms,
// model and disclosure decision. Never infer permission from an issue label.
export function authorize(raw, dir, approvals, boundary) {
  const digest = createHash("sha256").update(raw).digest("hex");
  const grant = approvals[dir];
  if (!grant || grant.sha256 !== digest) throw Error("Missing or stale packet approval");
  const p = JSON.parse(raw);
  if (boundary !== "sanitized-external-ok" || p.data_boundary !== boundary ||
      p.pii !== false || p.private_sources !== false || p.publish !== true ||
      p.directory !== dir || p.version !== 1) throw Error("Private or unclassified packet requires triage");
  if (!/^[a-z0-9][a-z0-9./:_-]{0,150}$/i.test(grant.model) || typeof grant.model !== "string" ||
      !(grant.paid === false || (grant.paid === true && grant.allow_paid === true))) throw Error("Model not approved");
  if (typeof p.question !== "string" || !p.question.trim() || p.question.length > 800 ||
      /[\x00-\x1f]/.test(p.question) || !Array.isArray(p.areas) || p.areas.length < 2 || p.areas.length > 6 ||
      new Set(p.areas).size !== p.areas.length ||
      !p.areas.every(a => typeof a === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(a) && a.length <= 48))
    throw Error("Invalid question or evidence plan");
  return {question:p.question, items:JSON.stringify(p.areas), model:grant.model, digest};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const e = process.env;
  const dir = e.RQ_DIR;
  if (!/^questions\/RQ-[0-9]{4,}-[a-z0-9-]+$/.test(dir) ||
      e.GITHUB_REF !== "refs/heads/" + e.DEFAULT_BRANCH || e.STAGE !== "all") throw Error("Invalid research target");
  const response = await fetch(e.GITHUB_SERVER_URL + "/api/v1/repos/" + e.GITHUB_REPOSITORY +
    "/contents/" + dir + "/external.json?ref=" + encodeURIComponent(e.GITHUB_SHA),
    {headers:{Authorization:"token " + e.FOUNDRY_TOKEN}, redirect:"error", signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error("Missing research packet");
  const raw = Buffer.from((await response.json()).content, "base64");
  const packet = authorize(raw, dir, JSON.parse(e.APPROVALS || "{}"), e.BOUNDARY);
  for (const [key,value] of Object.entries(packet)) appendFileSync(e.GITHUB_OUTPUT, key + "=" + value + "\n");
}
