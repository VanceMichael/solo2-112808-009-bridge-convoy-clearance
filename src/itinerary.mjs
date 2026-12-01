import { toIso } from './data.mjs';
import { enumeratePaths, legsForRoute, orderVehicles } from './route.mjs';

export const DEFAULT_GAP_MINUTES = 2;
const MAX_CHANGE_SHIFTS = 4;
const WAIT_HORIZON_MINUTES = 120;

export function runMs(section) {
  return section.run_minutes * 60_000;
}

export function windowsForSection(windowPool, sectionId, direction) {
  return windowPool
    .filter((window) => window.section === sectionId && window.direction === direction)
    .sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms);
}

/**
 * 路段本身的限宽/限重按整体车重核对；窗口的 axle_limit 按单轴申报核对，
 * 窗口的 wide_threshold_mm 只用于区分超宽车，不代替路段限宽。
 */
export function vehicleFits(section, window, vehicle) {
  const reasons = [];
  if (vehicle.width_mm > section.width_mm) {
    reasons.push(`车宽 ${vehicle.width_mm}mm 超过路段限宽 ${section.width_mm}mm`);
  }
  if (vehicle.weight_kg > section.weight_limit) {
    reasons.push(`车重 ${vehicle.weight_kg}kg 超过路段限重 ${section.weight_limit}kg`);
  }
  if (window.axle_limit !== null && window.axle_limit !== undefined) {
    if (vehicle.largest_axle_kg === null || vehicle.largest_axle_kg === undefined) {
      reasons.push('缺少单轴申报，无法按窗口轴荷核对');
    } else if (vehicle.largest_axle_kg > window.axle_limit) {
      reasons.push(`单轴 ${vehicle.largest_axle_kg}kg 超过窗口轴限 ${window.axle_limit}kg`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function isWide(vehicle, window) {
  return window.wide_threshold_mm !== null
    && window.wide_threshold_mm !== undefined
    && vehicle.width_mm >= window.wide_threshold_mm;
}

export function convoyIsWide(vehicles, window) {
  return vehicles.some((vehicle) => isWide(vehicle, window));
}

/** 公告中“禁止新入场”且包含时点 startMs 的一段；没有则返回 null。 */
export function changeBlockingStart(changes, sectionId, startMs) {
  return changes.find((change) => change.section === sectionId
    && change.kind === 'stop_new_starts'
    && startMs >= change.begin_ms
    && startMs < change.end_ms) ?? null;
}

function peakConcurrent(intervals) {
  const events = [];
  for (const [from, to] of intervals) {
    if (to <= from) continue;
    events.push([from, 1], [to, -1]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of events) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/**
 * 同一车队逐车进入同一段：前导车先入，成员之间至少相隔 gapMs，每辆车各自
 * 驶完整段。某车到达入口早于可入场时点（窗口未开或公告未解除）就要在入口
 * 等待，等待占用入口节点的待行区；段内不停车。
 *
 * 公告“禁止新入场”只影响尚未进入的车辆；如果本队已有车辆在公告开始前
 * 进入该段，后面车辆按预留的空档继续，不再把空档让给上游。
 *
 * @param {number|null} enteredBeforeMs 本车队在该段的实际首次进入时点。
 */
export function tryScheduleLeg({
  section,
  window,
  ordered,
  readyTimes,
  gapMs,
  changes,
  isFirstLeg,
  entryNode,
  stagingLimit,
  enteredBeforeMs = null
}) {
  const problems = [];
  const shifts = [];
  const members = [];
  const committed = enteredBeforeMs !== null
    && enteredBeforeMs < (changeBlockingStart(changes, section.id, enteredBeforeMs)?.begin_ms ?? Infinity);

  let convoyClock = null;
  for (let index = 0; index < ordered.length; index += 1) {
    // 不排在队内的最早可入场时点：自身就绪、窗口开放、与前车保持车距。
    const convoyEarliest = convoyClock === null
      ? Math.max(window.from_ms, readyTimes[index])
      : Math.max(window.from_ms, readyTimes[index], convoyClock);
    let enter = convoyEarliest;

    for (let guard = 0; guard < MAX_CHANGE_SHIFTS; guard += 1) {
      const change = changeBlockingStart(changes, section.id, enter);
      if (!change) break;
      if (committed || (enteredBeforeMs !== null && enteredBeforeMs < change.begin_ms)) break;
      enter = Math.max(enter, change.end_ms);
      if (!shifts.some((item) => item.id === change.id)) shifts.push(change);
    }

    members.push({
      vehicleId: ordered[index].id,
      enter_ms: enter,
      exit_ms: enter + runMs(section),
      // 只有窗口或公告造成的停留才占用待行区；队内车距不算停车。
      wait_ms: enter - convoyEarliest
    });
    convoyClock = enter + gapMs;
  }

  const last = members[members.length - 1];
  if (members[0].enter_ms < window.from_ms) {
    problems.push(`第一辆车 ${members[0].vehicleId} 在窗口 ${window.id} 开始前就要进入`);
  }
  if (last.exit_ms > window.to_ms) {
    problems.push(`${last.vehicleId} 在 ${toIso(last.exit_ms)} 才能驶完，晚于窗口 ${window.id} 截止 ${toIso(window.to_ms)}`);
  }

  const waiting = members.filter((member) => member.wait_ms > 0);
  if (waiting.length > 0 && !isFirstLeg) {
    if (stagingLimit <= 0) {
      problems.push(`入口 ${entryNode} 没有待行区，${waiting.map((member) => member.vehicleId).join('、')} 不能等窗口 ${window.id}${shifts.length ? ` 或公告 ${shifts.map((change) => change.id).join('、')}` : ''}`);
    } else {
      const peak = peakConcurrent(waiting.map((member) => {
        const earliest = member.enter_ms - member.wait_ms;
        return [earliest, member.enter_ms];
      }));
      if (peak > stagingLimit) {
        problems.push(`入口 ${entryNode} 待行区只能停 ${stagingLimit} 辆，同时等待 ${peak} 辆`);
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems, shifts };

  return {
    ok: true,
    members,
    shifts,
    start_ms: members[0].enter_ms,
    end_ms: last.exit_ms
  };
}

/** 已排好的路段里，最后一个入口有待行区的段；没有则退回起点。 */
export function lastStoppableLeg(data, legs, originNode = null) {
  for (let index = legs.length - 1; index >= 0; index -= 1) {
    const node = data.nodes.get(legs[index].entryNode);
    if (node && node.staging_limit > 0) {
      return {
        seq: legs[index].seq,
        section: legs[index].section,
        node: legs[index].entryNode,
        staging_limit: node.staging_limit
      };
    }
  }
  if (originNode) {
    const node = data.nodes.get(originNode);
    if (node && node.staging_limit > 0) {
      return { seq: 0, section: null, node: originNode, staging_limit: node.staging_limit };
    }
  }
  return null;
}

function isInterference(reason) {
  return /与已签发许可|与待签发申请|未确认驶出|闭桥广播/.test(reason);
}

/**
 * 起点出发时点候选：申请时点本身、各段窗口开始时刻、以及各段窗口开始
 * 后推一整车队的时长。只在出发地待行区容得下整队时才允许推迟。
 */
function candidateStartTimes({ data, path, startMs, ordered }) {
  const starts = new Set([startMs]);
  const origin = data.nodes.get(path.legs[0]?.entryNode);
  if (!origin || origin.staging_limit < ordered.length) return [...starts];

  for (const leg of path.legs) {
    for (const window of data.windows.values()) {
      if (window.section !== leg.section.id) continue;
      if (window.from_ms > startMs) starts.add(window.from_ms);
      const afterArrival = window.from_ms + leg.section.run_minutes * 60_000;
      if (afterArrival > startMs) starts.add(afterArrival);
    }
  }
  return [...starts].sort((a, b) => a - b).slice(0, 24);
}

function pathsFor({ data, originNode, destinationNode, routeSections, pathLimit }) {
  if (routeSections) {
    const result = legsForRoute(data, routeSections, originNode);
    return result.error ? { error: result.error } : [result];
  }
  return enumeratePaths(data, originNode, destinationNode, pathLimit)
    .filter((path) => path.legs.length > 0
      && path.legs[path.legs.length - 1].exitNode === destinationNode);
}

/**
 * 一段段向前推。每辆车从上段出口直接续入下段（不整队停在中间），只有确实
 * 需要等窗口/公告时才在入口节点排队。任一路段排不下就整条路径作废。
 */
function evaluatePath({
  data,
  path,
  ordered,
  startMs,
  gapMs,
  arriveBy,
  memberEarliest,
  memberLatest,
  blocker,
  enteredBefore
}) {
  const windows = [...data.windows.values()];
  const legs = [];
  let readyTimes = ordered.map((vehicle) => {
    const earliest = memberEarliest.get(vehicle.id) ?? -Infinity;
    return earliest > startMs ? earliest : startMs;
  });
  const interferenceProblems = [];
  let failure = null;

  for (const [index, leg] of path.legs.entries()) {
    const seq = index + 1;
    const section = leg.section;
    const entryNode = data.nodes.get(leg.entryNode);
    const candidates = windowsForSection(windows, section.id, leg.direction);
    const isFirst = index === 0;
    const isLast = index === path.legs.length - 1;

    const schedulingProblems = scheduleLeg({ leg, seq, isFirst, isLast });
    if (!schedulingProblems.ok) {
      failure = schedulingProblems.failure;
      break;
    }

    legs.push(schedulingProblems.leg);
    readyTimes = schedulingProblems.leg.members.map((member) => member.exit_ms);
  }

  /** 在第一段窗口内为逐车进入找一个不占用无待行区节点的时点。 */
  function scheduleLeg({ leg, seq, isFirst, isLast }) {
    const section = leg.section;
    const entryNode = data.nodes.get(leg.entryNode);
    const candidates = windowsForSection(windows, section.id, leg.direction);
    const problems = [];
    if (candidates.length === 0) {
      return {
        ok: false,
        failure: baseFailure(`路段 ${section.id} 没有可用的 ${leg.direction} 窗口`)
      };
    }

    // 车队只能在起点（首段）或上一段里等；不能在无待行区的节点上等。
    const canWaitBeforeEntry = isFirst || previousStoppable();
    const naturalStart = Math.max(...readyTimes);
    const offsets = new Set([0]);
    if (canWaitBeforeEntry) {
      // 逐分钟试“在上游等待”：窄窗口、已签发预留和变更公告都会让某个
      // 入场时点不可行，往后一刻钟往往就可行。等待占用上游待行区，故有时限。
      const horizon = Math.min(
        WAIT_HORIZON_MINUTES,
        Math.max(0, Math.max(...candidates.map((window) => window.to_ms)) - naturalStart) / 60_000
      );
      for (let minute = 1; minute <= horizon; minute += 1) {
        offsets.add(minute * 60_000);
      }
    }
    const sortedOffsets = [...offsets].sort((a, b) => a - b);

    for (const window of [...candidates].sort((a, b) => a.from_ms - b.from_ms)) {
      for (const offset of sortedOffsets) {
        const attempt = tryScheduleLeg({
          section,
          window,
          ordered,
          readyTimes: readyTimes.map((ready) => ready + offset),
          gapMs,
          changes: data.changes,
          isFirstLeg: isFirst,
          entryNode: leg.entryNode,
          stagingLimit: entryNode?.staging_limit ?? 0,
          enteredBeforeMs: enteredBefore(section.id)
        });
        if (!attempt.ok) {
          problems.push(...attempt.problems);
          continue;
        }
        if (offset > 0) {
          // 在起点等，也要起点能停得下整队；否则只能按原时点出发或另排。
          const origin = data.nodes.get(isFirst ? leg.entryNode : legs[legs.length - 1]?.exitNode);
          if ((origin?.staging_limit ?? 0) < ordered.length) {
            problems.push(`要在 ${origin?.id ?? '起点'} 等 ${Math.round(offset / 60_000)} 分钟，但该处只能停 ${origin?.staging_limit ?? 0} 辆，整队 ${ordered.length} 辆停不下`);
            continue;
          }
        }

        const fitProblems = [];
        for (const vehicle of ordered) {
          const fit = vehicleFits(section, window, vehicle);
          if (!fit.ok) fitProblems.push(...fit.reasons.map((reason) => `${vehicle.id}：${reason}`));
        }
        if (fitProblems.length > 0) {
          problems.push(...fitProblems);
          break;
        }

        if (isLast) {
          const lateProblems = [];
          for (const member of attempt.members) {
            const latest = memberLatest.get(member.vehicleId);
            if (latest !== undefined && member.exit_ms > latest) {
              lateProblems.push(`${member.vehicleId} 预计 ${toIso(member.exit_ms)} 到达，晚于申报的最迟 ${toIso(latest)}`);
            }
          }
          if (arriveBy !== null && attempt.end_ms > arriveBy) {
            lateProblems.push(`整队预计 ${toIso(attempt.end_ms)} 到达，晚于允许的最迟 ${toIso(arriveBy)}`);
          }
          if (lateProblems.length > 0) {
            problems.push(...lateProblems);
            continue;
          }
        }

        const ourWide = convoyIsWide(ordered, window);
        const external = blocker(section.id, {
          window,
          direction: leg.direction,
          start_ms: attempt.start_ms,
          end_ms: attempt.end_ms,
          members: attempt.members,
          entryNode: leg.entryNode,
          exitNode: leg.exitNode,
          wide: ourWide,
          seq
        });
        if (external) {
          problems.push(external);
          if (isInterference(external)) {
            const entry = { section: section.id, seq, reason: external };
            if (!interferenceProblems.some((item) => item.reason === external && item.section === section.id)) {
              interferenceProblems.push(entry);
            }
          }
          continue;
        }

        return {
          ok: true,
          leg: {
            seq,
            section: section.id,
            direction: leg.direction,
            window,
            entryNode: leg.entryNode,
            exitNode: leg.exitNode,
            members: attempt.members.map(({ vehicleId, enter_ms, exit_ms }) => ({ vehicleId, enter_ms, exit_ms })),
            start_ms: attempt.start_ms,
            end_ms: attempt.end_ms,
            wide: ourWide,
            change_shifts: attempt.shifts.map((change) => change.id),
            staging_limit_at_entry: entryNode?.staging_limit ?? 0
          }
        };
      }
    }

    return {
      ok: false,
      failure: baseFailure(problems.length > 0 ? problems.slice(-4) : [`路段 ${section.id} 没有可用的 ${leg.direction} 窗口`])
    };

    function baseFailure(reasons) {
      const list = Array.isArray(reasons) ? reasons : [reasons];
      return {
        section: section.id,
        direction: leg.direction,
        seq,
        entryNode: leg.entryNode,
        exitNode: leg.exitNode,
        reasons: list.slice(-4),
        interference: interferenceProblems.length > 0,
        // 与已签发/待签发许可、未清空路段或闭桥相交的具体原因；优先级高于
        // “缺窗口”，因为这是需要先处理的承诺冲突。
        interferenceReasons: interferenceProblems.slice(0, 3).map((item) => item.reason),
        interferenceSections: interferenceProblems.slice(0, 3).map((item) => item.section)
      };
    }
  }

  /** 上一段出口节点是否有待行区，决定能否在上一段里等。 */
  function previousStoppable() {
    if (legs.length === 0) return true;
    const prev = legs[legs.length - 1];
    const node = data.nodes.get(prev.exitNode);
    return (node?.staging_limit ?? 0) > 0;
  }

  if (failure) return { ok: false, ...failure };
  if (legs.length === 0) return { ok: false, reasons: ['行程没有可走路段'] };

  return {
    ok: true,
    legs,
    finish: legs[legs.length - 1].end_ms,
    lastStoppable: lastStoppableLeg(data, legs, path.legs[0]?.entryNode ?? null)
  };
}

/**
 * 为一整趟连续行程逐段选窗口，返回全部可行方案（按完成时间升序）。
 * 段与段必须实际相接；任一段排不下整条路径作废，不会跳过缺口，也不会把
 * 两段互不相接的合法分段拼成整趟许可。
 */
export function planOptions({
  data,
  startMs,
  originNode,
  destinationNode,
  vehicles,
  routeSections = null,
  gapMs = DEFAULT_GAP_MINUTES * 60_000,
  arriveBy = null,
  memberEarliest = new Map(),
  memberLatest = new Map(),
  blocker = () => null,
  enteredBefore = () => null,
  pathLimit = 20
}) {
  if (vehicles.length === 0) return { ok: false, reason: '没有申报车辆', attempted: [] };
  const ordered = orderVehicles(vehicles);
  if (arriveBy !== null && arriveBy < startMs) {
    return { ok: false, reason: '允许的最迟到达早于出发时点', attempted: [] };
  }

  const paths = pathsFor({ data, originNode, destinationNode, routeSections, pathLimit });
  if (paths.error) return { ok: false, reason: paths.error, attempted: [] };

  const options = [];
  const attempted = [];
  for (const path of paths) {
    // 起点等待：整队可以在出发地等到某个窗口开放（待行区够用时）。窄窗口、
    // 已签发预留或公告都会让某个出发时点不可行，所以按各段窗口边界试探。
    for (const startMs2 of candidateStartTimes({ data, path, startMs, ordered })) {
      const result = evaluatePath({
        data,
        path,
        ordered,
        startMs: startMs2,
        gapMs,
        arriveBy,
        memberEarliest,
        memberLatest,
        blocker,
        enteredBefore
      });
      if (result.ok) options.push({ ...result, path, startMs: startMs2 });
      else attempted.push(result);
    }
  }
  options.sort((a, b) => a.finish - b.finish);

  if (options.length === 0) {
    // 优先报告与已签发/待签发许可或未清空路段的相交原因，而不是“没有窗口”；
    // 这样签发席和运输人先处理真正的承诺冲突。
    const strong = attempted.find((attempt) => attempt.interference);
    const chosen = strong ?? attempted.at(-1);
    return {
      ok: false,
      reason: strong?.interferenceReasons?.[0] ?? chosen?.reasons?.[0] ?? '没有能连通的窗口链条',
      attempted,
      interference: Boolean(strong)
    };
  }
  return { ok: true, options, attempted };
}
