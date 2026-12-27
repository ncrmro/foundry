#!/usr/bin/env node
/**
 * USC-0029 Reference Implementation:
 *   Stage 1 (extract-and-gate): Slices private multi-modal lake records strictly by ISO-8601
 *     window, emits high-grain chart/spend-anomaly/layover datasets (NULL on unobserved days),
 *     and runs a recursive, schema-aware fail-closed N2K + per-field allowlist audit.
 *   Stage 2 (promote): Lake-blind atomic blob + CAS pointer promotion enforcing symlink safety,
 *     cross-job SHA-256/allowlist/slug integrity, promotion receipts, and last-good retention.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_HOME_EXCLUDE_RADIUS_KM = 8.0;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9-]+$/;

const RAW_PII_KEYS = new Set([
  "account_number",
  "accountNumber",
  "card_number",
  "cardNumber",
  "routing_number",
  "routingNumber",
  "statement_sha256",
  "statementSha256",
  "statementHash",
  "raw_statement_id",
  "rawStatementId",
  "ssn",
]);

const BIOMETRIC_KEYS = new Set([
  "hrBpm",
  "spo2Pct",
  "hrAtPoint",
  "hrWindowAvg",
  "hrWindowMax",
  "spo2AtPoint",
  "spo2WindowMin",
  "restingHr",
  "hrAvg",
  "hrMax",
  "spo2Avg",
  "spo2Min",
]);

const DEVICE_KEYS = new Set(["devices", "hrDevice", "spo2Device"]);

// Matches 15-16 digit card/account numbers and masked variants (XXXX / xxxx / ****)
const PAN_PATTERN =
  /(?:^|[^0-9a-zA-Z])(?:\d{4}[- ]?(?:\d{4}|[xX*]{4})[- ]?(?:\d{4}|[xX*]{4})[- ]?\d{3,4}|[xX*]{4}[- ]?\d{4})(?:$|[^0-9a-zA-Z])/;

export function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function isFiniteCoord(lat, lon) {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  if (!isFiniteCoord(lat1, lon1) || !isFiniteCoord(lat2, lon2)) {
    return Number.NaN;
  }
  const R = 6371.0;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.min(
    1.0,
    Math.max(
      0.0,
      Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2,
    ),
  );
  return 2 * R * Math.asin(Math.sqrt(a));
}

function roundCoord(val, decimals = 4) {
  return Number(Number(val).toFixed(decimals));
}

function decimalsOf(num) {
  const str = String(num);
  const idx = str.indexOf(".");
  return idx === -1 ? 0 : str.length - idx - 1;
}

function enumerateDays(startIso, endIso) {
  const startDay = String(startIso ?? "").slice(0, 10);
  const endDay = String(endIso ?? "").slice(0, 10);
  const out = [];
  let cur = Date.parse(`${startDay}T00:00:00Z`);
  const stop = Date.parse(`${endDay}T00:00:00Z`);
  if (!Number.isFinite(cur) || !Number.isFinite(stop) || cur > stop) return out;
  while (cur <= stop) {
    out.push(new Date(cur).toISOString().slice(0, 10));
    cur += 86400000;
  }
  return out;
}

function inDayWindow(day, startDay, endDay) {
  return typeof day === "string" && day >= startDay && day <= endDay;
}

function assertNotSymlink(filePath, label) {
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`Security violation: symlink refused for ${label}`);
  }
}

function assertContainedPath(rootDir, candidatePath) {
  const rootReal = fs.realpathSync(rootDir);
  const parentReal = fs.realpathSync(path.dirname(candidatePath));
  if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(`Security violation: path escapes target root (${candidatePath})`);
  }
}

/**
 * Job 1 Projection: slices private multi-modal trip records strictly by ISO-8601 window and
 * emits high-grain chart/spend-anomaly/layover payloads per the reviewed allowlist policy.
 */
