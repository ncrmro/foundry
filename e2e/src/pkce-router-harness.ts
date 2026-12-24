import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

export interface RouterAuditRecord {
  path: string;
  method: string;
  origin: string | null;
  status: number;
  clientId: string | null;
  clientIssuer: string | null;
  model: string | null;
  priority: string | null;
  reason?: string;
}

export interface PkceRouterHarnessOptions {
  bindHost?: string;
  ports?: { idp?: number; router?: number; eval?: number; pages?: number };
  quotaPerSubject?: number;
}

export interface PkceRouterHarness {
  idpOrigin: string;
  routerOrigin: string;
  evalOrigin: string;
  pagesOrigin: string;
  stateDir: string;
  auditLog: RouterAuditRecord[];
  mintCustomJwt(claims: Record<string, unknown>, options?: { expired?: boolean }): string;
  close(): Promise<void>;
}

const ALLOWED_LOCAL_MODELS = new Set(["local/workstation/model-a", "local/workstation/model-b"]);
const ALLOWED_PATHS = new Set(["/v1/models", "/v1/chat/completions"]);
const MAX_BODY_BYTES = 8 * 1024;

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function listen(server: http.Server, bindHost: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), tooLarge }));
  });
}

function signRs256(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  kid: string,
): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(data), privateKey);
  return `${data}.${b64url(sig)}`;
}

