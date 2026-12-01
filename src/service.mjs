import { toIso, toMs } from './data.mjs';
import { planOptions } from './itinerary.mjs';
import { deriveActuals, pickLatestFacts } from './actuals.mjs';

const UNITS = {
  road: '路权部门',
  duty: '值守单位',
  transport: '运输负责人'
};

/**
 * 演练用的通行办理服务。所有承诺、事实、公告都留在内存里，按来源记录
 * 的编号引用；已用路段与旧路权证明进入审计记录，供事后核对。
 */
export class ClearanceService {
  constructor({ data, seedFacts = true, now = () => Date.now() }) {
    this.data = data;
    this.windows = new Map(data.windows);
    this.changes = [...data.changes];
    this.facts = seedFacts ? [...data.checkpointSeeds] : [];
    this.vehicles = new Map(data.vehicles);
    this.applications = new Map();
    this.permits = new Map();
    this.proposals = new Map();
    this.broadcasts = [];
    this.audit = [];
    this.now = now;
    this.latestBroadcast = new Map(); // section -> 生效时点最晚的闭桥/重开公报
    this.sequence = 0;
  }

  /** 内部时钟与编号，便于测试固定。 */
  clock() {
    return this.now();
  }

  id(prefix) {
    this.sequence += 1;
    return `${prefix}${this.sequence}`;
  }

  auditEvent(kind, detail) {
    const row = { at_ms: this.clock(), at: toIso(this.clock()), kind, ...detail };
    this.audit.push(row);
    return row;
  }

  /** 服务使用的路段数据视图（窗口可被路权部门更新）。 */
  planningData() {
    return {
      ...this.data,
      windows: this.windows,
      changes: this.changes,
      vehicles: this.vehicles
    };
  }

  // ---------------------------------------------------------------- 申请

  /**
   * 运输公司提交整趟申请。会立即做一次完整排程，但排程结果只是待签发
   * 方案；真正形成承诺要等签发。申请中相交的部分不会覆盖已签发许可。
   */
  submitApplication(input) {
    const parsed = this.parseApplication(input);
    if (!parsed.ok) return parsed;
    const application = parsed.application;
    this.applications.set(application.id, application);
    this.refreshApplicationPlan(application);
    this.auditEvent('application_submitted', {
      application: application.id,
      convoy: application.convoy,
      origin: application.origin,
      destination: application.destination
    });
    return { ok: true, application: this.applicationView(application) };
  }

  parseApplication(input) {
    if (!input || typeof input !== 'object') return { ok: false, error: '申请内容缺失' };
    const convoy = input.convoy;
    if (typeof convoy !== 'string' || convoy.length === 0) return { ok: false, error: '缺少车队编号' };
    const pendingVehicles = [];

    if (Array.isArray(input.vehicles)) {
      for (const report of input.vehicles) {
        if (!report?.id || typeof report.id !== 'string') return { ok: false, error: '车辆申报缺少编号' };
        const existing = this.vehicles.get(report.id);
        const merged = {
          id: report.id,
          convoy: report.convoy ?? existing?.convoy ?? convoy,
          position: report.position ?? existing?.position ?? 'load',
          width_mm: numberOr(report.width_mm, existing?.width_mm),
          weight_kg: numberOr(report.weight_kg, existing?.weight_kg),
          largest_axle_kg: numberOr(report.largest_axle_kg, existing?.largest_axle_kg)
        };
        if (merged.convoy !== convoy) {
          return { ok: false, error: `车辆 ${report.id} 属于车队 ${merged.convoy}，与申请车队 ${convoy} 不一致` };
        }
        if (!(merged.width_mm > 0) || !(merged.weight_kg > 0)) {
          return { ok: false, error: `车辆 ${report.id} 缺少有效的车宽或车重申报` };
        }
        // 先累积，全部校验通过后才写入，失败的申请不会留下半套车辆资料。
        pendingVehicles.push(merged);
      }
    }

    const known = [...this.vehicles.values()]
      .filter((vehicle) => vehicle.convoy === convoy)
      .map((vehicle) => pendingVehicles.find((pending) => pending.id === vehicle.id) ?? vehicle);
    const vehicleIds = Array.isArray(input.vehicleIds) && input.vehicleIds.length > 0
      ? [...input.vehicleIds]
      : known.map((vehicle) => vehicle.id);
    if (vehicleIds.length === 0) return { ok: false, error: `车队 ${convoy} 没有申报车辆` };
    if (new Set(vehicleIds).size !== vehicleIds.length) return { ok: false, error: '同一车辆重复申报' };
    for (const id of vehicleIds) {
      const vehicle = pendingVehicles.find((pending) => pending.id === id) ?? this.vehicles.get(id);
      if (!vehicle) return { ok: false, error: `车辆 ${id} 没有登记` };
      if (vehicle.convoy !== convoy) return { ok: false, error: `车辆 ${id} 不属于车队 ${convoy}` };
    }

    const origin = input.origin ?? input.from;
    const destination = input.destination ?? input.to;
    if (!this.data.nodes.has(origin)) return { ok: false, error: `起点 ${origin} 不存在` };
    if (!this.data.nodes.has(destination)) return { ok: false, error: `终点 ${destination} 不存在` };
    if (origin === destination) return { ok: false, error: '起点与终点相同' };

    const startMs = input.startAt ? Date.parse(input.startAt) : input.start_ms;
    if (!Number.isFinite(startMs)) return { ok: false, error: '缺少有效的出发时点' };
    const latestArrivalBy = input.latestArrivalBy ?? input.arriveBy ?? null;
    const arriveBy = latestArrivalBy === null ? null : Date.parse(latestArrivalBy);
    if (latestArrivalBy !== null && !Number.isFinite(arriveBy)) return { ok: false, error: '允许的最迟到达时点无效' };
    if (arriveBy !== null && arriveBy <= startMs) return { ok: false, error: '允许的最迟到达必须晚于出发时点' };

    const memberEarliest = new Map();
    const memberLatest = new Map();
    for (const [vehicleId, limits] of Object.entries(input.members ?? {})) {
      if (!vehicleIds.includes(vehicleId)) return { ok: false, error: `成员 ${vehicleId} 不在申报车辆中` };
      if (limits.earliest) {
        const ms = Date.parse(limits.earliest);
        if (!Number.isFinite(ms)) return { ok: false, error: `${vehicleId} 的最早到达时点无效` };
        if (ms < startMs) return { ok: false, error: `${vehicleId} 的最早到达时点早于出发时点` };
        memberEarliest.set(vehicleId, ms);
      }
      if (limits.latest) {
        const ms = Date.parse(limits.latest);
        if (!Number.isFinite(ms)) return { ok: false, error: `${vehicleId} 的最迟到达时点无效` };
        memberLatest.set(vehicleId, ms);
      }
    }

    let routeSections = null;
    if (Array.isArray(input.route)) {
      if (input.route.length === 0) return { ok: false, error: '申请路线为空' };
      for (const sectionId of input.route) {
        if (!this.data.sections.has(sectionId)) return { ok: false, error: `申请路线包含未知路段 ${sectionId}` };
      }
      routeSections = [...input.route];
    }

    const application = {
      id: this.id('A'),
      convoy,
      origin,
      destination,
      vehicleIds,
      start_ms: startMs,
      arriveBy,
      memberEarliest,
      memberLatest,
      routeSections,
      status: 'pending',
      createdAt_ms: this.clock(),
      plan: null,
      permitIds: []
    };
    for (const vehicle of pendingVehicles) this.vehicles.set(vehicle.id, vehicle);
    return { ok: true, application };
  }

  /** 重新排程并把结果放在申请上，不产生承诺。 */
  refreshApplicationPlan(application) {
    const vehicles = application.vehicleIds.map((id) => this.vehicles.get(id));
    const planned = planOptions({
      data: this.planningData(),
      startMs: application.start_ms,
      originNode: application.origin,
      destinationNode: application.destination,
      vehicles,
      routeSections: application.routeSections,
      arriveBy: application.arriveBy,
      memberEarliest: application.memberEarliest,
      memberLatest: application.memberLatest,
      blocker: this.blockerFor(application)
    });
    application.plan = planned;
    if (!planned.ok) application.status = 'pending';
    return planned;
  }

