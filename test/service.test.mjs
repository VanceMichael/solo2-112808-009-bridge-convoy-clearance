import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import { loadSourceData, toIso } from '../src/data.mjs';
import { ClearanceService } from '../src/service.mjs';
import { planOptions, tryScheduleLeg } from '../src/itinerary.mjs';
import { orderVehicles } from '../src/route.mjs';

const T = (iso) => Date.parse(iso);

const data = await loadSourceData();

function makeService({ seedFacts = false, at = '2026-12-07T06:10:00Z' } = {}) {
  let clockMs = T(at);
  const service = new ClearanceService({
    data,
    seedFacts,
    now: () => clockMs
  });
  return {
    service,
    setClock(iso) { clockMs = T(iso); },
    advance(ms) { clockMs += ms; }
  };
}

function q43(extra = {}) {
  return {
    convoy: 'Q43',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:16:00Z',
    latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C1', 'C2', 'C3'],
    ...extra
  };
}

test('整趟排程逐段连续，且每位成员落在同一窗口内', () => {
  const planned = planOptions({
    data,
    startMs: T('2026-12-07T06:16:00Z'),
    originNode: 'WEST',
    destinationNode: 'EAST',
    vehicles: ['C1', 'C2', 'C3'].map((id) => data.vehicles.get(id))
  });
  assert.equal(planned.ok, true);
  const option = planned.options[0];
  assert.deepEqual(option.legs.map((leg) => leg.section), ['N1', 'N2']);
  assert.equal(option.legs[0].exitNode, option.legs[1].entryNode);
  for (const leg of option.legs) {
    for (const member of leg.members) {
      assert.ok(member.enter_ms >= leg.window.from_ms, '进入不早于窗口');
      assert.ok(member.exit_ms <= leg.window.to_ms, '驶出不晚于窗口');
    }
    // 每段都是前导车先入、后卫车后入。
    assert.deepEqual(leg.members.map((member) => member.vehicleId), ['C1', 'C2', 'C3']);
    assert.ok(leg.members[0].enter_ms < leg.members[1].enter_ms);
    assert.ok(leg.members[1].enter_ms < leg.members[2].enter_ms);
  }
});

test('不允许把两段互不相接的合法分段拼成整趟许可', () => {
  // N1、N2 各自有可用窗口，但 N2 的 window 结束后没有任何反向段能接到 EAST。
  const planned = planOptions({
    data,
    startMs: T('2026-12-07T07:11:00Z'),
    originNode: 'WEST',
    destinationNode: 'EAST',
    vehicles: ['C1', 'C2', 'C3'].map((id) => data.vehicles.get(id))
  });
  assert.equal(planned.ok, false);
  assert.match(planned.reason, /没有/);
});

test('路线在节点处断开时拒绝排程', () => {
  const planned = planOptions({
    data,
    startMs: T('2026-12-07T06:16:00Z'),
    originNode: 'WEST',
    destinationNode: 'EAST',
    vehicles: ['C1'].map((id) => data.vehicles.get(id)),
    routeSections: ['N1', 'N4']
  });
  assert.equal(planned.ok, false);
  assert.match(planned.reason, /断开|相接/);
});

test('超宽载货车过不了窄于车宽的路段', () => {
  // C2 车宽 4130mm，N2 限宽 4200mm 可通过；人为缩窄后拒绝。
  const narrow = { ...data.sections.get('N2'), width_mm: 4000 };
  const planned = planOptions({
    data: { ...data, sections: new Map(data.sections).set('N2', narrow) },
    startMs: T('2026-12-07T06:16:00Z'),
    originNode: 'WEST',
    destinationNode: 'EAST',
    vehicles: ['C1', 'C2', 'C3'].map((id) => data.vehicles.get(id))
  });
  assert.equal(planned.ok, false);
  assert.match(JSON.stringify(planned.attempted), /车宽 4130mm 超过路段限宽 4000mm/);
});

