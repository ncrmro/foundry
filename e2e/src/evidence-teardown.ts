import fs from "node:fs";
import path from "node:path";
import type { EvidenceRecord } from "./evidence.js";
import type { InitTimings } from "./global-setup.js";
import {
  BOOTSTRAP_TIMINGS_FILE,
  INIT_TIMINGS_FILE,
  getEvidenceRoot,
  getInitMode,
  getRunProfile,
  isEvidenceEnabled,
} from "./runtime.js";

/**
 * Aggregates every release-evidence artifact (screenshots, videos, sanitized HARs,
 * traces, Lighthouse reports, CDP memory snapshots, init/bootstrap timings,
 * Playwright HTML report, and run metrics) into a single self-contained bundle
 * under `<evidenceRoot>/` indexed by `<evidenceRoot>/manifest.json`.
 */
export default async function globalTeardown(): Promise<void> {
  if (!isEvidenceEnabled()) {
    return;
  }

  const rootDir = getEvidenceRoot();
  const recordsDir = path.join(rootDir, "records");
  if (!fs.existsSync(recordsDir)) {
    return;
  }

  const records: EvidenceRecord[] = fs
    .readdirSync(recordsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map(
      (f) => JSON.parse(fs.readFileSync(path.join(recordsDir, f), "utf-8")) as EvidenceRecord
    );

  // Copy init & bootstrap timing artifacts into the single evidence bundle.
  const timingsDir = path.join(rootDir, "timings");
  let initTimings: InitTimings | undefined;
  const timingFiles: Record<string, string> = {};

  if (fs.existsSync(INIT_TIMINGS_FILE)) {
    fs.mkdirSync(timingsDir, { recursive: true });
    const dest = path.join(timingsDir, "init-timings.json");
    fs.copyFileSync(INIT_TIMINGS_FILE, dest);
    timingFiles.initTimings = path.relative(rootDir, dest);
    try {
      initTimings = JSON.parse(fs.readFileSync(dest, "utf-8")) as InitTimings;
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(BOOTSTRAP_TIMINGS_FILE)) {
    fs.mkdirSync(timingsDir, { recursive: true });
    const dest = path.join(timingsDir, "bootstrap-timings.json");
    fs.copyFileSync(BOOTSTRAP_TIMINGS_FILE, dest);
    timingFiles.bootstrapTimings = path.relative(rootDir, dest);
  }

  const manifest = {
    schemaVersion: "2",
    releaseId: process.env.E2E_RELEASE_ID ?? "latest",
    initMode: getInitMode(),
    profile: getRunProfile(),
    generatedAt: new Date().toISOString(),
    evidenceRoot: rootDir,
    bundleAssets: {
      metrics: "metrics.json",
      htmlReport: "report/index.html",
      ...timingFiles,
    },
    ...(initTimings ? { initTimings } : {}),
    scenarios: records,
  };

  fs.writeFileSync(
    path.join(rootDir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf-8"
  );
}