  applicationView(application) {
    return {
      id: application.id,
      convoy: application.convoy,
      origin: application.origin,
      destination: application.destination,
      vehicleIds: application.vehicleIds,
      startAt: toIso(application.start_ms),
      latestArrivalBy: application.arriveBy === null ? null : toIso(application.arriveBy),
      route: application.routeSections,
      status: application.status,
      permitIds: application.permitIds,
      feasible: application.plan?.ok ?? false,
      options: application.plan?.ok ? application.plan.options.map((option) => this.optionView(option)) : [],
      blockers: application.plan?.ok ? [] : summarizeBlockers(application.plan?.attempted ?? []),
      needs: application.plan?.ok ? [] : this.needsFrom(application.plan?.attempted ?? [])
    };
  }

  optionView(option) {
    return {
      finish: toIso(option.finish),
      lastStoppable: option.lastStoppable,
      legs: option.legs.map((leg) => this.legView(leg))
    };
  }

  legView(leg) {
    return {
      seq: leg.seq,
      section: leg.section,
      direction: leg.direction,
      entryNode: leg.entryNode,
      exitNode: leg.exitNode,
      window: {
        id: leg.window.id,
        from: toIso(leg.window.from_ms),
        to: toIso(leg.window.to_ms),
        conflict: leg.window.conflict,
        axle_limit: leg.window.axle_limit,
        wide_threshold_mm: leg.window.wide_threshold_mm
      },
      start: toIso(leg.start_ms),
      end: toIso(leg.end_ms),
      wide: leg.wide,
      changeShifts: leg.change_shifts,
      members: leg.members.map((member) => ({
        vehicle: member.vehicleId,
        enter: toIso(member.enter_ms),
        exit: toIso(member.exit_ms)
      }))
    };
  }

  // ---------------------------------------------------------------- 阻挡规则

  /** 已签发许可的预留时段与候选时段的冲突；由当前车队以外的许可产生。 */
  reservationClashes(section, detail, excludePermitIds) {
    const clashes = [];
    const bufferMs = 2 * 60_000;
    for (const permit of this.permits.values()) {
      if (permit.status === 'cancelled' || permit.status === 'superseded') continue;
      if (excludePermitIds.has(permit.id)) continue;
      for (const leg of permit.legs) {
        if (leg.section !== section) continue;
        const reserved = leg.members.filter((member) => !member.released);
        if (reserved.length === 0) continue;
        const start = Math.min(...reserved.map((member) => member.enter_ms));
        const end = Math.max(...reserved.map((member) => member.exit_ms));
        if (!(detail.start_ms < end + bufferMs && start < detail.end_ms + bufferMs)) continue;
        const reason = reservationConflictReason(permit, leg, detail);
        if (reason) clashes.push({ permit, leg, reason });
      }
    }
    return clashes;
  }

  occupancy(section) {
    const actuals = this.actuals();
    return actuals.sectionOccupancy.get(section)?.vehicles ?? [];
  }

  actuals() {
    const facts = pickLatestFacts(this.facts);
    const data = this.data;
    const permits = [...this.permits.values()];
    const actuals = deriveActuals({ facts, data: { ...data, vehicles: this.vehicles }, permits });
    this.lastActuals = actuals;
    return actuals;
  }

  /**
   * 某路段在某时点是否处于闭桥状态。只认生效时点最晚的闭桥/重开公报；
   * 迟到的旧闭桥公报不能把已经重开的路段重新关上。
   */
  closureFor(section, atMs) {
    const latest = this.latestBroadcast.get(section);
    if (!latest || latest.kind !== 'close_bridge') return null;
    return atMs >= latest.at_ms ? latest : null;
  }

  /**
   * 生成规划时的阻挡检查：已签发许可的预留、待签发申请的临时占用、关闭
   * 广播，以及未确认清空的路段。ownPermitIds 用于同一趟继续办理，不阻挡
   * 自己。
   */
  blockerFor(application, excludePermitIds = new Set(), extraHolds = []) {
    const ownVehicles = new Set(application.vehicleIds);
    return (section, detail) => {
      const closure = this.closureFor(section, detail.start_ms);
      if (closure) {
        return `闭桥广播 ${closure.id} 自 ${toIso(closure.at_ms)} 起关闭路段 ${section}，不接受新入场；如需恢复须由 ${UNITS.duty} 重新开放`;
      }
      const clashes = this.reservationClashes(section, detail, excludePermitIds);
      if (clashes.length > 0) {
        return clashes.map(({ permit, leg, reason }) => `与已签发许可 ${permit.id}（车队 ${permit.convoy}，${leg.section} ${toIso(leg.start_ms)}–${toIso(leg.end_ms)}）相交：${reason}；已签发方的承诺保持有效，本申请只能改线或另排时段`).join('；');
      }
      const holds = [...this.applicationHolds(section, detail, application.id), ...extraHolds.filter((hold) => hold.legs.some((leg) => leg.section === section
        && detail.start_ms < leg.end_ms && leg.start_ms < detail.end_ms))];
      if (holds.length > 0) {
        return `与待签发申请 ${holds.map((hold) => `${hold.applicationId}（车队 ${hold.convoy}）`).join('、')} 的时段相交：先到先排，后到的申请须另排时段`;
      }
      const occupiers = this.occupancy(section).filter((vehicleId) => !ownVehicles.has(vehicleId));
      if (occupiers.length > 0) {
        return `路段 ${section} 仍有 ${occupiers.join('、')} 未确认驶出，新运输队不能使用未确认清空的区间`;
      }
      return null;
    };
  }

  /** 待签发申请已提交的排程先占时段，避免两笔申请同时拿到同一窄窗。 */
  applicationHolds(section, detail, ownApplicationId) {
    const holds = [];
    for (const application of this.applications.values()) {
      if (application.id === ownApplicationId) continue;
      if (application.status === 'withdrawn' || application.status === 'issued') continue;
      if (!application.plan?.ok) continue;
      for (const option of application.plan.options) {
        for (const leg of option.legs) {
          if (leg.section !== section) continue;
          if (!(detail.start_ms < leg.end_ms && leg.start_ms < detail.end_ms)) continue;
          const exclusive = leg.window.conflict === 'exclusive' || detail.window?.conflict === 'exclusive';
          const opposite = leg.direction !== detail.direction;
          const wideMeeting = opposite && (leg.wide || detail.wide);
          if (exclusive || wideMeeting || !opposite) {
            holds.push({ applicationId: application.id, convoy: application.convoy });
            break;
          }
        }
      }
    }
    return holds;
  }

  needsFrom(attempts) {
    const needs = [];
    for (const attempt of attempts) {
      for (const reason of attempt.reasons ?? []) {
        if (/晚于窗口|剩余时间不够/.test(reason)) {
          needs.push({ unit: UNITS.road, action: `为路段 ${attempt.section} 延长现有窗口或增加一段可用窗口` });
        } else if (/没有可用的|没有.*窗口/.test(reason)) {
          needs.push({ unit: UNITS.road, action: `为路段 ${attempt.section} 增加或延长可用的${attempt.direction === 'reverse' ? '反向' : '正向'}窗口` });
        } else if (/闭桥广播/.test(reason)) {
          needs.push({ unit: UNITS.duty, action: `确认路段 ${attempt.section} 能否重新开放` });
        } else if (/没有待行区|待行区只能停|停不下/.test(reason)) {
          needs.push({ unit: UNITS.transport, action: `调整 ${attempt.section} 的入口排队，或确认掉队车能否单独走` });
        } else if (/晚于.*最迟|晚于允许的最迟/.test(reason)) {
          needs.push({ unit: UNITS.transport, action: '延长允许的最迟到达时间' });
        } else if (/未确认驶出/.test(reason)) {
          needs.push({ unit: UNITS.duty, action: `确认路段 ${attempt.section} 的实际清空` });
        } else if (/与已签发许可|与待签发申请/.test(reason)) {
          needs.push({ unit: UNITS.road, action: `为路段 ${attempt.section} 提供另一段可放行窗口，供改线或拆分` });
        }
      }
    }
    return dedupeNeeds(needs);
  }