test('待行区不足时不能整队停在无待行区的入口', () => {
  // PIER 的 staging_limit 为 0；若车队到得早只能在入口等，应被拒绝。
  const planned = planOptions({
    data,
    startMs: T('2026-12-07T06:16:00Z'),
    originNode: 'EAST',
    destinationNode: 'WEST',
    vehicles: ['C1', 'C2', 'C3'].map((id) => data.vehicles.get(id)),
    routeSections: ['N2', 'N1']
  });
  assert.equal(planned.ok, false);
  assert.match(JSON.stringify(planned.attempted), /没有可用的 reverse 窗口/);
});

test('公告开始前已进入本段的成员按原空档走完', () => {
  const section = data.sections.get('N2');
  const window = data.windows.get('W2');
  const ordered = orderVehicles(['C1', 'C2', 'C3'].map((id) => data.vehicles.get(id)));
  const changes = [{
    id: 'F1',
    section: 'N2',
    kind: 'stop_new_starts',
    begin_ms: T('2026-12-07T06:34:00Z'),
    end_ms: T('2026-12-07T06:56:00Z')
  }];
  const scheduled = tryScheduleLeg({
    section,
    window,
    ordered,
    readyTimes: [T('2026-12-07T06:30:00Z'), T('2026-12-07T06:30:00Z'), T('2026-12-07T06:30:00Z')],
    gapMs: 2 * 60_000,
    changes,
    isFirstLeg: false,
    entryNode: 'PIER',
    stagingLimit: 0,
    enteredBeforeMs: T('2026-12-07T06:30:00Z')
  });
  assert.equal(scheduled.ok, true, scheduled.problems?.join('；'));
  assert.deepEqual(scheduled.shifts, []);
  // 后卫车的空档没有被公告推迟，也没有被撤回给反向车队。
  assert.equal(toIso(scheduled.members[2].enter_ms), '2026-12-07T06:34:00.000Z');
});

test('申请与签发：签发后的承诺保留，后到申请不能覆盖', () => {
  const { service } = makeService();
  const submitted = service.submitApplication(q43());
  assert.equal(submitted.ok, true);
  assert.equal(submitted.application.feasible, true);

  const issued = service.issuePermit(submitted.application.id);
  assert.equal(issued.ok, true);
  assert.deepEqual(issued.permit.legs.map((leg) => leg.section), ['N1', 'N2']);
  const firstStart = issued.permit.legs[0].start;
  const later = service.submitApplication({
    convoy: 'Q47',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:16:00Z',
    latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C4']
  });
  assert.equal(later.ok, true);
  assert.equal(later.application.feasible, false);
  assert.match(JSON.stringify(later.application.blockers), /与已签发许可 P\d+/);

  // 已签发许可的时段不被后来申请改写。
  assert.equal(toIso(service.permits.get(issued.permit.id).legs[0].start_ms), firstStart);
  assert.equal(firstStart, '2026-12-07T06:16:00.000Z');
});

test('改线提议须运输负责人接受后才形成承诺', () => {
  const { service } = makeService();
  const submitted = service.submitApplication(q43());
  service.issuePermit(submitted.application.id);

  const second = service.submitApplication({
    convoy: 'Q47',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:16:00Z',
    latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C4']
  });

  const reroute = service.proposeReroute(second.application.id, { by: 'dispatch' });
  assert.equal(reroute.ok, false, '狭窄窗口下没有可行改线时应明确说明');
  assert.ok(Array.isArray(reroute.needs));

  const rejected = service.acceptProposal('R999', { by: '运输负责人' });
  assert.equal(rejected.ok, false);
});