function verifyRs256(
  token: string,
  publicKey: crypto.KeyObject,
): { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string } {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed_jwt" };
  const [headerB64, payloadB64, sigB64] = parts;
  const sig = Buffer.from(sigB64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const valid = crypto.verify("RSA-SHA256", Buffer.from(`${headerB64}.${payloadB64}`), publicKey, sig);
  if (!valid) return { ok: false, reason: "invalid_signature" };
  try {
    const payload = JSON.parse(
      Buffer.from(payloadB64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as Record<string, unknown>;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= now) {
      return { ok: false, reason: "token_expired" };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false, reason: "invalid_payload_json" };
  }
}

/**
 * Mirrors Envoy request-priority.yaml:
 * - Browser PKCE issuer is always pinned to "eval" (self-reported Client-Name cannot elevate it).
 * - Trusted interactive issuers may only be downgraded to "eval" by self-reported Client-Name.
 */
export function resolveServerPriority(verifiedIssuer: string, clientNameHeader: string): "interactive" | "eval" {
  if (verifiedIssuer.endsWith("/oauth2/openid/ai-gateway-web")) return "eval";
  if (clientNameHeader.trim().toLowerCase() === "evals") return "eval";
  return "interactive";
}

/**
 * Starts 4 local servers on distinct ports (= distinct browser origins) to test
 * USC-0019 end-to-end in Chromium or run a zero-dependency local dev loop.
 * Note: `crypto.subtle` requires loopback (`127.0.0.1`/`localhost`) or HTTPS.
 */
export async function startPkceRouterHarness(
  options: PkceRouterHarnessOptions = {},
): Promise<PkceRouterHarness> {
  const bindHost = options.bindHost ?? "127.0.0.1";
  const quotaPerSubject = options.quotaPerSubject ?? 5;
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "foundry-test-key-1";
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };

  const pendingCodes = new Map<
    string,
    { codeChallenge: string; redirectUri: string; nonce: string; clientId: string }
  >();
  const subjectCounts = new Map<string, number>();
  const auditLog: RouterAuditRecord[] = [];
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pkce-state-"));
  const stateVersions = new Map<string, number>();

  let idpOrigin = "";
  let routerOrigin = "";
  let evalOrigin = "";
  let pagesOrigin = "";

  // 1. Mock OIDC IdP (S256 PKCE, short-lived 300s access + id token with nonce, zero refresh token)
  const idpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", idpOrigin);
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": evalOrigin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    if (url.pathname === "/oauth2/openid/ai-gateway-web/public_key.jwk") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }

    if (url.pathname === "/oauth2/authorize" && req.method === "GET") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const nonce = url.searchParams.get("nonce") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";

      if (
        clientId !== "ai-gateway-web" ||
        redirectUri !== `${evalOrigin}/auth/callback` ||
        method !== "S256" ||
        !codeChallenge ||
        !state ||
        !nonce
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_pkce_request" }));
        return;
      }

      const code = crypto.randomBytes(16).toString("hex");
      pendingCodes.set(code, { codeChallenge, redirectUri, nonce, clientId });
      res.writeHead(302, {
        Location: `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      });
      res.end();
      return;
    }

    if (url.pathname === "/oauth2/token" && req.method === "POST") {
      const { text } = await readBody(req, 4096);
      const params = new URLSearchParams(text);
      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const record = pendingCodes.get(code);
      pendingCodes.delete(code);

      const expectedChallenge = b64url(crypto.createHash("sha256").update(verifier).digest());
      const corsHeaders = {
        "Access-Control-Allow-Origin": evalOrigin,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      };

      if (!record || record.redirectUri !== redirectUri || expectedChallenge !== record.codeChallenge) {
        res.writeHead(400, corsHeaders);
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }

      const now = Math.floor(Date.now() / 1000);
      const baseClaims = {
        iss: `${idpOrigin}/oauth2/openid/ai-gateway-web`,
        aud: "ai-gateway-web",
        sub: "user-operator-1",
        preferred_username: "operator",
        iat: now,
        exp: now + 300,
      };
      const accessToken = signRs256(baseClaims, privateKey, kid);
      const idToken = signRs256({ ...baseClaims, nonce: record.nonce }, privateKey, kid);

      res.writeHead(200, corsHeaders);
      res.end(
        JSON.stringify({
          access_token: accessToken,
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 300,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  // 2. Reference AI Router (mirrors Envoy Gateway SecurityPolicy + Request Priority + Quotas)
  const routerServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", routerOrigin);
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
    const isAllowedOrigin = origin === evalOrigin;

    const corsHeaders: Record<string, string> = isAllowedOrigin
      ? {
          "Access-Control-Allow-Origin": evalOrigin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Client-Name, Task-Id",
          "Access-Control-Expose-Headers": "X-Verified-Client-Id, X-Assigned-Priority",
          Vary: "Origin",
        }
      : { Vary: "Origin" };

    // Edge CORS preflight answers before inner JWT check and is logged for audit verification
    if (req.method === "OPTIONS") {
      auditLog.push({
        path: url.pathname,
        method: "OPTIONS",
        origin,
        status: 200,
        clientId: null,
        clientIssuer: null,
        model: null,
        priority: null,
        reason: isAllowedOrigin ? "cors_preflight_allowed" : "cors_preflight_origin_omitted",
      });
      res.writeHead(200, corsHeaders);
      res.end();
      return;
    }

    const authHeader = String(req.headers.authorization ?? "");
    if (!authHeader.startsWith("Bearer ")) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "GET",
        origin,
        status: 401,
        clientId: null,
        clientIssuer: null,
        model: null,
        priority: null,
        reason: "missing_bearer",
      });
      res.writeHead(401, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "missing_bearer_token" }));
      return;
    }

    const verified = verifyRs256(authHeader.slice(7).trim(), publicKey);
    if (!verified.ok) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "GET",
        origin,
        status: 401,
        clientId: null,
        clientIssuer: null,
        model: null,
        priority: null,
        reason: verified.reason,
      });
      res.writeHead(401, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: verified.reason }));
      return;
    }

    const claims = verified.payload;
    const expectedIss = `${idpOrigin}/oauth2/openid/ai-gateway-web`;
    const clientId = String(claims.preferred_username ?? claims.sub ?? "");
    const clientIssuer = String(claims.iss ?? "");

    if (clientIssuer !== expectedIss || claims.aud !== "ai-gateway-web") {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "GET",
        origin,
        status: 403,
        clientId,
        clientIssuer,
        model: null,
        priority: null,
        reason: "wrong_audience_or_issuer",
      });
      res.writeHead(403, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden_client_audience" }));
      return;
    }

    if (!ALLOWED_PATHS.has(url.pathname)) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "GET",
        origin,
        status: 403,
        clientId,
        clientIssuer,
        model: null,
        priority: null,
        reason: "path_not_allowed",
      });
      res.writeHead(403, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden_path" }));
      return;
    }

    const { text, tooLarge } = await readBody(req, MAX_BODY_BYTES);
    if (tooLarge) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "GET",
        origin,
        status: 413,
        clientId,
        clientIssuer,
        model: null,
        priority: null,
        reason: "payload_too_large",
      });
      res.writeHead(413, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "payload_too_large" }));
      return;
    }

    let parsedBody: { model?: string; messages?: Array<{ role?: string; content?: string }> } = {};
    try {
      parsedBody = text
        ? (JSON.parse(text) as { model?: string; messages?: Array<{ role?: string; content?: string }> })
        : {};
    } catch {
      res.writeHead(400, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_json" }));
      return;
    }

    const model = String(parsedBody.model ?? "");
    const lastUserPrompt = String(parsedBody.messages?.at(-1)?.content ?? "");
    const assignedPriority = resolveServerPriority(clientIssuer, String(req.headers["client-name"] ?? ""));

    if (url.pathname === "/v1/chat/completions" && !ALLOWED_LOCAL_MODELS.has(model)) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "POST",
        origin,
        status: 403,
        clientId,
        clientIssuer,
        model,
        priority: assignedPriority,
        reason: "model_not_in_local_allowlist",
      });
      res.writeHead(403, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "model_not_allowed", model }));
      return;
    }

    const used = (subjectCounts.get(clientId) ?? 0) + 1;
    subjectCounts.set(clientId, used);
    if (used > quotaPerSubject) {
      auditLog.push({
        path: url.pathname,
        method: req.method ?? "POST",
        origin,
        status: 429,
        clientId,
        clientIssuer,
        model,
        priority: assignedPriority,
        reason: "rate_limit_exceeded",
      });
      res.writeHead(429, { ...corsHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limit_exceeded" }));
      return;
    }

    auditLog.push({
      path: url.pathname,
      method: req.method ?? "POST",
      origin,
      status: 200,
      clientId,
      clientIssuer,
      model,
      priority: assignedPriority,
    });

    res.writeHead(200, {
      ...corsHeaders,
      "Content-Type": "application/json",
      "X-Verified-Client-Id": clientId,
      "X-Assigned-Priority": assignedPriority,
    });
    res.end(
      JSON.stringify({
        id: "chatcmpl-local-1",
        model,
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                reply: `Evaluated prompt via ${model}: "${lastUserPrompt}"`,
                impacted_nodes: ["prd-10-launch"],
                required_token_actor: "foundry-bot",
                human_gates: ["public_publish"],
                state_patch: {
                  pick: "Candidate A",
                  verdict: "approved",
                  last_model: model,
                  verified_by: clientId,
                },
              }),
            },
          },
        ],
      }),
    );
  });

  // 3. Reviewed Eval Workbench Origin (per-response CSP nonce, memory-only token, nonce verification, /api/state)
  const evalServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", evalOrigin);
    if (url.pathname === "/api/state") {
      const key = (url.searchParams.get("key") ?? "").replace(/[^a-zA-Z0-9._-]/g, "");
      if (!key) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_state_key" }));
        return;
      }
      const filePath = path.join(stateDir, `${key}.state.json`);
      const currentVer = stateVersions.get(key) ?? 0;
      const currentEtag = `"v${currentVer}"`;

      if (req.method === "GET") {
        if (!fs.existsSync(filePath)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", ETag: currentEtag, "Cache-Control": "no-store" });
        res.end(fs.readFileSync(filePath, "utf8"));
        return;
      }

      if (req.method === "PUT") {
        const ifNoneMatch = String(req.headers["if-none-match"] ?? "").trim();
        const ifMatch = String(req.headers["if-match"] ?? "").trim();
        if (currentVer === 0) {
          if (ifNoneMatch !== "*") {
            res.writeHead(428, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "precondition_required" }));
            return;
          }
        } else if (ifMatch !== currentEtag) {
          res.writeHead(412, { "Content-Type": "application/json", ETag: currentEtag });
          res.end(JSON.stringify({ error: "etag_mismatch", expected: currentEtag }));
          return;
        }
        const { text, tooLarge } = await readBody(req, MAX_BODY_BYTES);
        if (tooLarge) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "payload_too_large" }));
          return;
        }
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const nextVer = currentVer + 1;
        const nextEtag = `"v${nextVer}"`;
        const actor = String(req.headers["x-actor"] ?? "browser-session");
        const envelope = {
          key,
          version: nextVer,
          updated_at: new Date().toISOString(),
          updated_by: actor,
          data,
        };
        fs.writeFileSync(filePath, JSON.stringify(envelope, null, 2));
        stateVersions.set(key, nextVer);
        res.writeHead(200, { "Content-Type": "application/json", ETag: nextEtag });
        res.end(JSON.stringify(envelope));
        return;
      }
    }

    if (url.pathname === "/fixture/hostile-atif.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          schema_version: "ATIF-v1.8",
          steps: [{ step_id: 1, message: '<img src=x onerror="window.__xss=1"> hostile ATIF step' }],
        }),
      );
      return;
    }

    const scriptNonce = crypto.randomBytes(16).toString("base64");
    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Foundry Reviewed Eval Workbench</title></head>
<body>
  <h1>Foundry Eval Workbench</h1>
  <div id="auth-status">signed-out</div>
  <button id="login-btn">Sign in with PKCE</button>
  <button id="run-local-btn">Run Local Model</button>
  <button id="run-paid-btn">Try Paid Model</button>
  <button id="save-state-btn">Save State</button>
  <button id="render-hostile-btn">Load Hostile ATIF Fixture</button>
  <div id="chat-panel">
    <input id="chat-input" type="text" placeholder="Ask local model to update eval state..." />
    <button id="chat-send-btn">Send Chat</button>
    <div id="chat-log"></div>
  </div>
  <div id="state-status">state:empty</div>
  <pre id="state-view"></pre>
  <pre id="result"></pre>
  <div id="atif-out"></div>
  <script nonce="${scriptNonce}">
    const IDP = ${JSON.stringify(idpOrigin)};
    const ROUTER = ${JSON.stringify(routerOrigin)};
    const REDIRECT = ${JSON.stringify(`${evalOrigin}/auth/callback`)};
    let accessToken = null;
    window.__cspViolations = 0;
    document.addEventListener("securitypolicyviolation", () => { window.__cspViolations++; });

    function b64url(bytes) {
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
    }

    function decodeJwtPayload(jwt) {
      const part = String(jwt || "").split(".")[1] || "";
      return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    }

    async function sha256(str) {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
      return b64url(new Uint8Array(buf));
    }

    document.getElementById("login-btn").onclick = async () => {
      const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
      sessionStorage.setItem("pkce_tmp", JSON.stringify({ verifier, state, nonce }));
      const challenge = await sha256(verifier);
      const u = new URL(IDP + "/oauth2/authorize");
      u.searchParams.set("client_id", "ai-gateway-web");
      u.searchParams.set("redirect_uri", REDIRECT);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("code_challenge", challenge);
      u.searchParams.set("code_challenge_method", "S256");
      u.searchParams.set("state", state);
      u.searchParams.set("nonce", nonce);
      window.location.assign(u.toString());
    };

    async function completeCallbackIfPresent() {
      const params = new URLSearchParams(window.location.search);
      const code = params.get("code");
      const state = params.get("state");
      if (!code) return;
      const raw = sessionStorage.getItem("pkce_tmp");
      sessionStorage.removeItem("pkce_tmp");
      history.replaceState({}, "", "/");
      if (!raw) {
        document.getElementById("auth-status").textContent = "auth-error:missing-pkce-state";
        return;
      }
      const pkce = JSON.parse(raw);
      if (pkce.state !== state) {
        document.getElementById("auth-status").textContent = "auth-error:state-mismatch";
        return;
      }
      const resp = await fetch(IDP + "/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: pkce.verifier,
          redirect_uri: REDIRECT,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json.access_token || !json.id_token || json.refresh_token) {
        document.getElementById("auth-status").textContent = "auth-error:token-exchange-failed";
        return;
      }
      const idClaims = decodeJwtPayload(json.id_token);
      if (idClaims.nonce !== pkce.nonce) {
        document.getElementById("auth-status").textContent = "auth-error:nonce-mismatch";
        return;
      }
      accessToken = json.access_token;
      document.getElementById("auth-status").textContent = "signed-in";
    }

    async function callRouter(model) {
      document.getElementById("result").textContent = "";
      const resp = await fetch(ROUTER + "/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + accessToken,
          "Content-Type": "application/json",
          "Client-Name": "interactive",
        },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "eval ping" }] }),
      });
      const body = await resp.json();
      document.getElementById("result").textContent = JSON.stringify({
        status: resp.status,
        verifiedClientId: resp.headers.get("x-verified-client-id"),
        assignedPriority: resp.headers.get("x-assigned-priority"),
        body,
      });
    }

    const STATE_KEY = "ev-0019";
    let stateEtag = null;
    let stateData = { chat_turns: [] };

    function renderChatLog(turns) {
      const log = document.getElementById("chat-log");
      log.textContent = "";
      for (const turn of turns || []) {
        const line = document.createElement("div");
        line.textContent = turn.role + ": " + turn.text;
        log.appendChild(line);
      }
    }

    async function persistState(nextData) {
      const headers = { "Content-Type": "application/json" };
      if (stateEtag) headers["If-Match"] = stateEtag;
      else headers["If-None-Match"] = "*";
      const resp = await fetch("/api/state?key=" + encodeURIComponent(STATE_KEY), {
        method: "PUT",
        headers,
        body: JSON.stringify(nextData),
      });
      if (resp.ok) {
        stateEtag = resp.headers.get("etag");
        const env = await resp.json();
        stateData = env.data || { chat_turns: [] };
        document.getElementById("state-status").textContent = "state:saved:v" + env.version;
        document.getElementById("state-view").textContent = JSON.stringify(env);
        renderChatLog(stateData.chat_turns);
      } else {
        document.getElementById("state-status").textContent = "state:error:" + resp.status;
      }
    }

    async function hydrateState() {
      const resp = await fetch("/api/state?key=" + encodeURIComponent(STATE_KEY), { cache: "no-store" });
      if (resp.status === 404) {
        document.getElementById("state-status").textContent = "state:empty";
        return;
      }
      if (resp.ok) {
        stateEtag = resp.headers.get("etag");
        const env = await resp.json();
        stateData = env.data || { chat_turns: [] };
        document.getElementById("state-status").textContent = "state:loaded:v" + env.version;
        document.getElementById("state-view").textContent = JSON.stringify(env);
        renderChatLog(stateData.chat_turns);
      }
    }

    document.getElementById("save-state-btn").onclick = () =>
      persistState({ ...stateData, pick: "Candidate A", verdict: "approved" });

    document.getElementById("chat-send-btn").onclick = async () => {
      const input = document.getElementById("chat-input");
      const promptText = String(input.value || "").trim();
      if (!promptText || !accessToken) return;
      input.value = "";
      const resp = await fetch(ROUTER + "/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + accessToken,
          "Content-Type": "application/json",
          "Client-Name": "interactive",
        },
        body: JSON.stringify({
          model: "local/workstation/model-a",
          messages: [{ role: "user", content: promptText }],
        }),
      });
      if (!resp.ok) {
        document.getElementById("state-status").textContent = "chat:error:" + resp.status;
        return;
      }
      const completion = await resp.json();
      const assistantPayload = JSON.parse(completion.choices[0].message.content);
      const nextTurns = [
        ...(stateData.chat_turns || []),
        { role: "user", text: promptText },
        { role: "assistant", text: assistantPayload.reply },
      ];
      await persistState({
        ...stateData,
        ...(assistantPayload.state_patch || {}),
        chat_turns: nextTurns,
      });
    };

    document.getElementById("run-local-btn").onclick = () => callRouter("local/workstation/model-a");
    document.getElementById("run-paid-btn").onclick = () => callRouter("hosted/paid-model");
    document.getElementById("render-hostile-btn").onclick = async () => {
      const resp = await fetch("/fixture/hostile-atif.json");
      const atif = await resp.json();
      document.getElementById("atif-out").textContent = atif.steps[0].message;
    };

    completeCallbackIfPresent();
    hydrateState();
  </script>
</body>
</html>`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'self'; script-src 'nonce-${scriptNonce}'; connect-src 'self' ${idpOrigin} ${routerOrigin}; img-src 'none'`,
    });
    res.end(html);
  });

  // 4. Untrusted Agent-Published Pages Origin (must be blocked by CORS)
  const pagesServer = http.createServer((_req, res) => {
    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Untrusted Uploaded Page</title></head>
<body>
  <button id="probe-btn">Attempt Cross-Origin Router Call</button>
  <pre id="probe-out"></pre>
  <script>
    document.getElementById("probe-btn").onclick = async () => {
      try {
        await fetch(${JSON.stringify(`${routerOrigin}/v1/chat/completions`)}, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer fake" },
          body: JSON.stringify({ model: "local/workstation/model-a" }),
        });
        document.getElementById("probe-out").textContent = "unexpected-success";
      } catch (err) {
        document.getElementById("probe-out").textContent = "blocked:" + err.name;
      }
    };
  </script>
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  const [idpPort, routerPort, evalPort, pagesPort] = await Promise.all([
    listen(idpServer, bindHost, options.ports?.idp ?? 0),
    listen(routerServer, bindHost, options.ports?.router ?? 0),
    listen(evalServer, bindHost, options.ports?.eval ?? 0),
    listen(pagesServer, bindHost, options.ports?.pages ?? 0),
  ]);

  idpOrigin = `http://${bindHost}:${idpPort}`;
  routerOrigin = `http://${bindHost}:${routerPort}`;
  evalOrigin = `http://${bindHost}:${evalPort}`;
  pagesOrigin = `http://${bindHost}:${pagesPort}`;

  return {
    idpOrigin,
    routerOrigin,
    evalOrigin,
    pagesOrigin,
    stateDir,
    auditLog,
    mintCustomJwt(claims, mintOptions) {
      const now = Math.floor(Date.now() / 1000);
      return signRs256(
        {
          iss: `${idpOrigin}/oauth2/openid/ai-gateway-web`,
          aud: "ai-gateway-web",
          sub: "custom-caller",
          preferred_username: "operator",
          iat: now - 600,
          exp: mintOptions?.expired ? now - 60 : now + 300,
          ...claims,
        },
        privateKey,
        kid,
      );
    },
    async close() {
      await Promise.all([
        closeServer(idpServer),
        closeServer(routerServer),
        closeServer(evalServer),
        closeServer(pagesServer),
      ]);
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