  // ---------------------------------------------------------------- 签发

  /**
   * 为整趟申请签发许可。签发时重新排程，确认链上没有断口；签发后每一段
   * 的窗口、路段限值都作为承诺快照保存，旧证明不因窗口更新而改变。
   */
  issuePermit(applicationId, { optionIndex = 0, by = 'signing_desk' } = {}) {
    const application = this.applications.get(applicationId);
    if (!application) return { ok: false, error: `申请 ${applicationId} 不存在` };
    if (application.status === 'issued') return { ok: false, error: '该申请已经签发' };

    const planned = this.refreshApplicationPlan(application);
    if (!planned.ok) {
      return {
        ok: false,
        error: '整趟链条仍有断口，不能签发',
        reason: planned.reason,
        blockers: planned.attempted,
        needs: this.needsFrom(planned.attempted)
      };
    }
    const option = planned.options[optionIndex];
    if (!option) return { ok: false, error: `没有第 ${optionIndex + 1} 个可行方案` };

    const permitId = this.id('P');
    const permit = {
      id: permitId,
      applicationId,
      convoy: application.convoy,
      vehicleIds: [...application.vehicleIds],
      originNode: application.origin,
      destinationNode: application.destination,
      status: 'issued',
      issuedAt_ms: this.clock(),
      issuedBy: by,
      legs: option.legs.map((leg) => this.materializeLeg(leg)),
      basis: this.basisSnapshot(option),
      history: [],
      atRisk: null
    };
    this.permits.set(permitId, permit);
    application.status = 'issued';
    application.permitIds.push(permitId);
    this.auditEvent('permit_issued', {
      permit: permitId,
      application: applicationId,
      convoy: application.convoy,
      legs: permit.legs.map((leg) => ({ section: leg.section, window: leg.window.id, start: toIso(leg.start_ms), end: toIso(leg.end_ms) }))
    });
    return { ok: true, permit: this.permitView(permit) };
  }

  materializeLeg(leg) {
    return {
      seq: leg.seq,
      section: leg.section,
      direction: leg.direction,
      entryNode: leg.entryNode,
      exitNode: leg.exitNode,
      window: { ...leg.window },
      start_ms: leg.start_ms,
      end_ms: leg.end_ms,
      wide: leg.wide,
      change_shifts: [...leg.change_shifts],
      members: leg.members.map((member) => ({
        vehicleId: member.vehicleId,
        enter_ms: member.enter_ms,
        exit_ms: member.exit_ms,
        released: false,
        releasedAt_ms: null,
        releaseReason: null
      }))
    };
  }

  basisSnapshot(option) {
    const windows = new Map();
    const sections = new Map();
    for (const leg of option.legs) {
      windows.set(leg.window.id, { ...leg.window });
      const section = this.data.sections.get(leg.section);
      sections.set(section.id, { ...section });
    }
    return {
      windows: [...windows.values()].map((window) => ({
        id: window.id,
        section: window.section,
        direction: window.direction,
        from: toIso(window.from_ms),
        to: toIso(window.to_ms),
        from_ms: window.from_ms,
        to_ms: window.to_ms,
        conflict: window.conflict,
        axle_limit: window.axle_limit,
        wide_threshold_mm: window.wide_threshold_mm
      })),
      sections: [...sections.values()],
      changes: this.changes.map((change) => ({ ...change }))
    };
  }

  permitView(permit) {
    const actuals = this.actuals();
    return {
      id: permit.id,
      applicationId: permit.applicationId,
      convoy: permit.convoy,
      vehicleIds: permit.vehicleIds,
      origin: permit.originNode,
      destination: permit.destinationNode,
      status: permit.status,
      issuedAt: toIso(permit.issuedAt_ms),
      issuedBy: permit.issuedBy,
      atRisk: permit.atRisk,
      legs: permit.legs.map((leg) => {
        const progress = this.legProgress(actuals, permit, leg);
        return {
          ...this.legView(leg),
          window: { id: leg.window.id, from: toIso(leg.window.from_ms), to: toIso(leg.window.to_ms), conflict: leg.window.conflict, axle_limit: leg.window.axle_limit, wide_threshold_mm: leg.window.wide_threshold_mm },
          actual: {
            entered: [...progress.entered],
            exited: [...progress.exited],
            detached: [...progress.detached],
            awaitingExit: [...progress.entered].filter((id) => !progress.exited.has(id))
          }
        };
      }),
      basis: permit.basis,
      historyCount: permit.history.length
    };
  }

  legProgress(actuals, permit, leg) {
    return actuals.legProgress.get(`${permit.id}#${leg.seq}`)
      ?? { entered: new Set(), exited: new Set(), detached: new Set() };
  }

  // ---------------------------------------------------------------- 改线 / 拆分 / 掉队

  /**
   * 调度提出改线方案。方案只是提议，运输负责人接受后才形成新的承诺。
   * 绕行路径由排程器在现有许可的预留和窄窗口之间寻找。
   */
  proposeReroute(applicationId, { by = 'dispatch' } = {}) {
    const application = this.applications.get(applicationId);
    if (!application) return { ok: false, error: `申请 ${applicationId} 不存在` };
    if (application.status === 'issued') return { ok: false, error: '已签发申请不能直接改线，须另立变更申请' };
    const planned = this.refreshApplicationPlan(application);
    if (!planned.ok) {
      return { ok: false, error: '没有可行的改线路径', blockers: planned.attempted, needs: this.needsFrom(planned.attempted) };
    }
    const chosen = planned.options[0];
    const proposal = {
      id: this.id('R'),
      kind: 'reroute',
      applicationId,
      convoy: application.convoy,
      status: 'proposed',
      proposedBy: by,
      proposedAt_ms: this.clock(),
      plan: chosen,
      requiresAcceptanceBy: UNITS.transport,
      reason: '按已签发许可的预留和可用窄窗口改线，需运输负责人接受后才生效'
    };
    this.proposals.set(proposal.id, proposal);
    this.auditEvent('reroute_proposed', { proposal: proposal.id, application: applicationId });
    return { ok: true, proposal: this.proposalView(proposal) };
  }

  /**
   * 拆成先后两队。每队各自要能走完整趟，且合起来覆盖全部车辆；接受前
   * 只是提案，不占用新时段。
   */
  proposeSplit(applicationId, groups, { by = 'dispatch' } = {}) {
    const application = this.applications.get(applicationId);
    if (!application) return { ok: false, error: `申请 ${applicationId} 不存在` };
    if (!Array.isArray(groups) || groups.length < 2) return { ok: false, error: '拆分至少需要两队' };
    const all = new Set(application.vehicleIds);
    const seen = new Set();
    for (const group of groups) {
      if (!Array.isArray(group) || group.length === 0) return { ok: false, error: '拆分的每一队都要有车辆' };
      for (const id of group) {
        if (!all.has(id)) return { ok: false, error: `车辆 ${id} 不在申请车队中` };
        if (seen.has(id)) return { ok: false, error: `车辆 ${id} 被分到了两队` };
        seen.add(id);
      }
    }
    if (seen.size !== all.size) {
      return { ok: false, error: `还有车辆未分配：${[...all].filter((id) => !seen.has(id)).join('、')}` };
    }

    const parts = [];
    const holds = [];
    for (const group of groups) {
      // 先到的一队先占时段，后一队必须排在它之后，而不是两队抢同一窄窗。
      const planned = planOptions({
        data: this.planningData(),
        startMs: application.start_ms,
        originNode: application.origin,
        destinationNode: application.destination,
        vehicles: group.map((id) => this.vehicles.get(id)),
        routeSections: application.routeSections,
        arriveBy: application.arriveBy,
        memberEarliest: application.memberEarliest,
        memberLatest: application.memberLatest,
        blocker: this.blockerFor({ ...application, vehicleIds: group }, new Set(), holds)
      });
      if (!planned.ok) {
        return {
          ok: false,
          error: `拆出的车队 ${group.join('、')} 仍走不通`,
          blockers: planned.attempted,
          needs: this.needsFrom(planned.attempted)
        };
      }
      const chosen = planned.options[0];
      parts.push({ vehicleIds: group, plan: chosen });
      holds.push({
        applicationId: `拆分队 ${group.join('、')}`,
        convoy: application.convoy,
        legs: chosen.legs
      });
    }
    const proposal = {
      id: this.id('S'),
      kind: 'split',
      applicationId,
      convoy: application.convoy,
      status: 'proposed',
      proposedBy: by,
      proposedAt_ms: this.clock(),
      parts,
      requiresAcceptanceBy: UNITS.transport,
      reason: '拆成先后两队各自排程，需运输负责人接受后才形成新的承诺'
    };
    this.proposals.set(proposal.id, proposal);
    this.auditEvent('split_proposed', { proposal: proposal.id, application: applicationId });
    return { ok: true, proposal: this.proposalView(proposal) };
  }