test('绕行或拆分的提议在具备窗口时成立，且只有运输负责人接受才生效', () => {
  const { service } = makeService();
  // 给 N3、N4 补上可用窗口，让 Q47 能绕行 SIDING。
  service.updateWindow('W4', { from: '2026-12-07T06:36:00Z' }, { by: 'road_authority' });
  service.windows.set('W5', {
    ...data.windows.get('W4'),
    id: 'W5',
    section: 'N3',
    direction: 'forward',
    from: '2026-12-07T06:10:00Z',
    to: '2026-12-07T06:40:00Z',
    from_ms: T('2026-12-07T06:10:00Z'),
    to_ms: T('2026-12-07T06:40:00Z'),
    conflict: 'wide_only'
  });

  const submitted = service.submitApplication(q43({ startAt: '2026-12-07T06:12:00Z' }));
  assert.equal(submitted.application.feasible, true);
  service.issuePermit(submitted.application.id);

  const second = service.submitApplication({
    convoy: 'Q47',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:12:00Z',
    latestArrivalBy: '2026-12-07T07:50:00Z',
    vehicleIds: ['C4']
  });
  const reroute = service.proposeReroute(second.application.id, { by: 'dispatch' });
  assert.equal(reroute.ok, true, JSON.stringify(reroute));
  assert.equal(reroute.proposal.status, 'proposed');
  assert.equal(service.permits.size, 1, '接受前不产生新许可');

  const wrongSigner = service.acceptProposal(reroute.proposal.id, { by: 'signing_desk' });
  assert.equal(wrongSigner.ok, false);

  const accepted = service.acceptProposal(reroute.proposal.id, { by: '运输负责人' });
  assert.equal(accepted.ok, true);
  assert.equal(service.permits.size, 2);
  const newLegs = accepted.permits[0].legs.map((leg) => leg.section);
  assert.deepEqual(newLegs, ['N3', 'N4']);
});

test('拆成先后两队：覆盖全部车辆、两队各自连通', () => {
  const { service } = makeService({ at: '2026-12-07T06:09:00Z' });
  service.updateWindow('W4', { from: '2026-12-07T06:36:00Z' }, { by: 'road_authority' });
  const submitted = service.submitApplication({
    convoy: 'Q43',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:12:00Z',
    latestArrivalBy: '2026-12-07T08:00:00Z',
    vehicleIds: ['C1', 'C2', 'C3']
  });
  assert.equal(submitted.application.feasible, true);
  service.issuePermit(submitted.application.id);

  const second = service.submitApplication({
    convoy: 'Q47',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:12:00Z',
    latestArrivalBy: '2026-12-07T07:50:00Z',
    vehicleIds: ['C4']
  });
  const split = service.proposeSplit(second.application.id, [['C4']], { by: 'dispatch' });
  assert.equal(split.ok, false, '一队不构成拆分');

  // 把 Q47 的表单拆成两队仍必须覆盖全部车辆。
  const incomplete = service.proposeSplit(second.application.id, [['C4'], ['C1']], { by: 'dispatch' });
  assert.equal(incomplete.ok, false);
});

