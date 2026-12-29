#!/usr/bin/env node
// Offline only. Never execute changelog text or contact a datasource.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const amendment = "## Amended: Observability, Annotations & Links";
const plugins = {
  promql: "prometheus",
  logql: "loki",
  sql: "motherduck-duckdb-datasource",
  graphql: "yesoreyeram-infinity-datasource",
};
const uid = "foundry-changelog";
const fail = (message) => {
  throw new Error(message);
};

function header(line, sql) {
  const pattern = sql
    ? /^-- measure=([\w.-]+) grain=([\w.-]+) macro=([\w.-]+)$/
    : /^# measure=([\w.-]+) datasource=([\w.-]+) panel=([\w.-]+\/[1-9]\d*)$/;
  const match = pattern.exec(line);
  if (!match) fail("invalid measure metadata");
  const [, measure, source, reference] = match;
  return sql
    ? { measure, grain: source, macro: reference }
    : { measure, datasource: source, panel: reference };
}

// Structural guard, not a query engine. Mask literals before checking delimiters.
function checkQuery(lang, query) {
  const bare = query.replace(/'(?:''|\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`/gs, "L");
  if (!bare || /['"`]|^(?:#|--)/m.test(bare)) fail("empty query, malformed literal or extra comment");
  const stack = [];
  let outer = "";
  const pairs = { ")": "(", "]": "[", "}": "{" };
  for (const ch of bare) {
    if (!stack.length) outer += ch;
    if ("([{".includes(ch)) stack.push(ch);
    if (pairs[ch] && stack.pop() !== pairs[ch]) fail("unbalanced delimiters");
  }
  if (stack.length) fail("unbalanced delimiters");
  if (lang === "sql") {
    const statement = outer.trim().replace(/;$/, "");
    const selects = statement
      .replace(/\b(union(?: all)?|except|intersect)\s+select\b/gi, "")
      .match(/\bselect\b/gi);
    if (!/^(select|with)\b/i.test(statement) || statement.includes(";") || selects?.length !== 1) {
      fail("expected one SQL SELECT");
    }
  } else if (lang === "graphql") {
    if (!/^(query\b[^{}]*)?\{[\s\S]*\}$/.test(bare) || /}\s*(?:query\b|{)/.test(bare))
      fail("expected one GraphQL query");
  } else {
    // Use one expression per block. Continuations must be inside delimiters
    // or have an explicit operator at the line boundary.
    let depth = 0,
      previous = "";
    for (const line of bare
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (
        previous &&
        !depth &&
        !/[+*/%<>=|^-]$/.test(previous) &&
        !/^(?:[+*/%<>=|^-]|and\b|or\b|unless\b|by\b|without\b)/.test(line)
      )
        fail("multiple expressions");
      for (const c of line) depth += Number("([{".includes(c)) - Number(")]}".includes(c));
      previous = line;
    }
    if (/^[\w:]+\s+[\w:]+$/.test(bare)) fail("multiple expressions");
    if (
      bare.includes(";") ||
      /[)}\]]\s+(?!(?:by|without|or|and|unless|offset|bool|on|ignoring|group_left|group_right)\b)[a-zA-Z_{]/.test(
        bare,
      )
    )
      fail("multiple expressions");
  }
}

function annotation(json) {
  const event = JSON.parse(json);
  for (const key of ["repo", "event", "receipt", "outcome", "text", "time", "verified"]) {
    if (event?.[key] == null) fail("missing annotation " + key);
  }
  if (
    typeof event.verified !== "boolean" ||
    typeof event.text !== "string" ||
    !event.text.trim() ||
    typeof event.repo !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(event.repo) ||
    !["event", "outcome", "receipt"].every((k) => typeof event[k] === "string" && /^[\w.:-]+$/.test(event[k]))
  ) {
    fail("invalid annotation fields");
  }
  if (
    event.time !== "pending" &&
    (!Number.isSafeInteger(event.time) || event.time < 1e12 || event.time > 9999999999999)
  ) {
    fail("expected UTC milliseconds or pending");
  }
  return event;
}

export function extract(markdown, file = "input") {
  const queries = [],
    events = [];
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  // An appended amendment supersedes pre-contract examples without editing them.
  const amended = lines.includes(amendment);
  let active = !amended;
  const archived = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === amendment) active = true;
    const open = /^```(.*)$/.exec(line);
    if (open) {
      const start = i;
      while (++i < lines.length && lines[i] !== "```") {}
      if (i === lines.length) fail(file + ": unterminated fence at " + (start + 1));
      const lang = open[1] === "loki" ? "logql" : open[1];
      const body = lines.slice(start + 1, i);
      if (!Object.hasOwn(plugins, lang)) {
        if (/^(promql|logql|loki|graphql|sql)\b/i.test(lang) || /^(#|--) measure=/.test(body[0]))
          fail("invalid query tag");
        continue;
      }
      if (!active) {
        archived.push({ lang, body: body.join("\n") });
        continue;
      }
      const meta = /^(#|--)/.test(body[0]) ? header(body.shift(), lang === "sql") : {};
      if (amended && !meta.measure) fail(file + ": missing amendment measure header");
      const query = body.join("\n").trim();
      try {
        checkQuery(lang, query);
      } catch (err) {
        fail(file + ":" + (start + 1) + ": " + err.message);
      }
      queries.push({ lang, query, ...meta });
    } else if (active && line.startsWith("<!-- foundry-annotation")) {
      const match = /^<!-- foundry-annotation (.+) -->$/.exec(line);
      if (!match) fail("malformed annotation record");
      events.push(annotation(match[1]));
    }
  }
  if (!queries.length) fail(file + ": no tagged queries");
  if (amended && !events.length) fail(file + ": missing amendment annotation");
  return { queries, events, archived };
}

export function annotations(events) {
  const batch = new Map();
  for (const { repo, event, receipt, outcome, text, time, verified } of events) {
    if (!verified || time === "pending" || receipt === "pending" || outcome === "pending") continue;
    const key = JSON.stringify([repo, event, receipt]);
    const tags = ["foundry", "repo:" + repo, "event:" + event, "outcome:" + outcome, "receipt:" + receipt];
    const payload = { time, text, tags };
    if (batch.has(key) && JSON.stringify(batch.get(key)) !== JSON.stringify(payload))
      fail("conflicting receipt " + key);
    batch.set(key, payload);
  }
  return [...batch.values()].sort((a, b) => a.time - b.time);
}

export function dashboard(queries) {
  const sources = new Map();
  const panels = queries.map(({ lang, query, measure, datasource, panel, grain, macro }, i) => {
    const type = plugins[lang];
    const name = datasource ?? lang;
    if (sources.has(name) && sources.get(name) !== type) fail("conflicting datasource " + name);
    sources.set(name, type);
    const ds = { type, uid: "${" + name + "}" };
    const target = { refId: "A", datasource: ds };
    if (lang === "sql") Object.assign(target, { rawSql: query, format: 1 });
    else if (lang === "graphql")
      Object.assign(target, {
        type: "graphql",
        source: "url",
        url: "",
        format: "table",
        url_options: { method: "POST", body_type: "graphql", graphql_query: query },
      });
    else target.expr = query;
    return {
      id: i + 1,
      title: measure ?? lang + " " + (i + 1),
      description: panel ?? (grain ? grain + " via " + macro : ""),
      type: target.expr ? "timeseries" : "table",
      datasource: ds,
      targets: [target],
      fieldConfig: { defaults: target.expr ? { custom: { spanNulls: false } } : {}, overrides: [] },
      gridPos: { x: (i % 2) * 12, y: Math.floor(i / 2) * 8, w: 12, h: 8 },
    };
  });
  return {
    uid,
    title: "Foundry changelog evidence",
    schemaVersion: 39,
    editable: false,
    timezone: "utc",
    time: { from: "now-24h", to: "now" },
    tags: ["foundry"],
    templating: {
      list: [...sources].map(([name, query]) => ({ name, type: "datasource", query, refresh: 1 })),
    },
    annotations: {
      list: [
        {
          name: "Foundry lifecycle",
          enable: true,
          type: "tags",
          datasource: { type: "grafana", uid: "-- Grafana --" },
          target: { type: "tags", tags: ["foundry"], matchAny: false, limit: 250 },
        },
      ],
    },
    panels,
  };
}

export function evaluate(input) {
  const d = input?.dashboard ?? input;
  const errors = [],
    ids = new Set();
  if (!Number.isInteger(d?.schemaVersion) || d.schemaVersion < 39) errors.push("schemaVersion must be >= 39");
  if (d?.editable !== false) errors.push("editable must be false");
  if (
    !Array.isArray(d?.annotations?.list) ||
    !d.annotations.list.some(
      (a) =>
        a?.enable !== false &&
        a?.target?.type === "tags" &&
        Array.isArray(a.target.tags) &&
        a.target.tags.includes("foundry"),
    )
  ) {
    errors.push("missing enabled foundry annotation overlay");
  }
  function grid(panels) {
    const boxes = [];
    if (!Array.isArray(panels) || !panels.length) return errors.push("expected nonempty panels");
    for (const p of panels) {
      const id = p?.id;
      const issue = (message) => errors.push("panel " + id + ": " + message);
      if (!Number.isInteger(id) || id < 1 || ids.has(id)) issue("invalid or duplicate id");
      ids.add(id);
      const { x, y, w, h } = p?.gridPos ?? {};
      if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > 24)
        issue("invalid grid");
      else {
        for (const b of boxes)
          if (x < b.x + b.w && b.x < x + w && y < b.y + b.h && b.y < y + h) issue("overlaps " + b.id);
        boxes.push({ id, x, y, w, h });
      }
      const defaults = p?.fieldConfig?.defaults;
      if (p?.type === "timeseries" && defaults?.custom?.spanNulls !== false) issue("spanNulls must be false");
      if (["stat", "gauge", "bargauge"].includes(p?.type)) {
        const steps = defaults?.thresholds?.steps;
        if (
          !Array.isArray(steps) ||
          !steps.length ||
          steps.some((s) => !s?.color || !(s.value === null || Number.isFinite(s.value)))
        )
          issue("missing thresholds");
      }
      const duck = (ds) =>
        /duckdb|quack/i.test([ds?.type, ds?.uid, typeof ds === "string" ? ds : ""].join(" "));
      const targets = Array.isArray(p?.targets) ? p.targets : [];
      if (
        p?.type !== "row" &&
        !targets.length &&
        ["timeseries", "stat", "table", "gauge", "bargauge"].includes(p?.type)
      )
        issue("missing targets");
      if (duck(p?.datasource) || targets.some((t) => duck(t?.datasource))) {
        if (targets.length !== 1 || targets[0]?.refId !== "A" || ![0, 1].includes(targets[0]?.format))
          issue("DuckDB requires one A target with integer format 0 or 1");
      }
      if (p?.panels?.length) grid(p.panels);
    }
  }
  grid(d?.panels);
  return { pass: !errors.length, panels: ids.size, errors };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      check: { type: "boolean" },
      dashboard: { type: "string" },
      annotations: { type: "string" },
      eval: { type: "string" },
    },
  });
  const render = (value) => JSON.stringify(value, null, 2) + "\n";
  if (values.eval) {
    if (positionals.length || Object.keys(values).length !== 1) fail("--eval takes one dashboard path only");
    const report = evaluate(JSON.parse(readFileSync(values.eval, "utf8")));
    process.stdout.write(render(report));
    if (!report.pass) process.exitCode = 1;
    return;
  }
  if (!positionals.length) fail("supply changelog paths or --eval dashboard.json");
  const entries = positionals.map((file) => extract(readFileSync(file, "utf8"), file));
  const queries = entries.flatMap((e) => e.queries);
  const events = entries.flatMap((e) => e.events);
  const batch = annotations(events);
  const board = dashboard(queries);
  const report = evaluate(board);
  if (!report.pass) fail(report.errors.join(", "));
  if (values.dashboard) writeFileSync(values.dashboard, render(board));
  if (values.annotations) writeFileSync(values.annotations, render(batch));
  process.stdout.write(
    render(
      Object.keys(values).length
        ? { ...report, files: entries.length, events: events.length, annotations: batch.length }
        : { queries, events, archived: entries.flatMap((e) => e.archived) },
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.log(JSON.stringify({ pass: false, errors: [error.message] }));
    process.exitCode = 1;
  }
}
