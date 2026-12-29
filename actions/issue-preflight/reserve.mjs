import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

// No checkout, hooks or candidate files. Both refs advance or neither does.
// A stale state parent is rejected by normal fast-forward checks.
export function reserve(remote, token, receipt, state) {
  const cwd = mkdtempSync(join(tmpdir(), "issue-reservation-"));
  try {
    const env = {PATH: process.env.PATH, HOME: cwd, GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: token ? "1" : "0",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64")};
    const git = (args, input) => execFileSync("git", ["-c","user.name=Foundry","-c",
      "user.email=foundry@example.com", ...args], {cwd, env, input, encoding:"utf8", timeout:60000}).trim();
    git(["init", "--bare", "-q", "--object-format=" + (receipt.base.length === 64 ? "sha256" : "sha1")]);
    git(["fetch", "-q", "--no-tags", "--depth=1", remote, "refs/heads/" + state + ":refs/heads/state", receipt.base]);
    const parent = git(["rev-parse", "refs/heads/state"]);
    const path = `issues/${receipt.issue}/receipt.json`;
    if (git(["ls-tree", parent, "--", path])) throw Error("Concurrent issue reservation, retry");
    git(["read-tree", parent]);
    const blob = git(["hash-object", "-w", "--stdin"], JSON.stringify(receipt));
    git(["update-index", "--add", "--cacheinfo", "100644", blob, path]);
    const commit = git(["commit-tree", git(["write-tree"]), "-p", parent, "-m", "chore: reserve issue " + receipt.issue]);
    const ref = "refs/heads/" + receipt.branch;
    git(["push", "--atomic", "--force-with-lease=" + ref + ":", remote,
      commit + ":refs/heads/" + state, receipt.base + ":" + ref]);
  } finally {
    rmSync(cwd, {recursive:true, force:true});
  }
}