test('拆成先后两队：后一队避开前一队时段，接受后各签发一张许可', () => {
  const { service } = makeService({ at: '2026-12-07T06:09:00Z' });
  // 路权部门为桥面通道补开一段连续窗口，两队可以在同一通道上先后走。
  for (const [id, section] of [['W5', 'N1'], ['W6', 'N2']]) {
    const published = service.publishWindow({
      id,
      section,
      direction: 'forward',
      from: '2026-12-07T06:50:00Z',
      to: '2026-12-07T08:00:00Z',
      conflict: 'wide_only',
      axle_limit: 12500,
      wide_threshold_mm: 3050
    });
    assert.equal(published.ok, true, JSON.stringify(published));
  }
  service.updateWindow('W4', { from: '2026-12-07T06:36:00Z' }, { by: 'road_authority' });

  // 指定同一条桥面通道，两队只能先后使用，不能各走各的。
  const submitted = service.submitApplication({
    convoy: 'Q43',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:12:00Z',
    latestArrivalBy: '2026-12-07T08:00:00Z',
    vehicleIds: ['C1', 'C2', 'C3'],
    route: ['N1', 'N2']
  });
  assert.equal(submitted.application.feasible, true);

  const split = service.proposeSplit(submitted.application.id, [['C1', 'C2'], ['C3']], { by: 'dispatch' });
  assert.equal(split.ok, true, JSON.stringify(split));
  const [firstPart, secondPart] = split.proposal.parts;
  const firstEnd = Math.max(...firstPart.legs.map((leg) => Date.parse(leg.end)));
  const secondStart = Math.min(...secondPart.legs.map((leg) => Date.parse(leg.start)));
  assert.ok(firstEnd <= secondStart, '后一队要等前一队让出同一桥面通道');
  // 两队都走完整趟，且覆盖全部车辆。
  assert.deepEqual(firstPart.legs.map((leg) => leg.section), ['N1', 'N2']);
  assert.deepEqual(secondPart.legs.map((leg) => leg.section), ['N1', 'N2']);
  assert.deepEqual(
    [...firstPart.vehicleIds, ...secondPart.vehicleIds].sort(),
    ['C1', 'C2', 'C3']
  );

  const accepted = service.acceptProposal(split.proposal.id, { by: '运输负责人' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.permits.length, 2);
  assert.deepEqual(accepted.permits.map((permit) => permit.vehicleIds), [['C1', 'C2'], ['C3']]);
});

test('迟到更正以同一终端设备序号的最新回执为准', () => {
  const { service } = makeService({ seedFacts: true });
  const before = service.actuals();
  // 前导车 C1 已确认驶出，主车 C2 仍在桥面。
  assert.equal(before.vehicles.get('C1').inSection, null);
  assert.equal(before.vehicles.get('C2').inSection, 'N2');

  // 同一终端同一序号重发，更正为 C3 已于 06:32 进入。
  const corrected = service.recordCheckpoint({
    id: 'L2b',
    section: 'N2',
    terminal: 'Term01',
    device_seq: 103,
    vehicle: 'C3',
    event: 'entered',
    observed_at: '2026-12-07T06:32:00Z',
    received_at: '2026-12-07T06:40:00Z'
  });
  assert.equal(corrected.ok, true);
  const after = service.actuals();
  assert.equal(after.vehicles.get('C3').inSection, 'N2');
  // 旧回执不再产生 C2 的进入状态，也不把两条回执叠加成两次通行。
  assert.equal(after.vehicles.has('C2'), false);
});

test('前导车驶出后桥面仍有主车，不能据此再次发证', () => {
  const { service } = makeService({ seedFacts: true, at: '2026-12-07T06:46:00Z' });
  const submitted = service.submitApplication(q43());
  assert.equal(submitted.application.feasible, true);
  const issued = service.issuePermit(submitted.application.id);

  const handover = service.handover('Term02');
  assert.equal(handover.ok, true);
  assert.deepEqual(handover.occupancy, ['C2']);
  assert.equal(handover.sectionClear, false);
  assert.equal(handover.mayIssueNewPermitOnBridge, false);
  assert.match(handover.bridgeNote, /C2/);

  // 已过预计离桥时间也不行：C2 在计划里最迟 06:47 驶出，但计划不是事实。
  const later = service.handover('Term02', { at: T('2026-12-07T06:59:00Z') });
  assert.equal(later.sectionClear, false);

  // 只有确认驶出后才清空。
  service.recordCheckpoint({
    id: 'L9',
    section: 'N2',
    terminal: 'Term02',
    device_seq: 20,
    vehicle: 'C2',
    event: 'exited',
    observed_at: '2026-12-07T07:02:00Z',
    received_at: '2026-12-07T07:02:00Z'
  });
  const cleared = service.handover('Term02');
  assert.equal(cleared.sectionClear, true);
  assert.equal(cleared.mayIssueNewPermitOnBridge, false === false); // 清空后才可再发证
  assert.equal(cleared.mayIssueNewPermitOnBridge, true);
  assert.ok(service.permits.get(issued.permit.id));
});

test('闭桥广播晚于主车进入时，不能撤掉后卫车空档让反向车头顶进来', () => {
  const { service } = makeService({ seedFacts: true, at: '2026-12-07T06:46:00Z' });
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);
  service.postBroadcast({
    kind: 'close_bridge',
    section: 'N2',
    at: '2026-12-07T06:46:00Z',
    note: '闭桥广播'
  });

  const release = service.releaseReservation(issued.permit.id, {
    legSeq: 2,
    vehicleId: 'C3',
    by: 'duty'
  });
  assert.equal(release.ok, false);
  assert.match(release.error, /闭桥广播|空档/);

  // 反向窗口 W3 从 06:54 起，此时桥面仍有 C2，不能按已清空受理。
  const reverse = service.submitApplication({
    convoy: 'Q47',
    origin: 'EAST',
    destination: 'WEST',
    startAt: '2026-12-07T06:54:00Z',
    latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C4']
  });
  assert.equal(reverse.application.feasible, false);
  assert.match(JSON.stringify(reverse.application.blockers), /未确认驶出|闭桥广播/);
});

