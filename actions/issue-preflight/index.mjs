import {reserve} from "./reserve.mjs";
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const types = new Set(["feat", "fix", "chore", "doc", "release", "spike", "milestone"]);
const normalize = value => value === "docs" ? "doc" : value;

export function chooseBranch(issue) {
  const labels = [...new Set(issue.labels?.map(l => normalize(l.name.replace(/^type:/, "").trim())).filter(t => types.has(t)))];
  const prefix = /^(feat|fix|chore|docs?|release|spike|milestone)(?:\([^)]+\))?!?:\s*/i;
  const titleType = normalize(issue.title.match(prefix)?.[1].toLowerCase());
  const type = labels.length === 1 ? labels[0] : titleType || "chore";
  const slug = issue.title.replace(prefix, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60).replace(/^-|-$/g, "") || "task";
  return {type, branch: `${type}/issue-${issue.number}-${slug}`};
}

/** @typedef {{links?: Record<number, string[]>, hooks?: string[], dispatch?: boolean}} IssuePolicy */

// The state branch is pre-created by the operator. File creation acts as
// compare-and-set across runners, even if workflow concurrency is unavailable.
export async function preflight({api, event, run, reserveBranch, consume = false, start = false, policy = /** @type {IssuePolicy} */ ({}), state = "foundry-state"}) {
  const n = event.issue?.number;
  if (!Number.isSafeInteger(n) || n < 1 || !["opened", "assigned", "unassigned"].includes(event.action))
    throw Error("Expected issue preflight event");
  const issue = await api("GET", `issues/${n}`);
  if (issue.number !== n || issue.pull_request || issue.state !== "open") throw Error("Ineligible issue");
  const file = name => `contents/issues/${n}/${name}`;
  async function read(name) {
    const f = await api("GET", file(name) + "?ref=" + encodeURIComponent(state), null, true);
    return f && JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
  }
  async function create(name, data) {
    await api("POST", file(name), {branch: state, message: `chore: record issue ${n} ${name}`,
      content: Buffer.from(JSON.stringify(data)).toString("base64")});
  }
  const branchPath = branch => "branches/" + branch.split("/").map(encodeURIComponent).join("/");
  await api("GET", branchPath(state));
  const getBranch = branch => api("GET", branchPath(branch), null, true);
  let receipt = await read("receipt.json");
  if (event.action === "unassigned" && !receipt) return {claimed: false};
  if (!receipt) {
    const {default_branch} = await api("GET", "");
    const base = await getBranch(default_branch);
    receipt = {...chooseBranch(issue), base: base.commit.id, issue: n, url: issue.html_url};
    if (await getBranch(receipt.branch)) throw Error("Unowned ref, maintainer decision required");
    await reserveBranch(receipt, state);
  }
  const {branch, base, type} = receipt;
  if (receipt.issue !== n || receipt.url !== issue.html_url || !types.has(type) ||
      !new RegExp(`^${type}/issue-${n}-[a-z0-9-]{1,60}$`).test(branch) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))
    throw Error("Receipt does not belong to issue");
  const existing = await getBranch(branch);
  if (!existing) throw Error("Missing reserved ref");
  const assignees = (issue.assignees || []).map(a => a.login).sort();
  const packet = {version: 1, ...receipt, assignees, run: String(run), policy: ".foundry/policy.json",
    guidance: "AGENTS.md", links: policy.links?.[n] || [], hooks: policy.hooks || []};
  const key = `packet-${run}.json`;
  if (!await read(key)) await create(key, packet);
  let claimed = false;
  let pending = false;
  const assigned = event.assignee?.login ?? (event.issue.assignees?.length === 1 && event.issue.assignees[0].login);
  let started = false;
  if (policy.dispatch === true && event.action === "assigned" && assigned === "foundry" &&
      assignees.includes("foundry") && !issue.labels?.some(l => ["no-agent","no-agents","hold","paused"].includes(l.name))) {
    const handoff = await read("pending.json");
    const claim = await read("claim.json");
    if (!claim && !consume && !start) {
      if (!handoff) await create("pending.json", {run, key});
      pending = true;
    } else if (handoff && !await read("started.json")) {
      if (start && claim?.run === run) {
        await create("started.json", {run, key});
        started = true;
      } else if (consume && !claim) {
        await create("claim.json", {run, key, requestedBy: handoff.run});
        claimed = true;
      } else if (consume && claim?.run === run) {
        // Same run only, two retries. Compare-and-set each attempt.
        for (const attempt of [1, 2]) {
          const name = `recovery-${attempt}.json`;
          if (await read(name)) continue;
          await create(name, {run, key});
          claimed = true;
          break;
        }
        if (!claimed) throw Error("Claim recovery exhausted, maintainer triage required");
      }
    }
  }
  return {packet, claimed, pending, started};
}

export function render(packet) {
  return [`# Issue ${packet.issue}`, packet.url, `Branch: ${packet.branch}`, `Base: ${packet.base}`,
    `Assigned: ${packet.assignees.join(", ")}`, `Policy: ${packet.policy}`, packet.guidance,
    ...packet.links, ...packet.hooks, `Run: ${packet.run}`, ""].join("\n\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const e = process.env;
  const event = JSON.parse(readFileSync(e.GITHUB_EVENT_PATH, "utf8"));
  const api = async (method, path, body, optional) => {
    const url = e.GITHUB_SERVER_URL + "/api/v1/repos/" + e.GITHUB_REPOSITORY + (path ? "/" + path : "");
    const res = await fetch(url, {method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: {Authorization: "token " + e.FOUNDRY_TOKEN, "Content-Type": "application/json"},
      body: body ? JSON.stringify(body) : undefined});
    if (optional && res.status === 404) return null;
    if (!res.ok) throw Error(`Preflight ${method} ${path} failed (${res.status}). Check grants, ref protection and receipt.`);
    return res.json();
  };
  const repo = await api("GET", "");
  if (e.GITHUB_REF !== "refs/heads/" + repo.default_branch) throw Error("Default branch required");
  const file = await api("GET", "contents/.foundry/policy.json?ref=" + encodeURIComponent(repo.default_branch), null, true);
  const policy = file ? JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) : {};
  const {packet, claimed, pending, started} = await preflight({api, event, run: e.GITHUB_RUN_ID, policy,
    consume: process.argv[2] === "consume", start: process.argv[2] === "start",
    reserveBranch: (receipt,state) => reserve(e.GITHUB_SERVER_URL + "/" + e.GITHUB_REPOSITORY + ".git",
      e.FOUNDRY_TOKEN, receipt, state)});
  if (!packet) process.exit(0);
  const dir = e.RUNNER_TEMP + "/foundry-" + e.GITHUB_RUN_ID;
  mkdirSync(dir, {recursive: true, mode: 0o700});
  writeFileSync(dir + "/task.json", JSON.stringify(packet));
  writeFileSync(dir + "/TASK.md", render(packet));
  appendFileSync(e.GITHUB_OUTPUT, `branch=${packet.branch}\npending=${pending}\nclaimed=${claimed}\nstarted=${started}\n`);
}
