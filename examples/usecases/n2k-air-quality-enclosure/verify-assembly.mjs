#!/usr/bin/env node
// @ts-check
/**
 * Deterministic Stage 3 Local Re-hydration & Mechanical Assembly Verifier (USC-0025).
 *
 * Loads and re-hydrates:
 *   - Private internal product spec (`private/product-spec.json`)
 *   - Blind enclosure mechanical interface (`n2k-bundles/blind-enclosure/mechanical-interface.json`)
 *   - Reusable COTS Noctua NF-A4x20 5V PWM library part (`n2k-bundles/cots-noctua-fan/noctua-nf-a4x20-5v-pwm.part.json`)
 *
 * Verifies core geometric invariants from workshop/tools/assembly_lint.py in zero-dep Node ESM:
 *   1. Inner-cavity containment & COTS nominal envelope fit (including Noctua 22 mm anti-vibration pads & XIAO 4 mm bottom header recess)
 *   2. 3D pairwise solid clash (0.0 mm^3; <=0.5 mm contact tolerance on declared mounted pairs)
 *   3. Mounting & retention (no floating COTS parts; >=2 distinct valid contacts with location bounds verification)
 *   4. Connector keep-out prisms, required route attachment & shell-opening alignment (PORT_A / PORT_B / PORT_C)
 *   5. Cable routing corridor (expanded-AABB slab test, inner-cavity containment, endpoint alignment, bend-radius kink check)
 *   6. Airflow sequence & thermal isolation (PORT_B intake -> SCD41 -> PORT_C Noctua exhaust; >=8.0 mm MCU-to-sensor gap)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOUNT_CONTACT_TOLERANCE_MM = 0.5;
const MOUNT_TOUCH_MAX_GAP_MM = 1.0;
const MOUNT_POINT_MAX_DIST_MM = 1.5;
const KEEPOUT_OVERLAP_EPS_MM = 0.1;

/** @param {number[]} a @param {number[]} b */
function aabbOverlap(a, b) {
  return [
    Math.min(a[3], b[3]) - Math.max(a[0], b[0]),
    Math.min(a[4], b[4]) - Math.max(a[1], b[1]),
    Math.min(a[5], b[5]) - Math.max(a[2], b[2]),
  ];
}

/** @param {number[]} a @param {number[]} b */
function aabbGap(a, b) {
  const dx = Math.max(0, a[0] - b[3], b[0] - a[3]);
  const dy = Math.max(0, a[1] - b[4], b[1] - a[4]);
  const dz = Math.max(0, a[2] - b[5], b[2] - a[5]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** @param {number[]} pt @param {number[]} box */
function pointToAabbDist(pt, box) {
  const dx = Math.max(0, box[0] - pt[0], pt[0] - box[3]);
  const dy = Math.max(0, box[1] - pt[1], pt[1] - box[4]);
  const dz = Math.max(0, box[2] - pt[2], pt[2] - box[5]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** @param {number[]} a @param {number[]} b */
function vecDist(a, b) {
  return Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2);
}

/** @param {number[]} p0 @param {number[]} p1 @param {number[]} p2 */
function bendAngleDeg(p0, p1, p2) {
  const v1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const v2 = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
  const l1 = Math.sqrt(v1[0] ** 2 + v1[1] ** 2 + v1[2] ** 2);
  const l2 = Math.sqrt(v2[0] ** 2 + v2[1] ** 2 + v2[2] ** 2);
  if (l1 < 1e-9 || l2 < 1e-9) return 0;
  const cosA = Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]) / (l1 * l2)));
  return (Math.acos(cosA) * 180) / Math.PI;
}

