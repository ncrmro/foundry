import fs from "node:fs";
import path from "node:path";
import { test as base, type BrowserContext, type Page } from "@playwright/test";
import {
  collectCdpMemorySnapshot,
  runLighthouseAudit,
  type CdpMemorySnapshot,
  type LighthouseSummary,
} from "./diagnostics.js";
import {
  getEvidenceRoot,
  isDiagnosticEnabled,
  isEvidenceEnabled,
} from "./runtime.js";

export { getEvidenceRoot };

export interface HarTimingSummary {
  requests: number;
  sizeBytes: number;
  ttfbP50Ms: number;
  ttfbP95Ms: number;
  slowestEndpoint?: { method: string; path: string; waitMs: number };
}

export interface EvidenceRecord {
  slug: string;
  title: string;
  repo: string;
  template: string;
  issueUrl?: string;
  recordedAt: string;
  evidenceEnabled: boolean;
  diagnosticEnabled: boolean;
  har?: string;
  harSummary?: HarTimingSummary;
  video?: string;
  trace?: string;
  screenshots: string[];
  memorySnapshots?: CdpMemorySnapshot[];
  lighthouse?: LighthouseSummary;
}

export interface EvidenceRecorder {
  readonly slug: string;
  readonly rootDir: string;
  readonly enabled: boolean;
  readonly diagnostic: boolean;
  readonly harPath: string;
  readonly videoPath: string;
  readonly tracePath: string;
  readonly screenshotsDir: string;
  setMetadata(meta: Partial<Pick<EvidenceRecord, "repo" | "template" | "issueUrl">>): void;
  captureScreenshot(page: Page, stepName: string): Promise<string | undefined>;
  captureMemory(page: Page, label: string): Promise<CdpMemorySnapshot | undefined>;
  captureLighthouse(url: string): Promise<LighthouseSummary | undefined>;
}

const SENSITIVE_HEADER_RE = /^(cookie|set-cookie|authorization|x-local-autologin-.*)$/i;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx] * 100) / 100;
}

function sanitizeAndSummarizeHar(harPath: string): HarTimingSummary | undefined {
  if (!fs.existsSync(harPath)) {
    return undefined;
  }
  const har = JSON.parse(fs.readFileSync(harPath, "utf-8")) as {
    log?: {
      entries?: Array<{
        request?: {
          method?: string;
          url?: string;
          headers?: Array<{ name: string; value: string }>;
          cookies?: Array<{ name: string; value: string }>;
        };
        response?: {
          headers?: Array<{ name: string; value: string }>;
          cookies?: Array<{ name: string; value: string }>;
        };
        timings?: { wait?: number };
      }>;
    };
  };

  const waits: number[] = [];
  let slowest: { method: string; path: string; waitMs: number } | undefined;

  for (const entry of har.log?.entries ?? []) {
    for (const side of [entry.request, entry.response]) {
      if (!side) continue;
      for (const h of side.headers ?? []) {
        if (SENSITIVE_HEADER_RE.test(h.name)) {
          h.value = "[REDACTED]";
        }
      }
      for (const c of side.cookies ?? []) {
        c.value = "[REDACTED]";
      }
    }
    const wait = entry.timings?.wait;
    if (typeof wait === "number" && wait >= 0) {
      waits.push(wait);
      if (!slowest || wait > slowest.waitMs) {
        let reqPath = entry.request?.url ?? "";
        try {
          reqPath = new URL(reqPath).pathname;
        } catch {
          // keep raw
        }
        slowest = {
          method: entry.request?.method ?? "GET",
          path: reqPath,
          waitMs: Math.round(wait * 100) / 100,
        };
      }
    }
  }

  const serialized = JSON.stringify(har, null, 2) + "\n";
  fs.writeFileSync(harPath, serialized, "utf-8");

  waits.sort((a, b) => a - b);
  return {
    requests: waits.length,
    sizeBytes: Buffer.byteLength(serialized, "utf-8"),
    ttfbP50Ms: percentile(waits, 50),
    ttfbP95Ms: percentile(waits, 95),
    slowestEndpoint: slowest,
  };
}

function sanitizeSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const test = base.extend<{
  evidence: EvidenceRecorder;
  evidenceContext: BrowserContext;
  evidencePage: Page;
}>({
  evidence: async ({}, use, testInfo) => {
    const enabled = isEvidenceEnabled();
    const diagnostic = isDiagnosticEnabled();
    const fileStem = path.basename(testInfo.file).replace(/\.(spec|setup)\.ts$/, "");
    const slug = sanitizeSlug(fileStem);
    const rootDir = getEvidenceRoot();

    const screenshotsDir = path.join(rootDir, "screenshots", slug);
    const videosDir = path.join(rootDir, "videos");
    const harsDir = path.join(rootDir, "hars");
    const tracesDir = path.join(rootDir, "traces");
    const recordsDir = path.join(rootDir, "records");

    if (enabled) {
      for (const dir of [screenshotsDir, videosDir, harsDir, tracesDir, recordsDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    const harPath = path.join(harsDir, `${slug}.har`);
    const videoPath = path.join(videosDir, `${slug}.webm`);
    const tracePath = path.join(tracesDir, `${slug}.zip`);
    const screenshots: string[] = [];
    const memorySnapshots: CdpMemorySnapshot[] = [];
    let lighthouseSummary: LighthouseSummary | undefined;
    const metadata: Partial<Pick<EvidenceRecord, "repo" | "template" | "issueUrl">> = {};

    const recorder: EvidenceRecorder = {
      slug,
      rootDir,
      enabled,
      diagnostic,
      harPath,
      videoPath,
      tracePath,
      screenshotsDir,
      setMetadata(meta) {
        Object.assign(metadata, meta);
      },
      async captureScreenshot(page: Page, stepName: string): Promise<string | undefined> {
        if (!enabled) return undefined;
        const idx = String(screenshots.length + 1).padStart(2, "0");
        const filename = `${idx}-${sanitizeSlug(stepName)}.png`;
        const fullPath = path.join(screenshotsDir, filename);
        await page.screenshot({ path: fullPath, fullPage: true });
        screenshots.push(path.relative(rootDir, fullPath));
        return fullPath;
      },
      async captureMemory(page: Page, label: string): Promise<CdpMemorySnapshot | undefined> {
        if (!diagnostic) return undefined;
        return base.step(
          "diagnostic.memory-snapshot",
          async () => {
            const snap = await collectCdpMemorySnapshot(page, label);
            memorySnapshots.push(snap);
            return snap;
          },
          { box: true }
        );
      },
      async captureLighthouse(url: string): Promise<LighthouseSummary | undefined> {
        if (!diagnostic) return undefined;
        return base.step(
          "diagnostic.lighthouse-audit",
          async () => {
            lighthouseSummary = await runLighthouseAudit(url, slug, rootDir);
            return lighthouseSummary;
          },
          { box: true }
        );
      },
    };

    await use(recorder);

    if (enabled) {
      const harSummary = sanitizeAndSummarizeHar(harPath);
      const record: EvidenceRecord = {
        slug,
        title: testInfo.title,
        repo: metadata.repo ?? "stack",
        template: metadata.template ?? "",
        issueUrl: metadata.issueUrl,
        recordedAt: new Date().toISOString(),
        evidenceEnabled: enabled,
        diagnosticEnabled: diagnostic,
        har: fs.existsSync(harPath) ? path.relative(rootDir, harPath) : undefined,
        harSummary,
        video: fs.existsSync(videoPath) ? path.relative(rootDir, videoPath) : undefined,
        trace: fs.existsSync(tracePath) ? path.relative(rootDir, tracePath) : undefined,
        screenshots,
        ...(memorySnapshots.length > 0 ? { memorySnapshots } : {}),
        ...(lighthouseSummary ? { lighthouse: lighthouseSummary } : {}),
      };
      fs.writeFileSync(
        path.join(recordsDir, `${slug}.json`),
        JSON.stringify(record, null, 2) + "\n",
        "utf-8"
      );
    }
  },

  evidenceContext: async ({ browser, evidence, baseURL }, use) => {
    if (!evidence.enabled) {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: 1440, height: 900 },
      });
      await use(context);
      await context.close();
      return;
    }

    const tmpVideoDir = path.join(evidence.rootDir, "videos", `.tmp-${evidence.slug}`);
    fs.mkdirSync(tmpVideoDir, { recursive: true });

    const context = await browser.newContext({
      baseURL,
      viewport: { width: 1440, height: 900 },
      // `content: "omit"` preserves all URLs, statuses, headers, and TTFB timings
      // while avoiding ~16 MB base64-embedded JS/CSS bundles per spec.
      recordHar: {
        path: evidence.harPath,
        mode: "full",
        content: "omit",
      },
      recordVideo: {
        dir: tmpVideoDir,
        size: { width: 1440, height: 900 },
      },
    });

    await context.tracing.start({ screenshots: true, snapshots: true });
    await use(context);
    await context.tracing.stop({ path: evidence.tracePath });

    const pages = context.pages();
    const videoHandles = pages
      .map((p) => p.video())
      .filter((v): v is NonNullable<typeof v> => v !== null);

    await context.close();

    if (videoHandles.length > 0) {
      const recordedFile = await videoHandles[0].path();
      if (fs.existsSync(recordedFile)) {
        fs.copyFileSync(recordedFile, evidence.videoPath);
      }
    }
    fs.rmSync(tmpVideoDir, { recursive: true, force: true });
  },

  evidencePage: async ({ evidenceContext }, use) => {
    const page = await evidenceContext.newPage();
    await use(page);
  },
});

export { expect } from "@playwright/test";
