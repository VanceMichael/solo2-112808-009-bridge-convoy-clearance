import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { makeSourceServer } from '../sources/serve.mjs';

async function readSample(name) {
  const file = new URL(`../samples/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

const names = await readSample('index');
const samples = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await readSample(name)]))
);

test('资料端提供完整清单和原始记录', async () => {
  const server = await makeSourceServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}/feeds`;
    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), names);

    await Promise.all(names.map(async (name) => {
      const reply = await fetch(`${base}/${name}`);
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), samples[name], name);
    }));
    assert.equal((await fetch(`${base}/unknown`)).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

test('资料记录的主键与列名一致', () => {
  for (const [name, rows] of Object.entries(samples)) {
    assert.ok(rows.length > 0, name);
    const ids = new Set();
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), Object.keys(rows[0]), name);
      assert.equal(typeof row.id, 'string');
      assert.ok(!ids.has(row.id), `${name} ${row.id}`);
      ids.add(row.id);
    }
  }
});

const references = [
  [
    "road_sections",
    "from",
    "",
    "nodes",
    "id"
  ],
  [
    "road_sections",
    "to",
    "",
    "nodes",
    "id"
  ],
  [
    "windows",
    "section",
    "",
    "road_sections",
    "id"
  ],
  [
    "checkpoints",
    "section",
    "",
    "road_sections",
    "id"
  ],
  [
    "checkpoints",
    "vehicle",
    "",
    "convoy_vehicles",
    "id"
  ],
  [
    "changes",
    "section",
    "",
    "road_sections",
    "id"
  ],
  [
    "route_points",
    "convoy",
    "",
    "convoy_vehicles",
    "convoy"
  ],
  [
    "route_points",
    "section",
    "",
    "road_sections",
    "id"
  ],
  [
    "window_limits",
    "window",
    "",
    "windows",
    "id"
  ],
  [
    "vehicle_axles",
    "vehicle",
    "",
    "convoy_vehicles",
    "id"
  ]
];

test('来源中用于关联的记录编号可定位', () => {
  for (const [table, field, flag, target, key] of references) {
    const known = new Set(samples[target].map((row) => row[key]));
    for (const row of samples[table]) {
      const cell = row[field];
      const values = flag === '*' ? cell.split(',') : [cell];
      for (const value of values) {
        if (value === null && flag === '?') continue;
        assert.ok(known.has(value), `${table} ${row.id} 的 ${field} 引用无法定位`);
      }
    }
  }
});

test('原始材料保留相关记录的关联或时点', () => {
  assert.ok(Date.parse(samples.checkpoints.find((row) => row.id === 'L2').received_at) > Date.parse(samples.changes.find((row) => row.id === 'F1').begin));
});
