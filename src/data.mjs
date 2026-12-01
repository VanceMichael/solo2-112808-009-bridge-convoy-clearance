import { readFile } from 'node:fs/promises';

const DEFAULT_SOURCE_DIR = new URL('../samples/', import.meta.url);

export function parseTime(value, label = 'time') {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${label} 不是可识别的时间: ${value}`);
  return ms;
}

export function toIso(ms) {
  return new Date(ms).toISOString();
}

/** 时间既可以是 ISO 字符串，也可以是毫秒数；无效时返回 null。 */
export function toMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}


export async function loadSourceData(sourceDir = DEFAULT_SOURCE_DIR) {
  const names = JSON.parse(await readFile(new URL('index.json', sourceDir), 'utf8'));
  const entries = await Promise.all(names.map(async (name) => {
    const rows = JSON.parse(await readFile(new URL(`${name}.json`, sourceDir), 'utf8'));
    return [name, rows];
  }));
  return indexSourceData(Object.fromEntries(entries));
}

/**
 * 将来源表整理为服务使用的只读基础资料。来源记录本身保留原始形状，
 * 这里额外生成按主键索引的视图和窗口的轴荷/宽车定义。
 */
export function indexSourceData(raw) {
  const nodes = new Map(raw.nodes.map((row) => [row.id, { ...row }]));
  const sections = new Map(raw.road_sections.map((row) => [row.id, { ...row }]));

  const limitsByWindow = new Map((raw.window_limits ?? []).map((row) => [row.window, row]));
  const windows = new Map(raw.windows.map((row) => {
    const limit = limitsByWindow.get(row.id) ?? {};
    return [row.id, {
      ...row,
      axle_limit: limit.axle_limit ?? null,
      wide_threshold_mm: limit.wide_threshold_mm ?? null,
      from_ms: parseTime(row.from, `window ${row.id}.from`),
      to_ms: parseTime(row.to, `window ${row.id}.to`)
    }];
  }));

  const axleByVehicle = new Map((raw.vehicle_axles ?? []).map((row) => [row.vehicle, row.largest_axle_kg]));
  const vehicles = new Map(raw.convoy_vehicles.map((row) => [row.id, {
    ...row,
    largest_axle_kg: axleByVehicle.get(row.id) ?? null
  }]));

  const vehiclesByConvoy = new Map();
  for (const vehicle of vehicles.values()) {
    const list = vehiclesByConvoy.get(vehicle.convoy) ?? [];
    list.push(vehicle);
    vehiclesByConvoy.set(vehicle.convoy, list);
  }

  const routePointsByConvoy = new Map();
  for (const point of raw.route_points ?? []) {
    const list = routePointsByConvoy.get(point.convoy) ?? [];
    list.push(point);
    routePointsByConvoy.set(point.convoy, list);
  }
  for (const list of routePointsByConvoy.values()) {
    list.sort((a, b) => a.seq - b.seq);
  }

  const windowsBySection = new Map();
  for (const window of windows.values()) {
    const list = windowsBySection.get(window.section) ?? [];
    list.push(window);
    windowsBySection.set(window.section, list);
  }
  for (const list of windowsBySection.values()) {
    list.sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms);
  }

  const changes = (raw.changes ?? []).map((row) => ({
    ...row,
    begin_ms: parseTime(row.begin, `change ${row.id}.begin`),
    end_ms: parseTime(row.end, `change ${row.id}.end`)
  }));

  const checkpointSeeds = (raw.checkpoints ?? []).map((row) => ({
    ...row,
    observed_ms: parseTime(row.observed_at, `checkpoint ${row.id}.observed_at`),
    received_ms: parseTime(row.received_at, `checkpoint ${row.id}.received_at`)
  }));

  const terminalSections = new Map();
  const sectionTerminals = new Map();
  for (const report of checkpointSeeds) {
    const sectionsForTerminal = terminalSections.get(report.terminal) ?? new Set();
    sectionsForTerminal.add(report.section);
    terminalSections.set(report.terminal, sectionsForTerminal);

    const terminalsForSection = sectionTerminals.get(report.section) ?? new Set();
    terminalsForSection.add(report.terminal);
    sectionTerminals.set(report.section, terminalsForSection);
  }

  return {
    raw,
    nodes,
    sections,
    windows,
    windowsBySection,
    vehicles,
    vehiclesByConvoy,
    routePointsByConvoy,
    changes,
    checkpointSeeds,
    terminalSections,
    sectionTerminals
  };
}
