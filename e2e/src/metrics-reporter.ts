import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";
import type { EvidenceRecord } from "./evidence.js";
import type { InitTimings } from "./global-setup.js";
import {
  INIT_TIMINGS_FILE,
  REPO_ROOT,
  getEvidenceRoot,
  getInitMode,
  getMetricsLogPath,
  getRunProfile,
  isDiagnosticEnabled,
  isEvidenceEnabled,
  type InitMode,
  type RunProfile,
} from "./runtime.js";

const DOMAIN_STEP_RE = /^(stack|repo|codeowners|branch-protection|issue|actions|diagnostic)\.[a-z0-9-]+$/;

interface SpecMetrics {
  slug: string;
  project: string;
  status: string;
  durationMs: number;
  steps: Record<string, number>;
}

interface MetricsEntry {
  schemaVersion: "1";
  timestamp: string;
  gitSha: string;
  branch: string;
  releaseId: string;
  initMode: InitMode;
  profile: RunProfile;
  status: string;
  initTotalMs: number;
  initPhases: Record<string, number>;
  playwrightWallMs: number;
  endToEndMs: number;
  specs: SpecMetrics[];
  harSummary?: Record<string, EvidenceRecord["harSummary"]>;
  memorySummary?: Record<string, EvidenceRecord["memorySnapshots"]>;
  lighthouseSummary?: Record<string, EvidenceRecord["lighthouse"]>;
  containerStats?: Array<{ name: string; cpu: string; memUsage: string }>;
}

function gitMeta(): { sha: string; branch: string } {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { sha, branch };
  } catch {
    return { sha: "unknown", branch: "unknown" };
  }
}

function collectContainerStats(): Array<{ name: string; cpu: string; memUsage: string }> | undefined {
  try {
    const out = execFileSync(
      "docker",
      ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
    ).trim();
    if (!out) return undefined;
    return out
      .split(/\r?\n/)
      .filter((l) => l.includes("foundry-local"))
      .map((line) => {
        const [name, cpu, memUsage] = line.split("\t");
        return { name: name ?? "", cpu: cpu ?? "", memUsage: memUsage ?? "" };
      });
  } catch {
    return undefined;
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx]);
}

function fmtDelta(current: number, prev: number | undefined): string {
  if (prev === undefined) return "";
  const diff = Math.round(current - prev);
  if (diff === 0) return " (±0ms)";
  return diff > 0 ? ` (+${diff}ms)` : ` (${diff}ms)`;
}

export default class FoundryMetricsReporter implements Reporter {
  private wallStart = 0;
  private stepTimings = new Map<string, Record<string, number>>();
  private specs: SpecMetrics[] = [];

  onBegin(_config: FullConfig, _suite: Suite): void {
    this.wallStart = Date.now();
  }