test('终端只看到自己那一段和允许放行的车组', () => {
  const { service } = makeService({ at: '2026-12-07T06:20:00Z' });
  const submitted = service.submitApplication(q43());
  service.issuePermit(submitted.application.id);

  const queue = service.terminalQueue('Term01');
  assert.equal(queue.ok, true);
  assert.equal(queue.section, 'N2');
  assert.equal(queue.groups.length, 1);
  assert.deepEqual(queue.groups[0].vehicles, ['C1', 'C2', 'C3']);
  assert.ok(queue.groups[0].basis.some((item) => item.kind === 'window' && item.id === 'W2'));
  assert.ok(!JSON.stringify(queue).includes('W1'), '不应泄露其它段的窗口');

  const unknown = service.terminalQueue('Term99');
  assert.equal(unknown.ok, false);
});

test('窗口更改后给出最后可停位置和仍欠的单位', () => {
  const { service, setClock } = makeService({ at: '2026-12-07T06:20:00Z' });
  const submitted = service.submitApplication(q43({ startAt: '2026-12-07T06:14:00Z' }));
  assert.equal(submitted.application.feasible, true);
  const issued = service.issuePermit(submitted.application.id);

  // 车队已进入 N2，随后 N2 的窗口被缩到不够后卫车走完。
  service.recordCheckpoint({
    id: 'X1', section: 'N1', terminal: 'Term01', device_seq: 200,
    vehicle: 'C1', event: 'exited',
    observed_at: '2026-12-07T06:40:00Z', received_at: '2026-12-07T06:40:00Z'
  });
  service.recordCheckpoint({
    id: 'X2', section: 'N2', terminal: 'Term01', device_seq: 201,
    vehicle: 'C1', event: 'entered',
    observed_at: '2026-12-07T06:41:00Z', received_at: '2026-12-07T06:41:00Z'
  });
  setClock('2026-12-07T06:42:00Z');
  const updated = service.updateWindow('W2', { to: '2026-12-07T06:52:00Z' }, { by: 'road_authority' });
  assert.equal(updated.ok, true);
  assert.ok(updated.affected.length >= 1);

  const review = updated.affected[0].review;
  assert.equal(review.ok, false);
  assert.ok(review.lastStoppable, '应给出最后可停位置');
  assert.ok(review.lastStoppable.section === 'N2' || review.lastStoppable.node, '最后可停位置应可查');
  assert.ok(Array.isArray(review.needs) && review.needs.length > 0, '应指出还欠哪个单位');

  const transport = service.transportView('Q43');
  assert.equal(transport.ok, true);
  const blocked = transport.permits.find((permit) => permit.blocked);
  assert.ok(blocked, '运输人应能看到为什么没能继续');
  assert.ok(blocked.blocked.lastStoppable);
});

test('变更公告令后续段走不到时，可让掉队车单独走，且须运输负责人确认', () => {
  const { service } = makeService({ at: '2026-12-07T06:20:00Z' });
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);

  // 后卫车还停在上游第一段，未随主车进入下一段，报告掉队。
  service.recordCheckpoint({
    id: 'Y0', section: 'N1', terminal: 'Term01', device_seq: 298,
    vehicle: 'C3', event: 'entered',
    observed_at: '2026-12-07T06:20:00Z', received_at: '2026-12-07T06:20:00Z'
  });
  service.recordCheckpoint({
    id: 'Y1', section: 'N1', terminal: 'Term01', device_seq: 299,
    vehicle: 'C3', event: 'left_behind',
    observed_at: '2026-12-07T06:21:00Z', received_at: '2026-12-07T06:21:00Z'
  });
  const detached = service.proposeDetached(issued.permit.id, 'C3', {
    by: 'dispatch',
    startAt: '2026-12-07T06:26:00Z'
  });
  assert.equal(detached.ok, true, JSON.stringify(detached));
  assert.equal(detached.proposal.requiresAcceptanceBy, '运输负责人');

  const wrong = service.acceptProposal(detached.proposal.id, { by: 'dispatch' });
  assert.equal(wrong.ok, false);
  const accepted = service.acceptProposal(detached.proposal.id, { by: '运输负责人' });
  assert.equal(accepted.ok, true);
});

