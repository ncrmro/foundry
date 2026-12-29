import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { extract, dashboard, annotations, evaluate } from "./changelog-observability.mjs";

const fence = (lang, query) => ["```" + lang, query, "```"].join("\n");
const sample = {
  repo: "example/project",
  event: "review",
  outcome: "approved",
  receipt: "r1",
  time: 1798568520000,
  verified: true,
  text: "Review received",
};
const comment = (event) => "<!-- foundry-annotation " + JSON.stringify(event) + " -->";
const demo = fence("promql", "up");
const sql = fence(
  "sql",
  "-- measure=actors grain=actor macro=actors\nWITH x AS (SELECT ';' AS actor)\nSELECT * FROM x;",
);
const amendment = "## Amended: Observability, Annotations & Links";

test("extracts tagged fences, metadata and aliases, ignores unrelated code", () => {
  const md = [
    demo,
    fence("loki", '# measure=log datasource=logs panel=demo/2\n{job="a"} |= "ok"'),
    fence("bash", comment(sample)),
    sql,
    fence("graphql", "query Health { status { ok } }"),
  ].join("\r\n");
  const { queries, events } = extract(md);
  assert.deepEqual(
    queries.map((q) => q.lang),
    ["promql", "logql", "sql", "graphql"],
  );
  assert.equal(queries[1].panel, "demo/2");
  assert.equal(queries[2].grain, "actor");
  assert.deepEqual(events, []);
  const board = dashboard(queries);
  assert.equal(board.panels[3].targets[0].url_options.graphql_query, queries[3].query);
  assert.equal(board.panels[2].targets[0].format, 1);
  assert.ok(evaluate(board).pass);
});

test("rejects malformed fences, missing metadata fields and multiple expressions", () => {
  for (const bad of [
    "",
    "```promql\nup",
    fence("sql", ""),
    fence("sql", "SELECT 1; SELECT 2"),
    fence("graphql", "query A { a } query B { b }"),
    fence("promql", "up\ndown"),
    fence("logql", '{job="a"}\n{job="b"}'),
    fence("promql", "sum(up"),
    fence("promql", "# measure=x datasource=ds\nup"),
    fence("sql", "-- measure=x\nSELECT 1"),
    amendment + "\n" + demo + "\n" + comment(sample),
    amendment + "\n" + sql,
  ])
    assert.throws(() => extract(bad), bad);
});

test("amendments retain legacy input separately without compiling historical targets", () => {
  const result = extract([fence("promql", "up\ndown"), amendment, sql, comment(sample)].join("\n"));
  assert.equal(result.queries.length, 1);
  assert.equal(result.archived[0].body, "up\ndown");
});

test("requires source identity and UTC ms, skips pending and unverified events", () => {
  const parse = (obj) => extract(demo + "\n" + comment(obj)).events;
  for (const field of Object.keys(sample)) assert.throws(() => parse({ ...sample, [field]: undefined }));
  assert.throws(() => parse({ ...sample, time: 1798568520 }));
  assert.deepEqual(
    annotations([
      ...parse({ ...sample, verified: false }),
      ...parse({ ...sample, time: "pending" }),
      ...parse({ ...sample, receipt: "pending" }),
    ]),
    [],
  );
  assert.deepEqual(annotations([...parse(sample), ...parse(sample)]), [
    {
      time: sample.time,
      text: sample.text,
      tags: ["foundry", "repo:example/project", "event:review", "outcome:approved", "receipt:r1"],
    },
  ]);
  assert.equal(
    annotations([sample, { ...sample, repo: "example/other" }, { ...sample, event: "apply" }]).length,
    3,
  );
  assert.throws(() => annotations([sample, { ...sample, time: sample.time + 1 }]), /conflict/);
});

test("rejects each dashboard regression independently", () => {
  const board = dashboard(extract(demo + "\n" + sql).queries);
  for (const mutate of [
    (d) => (d.schemaVersion = 38),
    (d) => (d.editable = true),
    (d) => (d.annotations.list[0].enable = false),
    (d) => (d.panels[1].id = 1),
    (d) => (d.panels[1].gridPos.x = 11),
    (d) => (d.panels[0].gridPos.x = -1),
    (d) => (d.panels[1].gridPos.w = 13),
    (d) => (d.panels[0].fieldConfig.defaults.custom.spanNulls = true),
    (d) => (d.panels[0].type = "stat"),
    (d) => (d.panels[1].targets[0].format = "1"),
    (d) => (d.panels[1].targets[0].format = 2),
    (d) => (d.panels[1].targets[0].refId = "B"),
    (d) => d.panels[1].targets.push(d.panels[1].targets[0]),
  ]) {
    const copy = structuredClone(board);
    mutate(copy);
    assert.equal(evaluate(copy).pass, false, String(mutate));
  }
  board.panels[0].type = "gauge";
  board.panels[0].fieldConfig.defaults.thresholds = {
    mode: "absolute",
    steps: [{ color: "blue", value: null }],
  };
  assert.ok(evaluate(board).pass);
});

test("CLI reports invalid dashboards as JSON with a failure status", () => {
  const r = spawnSync(process.execPath, ["scripts/changelog-observability.mjs", "--eval", "package.json"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).pass, false);
});

test("four pilot entries compile deterministically and both dashboards pass", () => {
  const files = readdirSync("docs/changelog")
    .filter((f) => /T(033200Z-image|200500Z-recon|141200Z-pr|014200Z-ddgs)/.test(f))
    .sort();
  assert.equal(files.length, 4);
  const entries = files.map((f) => extract(readFileSync("docs/changelog/" + f, "utf8"), f));
  const queries = entries.flatMap((e) => e.queries);
  assert.equal(queries.length, 15);
  queries.forEach((q, i) => {
    if (q.panel) assert.equal(q.panel, "foundry-changelog/" + (i + 1));
  });
  assert.deepEqual(annotations(entries.flatMap((e) => e.events)), []);
  assert.deepEqual(dashboard(queries), dashboard(queries));
  assert.ok(evaluate(dashboard(queries)).pass);
  assert.ok(
    evaluate(JSON.parse(readFileSync("docs/runbooks/grafana/foundry-observability-dashboard.json"))).pass,
  );
});