/** @param {number[]} box @param {number[]} inner @param {number} [eps] */
function aabbBreach(box, inner, eps = 0.05) {
  /** @type {Record<string, number>} */
  const breaches = {};
  const checks = [
    ["-x", inner[0] - box[0]],
    ["-y", inner[1] - box[1]],
    ["-z", inner[2] - box[2]],
    ["+x", box[3] - inner[3]],
    ["+y", box[4] - inner[4]],
    ["+z", box[5] - inner[5]],
  ];
  for (const [axis, over] of checks) {
    if (Number(over) > eps) breaches[String(axis)] = Number(Number(over).toFixed(3));
  }
  return breaches;
}

/** @param {any} port */
function portKeepoutAabb(port) {
  const [ox, oy, oz] = port.origin;
  const hw = Number(port.width_mm ?? 8) / 2;
  const hh = Number(port.height_mm ?? 6) / 2;
  const d = Number(port.keepout_depth_mm ?? 6);
  switch (port.face) {
    case "+x": return [ox, oy - hw, oz - hh, ox + d, oy + hw, oz + hh];
    case "-x": return [ox - d, oy - hw, oz - hh, ox, oy + hw, oz + hh];
    case "+y": return [ox - hw, oy, oz - hh, ox + hw, oy + d, oz + hh];
    case "-y": return [ox - hw, oy - d, oz - hh, ox + hw, oy, oz + hh];
    case "+z": return [ox - hw, oy - hh, oz, ox + hw, oy + hh, oz + d];
    case "-z": return [ox - hw, oy - hh, oz - d, ox + hw, oy + hh, oz];
    default: throw new Error(`Invalid port face: ${port.face}`);
  }
}

/** @param {number[]} p0 @param {number[]} p1 @param {number[]} box @param {number} radius */
function segmentIntersectsExpandedAabb(p0, p1, box, radius) {
  const bmin = [box[0] - radius, box[1] - radius, box[2] - radius];
  const bmax = [box[3] + radius, box[4] + radius, box[5] + radius];
  const d = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  let tmin = 0;
  let tmax = 1;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (p0[i] < bmin[i] || p0[i] > bmax[i]) return false;
    } else {
      const inv = 1 / d[i];
      let t1 = (bmin[i] - p0[i]) * inv;
      let t2 = (bmax[i] - p0[i]) * inv;
      if (t1 > t2) [t1, t2] = [t2, t1];
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return true;
}

/**
 * Re-hydrate the actual private product spec, blind enclosure mechanical-interface.json,
 * and reusable COTS Noctua NF-A4x20 5V PWM library part JSON into one unified Stage 3 assembly.
 *
 * @param {{
 *   privateSpecPath?: string,
 *   enclosurePath?: string,
 *   cotsPartPath?: string,
 *   overrides?: Record<string, any>,
 * }} [opts]
 */