test('相交申请：反向窗口落在已签发预留内时，已签发方的承诺保持有效', () => {
  const { service } = makeService({ at: '2026-12-07T06:10:00Z' });
  // 反向窗口完全落在 Q43 已占用的 N1 时段里，反向车队绕不开。
  assert.equal(service.publishWindow({
    id: 'W8', section: 'N1', direction: 'reverse',
    from: '2026-12-07T06:18:00Z', to: '2026-12-07T06:34:00Z',
    conflict: 'exclusive', axle_limit: 13000, wide_threshold_mm: 3050
  }).ok, true);

  const forward = service.submitApplication(q43({ startAt: '2026-12-07T06:16:00Z' }));
  assert.equal(forward.application.feasible, true);
  const issued = service.issuePermit(forward.application.id);
  assert.equal(issued.ok, true);
  const reserved = issued.permit.legs.find((leg) => leg.section === 'N1');

  const reverse = service.submitApplication({
    convoy: 'Q47',
    origin: 'PIER',
    destination: 'WEST',
    startAt: '2026-12-07T06:18:00Z',
    latestArrivalBy: '2026-12-07T07:40:00Z',
    vehicleIds: ['C4'],
    route: ['N1']
  });
  assert.equal(reverse.application.feasible, false);
  assert.match(JSON.stringify(reverse.application.blockers), /与已签发许可/);

  // 已签发许可的时段原样保留。
  assert.equal(toIso(service.permits.get(issued.permit.id).legs[0].end_ms), reserved.end);
});

test('窄车反向相遇在 wide_only 窗口不构成冲突，宽车则构成', () => {
  const { service } = makeService({ at: '2026-12-07T06:10:00Z' });
  assert.equal(service.publishWindow({
    id: 'W8', section: 'N1', direction: 'reverse',
    from: '2026-12-07T06:20:00Z', to: '2026-12-07T06:50:00Z',
    conflict: 'wide_only', axle_limit: 13000, wide_threshold_mm: 3050
  }).ok, true);

  // 前导车 C1（2230mm，不超宽）正向先进 N1。
  const narrow = service.submitApplication({
    convoy: 'Q43', origin: 'WEST', destination: 'PIER',
    startAt: '2026-12-07T06:16:00Z', latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C1'], route: ['N1']
  });
  assert.equal(narrow.application.feasible, true);
  assert.equal(service.issuePermit(narrow.application.id).ok, true);

  // 另一辆窄车 C3 反向进同一段，wide_only 窗口不拦。
  const other = service.submitApplication({
    convoy: 'Q43', origin: 'PIER', destination: 'WEST',
    startAt: '2026-12-07T06:20:00Z', latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C3'], route: ['N1']
  });
  assert.equal(other.application.feasible, true, JSON.stringify(other.application.blockers));

  // 载货车 C2（4130mm）反向进同一段，同一窗口必须按超宽会车拦下。
  const wide = service.submitApplication({
    convoy: 'Q43', origin: 'PIER', destination: 'WEST',
    startAt: '2026-12-07T06:20:00Z', latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicleIds: ['C2'], route: ['N1']
  });
  assert.equal(wide.application.feasible, false);
  assert.match(JSON.stringify(wide.application.blockers), /超宽车辆.*会车/);
});

test('主车在桥面、后卫车未进段时，续排只对桥上的车给出可行去向', () => {
  const { service } = makeService({ seedFacts: true, at: '2026-12-07T06:44:00Z' });
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);
  assert.equal(issued.ok, true);

  const review = service.continuation(issued.permit.id, { at: T('2026-12-07T06:44:00Z') });
  assert.equal(review.ok, false);
  // 桥面主车 C2 可以继续；后卫车 C3 还停在起点，N1 的窗口已不够它走完。
  assert.deepEqual(review.partial.map((part) => part.vehicles), [['C2']]);
  assert.ok(review.partial[0].plan.legs.every((leg) => leg.section === 'N2'));
  assert.equal(review.failedSection, 'N1');
  assert.ok(review.needs.some((need) => need.unit === '路权部门'));

  const transport = service.transportView('Q43');
  const blocked = transport.permits[0].blocked;
  assert.deepEqual(blocked.mayContinue, [{ vehicles: ['C2'], from: 'PIER' }]);
});