  /**
   * 运输负责人接受提议后才形成承诺。接受后逐队签发；所有队都排得下才
   * 一次性生效，避免只留下半张许可。
   */
  acceptProposal(proposalId, { by } = {}) {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) return { ok: false, error: `提议 ${proposalId} 不存在` };
    if (proposal.status !== 'proposed') return { ok: false, error: '该提议已被处理' };
    if (by !== proposal.requiresAcceptanceBy) {
      return { ok: false, error: `该提议须由${proposal.requiresAcceptanceBy}接受，当前为 ${by ?? '未署名'}` };
    }
    const application = this.applications.get(proposal.applicationId);

    const plan = proposal.kind === 'split'
      ? proposal.parts
      : [{ vehicleIds: application.vehicleIds, plan: proposal.plan }];

    const permits = [];
    for (const part of plan) {
      const permitId = this.id('P');
      const permit = {
        id: permitId,
        applicationId: proposal.applicationId,
        proposalId: proposal.id,
        convoy: application.convoy,
        vehicleIds: [...part.vehicleIds],
        originNode: application.origin,
        destinationNode: application.destination,
        status: 'issued',
        issuedAt_ms: this.clock(),
        issuedBy: by,
        legs: part.plan.legs.map((leg) => this.materializeLeg(leg)),
        basis: this.basisSnapshot(part.plan),
        history: [],
        atRisk: null
      };
      permits.push(permit);
    }
    for (const permit of permits) this.permits.set(permit.id, permit);
    proposal.status = 'accepted';
    proposal.acceptedBy = by;
    proposal.acceptedAt_ms = this.clock();
    application.status = 'issued';
    application.permitIds.push(...permits.map((permit) => permit.id));
    this.auditEvent('proposal_accepted', {
      proposal: proposal.id,
      by,
      permits: permits.map((permit) => permit.id)
    });
    return { ok: true, permits: permits.map((permit) => this.permitView(permit)), proposal: this.proposalView(proposal) };
  }

  /**
   * 为掉队车单独安排行程。产生提议，须运输负责人确认掉队车能否单独走，
   * 接受后才有单独的承诺。
   */
  proposeDetached(permitId, vehicleId, { by = 'dispatch', startAt } = {}) {
    const permit = this.permits.get(permitId);
    if (!permit) return { ok: false, error: `许可 ${permitId} 不存在` };
    if (!permit.vehicleIds.includes(vehicleId)) return { ok: false, error: `车辆 ${vehicleId} 不在这张许可上` };

    const actuals = this.actuals();
    const state = actuals.vehicles.get(vehicleId);
    const startMs = startAt ? Date.parse(startAt) : this.clock();
    if (!Number.isFinite(startMs)) return { ok: false, error: '掉队车出发时点无效' };

    let fromNode = permit.originNode;
    let remainingRoute = permit.legs.map((leg) => leg.section);
    if (state?.inSection) {
      const legIndex = permit.legs.findIndex((leg) => leg.section === state.inSection);
      if (legIndex >= 0) {
        fromNode = permit.legs[legIndex].exitNode;
        remainingRoute = permit.legs.slice(legIndex + 1).map((leg) => leg.section);
      }
    }
    if (remainingRoute.length === 0) return { ok: false, error: '该车已经没有后续段，请按清空报告处理' };

    const application = this.applications.get(permit.applicationId) ?? {
      vehicleIds: [vehicleId], start_ms: startMs, arriveBy: null, memberEarliest: new Map(), memberLatest: new Map()
    };
    const planned = planOptions({
      data: this.planningData(),
      startMs,
      originNode: fromNode,
      destinationNode: permit.destinationNode,
      vehicles: [this.vehicles.get(vehicleId)],
      routeSections: remainingRoute,
      arriveBy: application.arriveBy ?? null,
      memberEarliest: new Map([[vehicleId, Math.max(startMs, application.memberEarliest?.get(vehicleId) ?? startMs)]]),
      memberLatest: application.memberLatest ?? new Map(),
      blocker: this.blockerFor({ vehicleIds: [vehicleId] }, new Set([permitId]))
    });
    if (!planned.ok) {
      return {
        ok: false,
        error: '掉队车单独走也排不下',
        blockers: planned.attempted,
        needs: this.needsFrom(planned.attempted)
      };
    }
    const proposal = {
      id: this.id('D'),
      kind: 'detached',
      applicationId: permit.applicationId,
      permitId,
      convoy: permit.convoy,
      vehicleIds: [vehicleId],
      status: 'proposed',
      proposedBy: by,
      proposedAt_ms: this.clock(),
      startNode: fromNode,
      plan: planned.options[0],
      requiresAcceptanceBy: UNITS.transport,
      reason: `掉队车 ${vehicleId} 是否单独继续，须运输负责人确认`
    };
    this.proposals.set(proposal.id, proposal);
    this.auditEvent('detached_proposed', { proposal: proposal.id, permit: permitId, vehicle: vehicleId });
    return { ok: true, proposal: this.proposalView(proposal) };
  }

  proposalView(proposal) {
    const base = {
      id: proposal.id,
      kind: proposal.kind,
      applicationId: proposal.applicationId,
      convoy: proposal.convoy,
      status: proposal.status,
      proposedBy: proposal.proposedBy,
      proposedAt: toIso(proposal.proposedAt_ms),
      requiresAcceptanceBy: proposal.requiresAcceptanceBy,
      acceptedBy: proposal.acceptedBy ?? null,
      reason: proposal.reason
    };
    if (proposal.kind === 'split') {
      return {
        ...base,
        parts: proposal.parts.map((part) => ({
          vehicleIds: part.vehicleIds,
          start: toIso(part.plan.start_ms ?? part.plan.legs[0].start_ms),
          finish: toIso(part.plan.finish),
          legs: part.plan.legs.map((leg) => this.legView(leg))
        }))
      };
    }
    if (proposal.kind === 'detached') {
      return {
        ...base,
        vehicleIds: proposal.vehicleIds,
        permitId: proposal.permitId,
        startNode: proposal.startNode,
        legs: proposal.plan.legs.map((leg) => this.legView(leg))
      };
    }
    return { ...base, legs: proposal.plan.legs.map((leg) => this.legView(leg)) };
  }

  // ---------------------------------------------------------------- 值守事实与公报

  /**
   * 记录的每一条值守回执都保留原始时点。车号或事件以同一终端同一设备
   * 序号中 received_at 最晚的一条为准（迟到的更正覆盖旧回执）。
   */
  recordCheckpoint(report) {
    const observedMs = Date.parse(report.observed_at);
    const receivedMs = Date.parse(report.received_at ?? report.observed_at);
    if (!Number.isFinite(observedMs)) return { ok: false, error: 'observed_at 无效' };
    if (!Number.isFinite(receivedMs)) return { ok: false, error: 'received_at 无效' };
    if (!this.data.sections.has(report.section)) return { ok: false, error: `未知路段 ${report.section}` };
    if (!this.vehicles.has(report.vehicle)) return { ok: false, error: `未登记车辆 ${report.vehicle}` };
    if (!Number.isInteger(report.device_seq)) return { ok: false, error: 'device_seq 必须是整数' };
    if (!['entered', 'exited', 'left_behind', 'staging'].includes(report.event)) {
      return { ok: false, error: `未知事件 ${report.event}` };
    }
    const fact = {
      id: report.id ?? this.id('L'),
      section: report.section,
      terminal: report.terminal ?? null,
      device_seq: report.device_seq,
      vehicle: report.vehicle,
      event: report.event,
      node: report.node ?? null,
      observed_at: report.observed_at,
      received_at: report.received_at ?? report.observed_at,
      observed_ms: observedMs,
      received_ms: receivedMs
    };
    this.facts.push(fact);
    this.auditEvent('checkpoint_recorded', { fact: fact.id, terminal: fact.terminal, device_seq: fact.device_seq, event: fact.event, vehicle: fact.vehicle });
    return { ok: true, fact: { ...fact }, discrepancies: this.actuals().discrepancies };
  }

  /** 道路单位或值守点发布公报：闭桥、重开、变更公告。 */
  postBroadcast({ kind, section, at, note = null, terminal = null }) {
    if (!['close_bridge', 'reopen', 'change'].includes(kind)) return { ok: false, error: `未知公报类型 ${kind}` };
    if (!this.data.sections.has(section)) return { ok: false, error: `未知路段 ${section}` };
    const atMs = toMs(at);
    if (atMs === null) return { ok: false, error: '公报时点无效' };
    const broadcast = {
      id: this.id('B'),
      kind,
      section,
      at_ms: atMs,
      at: toIso(atMs),
      note,
      terminal,
      receivedAt_ms: this.clock()
    };
    this.broadcasts.push(broadcast);
    if (kind === 'close_bridge' || kind === 'reopen') {
      const current = this.latestBroadcast.get(section);
      if (!current || current.at_ms <= atMs) this.latestBroadcast.set(section, broadcast);
    }
    this.auditEvent('broadcast_posted', { broadcast: broadcast.id, kind, section, at: broadcast.at });
    return { ok: true, broadcast: { ...broadcast } };
  }

  /** 登记新的变更公告（例如临时禁止新入场），影响后续排程。 */
  announceChange({ section, kind = 'stop_new_starts', begin, end, id = null }) {
    if (!this.data.sections.has(section)) return { ok: false, error: `未知路段 ${section}` };
    const beginMs = Date.parse(begin);
    const endMs = Date.parse(end);
    if (!Number.isFinite(beginMs) || !Number.isFinite(endMs) || endMs <= beginMs) {
      return { ok: false, error: '变更公告时间无效' };
    }
    if (kind !== 'stop_new_starts') return { ok: false, error: `未知变更类型 ${kind}` };
    const change = {
      id: id ?? this.id('F'),
      section,
      kind,
      begin: toIso(beginMs),
      end: toIso(endMs),
      begin_ms: beginMs,
      end_ms: endMs
    };
    this.changes.push(change);
    this.auditEvent('change_announced', { change: change.id, section, begin: change.begin, end: change.end });
    return { ok: true, change };
  }

  /**
   * 路权部门发布一条新窗口（含轴荷与宽车定义）。新窗口只影响此后的排程，
   * 已经签发的许可仍按自己的承诺快照执行。
   */
  publishWindow(input) {
    if (!input?.id || typeof input.id !== 'string') return { ok: false, error: '窗口缺少编号' };
    if (this.windows.has(input.id)) return { ok: false, error: `窗口 ${input.id} 已存在` };
    const section = this.data.sections.get(input.section);
    if (!section) return { ok: false, error: `未知路段 ${input.section}` };
    if (!['forward', 'reverse'].includes(input.direction)) return { ok: false, error: '窗口方向无效' };
    if (!['exclusive', 'wide_only'].includes(input.conflict)) return { ok: false, error: '冲突条件无效' };
    const fromMs = toMs(input.from);
    const toMsValue = toMs(input.to);
    if (fromMs === null || toMsValue === null || fromMs >= toMsValue) {
      return { ok: false, error: '窗口起止时间无效' };
    }
    const axleLimit = input.axle_limit ?? null;
    const wideThreshold = input.wide_threshold_mm ?? null;
    if (axleLimit !== null && !(Number(axleLimit) > 0)) return { ok: false, error: '轴荷限制无效' };
    if (wideThreshold !== null && !(Number(wideThreshold) > 0)) return { ok: false, error: '宽车定义无效' };
    const window = {
      id: input.id,
      section: input.section,
      direction: input.direction,
      conflict: input.conflict,
      from: toIso(fromMs),
      to: toIso(toMsValue),
      from_ms: fromMs,
      to_ms: toMsValue,
      axle_limit: axleLimit === null ? null : Number(axleLimit),
      wide_threshold_mm: wideThreshold === null ? null : Number(wideThreshold)
    };
    this.windows.set(window.id, window);
    this.auditEvent('window_published', {
      window: window.id,
      section: window.section,
      from: window.from,
      to: window.to,
      by: input.by ?? 'road_authority'
    });
    return { ok: true, window: this.serializableWindow(window) };
  }

  /**
   * 路权部门更新窗口。旧窗口作为承诺快照留在审计里；已签发许可不会被
   * 悄悄改写，而是被标为待复核并算出最后可停位置与仍欠的单位。
   */
  updateWindow(windowId, patch, { by = 'road_authority', at = null } = {}) {
    const current = this.windows.get(windowId);
    if (!current) return { ok: false, error: `窗口 ${windowId} 不存在` };
    const next = { ...current };
    if (patch.from !== undefined) {
      const ms = Date.parse(patch.from);
      if (!Number.isFinite(ms)) return { ok: false, error: '窗口开始时间无效' };
      next.from_ms = ms;
      next.from = toIso(ms);
    }
    if (patch.to !== undefined) {
      const ms = Date.parse(patch.to);
      if (!Number.isFinite(ms)) return { ok: false, error: '窗口结束时间无效' };
      next.to_ms = ms;
      next.to = toIso(ms);
    }
    if (patch.direction !== undefined) {
      if (!['forward', 'reverse'].includes(patch.direction)) return { ok: false, error: '方向无效' };
      next.direction = patch.direction;
    }
    if (patch.conflict !== undefined) {
      if (!['exclusive', 'wide_only'].includes(patch.conflict)) return { ok: false, error: '冲突条件无效' };
      next.conflict = patch.conflict;
    }
    if (patch.axle_limit !== undefined) next.axle_limit = patch.axle_limit;
    if (patch.wide_threshold_mm !== undefined) next.wide_threshold_mm = patch.wide_threshold_mm;
    if (next.from_ms >= next.to_ms) return { ok: false, error: '窗口开始必须早于结束' };

    const before = { ...current };
    this.windows.set(windowId, next);
    this.auditEvent('window_updated', {
      window: windowId,
      before: { from: before.from, to: before.to, direction: before.direction, conflict: before.conflict },
      after: { from: next.from, to: next.to, direction: next.direction, conflict: next.conflict },
      by
    });

    const affected = [];
    for (const permit of this.permits.values()) {
      if (permit.status === 'cancelled' || permit.status === 'superseded') continue;
      if (!permit.legs.some((leg) => leg.window.id === windowId)) continue;
      const review = this.continuation(permit.id, { at: toMs(at) ?? this.clock() });
      permit.atRisk = review.ok ? null : review;
      if (!review.ok) affected.push({ permit: permit.id, convoy: permit.convoy, review });
    }
    return { ok: true, window: this.serializableWindow(next), affected };
  }

  serializableWindow(window) {
    return {
      id: window.id,
      section: window.section,
      direction: window.direction,
      from: toIso(window.from_ms),
      to: toIso(window.to_ms),
      conflict: window.conflict,
      axle_limit: window.axle_limit,
      wide_threshold_mm: window.wide_threshold_mm
    };
  }

  // ---------------------------------------------------------------- 继续判断

  /**
   * 从“现在”起复核许可剩余部分。以实际进出为准，只在计划里寻找后续可走
   * 的连续段；走不到时给出最后可停位置、失败路段和仍欠哪个单位接单。
   */
  continuation(permitId, { at } = {}) {
    const permit = this.permits.get(permitId);
    if (!permit) return { ok: false, error: `许可 ${permitId} 不存在` };
    const atMs = toMs(at) ?? this.clock();
    const actuals = this.actuals();

    const legStates = permit.legs.map((leg) => {
      const progress = this.legProgress(actuals, permit, leg);
      const pending = leg.members.filter((member) => !progress.exited.has(member.vehicleId));
      return { leg, progress, pending };
    });
    const remainingLegs = legStates.filter((state) => state.pending.length > 0);
    if (remainingLegs.length === 0) {
      return { ok: true, complete: true, lastStoppable: null, remaining: [] };
    }

    const first = remainingLegs[0];
    // 每辆车按自己的实际位置续排：已进入某段的车从该段入口之后继续；
    // 一次都没进入的车只能从它尚未通过的第一个段入口排队。不能把一辆还
    // 停在起点之外的车直接放进后续段的窗口。
    const vehicles = [...new Set(remainingLegs.flatMap((state) => state.pending.map((member) => member.vehicleId)))]
      .map((id) => this.vehicles.get(id));

    const vehiclePlans = vehicles.map((vehicle) => {
      const enteredIndex = legStates.findIndex((state) => state.progress.entered.has(vehicle.id)
        && !state.progress.exited.has(vehicle.id));
      const firstPendingIndex = legStates.findIndex((state) => state.pending.some((member) => member.vehicleId === vehicle.id));
      const index = enteredIndex >= 0 ? enteredIndex : firstPendingIndex;
      return {
        vehicle,
        index,
        routeFromHere: permit.legs.slice(index).map((leg) => leg.section),
        entryNode: permit.legs[index].entryNode
      };
    });

    const attempts = [];
    const entryIndices = [...new Set(vehiclePlans.map((plan) => plan.index))].sort((a, b) => a - b);
    for (const index of entryIndices) {
      const state = legStates[index];
      const subset = vehiclePlans.filter((plan) => plan.index === index).map((plan) => plan.vehicle);
      const routeFromHere = permit.legs.slice(index).map((leg) => leg.section);
      const planned = planOptions({
        data: this.planningData(),
        startMs: atMs,
        originNode: state.leg.entryNode,
        destinationNode: permit.destinationNode,
        vehicles: subset,
        routeSections: routeFromHere,
        arriveBy: this.applications.get(permit.applicationId)?.arriveBy ?? null,
        memberEarliest: new Map(subset.map((vehicle) => [vehicle.id, atMs])),
        memberLatest: this.memberLatestFor(permit, subset),
        blocker: this.blockerFor({ vehicleIds: permit.vehicleIds }, new Set([permit.id])),
        enteredBefore: (section) => {
          const leg = permit.legs.find((item) => item.section === section);
          if (!leg) return null;
          const progress = this.legProgress(actuals, permit, leg);
          if (progress.entered.size === 0) return null;
          return Math.min(...[...progress.entered].map((vehicleId) => leg.members.find((member) => member.vehicleId === vehicleId)?.enter_ms ?? atMs));
        }
      });
      attempts.push({ legState: state, planned, routeFromHere, subset });
    }

    const attempted = attempts.flatMap((attempt) => attempt.planned.attempted ?? []);
    const allOk = attempts.length > 0 && attempts.every((attempt) => attempt.planned.ok);

    const lastStoppable = lastStoppableFrom({ data: this.data, permit, legStates, atMs, actuals });
    if (allOk) {
      return {
        ok: true,
        complete: false,
        lastStoppable,
        plans: attempts.map((attempt) => ({
          vehicles: attempt.subset.map((vehicle) => vehicle.id),
          from: attempt.legState.leg.entryNode,
          plan: attempt.planned.options[0]
        }))
      };
    }
    const failed = attempts.find((attempt) => !attempt.planned.ok);
    return {
      ok: false,
      complete: false,
      lastStoppable,
      failedSection: failed?.planned.attempted?.at(-1)?.section ?? first.leg.section,
      reasons: failed?.planned.attempted?.at(-1)?.reasons ?? ['剩余段没有可用的连续窗口'],
      needs: this.needsFrom(failed?.planned.attempted ?? attempted),
      partial: attempts.filter((attempt) => attempt.planned.ok).map((attempt) => ({
        vehicles: attempt.subset.map((vehicle) => vehicle.id),
        plan: attempt.planned.options[0]
      }))
    };
  }

  memberLatestFor(permit, vehicles) {
    const application = this.applications.get(permit.applicationId);
    const latest = new Map();
    for (const vehicle of vehicles) {
      const value = application?.memberLatest?.get(vehicle.id);
      if (value) latest.set(vehicle.id, value);
    }
    return latest;
  }

  /** 释放尚未入场车辆的预留时段。 */
  releaseReservation(permitId, { legSeq, vehicleId, reason = null, by = 'duty' } = {}) {
    const permit = this.permits.get(permitId);
    if (!permit) return { ok: false, error: `许可 ${permitId} 不存在` };
    const leg = permit.legs.find((item) => item.seq === legSeq);
    if (!leg) return { ok: false, error: `许可没有第 ${legSeq} 段` };
    const member = leg.members.find((item) => item.vehicleId === vehicleId);
    if (!member) return { ok: false, error: `车辆 ${vehicleId} 不在第 ${legSeq} 段` };

    const actuals = this.actuals();
    const progress = this.legProgress(actuals, permit, leg);
    if (progress.exited.has(vehicleId)) return { ok: false, error: '该车已确认驶出，预留已自然结束' };
    if (member.released) return { ok: false, error: '该预留已经释放' };

    if (progress.entered.has(vehicleId)) {
      return {
        ok: false,
        error: '该车已进入本段，不能释放其预留；已进入的车在解除冲突前必须有可查的去向',
        needs: [{ unit: UNITS.duty, action: `确认 ${vehicleId} 在 ${leg.section} 的实际位置` }]
      };
    }
    const convoyEntered = permit.legs.some((item) => {
      const itemProgress = this.legProgress(actuals, permit, item);
      return itemProgress.entered.size > 0 && item.seq <= leg.seq;
    });
    const closure = this.closureFor(leg.section, this.clock());
    if (convoyEntered && closure) {
      return {
        ok: false,
        error: `闭桥广播 ${closure.id} 发生在车队已有车辆进入之后；给后卫车 ${vehicleId} 留的空档不能被上游撤掉，否则另一方向的车头会顶进来`,
        needs: [{ unit: UNITS.duty, action: '按实际进出确认桥面状态后再放行' }]
      };
    }

    // 前导车到达不等于整队都已通过：同段还有更早的成员未确认驶出时，
    // 后面成员的时段不能先释放。
    const earlierPending = leg.members.filter((item) => item.enter_ms < member.enter_ms
      && !progress.exited.has(item.vehicleId)
      && !item.released);
    if (earlierPending.length > 0) {
      return {
        ok: false,
        error: `同一段内 ${earlierPending.map((item) => item.vehicleId).join('、')} 尚未确认驶出，不能先释放后续车辆 ${vehicleId} 的时段`,
        needs: [{ unit: UNITS.duty, action: `先确认 ${earlierPending.map((item) => item.vehicleId).join('、')} 在 ${leg.section} 的进出` }]
      };
    }
    if (convoyEntered) {
      return {
        ok: false,
        error: `车队已经进入本趟行程，${vehicleId} 的预留是后续连续的保证；只能由值守点按掉队或改线处理`,
        needs: [{ unit: UNITS.transport, action: `确认 ${vehicleId} 能否掉队或改线` }]
      };
    }

    member.released = true;
    member.releasedAt_ms = this.clock();
    member.releaseReason = reason;
    this.auditEvent('reservation_released', { permit: permitId, leg: legSeq, vehicle: vehicleId, reason, by });
    return { ok: true, permit: this.permitView(permit) };
  }

  // ---------------------------------------------------------------- 视图

  /** 签发席：整趟许可、待办申请和改线选择。 */
  signingDesk() {
    const applicationViews = [...this.applications.values()]
      .filter((application) => application.status !== 'issued')
      .map((application) => this.applicationView(application));
    const proposalViews = [...this.proposals.values()]
      .filter((proposal) => proposal.status === 'proposed')
      .map((proposal) => this.proposalView(proposal));
    return {
      permits: [...this.permits.values()].map((permit) => this.permitView(permit)),
      applications: applicationViews,
      proposals: proposalViews,
      openBroadcasts: [...this.latestBroadcast.values()]
        .filter((broadcast) => broadcast.kind === 'close_bridge')
        .map((broadcast) => ({ ...broadcast })),
      changes: this.changes.map((change) => ({ id: change.id, section: change.section, kind: change.kind, begin: change.begin, end: change.end }))
    };
  }

  /**
   * 手持终端只看自己负责的那一段：允许放行的车组、依据、以及阻挡。
   * 终端与路段的对应来自该终端已上报的通行事实。
   */
  terminalQueue(terminal, { at = null } = {}) {
    const atMs = toMs(at) ?? this.clock();
    const sections = this.data.terminalSections.get(terminal);
    if (!sections || sections.size === 0) {
      return { ok: false, error: `终端 ${terminal} 还没有绑定任何路段` };
    }
    const sectionId = [...sections][0];
    const actuals = this.actuals();
    const closure = this.closureFor(sectionId, atMs);
    const occupiers = actuals.sectionOccupancy.get(sectionId)?.vehicles ?? [];

    const groups = [];
    for (const permit of this.permits.values()) {
      if (permit.status === 'cancelled' || permit.status === 'superseded') continue;
      for (const leg of permit.legs) {
        if (leg.section !== sectionId) continue;
        const progress = this.legProgress(actuals, permit, leg);
        const pending = leg.members.filter((member) => !member.released && !progress.exited.has(member.vehicleId));
        if (pending.length === 0) continue;
        const blockedReasons = [];
        if (closure) blockedReasons.push(`闭桥广播 ${closure.id} 自 ${toIso(closure.at_ms)} 起生效`);
        const holding = pending.filter((member) => progress.entered.has(member.vehicleId));
        const waiting = pending.filter((member) => !progress.entered.has(member.vehicleId));
        groups.push({
          permitId: permit.id,
          convoy: permit.convoy,
          direction: leg.direction,
          window: { id: leg.window.id, from: toIso(leg.window.from_ms), to: toIso(leg.window.to_ms), conflict: leg.window.conflict },
          vehicles: waiting.map((member) => member.vehicleId),
          alreadyInside: holding.map((member) => member.vehicleId),
          detached: pending.filter((member) => progress.detached.has(member.vehicleId)).map((member) => member.vehicleId),
          held: closure !== null,
          reasons: blockedReasons,
          basis: [
            { kind: 'permit', id: permit.id, convoy: permit.convoy },
            { kind: 'window', id: leg.window.id, section: leg.section, from: toIso(leg.window.from_ms), to: toIso(leg.window.to_ms), conflict: leg.window.conflict }
          ]
        });
      }
    }
    groups.sort((a, b) => Date.parse(a.window.from) - Date.parse(b.window.from));

    return {
      ok: true,
      terminal,
      section: sectionId,
      at: toIso(atMs),
      closure: closure ? { ...closure } : null,
      occupancy: occupiers,
      groups,
      sectionClear: occupiers.length === 0
    };
  }

  /**
   * 交班：按实际进出确认和变更公报重建待放行队列，不以预计离桥时间
   * 认定桥面可以再次发证。只有已确认驶出的车辆才会让出路段。
   */
  handover(terminal, { at = null } = {}) {
    const atMs = toMs(at) ?? this.clock();
    const sections = this.data.terminalSections.get(terminal);
    if (!sections || sections.size === 0) {
      return { ok: false, error: `终端 ${terminal} 还没有绑定任何路段` };
    }
    const sectionId = [...sections][0];
    const actuals = this.actuals();
    const closure = this.closureFor(sectionId, atMs);
    const occupancy = actuals.sectionOccupancy.get(sectionId) ?? { vehicles: [], since_ms: null };
    const changesHere = this.changes.filter((change) => change.section === sectionId);

    const queue = [];
    const usedBasis = new Set();
    for (const permit of this.permits.values()) {
      if (permit.status === 'cancelled' || permit.status === 'superseded') continue;
      for (const leg of permit.legs) {
        if (leg.section !== sectionId) continue;
        const progress = this.legProgress(actuals, permit, leg);
        const pending = leg.members.filter((member) => !member.released && !progress.exited.has(member.vehicleId));
        if (pending.length === 0) continue;

        const inside = pending.filter((member) => progress.entered.has(member.vehicleId));
        const notEntered = pending.filter((member) => !progress.entered.has(member.vehicleId));
        const held = [];
        if (closure) {
          held.push({
            kind: 'closure',
            id: closure.id,
            reason: `闭桥广播 ${closure.id} 自 ${closure.at.replace('T', ' ').replace('Z', '')} 生效，桥面不能据此再次发证`
          });
          usedBasis.add(closure.id);
        }
        for (const change of changesHere) {
          const inEffect = atMs >= change.begin_ms && atMs < change.end_ms;
          if (inEffect && notEntered.length > 0) {
            held.push({
              kind: 'change',
              id: change.id,
              reason: `变更公告 ${change.id} 期间禁止新入场，${notEntered.map((member) => member.vehicleId).join('、')} 须等公告结束`
            });
          }
          usedBasis.add(change.id);
        }
        const outsideOccupancy = occupancy.vehicles.filter((vehicleId) => !permit.vehicleIds.includes(vehicleId));
        if (outsideOccupancy.length > 0) {
          held.push({
            kind: 'occupancy',
            id: null,
            reason: `路段仍有 ${outsideOccupancy.join('、')} 未确认驶出，不能认定已清空`
          });
        }
        // 前导车到达不等于主车已经过桥：本队成员还在段内、或尚未进入的成员
        // 仍受到保护时，本段不能算作可重新放行的空档。
        if (inside.length > 0 && notEntered.length > 0) {
          held.push({
            kind: 'protected_gap',
            id: permit.id,
            reason: `${inside.map((member) => member.vehicleId).join('、')} 已在本段，给 ${notEntered.map((member) => member.vehicleId).join('、')} 留的空档受保护，不能放别的车头进来`
          });
        }

        const released = leg.members.filter((member) => member.released);
        queue.push({
          permitId: permit.id,
          convoy: permit.convoy,
          direction: leg.direction,
          window: { id: leg.window.id, from: toIso(leg.window.from_ms), to: toIso(leg.window.to_ms) },
          planned: { start: toIso(leg.start_ms), end: toIso(leg.end_ms) },
          inside: inside.map((member) => ({ vehicle: member.vehicleId, enteredAt: this.enteredAt(actuals, permit, leg, member.vehicleId) })),
          notEntered: notEntered.map((member) => member.vehicleId),
          detached: pending.filter((member) => progress.detached.has(member.vehicleId)).map((member) => member.vehicleId),
          released: released.map((member) => ({ vehicle: member.vehicleId, reason: member.releaseReason })),
          held,
          releasable: held.length === 0
        });
      }
    }
    queue.sort((a, b) => Date.parse(a.planned.start) - Date.parse(b.planned.start));

    return {
      ok: true,
      terminal,
      section: sectionId,
      at: toIso(atMs),
      basis: {
        facts: this.facts.length,
        usedIds: [...usedBasis],
        note: '待放行队列只按实际进出回执和有效公报重建；预计离桥时间不作为清空依据'
      },
      occupancy: occupancy.vehicles,
      sectionClear: occupancy.vehicles.length === 0,
      mayIssueNewPermitOnBridge: occupancy.vehicles.length === 0 && !closure,
      bridgeNote: occupancy.vehicles.length > 0
        ? `桥面仍有 ${occupancy.vehicles.join('、')} 未确认驶出，即使已过预计离桥时间也不能再次发证`
        : closure
          ? `桥面虽无车，但闭桥广播 ${closure.id} 仍有效，不能发证`
          : '桥面已按实际驶出确认清空',
      queue
    };
  }

  enteredAt(actuals, permit, leg, vehicleId) {
    const visits = actuals.visits.get(`${vehicleId}|${leg.section}`) ?? [];
    const visit = [...visits].reverse().find((item) => item.entered_ms !== null);
    return visit ? toIso(visit.entered_ms) : null;
  }

  /** 运输公司查自己的车在哪、为何没能继续。 */
  transportView(convoy) {
    const actuals = this.actuals();
    const vehicles = [...this.vehicles.values()].filter((vehicle) => vehicle.convoy === convoy);
    if (vehicles.length === 0) return { ok: false, error: `车队 ${convoy} 没有登记车辆` };
    const permits = [...this.permits.values()].filter((permit) => permit.convoy === convoy);
    const applications = [...this.applications.values()].filter((application) => application.convoy === convoy);
    return {
      ok: true,
      convoy,
      vehicles: vehicles.map((vehicle) => {
        const state = actuals.vehicles.get(vehicle.id);
        return {
          vehicle: vehicle.id,
          position: vehicle.position,
          width_mm: vehicle.width_mm,
          weight_kg: vehicle.weight_kg,
          largest_axle_kg: vehicle.largest_axle_kg,
          state: state
            ? {
              inSection: state.inSection,
              since: state.since_ms === null ? null : toIso(state.since_ms),
              atNode: state.atNode,
              detached: state.detached,
              lastEvent: state.lastEvent,
              lastSection: state.lastSection
            }
            : { inSection: null, atNode: null, detached: false, lastEvent: null }
        };
      }),
      permits: permits.map((permit) => {
        const review = permit.atRisk ?? this.continuation(permit.id);
        return {
          id: permit.id,
          status: permit.status,
          legs: permit.legs.map((leg) => ({ section: leg.section, window: leg.window.id, start: toIso(leg.start_ms), end: toIso(leg.end_ms) })),
          blocked: review.ok ? null : {
            lastStoppable: review.lastStoppable,
            failedSection: review.failedSection,
            reasons: review.reasons,
            needs: review.needs,
            mayContinue: (review.partial ?? []).map((part) => ({
              vehicles: part.vehicles,
              from: part.plan.legs[0]?.entryNode ?? null
            }))
          }
        };
      }),
      applications: applications.map((application) => ({
        id: application.id,
        status: application.status,
        feasible: application.plan?.ok ?? false,
        needs: application.plan?.ok ? [] : this.needsFrom(application.plan?.attempted ?? [])
      })),
      discrepancies: actuals.discrepancies
    };
  }

  /** 事后核对：已用路段、签发快照、旧路权证明和关键操作。 */
  auditTrail() {
    return {
      usedSections: this.audit
        .filter((row) => row.kind === 'permit_issued' || row.kind === 'proposal_accepted')
        .flatMap((row) => (row.legs ?? []).map((leg) => ({ at: row.at, permit: row.permit, section: leg.section, window: leg.window, start: leg.start, end: leg.end }))),
      oldProofs: [...this.permits.values()].map((permit) => ({
        permit: permit.id,
        status: permit.status,
        basis: permit.basis,
        history: permit.history
      })),
      changes: this.changes.map((change) => ({ ...change })),
      broadcasts: this.broadcasts.map((broadcast) => ({ ...broadcast })),
      events: this.audit
    };
  }

  /**
   * 仍在桥面上的车（没有驶出回执）以及被保护的后卫空档。供签发席在发
   * 新证前检查。
   */
  bridgeProtection(section) {
    const actuals = this.actuals();
    const occupancy = actuals.sectionOccupancy.get(section)?.vehicles ?? [];
    const protectedReservations = [];
    for (const permit of this.permits.values()) {
      for (const leg of permit.legs) {
        if (leg.section !== section) continue;
        const progress = this.legProgress(actuals, permit, leg);
        const entered = [...progress.entered];
        const pending = leg.members.filter((member) => !progress.exited.has(member.vehicleId));
        if (entered.length > 0 && pending.length > 0) {
          protectedReservations.push({
            permit: permit.id,
            convoy: permit.convoy,
            entered,
            reservedFor: pending.filter((member) => !progress.entered.has(member.vehicleId)).map((member) => member.vehicleId),
            reason: '已有车辆进入本段，其余成员的空档受保护'
          });
        }
      }
    }
    return { section, occupancy, protectedReservations };
  }
}