export function buildRehydratedAssembly(opts = {}) {
  const privateSpecPath = path.resolve(opts.privateSpecPath || path.join(__dirname, "private/product-spec.json"));
  const enclosurePath = path.resolve(opts.enclosurePath || path.join(__dirname, "n2k-bundles/blind-enclosure/mechanical-interface.json"));
  const cotsPartPath = path.resolve(opts.cotsPartPath || path.join(__dirname, "n2k-bundles/cots-noctua-fan/noctua-nf-a4x20-5v-pwm.part.json"));

  const privateSpec = JSON.parse(fs.readFileSync(privateSpecPath, "utf-8"));
  const mech = JSON.parse(fs.readFileSync(enclosurePath, "utf-8"));
  const cotsFan = JSON.parse(fs.readFileSync(cotsPartPath, "utf-8"));

  const keepById = new Map((mech.keepout_volumes ?? []).map((/** @type {any} */ k) => [k.id, k]));
  const openById = new Map((mech.shell_openings ?? []).map((/** @type {any} */ o) => [o.id, o]));
  const k1 = keepById.get("KEEP_001");
  const k2 = keepById.get("KEEP_002");
  const k3 = keepById.get("KEEP_003");
  if (!k1 || !k2 || !k3) {
    throw new Error("Blind enclosure mechanical-interface.json must declare KEEP_001, KEEP_002, and KEEP_003.");
  }

  const wall = Number(mech.manufacturing?.wall_thickness_mm ?? 2.4);
  const inner = mech.inner_cavity_aabb;
  const fanPadded = cotsFan.nominal.frame_with_pads_mm; // [22.0, 40.0, 40.0]
  // Derive Noctua AABB directly from COTS library dimensions placed at KEEP_003 origin
  const fanAabb = [
    k3.aabb[0],
    k3.aabb[1],
    k3.aabb[2],
    k3.aabb[0] + Number(fanPadded[0]),
    k3.aabb[1] + Number(fanPadded[1]),
    k3.aabb[2] + Number(fanPadded[2]),
  ];

  // Derive XIAO bottom header pin drop zone directly from private/product-spec.json (4.0 mm below PCB between side rails)
  const mcuSpec = (privateSpec.internal_components ?? []).find((/** @type {any} */ c) => c.token === "KEEP_001");
  const headerDrop = Number(mcuSpec?.header_drop_below_pcb_mm ?? 4.0);
  const mcuHeaderPinAabb = [
    k1.aabb[0] + 1.5,
    k1.aabb[1] + 1.3,
    k1.aabb[2] - headerDrop,
    k1.aabb[3] - 1.5,
    k1.aabb[4] - 1.3,
    k1.aabb[2],
  ];

  const base = {
    schema_version: "workshop-assembly-v1",
    project_id: privateSpec.project_id,
    enclosure_inner_box: inner,
    shell_openings: {
      PORT_A: openById.get("PORT_A"),
      PORT_B: openById.get("PORT_B"),
      PORT_C: openById.get("PORT_C"),
    },
    parts: [
      {
        id: "enclosure_shell",
        category: "chassis",
        hollow: true,
        aabb: [inner[0] - wall, inner[1] - wall, inner[2] - wall, inner[3] + wall, inner[4] + wall, inner[5] + wall],
      },
      // Two side support rails under KEEP_001 leaving an open central channel for the 4.0 mm bottom header drop
      {
        id: "mcu_rail_left",
        category: "bracket",
        aabb: k1.support_rails[0],
      },
      {
        id: "mcu_rail_right",
        category: "bracket",
        aabb: k1.support_rails[1],
      },
      {
        id: "sensor_baffle_mount",
        category: "bracket",
        aabb: k2.support_pad_aabb,
      },
      {
        id: "fan_mount_bottom",
        category: "bracket",
        aabb: k3.support_rails[0],
      },
      {
        id: "fan_mount_top",
        category: "bracket",
        aabb: k3.support_rails[1],
      },
      {
        id: "seeed_xiao_esp32_s3",
        source_token: "KEEP_001",
        category: "cots",
        aabb: k1.aabb,
        mounts: [
          { target_part_id: "mcu_rail_left", contact_mm: 0.2, location: [k1.mount_points_xy[0][0], k1.mount_points_xy[0][1], k1.aabb[2]] },
          { target_part_id: "mcu_rail_right", contact_mm: 0.2, location: [k1.mount_points_xy[1][0], k1.mount_points_xy[1][1], k1.aabb[2]] },
        ],
        ports: [
          { id: "usb_c", type: "usb_c", external: true, required: false, face: "-x", origin: [k1.aabb[0], 28.0, 7.5], width_mm: 9.0, height_mm: 4.0, keepout_depth_mm: 6.0 },
          { id: "i2c_header", type: "i2c", external: false, required: true, face: "+x", origin: [k1.aabb[3], 28.0, 7.5], width_mm: 6.0, height_mm: 4.0, keepout_depth_mm: 6.0 },
          { id: "fan_5v_pwm", type: "pwm_4pin", external: false, required: true, face: "+x", origin: [k1.aabb[3], 20.5, 7.5], width_mm: 5.0, height_mm: 4.0, keepout_depth_mm: 5.0 },
        ],
      },
      {
        id: "seeed_xiao_header_pins",
        source_token: "KEEP_001",
        category: "shroud",
        aabb: mcuHeaderPinAabb,
      },
      {
        id: "sensirion_scd41_breakout",
        source_token: "KEEP_002",
        category: "cots",
        aabb: k2.aabb,
        mounts: [
          { target_part_id: "sensor_baffle_mount", contact_mm: 0.2, location: [k2.mount_points_xy[0][0], k2.mount_points_xy[0][1], k2.aabb[2]] },
          { target_part_id: "sensor_baffle_mount", contact_mm: 0.2, location: [k2.mount_points_xy[1][0], k2.mount_points_xy[1][1], k2.aabb[2]] },
        ],
        ports: [
          { id: "i2c_in", type: "i2c", external: false, required: true, face: "-x", origin: [k2.aabb[0], 28.0, 10.5], width_mm: 6.0, height_mm: 4.0, keepout_depth_mm: 4.0 },
        ],
      },
      {
        id: "noctua_nf_a4x20_5v_pwm",
        source_token: "KEEP_003",
        category: "cots",
        aabb: fanAabb,
        mounts: [
          { target_part_id: "fan_mount_bottom", contact_mm: 0.4, location: [77.0, 12.0, fanAabb[2]] },
          { target_part_id: "fan_mount_bottom", contact_mm: 0.4, location: [77.0, 44.0, fanAabb[2]] },
          { target_part_id: "fan_mount_top", contact_mm: 0.4, location: [77.0, 12.0, fanAabb[5]] },
          { target_part_id: "fan_mount_top", contact_mm: 0.4, location: [77.0, 44.0, fanAabb[5]] },
        ],
        ports: [
          { id: "pwm_lead", type: "pwm_4pin", external: false, required: true, face: "-x", origin: [fanAabb[0], 14.0, 8.0], width_mm: 6.0, height_mm: 5.0, keepout_depth_mm: 6.0 },
        ],
      },
    ],
    cable_routes: [
      {
        id: "i2c_mcu_to_scd41",
        from_port: "seeed_xiao_esp32_s3:i2c_header",
        to_port: "sensirion_scd41_breakout:i2c_in",
        radius_mm: 1.5,
        min_bend_radius_mm: 3.0,
        waypoints: [
          [k1.aabb[3], 28.0, 7.5],
          [30.0, 28.0, 10.5],
          [k2.aabb[0], 28.0, 10.5],
        ],
      },
      {
        id: "fan_pwm_to_mcu",
        from_port: "noctua_nf_a4x20_5v_pwm:pwm_lead",
        to_port: "seeed_xiao_esp32_s3:fan_5v_pwm",
        radius_mm: 1.5,
        min_bend_radius_mm: 3.0,
        waypoints: [
          [fanAabb[0], 14.0, 8.0],
          [58.0, 11.0, 8.0],
          [31.0, 11.0, 8.0],
          [k1.aabb[3], 20.5, 7.5],
        ],
      },
    ],
    airflow: {
      sensor_part_id: "sensirion_scd41_breakout",
      mcu_part_id: "seeed_xiao_esp32_s3",
      fan_part_id: "noctua_nf_a4x20_5v_pwm",
      require_sensor_upstream_of_fan: true,
      require_sensor_isolated_from_mcu_plume: true,
    },
  };
  return { ...base, ...(opts.overrides ?? {}) };
}