test('交班队列把桥面已进入与实际空档都列为受保护', () => {
  const { service } = makeService({ seedFacts: true, at: '2026-12-07T06:44:00Z' });
  const submitted = service.submitApplication(q43());
  service.issuePermit(submitted.application.id);

  const handover = service.handover('Term02');
  assert.equal(handover.queue.length, 1);
  const entry = handover.queue[0];
  assert.deepEqual(entry.inside.map((item) => item.vehicle), ['C2']);
  assert.deepEqual(entry.notEntered, ['C3']);
  const kinds = entry.held.map((hold) => hold.kind);
  assert.ok(kinds.includes('protected_gap'));
  assert.ok(kinds.includes('change'));
  assert.equal(entry.releasable, false);
});

test('闭桥广播阻断排程，重开后恢复；重开不改变已用路段的记录', () => {
  const { service, setClock } = makeService({ at: '2026-12-07T06:10:00Z' });
  const closed = service.postBroadcast({ kind: 'close_bridge', section: 'N2', at: '2026-12-07T06:20:00Z' });
  assert.equal(closed.ok, true);

  const blocked = service.submitApplication(q43());
  assert.equal(blocked.application.feasible, false);
  assert.match(JSON.stringify(blocked.application.blockers), /闭桥广播/);

  setClock('2026-12-07T06:21:00Z');
  assert.equal(service.postBroadcast({ kind: 'reopen', section: 'N2', at: '2026-12-07T06:21:00Z' }).ok, true);
  const reopened = service.submitApplication(q43());
  assert.equal(reopened.application.feasible, true);

  const trail = service.auditTrail();
  assert.deepEqual(trail.broadcasts.map((item) => item.kind), ['close_bridge', 'reopen']);
});

test('晚于重开的闭桥广播不会覆盖更新的重开', () => {
  const { service, setClock } = makeService({ at: '2026-12-07T06:10:00Z' });
  service.postBroadcast({ kind: 'close_bridge', section: 'N2', at: '2026-12-07T06:20:00Z' });
  setClock('2026-12-07T06:21:00Z');
  service.postBroadcast({ kind: 'reopen', section: 'N2', at: '2026-12-07T06:21:00Z' });
  // 一条迟到的旧闭桥广播（生效时点更早）不应重新关闭桥面。
  service.postBroadcast({ kind: 'close_bridge', section: 'N2', at: '2026-12-07T06:19:00Z' });
  assert.equal(service.submitApplication(q43()).application.feasible, true);
});

test('前序车辆确认驶出后可释放后卫车预留，但更早未驶出的车仍会阻止', () => {
  const { service } = makeService({ at: '2026-12-07T06:10:00Z' });
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);

  // C1、C2 尚未确认驶出时，C3 的时段不能被先释放。
  const early = service.releaseReservation(issued.permit.id, { legSeq: 1, vehicleId: 'C3' });
  assert.equal(early.ok, false);
  assert.match(early.error, /尚未确认驶出/);

  for (const [id, vehicle, at] of [
    ['R1', 'C1', '2026-12-07T06:28:00Z'],
    ['R2', 'C2', '2026-12-07T06:30:00Z']
  ]) {
    service.recordCheckpoint({
      id, section: 'N1', terminal: 'Term01', device_seq: 500 + Number(id.slice(1)),
      vehicle, event: 'exited', observed_at: at, received_at: at
    });
  }
  const released = service.releaseReservation(issued.permit.id, {
    legSeq: 1, vehicleId: 'C3', reason: '后卫车掉队，改由掉队程序处理'
  });
  assert.equal(released.ok, true);
  const member = service.permits.get(issued.permit.id).legs[0].members.find((item) => item.vehicleId === 'C3');
  assert.equal(member.released, true);
  // 释放记入审计，旧记录仍可事后核对。
  assert.ok(service.auditTrail().events.some((row) => row.kind === 'reservation_released'));
});

test('已进入本段的车不能释放预留，必须留下可查去向', () => {
  const { service } = makeService({ seedFacts: true, at: '2026-12-07T06:44:00Z' });
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);
  const release = service.releaseReservation(issued.permit.id, { legSeq: 2, vehicleId: 'C2' });
  assert.equal(release.ok, false);
  assert.match(release.error, /已进入本段/);
  assert.equal(release.needs[0].unit, '值守单位');
});

