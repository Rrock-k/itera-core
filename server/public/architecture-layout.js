'use strict';

((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.IteraArchitectureLayout = api;
})(typeof globalThis === 'undefined' ? null : globalThis, () => {
  const COLUMN_STEP = 360;
  const ROW_STEP = 116;
  const PADDING_X = 72;
  const PADDING_Y = 72;
  const DEFAULT_WIDTH = 220;
  const DEFAULT_HEIGHT = 68;

  function stableId(value) {
    return String(value?.id || '');
  }

  function nodeSize(node) {
    const label = String(node?.label || node?.id || '');
    const kind = String(node?.kind || '');
    const width = Math.min(270, Math.max(DEFAULT_WIDTH, 176 + label.length * 3));
    const height = node?.id === 'server-gate' || kind.includes('source of truth') ? 82 : DEFAULT_HEIGHT;
    return { width, height };
  }

  function graphRanks(nodes, edges) {
    const ids = nodes.map(stableId).filter(Boolean);
    const idSet = new Set(ids);
    const rank = new Map(ids.map((id) => [id, 0]));
    const indegree = new Map(ids.map((id) => [id, 0]));
    const outgoing = new Map(ids.map((id) => [id, []]));

    for (const edge of edges) {
      const from = String(edge?.from || '');
      const to = String(edge?.to || '');
      if (!idSet.has(from) || !idSet.has(to) || from === to) continue;
      outgoing.get(from).push(to);
      indegree.set(to, indegree.get(to) + 1);
    }

    const queue = ids.filter((id) => indegree.get(id) === 0).sort();
    const visited = new Set();
    while (queue.length) {
      const id = queue.shift();
      visited.add(id);
      for (const to of outgoing.get(id)) {
        rank.set(to, Math.max(rank.get(to), rank.get(id) + 1));
        indegree.set(to, indegree.get(to) - 1);
        if (indegree.get(to) === 0) {
          queue.push(to);
          queue.sort();
        }
      }
    }

    const remaining = ids.filter((id) => !visited.has(id)).sort();
    for (const id of remaining) rank.set(id, Math.max(0, rank.get(id)));
    return rank;
  }

  function expandedLayers(nodes, edges, ranks) {
    const layers = new Map();
    const chains = new Map();
    const incoming = new Map();
    const outgoing = new Map();

    const add = (rank, item) => {
      if (!layers.has(rank)) layers.set(rank, []);
      layers.get(rank).push(item);
      if (!incoming.has(item.key)) incoming.set(item.key, []);
      if (!outgoing.has(item.key)) outgoing.set(item.key, []);
    };

    for (const node of nodes) {
      const id = stableId(node);
      add(ranks.get(id) || 0, { key: `node:${id}`, type: 'node', nodeId: id });
    }

    for (const edge of edges) {
      const id = stableId(edge);
      const from = String(edge?.from || '');
      const to = String(edge?.to || '');
      const fromRank = ranks.get(from);
      const toRank = ranks.get(to);
      if (!id || fromRank === undefined || toRank === undefined) continue;

      const chain = [`node:${from}`];
      if (toRank > fromRank) {
        for (let rank = fromRank + 1; rank < toRank; rank += 1) {
          const key = `route:${id}:${rank}`;
          add(rank, { key, type: 'route', edgeId: id });
          chain.push(key);
        }
      }
      chain.push(`node:${to}`);
      chains.set(id, chain);

      for (let index = 0; index < chain.length - 1; index += 1) {
        const left = chain[index];
        const right = chain[index + 1];
        if (!outgoing.has(left)) outgoing.set(left, []);
        if (!incoming.has(right)) incoming.set(right, []);
        outgoing.get(left).push(right);
        incoming.get(right).push(left);
      }
    }

    return { layers, chains, incoming, outgoing };
  }

  function orderedLayers(expanded) {
    const ranks = [...expanded.layers.keys()].sort((a, b) => a - b);
    const layers = new Map(ranks.map((rank) => [rank, [...expanded.layers.get(rank)].sort((a, b) => a.key.localeCompare(b.key))]));

    const positions = () => {
      const result = new Map();
      for (const rank of ranks) layers.get(rank).forEach((item, index) => result.set(item.key, index));
      return result;
    };

    const sortLayer = (rank, neighbors) => {
      const position = positions();
      layers.get(rank).sort((left, right) => {
        const barycenter = (item) => {
          const keys = neighbors.get(item.key) || [];
          if (!keys.length) return position.get(item.key) || 0;
          return keys.reduce((sum, key) => sum + Number(position.get(key) || 0), 0) / keys.length;
        };
        const delta = barycenter(left) - barycenter(right);
        return Math.abs(delta) > 0.0001 ? delta : left.key.localeCompare(right.key);
      });
    };

    for (let pass = 0; pass < 8; pass += 1) {
      for (const rank of ranks.slice(1)) sortLayer(rank, expanded.incoming);
      for (const rank of [...ranks].reverse().slice(1)) sortLayer(rank, expanded.outgoing);
    }

    return layers;
  }

  function cubicSegment(a, b) {
    const middleX = (a.x + b.x) / 2;
    return {
      a,
      c1: { x: middleX, y: a.y },
      c2: { x: middleX, y: b.y },
      b
    };
  }

  function segmentPath(segment, first) {
    const prefix = first ? `M ${segment.a.x} ${segment.a.y} ` : '';
    return `${prefix}C ${segment.c1.x} ${segment.c1.y} ${segment.c2.x} ${segment.c2.y} ${segment.b.x} ${segment.b.y}`;
  }

  function portOffsets(edgeIds, span) {
    const result = new Map();
    const sorted = [...edgeIds].sort();
    sorted.forEach((id, index) => {
      const ratio = (index + 1) / (sorted.length + 1) - 0.5;
      result.set(id, ratio * span);
    });
    return result;
  }

  function layoutGraph(rawNodes = [], rawEdges = []) {
    const nodes = rawNodes.filter((node) => stableId(node));
    const nodeIds = new Set(nodes.map(stableId));
    const edges = rawEdges.filter((edge) => stableId(edge) && nodeIds.has(String(edge?.from || '')) && nodeIds.has(String(edge?.to || '')));
    const ranks = graphRanks(nodes, edges);
    const expanded = expandedLayers(nodes, edges, ranks);
    const layers = orderedLayers(expanded);
    const maxSlots = Math.max(1, ...[...layers.values()].map((items) => items.length));
    const nodeById = new Map(nodes.map((node) => [stableId(node), node]));
    const layouts = new Map();
    const routePoints = new Map();

    for (const [rank, items] of [...layers.entries()].sort(([a], [b]) => a - b)) {
      const offset = (maxSlots - items.length) * ROW_STEP / 2;
      items.forEach((item, index) => {
        const centerX = PADDING_X + rank * COLUMN_STEP + DEFAULT_WIDTH / 2;
        const centerY = PADDING_Y + offset + index * ROW_STEP + DEFAULT_HEIGHT / 2;
        if (item.type === 'route') {
          routePoints.set(item.key, { x: centerX, y: centerY });
          return;
        }
        const node = nodeById.get(item.nodeId);
        const size = nodeSize(node);
        layouts.set(item.nodeId, {
          x: centerX - size.width / 2,
          y: centerY - size.height / 2,
          width: size.width,
          height: size.height,
          rank
        });
      });
    }

    const outgoingByNode = new Map();
    const incomingByNode = new Map();
    for (const edge of edges) {
      const id = stableId(edge);
      const from = String(edge.from);
      const to = String(edge.to);
      if (!outgoingByNode.has(from)) outgoingByNode.set(from, []);
      if (!incomingByNode.has(to)) incomingByNode.set(to, []);
      outgoingByNode.get(from).push(id);
      incomingByNode.get(to).push(id);
    }

    const outgoingPorts = new Map();
    const incomingPorts = new Map();
    for (const [nodeId, ids] of outgoingByNode) outgoingPorts.set(nodeId, portOffsets(ids, Math.max(20, layouts.get(nodeId).height - 24)));
    for (const [nodeId, ids] of incomingByNode) incomingPorts.set(nodeId, portOffsets(ids, Math.max(20, layouts.get(nodeId).height - 24)));

    const edgeLayouts = new Map();
    let fallbackIndex = 0;
    for (const edge of edges) {
      const id = stableId(edge);
      const fromId = String(edge.from);
      const toId = String(edge.to);
      const from = layouts.get(fromId);
      const to = layouts.get(toId);
      const chain = expanded.chains.get(id) || [];
      let points;

      if ((ranks.get(toId) || 0) > (ranks.get(fromId) || 0)) {
        points = [
          { x: from.x + from.width, y: from.y + from.height / 2 + Number(outgoingPorts.get(fromId)?.get(id) || 0) },
          ...chain.slice(1, -1).map((key) => routePoints.get(key)).filter(Boolean),
          { x: to.x, y: to.y + to.height / 2 + Number(incomingPorts.get(toId)?.get(id) || 0) }
        ];
      } else {
        const trackY = Math.max(from.y + from.height, to.y + to.height) + 54 + fallbackIndex * 24;
        fallbackIndex += 1;
        points = [
          { x: from.x + from.width / 2, y: from.y + from.height },
          { x: from.x + from.width / 2, y: trackY },
          { x: to.x + to.width / 2, y: trackY },
          { x: to.x + to.width / 2, y: to.y + to.height }
        ];
      }

      const segments = [];
      for (let index = 0; index < points.length - 1; index += 1) segments.push(cubicSegment(points[index], points[index + 1]));
      edgeLayouts.set(id, {
        path: segments.map((segment, index) => segmentPath(segment, index === 0)).join(' '),
        points,
        segments,
        from: fromId,
        to: toId
      });
    }

    const rectangles = [...layouts.values()];
    const minX = Math.min(...rectangles.map((item) => item.x), 0) - 48;
    const minY = Math.min(...rectangles.map((item) => item.y), 0) - 48;
    const maxX = Math.max(...rectangles.map((item) => item.x + item.width), 960) + 48;
    const maxY = Math.max(...rectangles.map((item) => item.y + item.height), 640) + 48;

    return {
      nodes: layouts,
      edges: edgeLayouts,
      bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
    };
  }

  function rectanglesOverlap(a, b, gap = 8) {
    return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;
  }

  function cubicPoint(segment, t) {
    const mt = 1 - t;
    const blend = (key) => mt ** 3 * segment.a[key]
      + 3 * mt ** 2 * t * segment.c1[key]
      + 3 * mt * t ** 2 * segment.c2[key]
      + t ** 3 * segment.b[key];
    return { x: blend('x'), y: blend('y') };
  }

  function pointInside(point, rectangle, gap = 3) {
    return point.x > rectangle.x - gap
      && point.x < rectangle.x + rectangle.width + gap
      && point.y > rectangle.y - gap
      && point.y < rectangle.y + rectangle.height + gap;
  }

  function auditLayout(layout) {
    const nodeEntries = [...layout.nodes.entries()];
    const edgeEntries = [...layout.edges.entries()];
    const nodeOverlaps = [];
    const duplicatePaths = [];
    const edgeNodeCollisions = [];

    for (let left = 0; left < nodeEntries.length; left += 1) {
      for (let right = left + 1; right < nodeEntries.length; right += 1) {
        if (rectanglesOverlap(nodeEntries[left][1], nodeEntries[right][1])) nodeOverlaps.push([nodeEntries[left][0], nodeEntries[right][0]]);
      }
    }

    const paths = new Map();
    for (const [id, edge] of edgeEntries) {
      if (paths.has(edge.path)) duplicatePaths.push([paths.get(edge.path), id]);
      else paths.set(edge.path, id);
      for (const [nodeId, rectangle] of nodeEntries) {
        if (nodeId === edge.from || nodeId === edge.to) continue;
        let collides = false;
        for (const segment of edge.segments) {
          for (let step = 1; step < 20; step += 1) {
            if (pointInside(cubicPoint(segment, step / 20), rectangle)) {
              collides = true;
              break;
            }
          }
          if (collides) break;
        }
        if (collides) edgeNodeCollisions.push([id, nodeId]);
      }
    }

    return { nodeOverlaps, duplicatePaths, edgeNodeCollisions };
  }

  return { auditLayout, layoutGraph };
});