export function projectTripPayload(raw, policy) {
  const radiusKm = Number(policy.home_exclude_radius_km);
  if (!Number.isFinite(radiusKm) || radiusKm < MIN_HOME_EXCLUDE_RADIUS_KM) {
    throw new Error(`home_exclude_radius_km must be >= ${MIN_HOME_EXCLUDE_RADIUS_KM}`);
  }
  const home = raw.homeBase;
  if (!home || !isFiniteCoord(home.lat, home.lon)) {
    throw new Error("raw.homeBase must provide finite lat/lon for home-radius exclusion");
  }

  const startDay = String(raw.window?.start ?? "").slice(0, 10);
  const endDay = String(raw.window?.end ?? "").slice(0, 10);
  const windowDays = enumerateDays(startDay, endDay);
  if (windowDays.length === 0) {
    throw new Error("raw.window.{start,end} must define a valid non-empty date span");
  }

  const decimals = Number(policy.gps?.coord_precision_decimals ?? 4);
  const healthAllowed = Boolean(policy.health?.allow_daily_health && policy.mdx_privacy?.health !== false);
  const gateBioAllowed = Boolean(policy.health?.allow_gate_biometrics && policy.mdx_privacy?.health !== false);
  const mapAllowed = Boolean(policy.gps?.mode !== "none" && policy.mdx_privacy?.map !== false);
  const climbTrackAllowed = Boolean(
    mapAllowed && policy.gps?.allow_climb_track && policy.gps?.mode === "simplified_track_no_home",
  );
  const spendAllowed = Boolean(policy.spend?.allow_daily_curves && policy.mdx_privacy?.spend !== false);

  const windowPhotos = (raw.photoDays ?? []).filter((d) => inDayWindow(d.day, startDay, endDay));
  const photoCitiesByDay = new Map(windowPhotos.map((d) => [d.day, d]));

  const payload = {
    schema_version: "foundry-trip-payload-v1",
    data_boundary: policy.data_boundary ?? "local-only",
    slug: raw.slug,
    title: raw.title,
    window: raw.window,
    privacy: {
      health: healthAllowed,
      spend: spendAllowed,
      map: mapAllowed,
    },
    stats: {
      photos: windowPhotos.reduce((acc, d) => acc + (d.photoCount ?? 0), 0),
    },
    timelineMarkers: [],
  };

  // 1. Health biometrics projection (strictly windowed & policy-gated)
  if (healthAllowed) {
    const daily = (raw.dailyHealth ?? [])
      .filter((d) => inDayWindow(d.day, startDay, endDay))
      .map((d) => {
        const row = {
          day: d.day,
          restingHr: d.restingHr ?? null,
          hrAvg: d.hrAvg ?? null,
          hrMax: d.hrMax ?? null,
          spo2Avg: d.spo2Avg ?? null,
          spo2Min: d.spo2Min ?? null,
          steps: d.steps ?? null,
          altitudeMaxM: d.altitudeMaxM ?? null,
        };
        if (policy.health.allow_high_hr_alerts) row.highHrAlerts = d.highHrAlerts ?? 0;
        if (policy.health.allow_device_names) row.devices = d.devices ?? [];
        return row;
      });
    payload.dailyHealth = daily;

    const rhrVals = daily.map((d) => d.restingHr).filter((v) => typeof v === "number");
    if (rhrVals.length > 0) {
      const meanRhr = rhrVals.reduce((a, b) => a + b, 0) / rhrVals.length;
      payload.stats.resting_hr_mean_bpm = Number(meanRhr.toFixed(1));
      if (typeof raw.baseline14d?.restingHrMeanBpm === "number") {
        payload.stats.resting_hr_delta_bpm = Number(
          (meanRhr - raw.baseline14d.restingHrMeanBpm).toFixed(1),
        );
      }
    }
    const maxAlt = Math.max(
      ...daily.map((d) => d.altitudeMaxM).filter((v) => typeof v === "number"),
      -Infinity,
    );
    if (Number.isFinite(maxAlt)) {
      payload.stats.altitude_max_m = maxAlt;
      if (typeof raw.baseline14d?.altitudeMeanM === "number") {
        payload.stats.altitude_delta_m = Number((maxAlt - raw.baseline14d.altitudeMeanM).toFixed(1));
      }
    }
  }

  // 2. Trail gates + optional gate biometrics (strictly gated on mapAllowed)
  if (mapAllowed && Array.isArray(raw.gatesAndCamps)) {
    payload.gatesAndCamps = raw.gatesAndCamps
      .filter((g) => inDayWindow(g.day, startDay, endDay))
      .filter((g) => isFiniteCoord(g.lat, g.lon) && haversineKm(home.lat, home.lon, g.lat, g.lon) >= radiusKm)
      .map((g) => {
        const out = {
          id: g.id,
          name: g.name,
          day: g.day,
          elevationM: g.elevationM,
          lat: roundCoord(g.lat, decimals),
          lon: roundCoord(g.lon, decimals),
        };
        if (gateBioAllowed) {
          out.hrAtPoint = g.hrAtPoint ?? null;
          out.spo2AtPoint = g.spo2AtPoint ?? null;
        }
        return out;
      });
    for (const g of payload.gatesAndCamps) {
      payload.timelineMarkers.push({
        day: g.day,
        kind: "landmark",
        label: `${g.name} (${g.elevationM} m)`,
      });
    }
  }

  // 3. GPS climbTrack (strictly stripped unless mapAllowed & simplified_track_no_home)
  if (climbTrackAllowed) {
    payload.climbTrack = (raw.climbTrack ?? [])
      .filter((pt) => Array.isArray(pt) && isFiniteCoord(pt[0], pt[1]))
      .filter((pt) => haversineKm(home.lat, home.lon, pt[0], pt[1]) >= radiusKm)
      .map((pt) => [roundCoord(pt[0], decimals), roundCoord(pt[1], decimals)]);
  }

  // 4. Financial ledger: strictly windowed, NULL on unobserved days, anomalies & layovers
  const reconciledTx = (raw.financeTransactions ?? []).filter(
    (t) => t.validation_status === "reconciled" && inDayWindow(t.date, startDay, endDay),
  );
  if (spendAllowed) {
    const byDay = new Map();
    for (const tx of reconciledTx) {
      const entry = byDay.get(tx.date) ?? {
        day: tx.date,
        spend_usd: 0,
        txn_count: 0,
        categories: {},
      };
      const usd = Number((tx.amount_minor / 100).toFixed(2));
      entry.spend_usd = Number((entry.spend_usd + usd).toFixed(2));
      entry.txn_count += 1;
      const cat = tx.category || "unclassified";
      entry.categories[cat] = Number(((entry.categories[cat] ?? 0) + usd).toFixed(2));
      byDay.set(tx.date, entry);
    }

    // Preserve epistemic NULL on unobserved days (never fabricate 0 spend)
    const dailySpendSeries = windowDays.map((day) => {
      if (byDay.has(day)) return byDay.get(day);
      return { day, spend_usd: null, txn_count: 0, categories: null };
    });
    const observedDays = dailySpendSeries.filter((d) => d.spend_usd !== null);
    payload.dailySpendSeries = dailySpendSeries;
    payload.stats.spend_usd = Number(
      observedDays.reduce((acc, d) => acc + d.spend_usd, 0).toFixed(2),
    );
    payload.stats.spend_days = observedDays.length;

    if (policy.spend.allow_spend_anomalies) {
      const baseMedian = Number(raw.baseline14d?.dailySpendMedianUsd ?? 0);
      const baseStd = Math.max(0.01, Number(raw.baseline14d?.dailySpendStdUsd ?? 1));
      const threshold = Number(policy.spend.anomaly_zscore_threshold ?? 2.0);
      payload.spendAnomalies = observedDays
        .map((d) => {
          const delta = Number((d.spend_usd - baseMedian).toFixed(2));
          const zscore = Number((delta / baseStd).toFixed(2));
          return {
            day: d.day,
            spend_usd: d.spend_usd,
            baseline_daily_usd: baseMedian,
            delta_vs_baseline_usd: delta,
            zscore,
            dominant_category: Object.entries(d.categories).sort((a, b) => b[1] - a[1])[0]?.[0],
          };
        })
        .filter((a) => a.zscore >= threshold);

      for (const anom of payload.spendAnomalies) {
        payload.timelineMarkers.push({
          day: anom.day,
          kind: "spend_anomaly",
          label: `Out-of-normal ${anom.dominant_category} spend (+$${anom.delta_vs_baseline_usd.toFixed(2)} vs baseline)`,
        });
      }
    }

    if (policy.spend.allow_layover_markers) {
      const seenCodes = new Set();
      for (const tx of reconciledTx) {
        if (!tx.inferred_airport_code || seenCodes.has(`${tx.date}:${tx.inferred_airport_code}`)) {
          continue;
        }
        const photoDay = photoCitiesByDay.get(tx.date);
        const alreadyPhotographed = Boolean(
          photoDay &&
            tx.inferred_stop_label &&
            photoDay.city &&
            tx.inferred_stop_label.toLowerCase().includes(photoDay.city.toLowerCase()),
        );
        if (!alreadyPhotographed) {
          seenCodes.add(`${tx.date}:${tx.inferred_airport_code}`);
          payload.timelineMarkers.push({
            day: tx.date,
            kind: "layover_reconstructed",
            airport_code: tx.inferred_airport_code,
            label: tx.inferred_stop_label,
            evidence_source: "finance_window_join",
          });
        }
      }
    }
  }

  payload.timelineMarkers.sort((a, b) => a.day.localeCompare(b.day) || a.kind.localeCompare(b.kind));
  return payload;
}

