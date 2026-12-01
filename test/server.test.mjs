import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import { loadSourceData } from '../src/data.mjs';
import { ClearanceService } from '../src/service.mjs';
import { makeServer } from '../src/server.mjs';

const data = await loadSourceData();

async function withServer(run) {
  const service = new ClearanceService({
    data,
    seedFacts: false,
    now: () => Date.parse('2026-12-07T06:10:00Z')
  });
  const server = await makeServer({ data, service });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
}

async function post(base, path, body) {
  const reply = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: reply.status, body: await reply.json() };
}

async function get(base, path) {
  const reply = await fetch(`${base}${path}`);
  return { status: reply.status, body: await reply.json() };
}

test('HTTP：申请、签发、终端与运输视图走通一遍', async () => {
  await withServer(async (base) => {
    const health = await get(base, '/health');
    assert.equal(health.status, 200);

    const created = await post(base, '/applications', {
      convoy: 'Q43',
      origin: 'WEST',
      destination: 'EAST',
      startAt: '2026-12-07T06:16:00Z',
      latestArrivalBy: '2026-12-07T07:30:00Z',
      vehicleIds: ['C1', 'C2', 'C3']
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.application.feasible, true);
    assert.equal(created.body.application.options[0].legs.length, 2);

    const issued = await post(base, '/applications/A1/issue', {});
    assert.equal(issued.status, 200);
    assert.equal(issued.body.permit.legs.map((leg) => leg.section).join(','), 'N1,N2');

    const queue = await get(base, '/terminals/Term01/queue');
    assert.equal(queue.status, 200);
    assert.equal(queue.body.section, 'N2');
    assert.equal(queue.body.groups.length, 1);

    const transport = await get(base, '/transport/Q43');
    assert.equal(transport.status, 200);
    assert.equal(transport.body.vehicles.length, 3);

    const desk = await get(base, '/desk');
    assert.equal(desk.body.permits.length, 1);
    assert.equal((await get(base, '/no-such-route')).status, 404);
    assert.equal((await fetch(`${base}/applications`, { method: 'PUT' })).status, 405);
  });
});

test('HTTP：拒绝无效申请并返回可读原因', async () => {
  await withServer(async (base) => {
    const bad = await post(base, '/applications', {
      convoy: 'Q43',
      origin: 'WEST',
      destination: 'WEST',
      startAt: '2026-12-07T06:16:00Z'
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /起点与终点相同/);

    const missing = await post(base, '/applications', {
      convoy: 'Q43',
      origin: 'WEST',
      destination: 'EAST',
      startAt: 'not-a-time',
      vehicleIds: ['C1']
    });
    assert.equal(missing.status, 400);
  });
});
