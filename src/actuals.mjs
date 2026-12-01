/**
 * 从值守报告的事实推导实际通行状态。这里只认已上报的进入/驶出事实，
 * 不把计划时间当作通行事实；迟到的更正按终端设备序号覆盖旧回执。
 */

const MATCH_SLACK_MS = 30 * 60_000;

export function checkpointKey(report) {
  return `${report.terminal}|${report.device_seq}`;
}

/**
 * 同一终端同一设备序号只保留 received_at 最晚的一条回执。迟到的更正因此
 * 会替换先前认定的车号或事件，而不会叠加成两次通行。
 */
export function pickLatestFacts(reports) {
  const latest = new Map();
  for (const report of reports) {
    const key = checkpointKey(report);
    const current = latest.get(key);
    if (!current || report.received_ms >= current.received_ms) latest.set(key, { ...report, key });
  }
  return [...latest.values()].sort((a, b) => a.observed_ms - b.observed_ms
    || a.terminal.localeCompare(b.terminal)
    || a.device_seq - b.device_seq);
}

function matchLeg(permits, vehicleId, sectionId, observedMs) {
  let best = null;
  for (const permit of permits) {
    if (permit.status !== 'issued' && permit.status !== 'completed') continue;
    if (!permit.vehicleIds.includes(vehicleId)) continue;
    for (const leg of permit.legs) {
      if (leg.section !== sectionId) continue;
      const lower = leg.start_ms - MATCH_SLACK_MS;
      const upper = leg.window.to_ms + MATCH_SLACK_MS;
      if (observedMs < lower || observedMs > upper) continue;
      const planned = leg.members.find((member) => member.vehicleId === vehicleId);
      const distance = Math.abs(observedMs - (planned?.enter_ms ?? observedMs));
      if (!best || distance < best.distance) best = { permit, leg, distance };
    }
  }
  return best;
}

function progressEntry(legProgress, key) {
  let entry = legProgress.get(key);
  if (!entry) {
    entry = { entered: new Set(), exited: new Set(), detached: new Set() };
    legProgress.set(key, entry);
  }
  return entry;
}

/**
 * @returns {{
 *   vehicles: Map<string, object>,
 *   sectionOccupancy: Map<string, {vehicles: string[], since_ms: number|null}>,
 *   discrepancies: object[],
 *   legProgress: Map<string, {entered: Set<string>, exited: Set<string>}>
 * }}
 */
export function deriveActuals({ facts, data, permits }) {
  const vehicles = new Map();
  const sectionOccupancy = new Map();
  const discrepancies = [];
  const legProgress = new Map();
  const visits = new Map();

  const ensureVehicle = (vehicleId, convoy) => {
    if (!vehicles.has(vehicleId)) {
      vehicles.set(vehicleId, {
        vehicle: vehicleId,
        convoy: convoy ?? null,
        inSection: null,
        since_ms: null,
        atNode: null,
        detached: false,
        lastEvent: null,
        lastSection: null,
        stoppedInSection: false
      });
    }
    return vehicles.get(vehicleId);
  };

  for (const fact of facts) {
    const vehicle = data.vehicles.get(fact.vehicle);
    if (!vehicle) {
      discrepancies.push({ kind: 'unknown_vehicle', fact: fact.id, vehicle: fact.vehicle });
      continue;
    }
    const state = ensureVehicle(fact.vehicle, vehicle.convoy);
    const matched = matchLeg(permits, fact.vehicle, fact.section, fact.observed_ms);
    const progressKey = matched ? `${matched.permit.id}#${matched.leg.seq}` : null;

    if (fact.event === 'entered') {
      if (state.inSection && state.inSection !== fact.section) {
        discrepancies.push({
          kind: 'entered_while_in_other_section',
          fact: fact.id,
          vehicle: fact.vehicle,
          expected: state.inSection,
          actual: fact.section
        });
      }
      state.inSection = fact.section;
      state.since_ms = fact.observed_ms;
      state.atNode = null;
      state.stoppedInSection = false;
      state.lastEvent = 'entered';
      state.lastSection = fact.section;
      if (progressKey) progressEntry(legProgress, progressKey).entered.add(fact.vehicle);
      const visitKey = `${fact.vehicle}|${fact.section}`;
      const list = visits.get(visitKey) ?? [];
      list.push({ entered_ms: fact.observed_ms, exited_ms: null, fact: fact.id, progressKey });
      visits.set(visitKey, list);
    } else if (fact.event === 'exited') {
      if (state.inSection !== fact.section) {
        discrepancies.push({
          kind: 'exited_without_entered',
          fact: fact.id,
          vehicle: fact.vehicle,
          section: fact.section,
          reportedIn: state.inSection ?? null
        });
      }
      state.inSection = null;
      state.since_ms = null;
      state.lastEvent = 'exited';
      state.lastSection = fact.section;
      state.stoppedInSection = false;
      const visitKey = `${fact.vehicle}|${fact.section}`;
      const list = visits.get(visitKey) ?? [];
      const open = [...list].reverse().find((visit) => visit.exited_ms === null);
      if (open) open.exited_ms = fact.observed_ms;
      else list.push({ entered_ms: null, exited_ms: fact.observed_ms, fact: fact.id });
      visits.set(visitKey, list);
      if (progressKey) progressEntry(legProgress, progressKey).exited.add(fact.vehicle);
    } else if (fact.event === 'left_behind') {
      state.detached = true;
      state.lastEvent = 'left_behind';
      state.lastSection = fact.section;
      if (state.inSection !== fact.section) {
        discrepancies.push({
          kind: 'left_behind_outside_section',
          fact: fact.id,
          vehicle: fact.vehicle,
          section: fact.section
        });
      }
      if (progressKey) progressEntry(legProgress, progressKey).detached.add(fact.vehicle);
    } else if (fact.event === 'staging') {
      if (fact.node) {
        state.atNode = fact.node;
        state.lastEvent = 'staging';
      } else {
        state.stoppedInSection = true;
        state.lastEvent = 'staging';
        state.lastSection = fact.section;
        state.inSection = state.inSection ?? fact.section;
      }
    }
  }

  for (const [vehicleId, state] of vehicles) {
    if (state.inSection) {
      const entry = sectionOccupancy.get(state.inSection) ?? { vehicles: [], since_ms: null };
      entry.vehicles.push(vehicleId);
      entry.since_ms = entry.since_ms === null ? state.since_ms : Math.min(entry.since_ms, state.since_ms ?? entry.since_ms);
      sectionOccupancy.set(state.inSection, entry);
    }
  }

  return { vehicles, sectionOccupancy, discrepancies, legProgress, visits };
}