/**
 * Job 1 Fail-Closed Recursive Audit Gate:
 * Scans any candidate payload against allowlist policy, >= 8 km home exclusion, coordinate
 * precision, embedded Vega-Lite/section/photo biometrics, and N2K PII prohibitions.
 */
export function auditPayloadAgainstPolicy(payload, policy, homeBase) {
  const violations = [];
  const radiusKm = Number(policy.home_exclude_radius_km);
  const maxDecimals = Number(policy.gps?.coord_precision_decimals ?? 4);

  if (!Number.isFinite(radiusKm) || radiusKm < MIN_HOME_EXCLUDE_RADIUS_KM) {
    violations.push(`invalid home_exclude_radius_km: must be >= ${MIN_HOME_EXCLUDE_RADIUS_KM}`);
  }
  if (!homeBase || !isFiniteCoord(homeBase.lat, homeBase.lon)) {
    violations.push("missing or non-finite homeBase required for fail-closed home-radius audit");
  }
  if (payload.data_boundary !== "sanitized-external-ok") {
    violations.push(
      `data_boundary must be "sanitized-external-ok" (got ${JSON.stringify(payload.data_boundary)})`,
    );
  }

  const healthDenied =
    !policy.health?.allow_daily_health ||
    policy.mdx_privacy?.health === false ||
    payload.privacy?.health === false;
  const gateBioDenied =
    !policy.health?.allow_gate_biometrics ||
    policy.mdx_privacy?.health === false ||
    payload.privacy?.health === false;
  const mapDenied =
    policy.gps?.mode === "none" ||
    policy.mdx_privacy?.map === false ||
    payload.privacy?.map === false;
  const trackDenied =
    mapDenied ||
    !policy.gps?.allow_climb_track ||
    policy.gps?.mode !== "simplified_track_no_home";
  const spendDenied =
    !policy.spend?.allow_daily_curves ||
    policy.mdx_privacy?.spend === false ||
    payload.privacy?.spend === false;

  // Health top-level & stats enforcement
  if (healthDenied) {
    if (payload.dailyHealth !== undefined) {
      violations.push("unapproved field: dailyHealth present while health is denied");
    }
    for (const k of Object.keys(payload.stats ?? {})) {
      if (
        k.startsWith("resting_hr_") ||
        k.startsWith("steps_") ||
        k.startsWith("hr_") ||
        k.startsWith("spo2_") ||
        k.startsWith("flights_")
      ) {
        violations.push(`health privacy violation: stats.${k} emitted while health is denied`);
      }
    }
  }

  // GPS / map top-level enforcement
  if (trackDenied && payload.climbTrack !== undefined) {
    violations.push("unapproved field: climbTrack present while track emission is denied");
  }
  if (mapDenied) {
    if (payload.gatesAndCamps !== undefined) {
      violations.push("map privacy violation: gatesAndCamps emitted while map is denied");
    }
    if (payload.routePoints !== undefined) {
      violations.push("map privacy violation: routePoints emitted while map is denied");
    }
  }

  function checkCoord(lat, lon, ctx) {
    if (mapDenied) {
      violations.push(`map privacy violation: coordinate emitted at ${ctx} while map is denied`);
      return;
    }
    if (!isFiniteCoord(lat, lon)) {
      violations.push(`invalid coordinate at ${ctx}`);
      return;
    }
    if (decimalsOf(lat) > maxDecimals || decimalsOf(lon) > maxDecimals) {
      violations.push(`coordinate precision exceeds ${maxDecimals} decimals at ${ctx}`);
    }
    if (homeBase && isFiniteCoord(homeBase.lat, homeBase.lon) && Number.isFinite(radiusKm)) {
      const dist = haversineKm(homeBase.lat, homeBase.lon, lat, lon);
      if (!Number.isFinite(dist) || dist < radiusKm) {
        violations.push(`home-vicinity leak: coordinate at ${ctx} within ${radiusKm} km of homeBase`);
      }
    }
  }

  for (const [idx, pt] of (payload.climbTrack ?? []).entries()) {
    if (!Array.isArray(pt)) {
      violations.push(`malformed climbTrack[${idx}]`);
    } else {
      checkCoord(pt[0], pt[1], `climbTrack[${idx}]`);
    }
  }
  for (const g of payload.gatesAndCamps ?? []) {
    checkCoord(g.lat, g.lon, `gatesAndCamps[${g.id}]`);
  }

  // Spend top-level & markers enforcement
  if (spendDenied) {
    if (payload.dailySpendSeries !== undefined) {
      violations.push("spend privacy violation: dailySpendSeries emitted while spend is denied");
    }
    if (payload.spendAnomalies !== undefined) {
      violations.push("spend privacy violation: spendAnomalies emitted while spend is denied");
    }
    for (const k of Object.keys(payload.stats ?? {})) {
      if (k.startsWith("spend_") || k.startsWith("dining_")) {
        violations.push(`spend privacy violation: stats.${k} emitted while spend is denied`);
      }
    }
  }
  if ((spendDenied || !policy.spend?.allow_spend_anomalies) && payload.spendAnomalies?.length) {
    violations.push("unapproved field: spendAnomalies present while allow_spend_anomalies=false");
  }
  for (const m of payload.timelineMarkers ?? []) {
    if (m.kind === "spend_anomaly" && (spendDenied || !policy.spend?.allow_spend_anomalies)) {
      violations.push("unapproved marker: spend_anomaly present while spend anomalies denied");
    }
    if (m.kind === "layover_reconstructed" && (spendDenied || !policy.spend?.allow_layover_markers)) {
      violations.push("unapproved marker: layover_reconstructed present while layover markers denied");
    }
  }

  // Recursive walk covering sections, photos, gates, vegaSpecs, raw ledgers, PII, and local-only tags
  function walk(node, keyPath) {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${keyPath}[${idx}]`));
      return;
    }
    if (node && typeof node === "object") {
      // Check lat/lon pairs on any nested object (e.g. sections[].photos[], routePoints[])
      if ("lat" in node && "lon" in node && !keyPath.startsWith("gatesAndCamps")) {
        checkCoord(node.lat, node.lon, keyPath || "root");
      }

      for (const [k, v] of Object.entries(node)) {
        const next = keyPath ? `${keyPath}.${k}` : k;

        if (RAW_PII_KEYS.has(k)) {
          violations.push(`prohibited PII key: ${next}`);
        }
        if ((k === "data_boundary" || k === "classification") && v === "local-only") {
          violations.push(`boundary downgrade: local-only marker at ${next}`);
        }
        if (k === "finance" || k === "financeTransactions") {
          violations.push(`prohibited raw ledger container: ${next}`);
        }
        if (k === "merchant" && !policy.spend?.allow_raw_merchant) {
          violations.push(`unapproved raw merchant field: ${next}`);
        }
        if ((k === "issuer" || k === "account") && !policy.spend?.allow_account_issuer) {
          violations.push(`unapproved account/issuer field: ${next}`);
        }
        if (k === "routeTrack") {
          if (trackDenied) {
            violations.push(`unapproved field: ${next} present while track emission is denied`);
          } else if (Array.isArray(v)) {
            v.forEach((pt, idx) => {
              if (!Array.isArray(pt)) violations.push(`malformed ${next}[${idx}]`);
              else checkCoord(pt[0], pt[1], `${next}[${idx}]`);
            });
          }
        }
        if (k === "health" && keyPath !== "privacy" && healthDenied) {
          violations.push(`unapproved section health container: ${next}`);
        }
        if (k === "highHrAlerts" && (!policy.health?.allow_high_hr_alerts || healthDenied)) {
          violations.push(`unapproved field: ${next}`);
        }
        if (DEVICE_KEYS.has(k) && (!policy.health?.allow_device_names || healthDenied)) {
          violations.push(`unapproved device provenance field: ${next}`);
        }
        if (BIOMETRIC_KEYS.has(k)) {
          const isGateKey =
            k === "hrAtPoint" ||
            k === "hrWindowAvg" ||
            k === "hrWindowMax" ||
            k === "spo2AtPoint" ||
            k === "spo2WindowMin";
          if ((isGateKey && gateBioDenied) || (!isGateKey && healthDenied)) {
            violations.push(`unapproved biometric field: ${next}`);
          }
        }
        if (k === "vegaSpecs" && healthDenied && v && typeof v === "object") {
          const serializedSpecs = JSON.stringify(v);
          if (/\b(restingHr|hrAvg|hrMax|hrAtPoint|spo2Avg|spo2Min|spo2AtPoint)\b/.test(serializedSpecs)) {
            violations.push(`unapproved biometric chart data inside ${next}`);
          }
        }

        walk(v, next);
      }
      return;
    }
    if (typeof node === "string" && PAN_PATTERN.test(node)) {
      violations.push(`prohibited card/account digit pattern at ${keyPath}`);
    }
  }
  walk(payload, "");

  return violations;
}

function writeAtomicVerified(filePath, content, targetDir, simulateFailure = null) {
  assertNotSymlink(filePath, filePath);
  assertContainedPath(targetDir, filePath);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`;
  try {
    if (simulateFailure === "pre_blob_write") {
      throw new Error("Simulated target store write failure before blob write");
    }
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    if (simulateFailure === "mid_blob_write") {
      throw new Error("Simulated mid-write failure before rename");
    }
    if (sha256Text(fs.readFileSync(tmpPath, "utf8")) !== sha256Text(content)) {
      throw new Error("Checksum verification failed after temp write");
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * Job 2 Lake-Blind Atomic Promoter:
 * Verifies cross-job payload SHA-256, allowlist SHA-256, slug, and data_boundary on both
 * manifest and payload; checks symlink/containment; writes immutable blob first, verifies
 * optimistic CAS expectedPreviousSha256, swaps pointer atomically, and emits promotion receipt.
 */
export function promotePayloadAtomic({
  payloadText,
  manifest,
  expectedSha256,
  expectedAllowlistSha256,
  expectedSlug,
  expectedPreviousSha256,
  targetDir,
  simulateFailure = null,
}) {
  if (!HEX64_RE.test(expectedSha256 ?? "")) {
    throw new Error("Promotion refused: expectedSha256 must be a 64-hex SHA-256 digest");
  }
  if (expectedAllowlistSha256 !== undefined && !HEX64_RE.test(expectedAllowlistSha256)) {
    throw new Error("Promotion refused: expectedAllowlistSha256 must be a 64-hex SHA-256 digest");
  }

  const actualSha = sha256Text(payloadText);
  if (manifest.data_boundary !== "sanitized-external-ok") {
    throw new Error(`Promotion refused: invalid manifest data_boundary (${manifest.data_boundary})`);
  }
  if (actualSha !== manifest.payload_sha256 || actualSha !== expectedSha256) {
    throw new Error(
      `Promotion refused: payload SHA-256 mismatch (actual=${actualSha}, manifest=${manifest.payload_sha256})`,
    );
  }
  if (expectedAllowlistSha256 && manifest.allowlist_sha256 !== expectedAllowlistSha256) {
    throw new Error("Promotion refused: manifest allowlist_sha256 mismatch");
  }

  const parsed = JSON.parse(payloadText);
  if (parsed.data_boundary !== "sanitized-external-ok") {
    throw new Error(`Promotion refused: invalid payload data_boundary (${parsed.data_boundary})`);
  }
  const slug = parsed.slug;
  if (!SLUG_RE.test(slug ?? "")) {
    throw new Error(`Promotion refused: invalid slug (${slug})`);
  }
  if (manifest.slug && manifest.slug !== slug) {
    throw new Error(`Promotion refused: manifest slug (${manifest.slug}) != payload slug (${slug})`);
  }
  if (expectedSlug && expectedSlug !== slug) {
    throw new Error(`Promotion refused: expected slug (${expectedSlug}) != payload slug (${slug})`);
  }

  assertNotSymlink(targetDir, "targetDir");
  fs.mkdirSync(targetDir, { recursive: true });
  const blobsDir = path.join(targetDir, "blobs", slug);
  const pointersDir = path.join(targetDir, "pointers");
  const receiptsDir = path.join(targetDir, "receipts", slug);
  for (const dir of [blobsDir, pointersDir, receiptsDir]) {
    fs.mkdirSync(dir, { recursive: true });
    assertNotSymlink(dir, dir);
    assertContainedPath(targetDir, dir);
  }

  const blobRel = `blobs/${slug}/${actualSha}.json`;
  const blobPath = path.join(targetDir, blobRel);
  writeAtomicVerified(blobPath, payloadText, targetDir, simulateFailure);

  if (simulateFailure === "post_blob_pre_pointer") {
    throw new Error("Simulated failure after blob write, before pointer swap");
  }

  const pointerPath = path.join(pointersDir, `${slug}.json`);
  assertNotSymlink(pointerPath, pointerPath);
  const previous = fs.existsSync(pointerPath)
    ? JSON.parse(fs.readFileSync(pointerPath, "utf8"))
    : null;
  const currentActiveSha = previous?.active_sha256 ?? null;

  if (expectedPreviousSha256 !== undefined && currentActiveSha !== expectedPreviousSha256) {
    throw new Error(
      `CAS conflict: expected previous_sha256=${expectedPreviousSha256}, found ${currentActiveSha}`,
    );
  }

  const promotedAt = new Date().toISOString();
  const nextPointer = {
    slug,
    active_sha256: actualSha,
    previous_sha256: currentActiveSha,
    blob_key: blobRel,
    allowlist_sha256: manifest.allowlist_sha256,
    source_sha: manifest.source_sha ?? null,
    schema_version: parsed.schema_version,
    promoted_at: promotedAt,
  };

  writeAtomicVerified(pointerPath, JSON.stringify(nextPointer, null, 2) + "\n", targetDir);

  const receipt = {
    schema_version: "foundry-promotion-receipt-v1",
    slug,
    source_sha: manifest.source_sha ?? null,
    allowlist_sha256: manifest.allowlist_sha256,
    payload_sha256: actualSha,
    previous_sha256: currentActiveSha,
    promoted_at: promotedAt,
  };
  writeAtomicVerified(
    path.join(receiptsDir, `${actualSha}.receipt.json`),
    JSON.stringify(receipt, null, 2) + "\n",
    targetDir,
  );

  return nextPointer;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      out[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

function isSafeOutDir(dir) {
  if (!dir || typeof dir !== "string") return false;
  const resolved = path.resolve(dir);
  return resolved !== "/" && resolved !== path.resolve(".");
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const args = parseArgs(process.argv.slice(2));
  if (args.stage === "extract-and-gate") {
    if (!isSafeOutDir(args["out-dir"])) {
      console.error("FAIL --out-dir must be a safe non-root subdirectory");
      process.exit(2);
    }
    const raw = JSON.parse(fs.readFileSync(args.raw, "utf8"));
    const policyText = fs.readFileSync(args.policy, "utf8");
    const policy = JSON.parse(policyText);
    if (args["expected-slug"] && raw.slug !== args["expected-slug"]) {
      console.error(`FAIL raw slug (${raw.slug}) != --expected-slug (${args["expected-slug"]})`);
      process.exit(1);
    }
    const payload = projectTripPayload(raw, policy);
    const violations = auditPayloadAgainstPolicy(payload, policy, raw.homeBase);
    if (violations.length > 0) {
      fs.rmSync(args["out-dir"], { recursive: true, force: true });
      console.error("FAIL allowlist gate rejected payload:\n- " + violations.join("\n- "));
      process.exit(1);
    }
    const payloadText = JSON.stringify(payload, null, 2) + "\n";
    const manifest = {
      schema_version: "foundry-payload-manifest-v1",
      slug: payload.slug,
      data_boundary: payload.data_boundary,
      source_sha: args["source-sha"] || null,
      payload_sha256: sha256Text(payloadText),
      allowlist_sha256: sha256Text(policyText),
      generated_at: new Date().toISOString(),
    };
    fs.mkdirSync(args["out-dir"], { recursive: true });
    fs.writeFileSync(path.join(args["out-dir"], "payload.json"), payloadText, "utf8");
    fs.writeFileSync(
      path.join(args["out-dir"], "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8",
    );
    console.log(`OK extract-and-gate emitted ${manifest.slug} (${manifest.payload_sha256})`);
  } else if (args.stage === "promote") {
    const handoffDir = args["handoff-dir"];
    const payloadPath = path.join(handoffDir, "payload.json");
    const manifestPath = path.join(handoffDir, "manifest.json");
    assertNotSymlink(handoffDir, "handoffDir");
    assertNotSymlink(payloadPath, "handoff payload.json");
    assertNotSymlink(manifestPath, "handoff manifest.json");
    const payloadText = fs.readFileSync(payloadPath, "utf8");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const ptr = promotePayloadAtomic({
      payloadText,
      manifest,
      expectedSha256: args["expected-sha256"],
      expectedAllowlistSha256: args["expected-allowlist-sha256"],
      expectedSlug: args["expected-slug"],
      expectedPreviousSha256: args["expected-previous-sha256"],
      targetDir: args["target-dir"],
    });
    console.log(`OK promote swapped ${ptr.slug} -> ${ptr.active_sha256}`);
  } else {
    console.error("Usage: gate-and-promote.mjs --stage <extract-and-gate|promote> ...");
    process.exit(2);
  }
}