test('申请校验失败不会留下半套车辆资料', () => {
  const { service } = makeService({ at: '2026-12-07T06:10:00Z' });
  const before = { ...service.vehicles.get('C2') };
  const rejected = service.submitApplication({
    convoy: 'Q43',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:16:00Z',
    vehicles: [{ id: 'C2', width_mm: 0, weight_kg: 1000 }]
  });
  assert.equal(rejected.ok, false);
  assert.deepEqual(service.vehicles.get('C2'), before);
  assert.equal(service.applications.size, 0);
});

test('申请申报的车辆参数会用于排程，缺轴荷会在窗口核对时拦下', () => {
  const { service } = makeService({ at: '2026-12-07T06:10:00Z' });
  const overweight = service.submitApplication({
    convoy: 'Q43',
    origin: 'WEST',
    destination: 'EAST',
    startAt: '2026-12-07T06:16:00Z',
    latestArrivalBy: '2026-12-07T07:30:00Z',
    vehicles: [{ id: 'C2', position: 'load', width_mm: 4130, weight_kg: 90000, largest_axle_kg: 10000 }],
    vehicleIds: ['C2']
  });
  assert.equal(overweight.application.feasible, false);
  assert.match(JSON.stringify(overweight.application.blockers), /超过路段限重/);
});

test('同一提议不能重复接受，避免重复签发', () => {
  const { service } = makeService({ at: '2026-12-07T06:09:00Z' });
  for (const [id, section] of [['W5', 'N1'], ['W6', 'N2']]) {
    service.publishWindow({
      id, section, direction: 'forward',
      from: '2026-12-07T06:50:00Z', to: '2026-12-07T08:00:00Z',
      conflict: 'wide_only', axle_limit: 12500, wide_threshold_mm: 3050
    });
  }
  service.updateWindow('W4', { from: '2026-12-07T06:36:00Z' }, { by: 'road_authority' });

  const submitted = service.submitApplication({
    convoy: 'Q43', origin: 'WEST', destination: 'EAST',
    startAt: '2026-12-07T06:12:00Z', latestArrivalBy: '2026-12-07T08:00:00Z',
    vehicleIds: ['C1', 'C2', 'C3'], route: ['N1', 'N2']
  });
  const split = service.proposeSplit(submitted.application.id, [['C1', 'C2'], ['C3']], { by: 'dispatch' });
  assert.equal(split.ok, true);

  assert.equal(service.acceptProposal(split.proposal.id, { by: '运输负责人' }).ok, true);
  const again = service.acceptProposal(split.proposal.id, { by: '运输负责人' });
  assert.equal(again.ok, false);
  assert.match(again.error, /已被处理/);
  assert.equal(service.permits.size, 2);
});

test('已用路段与旧路权证明保留给事后核对', () => {
  const { service } = makeService();
  const submitted = service.submitApplication(q43());
  const issued = service.issuePermit(submitted.application.id);
  service.updateWindow('W2', { to: '2026-12-07T07:05:00Z' }, { by: 'road_authority' });

  const trail = service.auditTrail();
  assert.ok(trail.usedSections.some((row) => row.section === 'N1' && row.permit === issued.permit.id));
  const proof = trail.oldProofs.find((item) => item.permit === issued.permit.id);
  assert.equal(proof.basis.windows.find((window) => window.id === 'W2').to, '2026-12-07T07:10:00.000Z');
  assert.ok(trail.events.some((row) => row.kind === 'window_updated'));
});

test('签发席看到整趟许可和改线选择，待办申请不在已签发列表', () => {
  const { service } = makeService();
  const submitted = service.submitApplication(q43());
  const deskBefore = service.signingDesk();
  assert.equal(deskBefore.applications.length, 1);
  assert.equal(deskBefore.permits.length, 0);

  service.issuePermit(submitted.application.id);
  const deskAfter = service.signingDesk();
  assert.equal(deskAfter.applications.length, 0);
  assert.equal(deskAfter.permits.length, 1);
  assert.equal(deskAfter.permits[0].legs.length, 2);
});