/**
 * Deterministically verify a Stage 3 re-hydrated assembly.
 * @param {any} spec
 */
export function verifyAssembly(spec) {
  /** @type {Array<{ check: string, detail: string }>} */
  const violations = [];
  const inner = spec.enclosure_inner_box;
  const parts = spec.parts ?? [];
  const partMap = new Map(parts.map((/** @type {any} */ p) => [p.id, p]));
  const mountPairs = new Set();
  for (const p of parts) {
    for (const m of p.mounts ?? []) {
      mountPairs.add(`${p.id}::${m.target_part_id}`);
      mountPairs.add(`${m.target_part_id}::${p.id}`);
    }
  }
  // Allow header-pin sub-envelope to touch its parent PCB cleanly
  mountPairs.add("seeed_xiao_esp32_s3::seeed_xiao_header_pins");
  mountPairs.add("seeed_xiao_header_pins::seeed_xiao_esp32_s3");

  // 1 & 2. Containment + 3D Solid Clash
  let totalClashMm3 = 0;
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    if (a.category !== "chassis") {
      const breach = aabbBreach(a.aabb, inner);
      if (Object.keys(breach).length > 0) {
        violations.push({
          check: "enclosure_containment",
          detail: `Part "${a.id}" breaches enclosure_inner_box: ${JSON.stringify(breach)}`,
        });
      }
    }
    if (a.hollow) continue;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j];
      if (b.hollow) continue;
      const [ox, oy, oz] = aabbOverlap(a.aabb, b.aabb);
      if (ox > 1e-6 && oy > 1e-6 && oz > 1e-6) {
        const isMounted = mountPairs.has(`${a.id}::${b.id}`);
        if (isMounted && Math.min(ox, oy, oz) <= MOUNT_CONTACT_TOLERANCE_MM + 1e-6) continue;
        const vol = Number((ox * oy * oz).toFixed(3));
        totalClashMm3 += vol;
        violations.push({
          check: "solid_clash",
          detail: `3D clash between "${a.id}" and "${b.id}" (${vol} mm^3).`,
        });
      }
    }
  }

  // 3. Mounting & retention (>=2 distinct valid contacts with location bounds verification)
  for (const p of parts) {
    if (p.category !== "cots") continue;
    let validContacts = 0;
    const seenLocs = new Set();
    for (const m of p.mounts ?? []) {
      const target = partMap.get(m.target_part_id);
      if (!target || !["chassis", "bracket"].includes(target.category)) continue;
      if (Number(m.contact_mm ?? 0) <= 0) continue;
      if (aabbGap(p.aabb, target.aabb) > MOUNT_TOUCH_MAX_GAP_MM) continue;
      if (!Array.isArray(m.location) || m.location.length !== 3) continue;
      if (
        pointToAabbDist(m.location, p.aabb) > MOUNT_POINT_MAX_DIST_MM ||
        pointToAabbDist(m.location, target.aabb) > MOUNT_POINT_MAX_DIST_MM
      ) {
        violations.push({
          check: "mounting_retention",
          detail: `Mount location ${JSON.stringify(m.location)} on "${p.id}" does not lie on "${m.target_part_id}".`,
        });
        continue;
      }
      const locKey = `${m.target_part_id}:${JSON.stringify(m.location)}`;
      if (seenLocs.has(locKey)) continue;
      seenLocs.add(locKey);
      validContacts += 1;
    }
    if (validContacts < 2) {
      violations.push({
        check: "mounting_retention",
        detail: `Floating COTS part "${p.id}": only ${validContacts}/2 valid physical mounts.`,
      });
    }
  }

  // 4. Connector keep-out prisms & required routes
  /** @type {Map<string, any>} */
  const portByFq = new Map();
  for (const p of parts) {
    for (const port of p.ports ?? []) {
      portByFq.set(`${p.id}:${port.id}`, port);
    }
  }
  const routedRefs = new Set();
  for (const r of spec.cable_routes ?? []) {
    routedRefs.add(r.from_port);
    routedRefs.add(r.to_port);
  }
  for (const p of parts) {
    for (const port of p.ports ?? []) {
      const fq = `${p.id}:${port.id}`;
      const prism = portKeepoutAabb(port);
      if (port.required && !routedRefs.has(fq)) {
        violations.push({ check: "connector_keepout", detail: `Required port "${fq}" has no cable route.` });
      }
      if (!port.external) {
        const breach = aabbBreach(prism, inner, KEEPOUT_OVERLAP_EPS_MM);
        if (Object.keys(breach).length > 0) {
          violations.push({
            check: "connector_keepout",
            detail: `Internal port "${fq}" keepout breaches enclosure wall: ${JSON.stringify(breach)}`,
          });
        }
      }
      for (const other of parts) {
        if (other.id === p.id || other.hollow) continue;
        if (port.external && other.category === "chassis") continue;
        const [ox, oy, oz] = aabbOverlap(prism, other.aabb);
        if (ox > KEEPOUT_OVERLAP_EPS_MM && oy > KEEPOUT_OVERLAP_EPS_MM && oz > KEEPOUT_OVERLAP_EPS_MM) {
          violations.push({
            check: "connector_keepout",
            detail: `Port "${fq}" keepout collides with "${other.id}".`,
          });
        }
      }
    }
  }

  // 5. Cable routing corridor (slab clash, inner-cavity containment, endpoint alignment, kink check)
  for (const route of spec.cable_routes ?? []) {
    const owners = new Set([route.from_port.split(":")[0], route.to_port.split(":")[0]]);
    const radius = Number(route.radius_mm ?? 1.5);
    const minBendLeg = Number(route.min_bend_radius_mm ?? 2 * radius);
    const wps = route.waypoints ?? [];
    const fromPort = portByFq.get(route.from_port);
    const toPort = portByFq.get(route.to_port);
    if (!fromPort || !toPort || wps.length < 2) {
      violations.push({ check: "cable_routing", detail: `Cable route "${route.id}" has missing port or <2 waypoints.` });
      continue;
    }
    if (vecDist(wps[0], fromPort.origin) > 1.0) {
      violations.push({ check: "cable_routing", detail: `Cable route "${route.id}" start does not align with ${route.from_port}.` });
    }
    if (vecDist(wps[wps.length - 1], toPort.origin) > 1.0) {
      violations.push({ check: "cable_routing", detail: `Cable route "${route.id}" end does not align with ${route.to_port}.` });
    }
    for (let i = 0; i < wps.length - 1; i++) {
      const p0 = wps[i];
      const p1 = wps[i + 1];
      const segBox = [
        Math.min(p0[0], p1[0]) - radius,
        Math.min(p0[1], p1[1]) - radius,
        Math.min(p0[2], p1[2]) - radius,
        Math.max(p0[0], p1[0]) + radius,
        Math.max(p0[1], p1[1]) + radius,
        Math.max(p0[2], p1[2]) + radius,
      ];
      const breach = aabbBreach(segBox, inner, 0.2);
      if (Object.keys(breach).length > 0) {
        violations.push({
          check: "cable_routing",
          detail: `Cable route "${route.id}" segment ${i} breaches enclosure walls: ${JSON.stringify(breach)}`,
        });
      }
      for (const solid of parts) {
        if (solid.hollow || solid.category === "chassis" || owners.has(solid.id)) continue;
        if (segmentIntersectsExpandedAabb(p0, p1, solid.aabb, radius)) {
          violations.push({
            check: "cable_routing",
            detail: `Cable route "${route.id}" segment ${i} collides with "${solid.id}".`,
          });
        }
      }
    }
    for (let k = 1; k < wps.length - 1; k++) {
      const ang = bendAngleDeg(wps[k - 1], wps[k], wps[k + 1]);
      const minLeg = Math.min(vecDist(wps[k - 1], wps[k]), vecDist(wps[k], wps[k + 1]));
      if (ang > 95.0 && minLeg < minBendLeg) {
        violations.push({
          check: "cable_routing",
          detail: `Cable route "${route.id}" sharp bend (${ang.toFixed(1)} deg) at waypoint ${k}.`,
        });
      }
    }
  }

  // 6. Airflow & Shell Opening Alignment (PORT_A USB-C, PORT_B intake -> SCD41, PORT_C Noctua exhaust)
  if (spec.airflow) {
    const sensor = partMap.get(spec.airflow.sensor_part_id);
    const mcu = partMap.get(spec.airflow.mcu_part_id);
    const fan = partMap.get(spec.airflow.fan_part_id);
    if (sensor && fan && spec.airflow.require_sensor_upstream_of_fan && sensor.aabb[3] > fan.aabb[0]) {
      violations.push({
        check: "airflow_alignment",
        detail: `Sensor "${sensor.id}" overlaps or sits downstream of fan "${fan.id}".`,
      });
    }
    if (sensor && mcu && spec.airflow.require_sensor_isolated_from_mcu_plume) {
      const mcuSensorGapX = sensor.aabb[0] - mcu.aabb[3];
      if (mcuSensorGapX < 8.0) {
        violations.push({
          check: "airflow_alignment",
          detail: `Thermal isolation gap between MCU and CO2 sensor (${mcuSensorGapX.toFixed(1)} mm) is < 8.0 mm.`,
        });
      }
    }
    const openings = spec.shell_openings ?? {};
    if (openings.PORT_A && mcu) {
      const usb = (mcu.ports ?? []).find((/** @type {any} */ pt) => pt.id === "usb_c");
      if (usb) {
        const [cy, cz] = openings.PORT_A.center_yz_mm;
        if (Math.abs(usb.origin[1] - cy) > 1.5 || Math.abs(usb.origin[2] - cz) > 1.5) {
          violations.push({ check: "opening_alignment", detail: "PORT_A opening is misaligned with USB-C port." });
        }
      }
    }
    if (openings.PORT_B && sensor) {
      const [ix, iy] = openings.PORT_B.center_xy_mm;
      const sCx = (sensor.aabb[0] + sensor.aabb[3]) / 2;
      const sCy = (sensor.aabb[1] + sensor.aabb[4]) / 2;
      if (Math.abs(ix - sCx) > 4.0 || Math.abs(iy - sCy) > 4.0) {
        violations.push({ check: "opening_alignment", detail: "PORT_B intake grille is not centered over SCD41 sensor." });
      }
    }
    if (openings.PORT_C && fan) {
      const [ey, ez] = openings.PORT_C.center_yz_mm;
      const fCy = (fan.aabb[1] + fan.aabb[4]) / 2;
      const fCz = (fan.aabb[2] + fan.aabb[5]) / 2;
      if (Math.abs(ey - fCy) > 1.5 || Math.abs(ez - fCz) > 1.5) {
        violations.push({ check: "opening_alignment", detail: "PORT_C exhaust aperture is misaligned with Noctua fan." });
      }
    }
  }

  const passed = violations.length === 0;
  const score = passed ? 1.0 : Number(Math.max(0, 1 - violations.length * 0.25).toFixed(3));
  return {
    schema_version: "usc0025-assembly-verification-v1",
    passed,
    score,
    total_clash_mm3: Number(totalClashMm3.toFixed(3)),
    checked_parts: parts.length,
    checked_routes: (spec.cable_routes ?? []).length,
    violations,
    summary: passed
      ? `PASS: ${parts.length} parts, 0.0 mm^3 clash, all mounts/ports/cables/openings/airflow verified.`
      : `FAIL: ${violations.length} assembly violation(s) (${violations.map((v) => v.check).join(", ")}).`,
  };
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const flag = (/** @type {string} */ name) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] ? args[i + 1] : undefined;
  };
  const report = verifyAssembly(
    buildRehydratedAssembly({
      privateSpecPath: flag("--private-spec"),
      enclosurePath: flag("--enclosure"),
      cotsPartPath: flag("--cots-part"),
    })
  );
  const reportOut = flag("--report-out");
  if (reportOut) {
    const outPath = path.resolve(reportOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}
