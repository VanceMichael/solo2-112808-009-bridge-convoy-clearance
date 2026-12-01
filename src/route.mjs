const POSITION_ORDER = { lead: 0, load: 1, rear: 2 };

export function orderVehicles(vehicles) {
  return [...vehicles].sort((a, b) => {
    const rank = (POSITION_ORDER[a.position] ?? 1) - (POSITION_ORDER[b.position] ?? 1);
    return rank !== 0 ? rank : a.id.localeCompare(b.id);
  });
}

export function sectionOption(section, direction) {
  return direction === 'forward'
    ? { section, direction, entryNode: section.from, exitNode: section.to }
    : { section, direction, entryNode: section.to, exitNode: section.from };
}

export function legsForRoute(data, routeSections, fromNode) {
  let node = fromNode;
  const legs = [];
  for (const sectionId of routeSections) {
    const section = data.sections.get(sectionId);
    if (!section) return { error: `申请路线引用了未知路段 ${sectionId}` };
    let direction = null;
    if (section.from === node) direction = 'forward';
    else if (section.to === node) direction = 'reverse';
    if (!direction) {
      return { error: `申请路线在节点 ${node} 处断开：路段 ${section.id} 并不与该节点相接` };
    }
    const option = sectionOption(section, direction);
    legs.push(option);
    node = option.exitNode;
  }
  return { legs, exitNode: node };
}

/**
 * 枚举两个节点间的简单路径（不重复经过路段），按累计行驶时长升序。
 * 每一段都带实际方向，避免把方向不明的路段拼进整趟许可。
 */
export function enumeratePaths(data, fromNode, toNode, limit = 20) {
  const sections = [...data.sections.values()];
  const results = [];
  const walk = (node, visited, legs, totalMinutes) => {
    if (results.length >= limit) return;
    if (node === toNode && legs.length > 0) {
      results.push({ legs: [...legs], runMinutes: totalMinutes });
      return;
    }
    const next = [];
    for (const section of sections) {
      if (visited.has(section.id)) continue;
      for (const direction of ['forward', 'reverse']) {
        const option = sectionOption(section, direction);
        if (option.entryNode === node) next.push(option);
      }
    }
    next.sort((a, b) => a.section.run_minutes - b.section.run_minutes || a.section.id.localeCompare(b.section.id));
    for (const option of next) {
      visited.add(option.section.id);
      legs.push(option);
      walk(option.exitNode, visited, legs, totalMinutes + option.section.run_minutes);
      legs.pop();
      visited.delete(option.section.id);
    }
  };
  walk(fromNode, new Set(), [], 0);
  return results.sort((a, b) => a.runMinutes - b.runMinutes);
}
