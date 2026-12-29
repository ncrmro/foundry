import {appendFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {authorize} from "../actions/issue-preflight/research.mjs";

const dir = "questions/RQ-0042-example";
const boundary = "sanitized-external-ok";
const raw = JSON.stringify({version:1, directory:dir, question:"Which evidence supports public search?",
  areas:["metrics","limits"], data_boundary:boundary, publish:true, private_sources:false,
  pii:process.env.REJECT_PACKET === "true"});
const sha256 = createHash("sha256").update(raw).digest("hex");
const packet = authorize(raw, dir, {[dir]:{sha256,model:"model-a",paid:false}}, boundary);
for (const [key,value] of Object.entries(packet)) appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n");