/**
 * 把逐次排程失败归纳成按路段的阻断说明：相交原因单独列出，缺窗口/待行区
 * 原因归到失败路段，避免把两段的原因混在一起。
 */
function summarizeBlockers(attempts) {
  const bySection = new Map();
  const ensure = (section) => {
    const key = section ?? '(整趟)';
    if (!bySection.has(key)) {
      bySection.set(key, { section: key, interference: false, reasons: [] });
    }
    return bySection.get(key);
  };
  for (const attempt of attempts) {
    if (attempt.interference) {
      (attempt.interferenceReasons ?? []).forEach((reason, index) => {
        const entry = ensure(attempt.interferenceSections?.[index] ?? attempt.section);
        entry.interference = true;
        if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
      });
    }
    const own = [];
    for (const reason of attempt.reasons ?? []) {
      if ((attempt.interferenceReasons ?? []).includes(reason)) continue;
      if (!own.includes(reason)) own.push(reason);
    }
    if (own.length === 0) continue;
    const entry = ensure(attempt.section);
    for (const reason of own) {
      if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    }
  }
  return [...bySection.values()];
}

function numberOr(value, fallback) {
  if (value !== undefined && value !== null) return Number(value);
  return fallback ?? null;
}

function reservationConflictReason(permit, leg, detail) {
  const existingWindow = permit.legs.find((item) => item.seq === leg.seq)?.window;
  const candidate = detail.window;
  const exclusive = existingWindow?.conflict === 'exclusive' || candidate?.conflict === 'exclusive';
  if (exclusive) return '独占窗口的预留时段重叠';
  const opposite = leg.direction !== detail.direction;
  if (opposite) {
    if (leg.wide || detail.wide) return '超宽车辆会在窄窗口内会车';
    return null;
  }
  if (leg.wide || detail.wide) return '超宽车辆同向时段重叠，需另排';
  return null;
}