  onStepEnd(test: TestCase, _result: TestResult, step: TestStep): void {
    if (step.category === "test.step" && DOMAIN_STEP_RE.test(step.title)) {
      const key = `${test.parent.project()?.name ?? "default"}:${test.location.file}`;
      const bucket = this.stepTimings.get(key) ?? {};
      bucket[step.title] = Math.round(step.duration);
      this.stepTimings.set(key, bucket);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const project = test.parent.project()?.name ?? "default";
    const slug = path
      .basename(test.location.file)
      .replace(/\.(spec|setup)\.ts$/, "");
    const key = `${project}:${test.location.file}`;
    this.specs.push({
      slug,
      project,
      status: result.status,
      durationMs: Math.round(result.duration),
      steps: this.stepTimings.get(key) ?? {},
    });
  }

  onEnd(result: FullResult): void {
    const playwrightWallMs = Date.now() - this.wallStart;
    const initMode = getInitMode();
    const profile = getRunProfile();
    const { sha, branch } = gitMeta();

    let initTimings: InitTimings | undefined;
    if (fs.existsSync(INIT_TIMINGS_FILE)) {
      try {
        initTimings = JSON.parse(fs.readFileSync(INIT_TIMINGS_FILE, "utf-8")) as InitTimings;
      } catch {
        // ignore malformed file
      }
    }

    const harSummary: Record<string, EvidenceRecord["harSummary"]> = {};
    const memorySummary: Record<string, EvidenceRecord["memorySnapshots"]> = {};
    const lighthouseSummary: Record<string, EvidenceRecord["lighthouse"]> = {};

    if (isEvidenceEnabled()) {
      const recordsDir = path.join(getEvidenceRoot(), "records");
      if (fs.existsSync(recordsDir)) {
        for (const f of fs.readdirSync(recordsDir).filter((n) => n.endsWith(".json"))) {
          const rec = JSON.parse(
            fs.readFileSync(path.join(recordsDir, f), "utf-8")
          ) as EvidenceRecord;
          if (rec.harSummary) harSummary[rec.slug] = rec.harSummary;
          if (rec.memorySnapshots) memorySummary[rec.slug] = rec.memorySnapshots;
          if (rec.lighthouse) lighthouseSummary[rec.slug] = rec.lighthouse;
        }
      }
    }

    const containerStats = isDiagnosticEnabled() ? collectContainerStats() : undefined;
    const initTotalMs = initTimings?.totalMs ?? 0;

    const entry: MetricsEntry = {
      schemaVersion: "1",
      timestamp: new Date().toISOString(),
      gitSha: sha,
      branch,
      releaseId: process.env.E2E_RELEASE_ID ?? "latest",
      initMode,
      profile,
      status: result.status,
      initTotalMs,
      initPhases: initTimings?.phases ?? {},
      playwrightWallMs,
      endToEndMs: initTotalMs + playwrightWallMs,
      specs: this.specs,
      ...(Object.keys(harSummary).length > 0 ? { harSummary } : {}),
      ...(Object.keys(memorySummary).length > 0 ? { memorySummary } : {}),
      ...(Object.keys(lighthouseSummary).length > 0 ? { lighthouseSummary } : {}),
      ...(containerStats && containerStats.length > 0 ? { containerStats } : {}),
    };

    const metricsPath = getMetricsLogPath();
    fs.mkdirSync(path.dirname(metricsPath), { recursive: true });

    const history: MetricsEntry[] = [];
    if (fs.existsSync(metricsPath)) {
      for (const line of fs.readFileSync(metricsPath, "utf-8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          history.push(JSON.parse(line) as MetricsEntry);
        } catch {
          // ignore malformed line
        }
      }
    }

    fs.appendFileSync(metricsPath, JSON.stringify(entry) + "\n", "utf-8");

    // Also persist this run's complete metrics snapshot inside the single evidence bundle.
    if (isEvidenceEnabled()) {
      const bundleRoot = getEvidenceRoot();
      fs.mkdirSync(bundleRoot, { recursive: true });
      fs.writeFileSync(
        path.join(bundleRoot, "metrics.json"),
        JSON.stringify(entry, null, 2) + "\n",
        "utf-8"
      );
    }

    const sameBucket = history.filter(
      (h) => h.initMode === initMode && h.profile === profile && h.status === "passed"
    );
    const prev = sameBucket.at(-1);
    const allWalls = [...sameBucket.map((h) => h.playwrightWallMs), playwrightWallMs];

    console.log(
      `\n[foundry-metrics] mode=${initMode} profile=${profile} ` +
        `init=${initTotalMs}ms${fmtDelta(initTotalMs, prev?.initTotalMs)} ` +
        `pw=${playwrightWallMs}ms${fmtDelta(playwrightWallMs, prev?.playwrightWallMs)} ` +
        `(p50=${percentile(allWalls, 50)}ms p95=${percentile(allWalls, 95)}ms) ` +
        `total=${entry.endToEndMs}ms`
    );

    for (const spec of this.specs) {
      const prevSpec = prev?.specs.find((s) => s.slug === spec.slug);
      const stepStr = Object.entries(spec.steps)
        .map(([k, v]) => `${k}=${v}ms${fmtDelta(v, prevSpec?.steps?.[k])}`)
        .join(" ");
      console.log(
        `  - ${spec.slug} (${spec.durationMs}ms${fmtDelta(spec.durationMs, prevSpec?.durationMs)}): ${stepStr}`
      );
    }

    for (const [slug, har] of Object.entries(harSummary)) {
      if (!har) continue;
      const kb = Math.round((har.sizeBytes / 1024) * 10) / 10;
      const slow = har.slowestEndpoint
        ? ` slowest=${har.slowestEndpoint.method} ${har.slowestEndpoint.path} (${har.slowestEndpoint.waitMs}ms)`
        : "";
      console.log(
        `  [har:${slug}] reqs=${har.requests} size=${kb}KB ttfb_p50=${har.ttfbP50Ms}ms ttfb_p95=${har.ttfbP95Ms}ms${slow}`
      );
    }

    for (const [slug, snaps] of Object.entries(memorySummary)) {
      if (!snaps?.length) continue;
      const last = snaps.at(-1)!;
      console.log(
        `  [mem:${slug}] heap=${last.jsHeapUsedMB}/${last.jsHeapTotalMB}MB nodes=${last.domNodes} script=${last.scriptDurationMs}ms layout=${last.layoutDurationMs}ms`
      );
    }

    for (const [slug, lh] of Object.entries(lighthouseSummary)) {
      if (!lh) continue;
      console.log(
        `  [lighthouse:${slug}] perf=${lh.performance} a11y=${lh.accessibility} bp=${lh.bestPractices} seo=${lh.seo} fcp=${lh.fcpMs}ms lcp=${lh.lcpMs}ms tbt=${lh.tbtMs}ms cls=${lh.cls}`
      );
    }

    if (containerStats?.length) {
      const statsStr = containerStats.map((c) => `${c.name}=${c.memUsage} (${c.cpu})`).join(", ");
      console.log(`  [containers] ${statsStr}`);
    }
  }
}