function lastStoppableFrom({ data, permit, legStates, atMs, actuals }) {
  for (let index = legStates.length - 1; index >= 0; index -= 1) {
    const { leg, progress } = legStates[index];
    if (progress.entered.size === 0) continue;
    if (progress.exited.size === leg.members.length) continue;
    const node = data.nodes.get(leg.entryNode);
    return {
      kind: 'section',
      permit: permit.id,
      seq: leg.seq,
      section: leg.section,
      node: leg.entryNode,
      staging_limit: node?.staging_limit ?? 0,
      note: node?.staging_limit > 0
        ? '可在段内按实际位置停靠，等待后续窗口'
        : '该段入口没有待行区，段内不能停车，需在进入前决定'
    };
  }
  const first = legStates[0]?.leg;
  if (!first) return null;
  const node = data.nodes.get(first.entryNode);
  return {
    kind: 'origin',
    permit: permit.id,
    seq: 0,
    section: null,
    node: first.entryNode,
    staging_limit: node?.staging_limit ?? 0,
    note: node?.staging_limit > 0 ? '车队尚未进入本趟行程，可在起点等待' : '起点没有待行区'
  };
}

function dedupeNeeds(needs) {
  const seen = new Set();
  return needs.filter((need) => {
    const key = `${need.unit}|${need.action}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
