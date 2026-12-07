export const ARCHITECTURE_VERSION = 'voxel-architecture-desert-v2';
export const ARCHITECTURE_SOURCES = [
    'https://www.gov.uk/government/publications/national-design-guide/national-design-guide-accessible-version',
    'https://www.gov.uk/government/publications/national-model-design-code/national-model-design-code-part-2-guidance-notes-html-accessible-version',
];
const AIR = new Set(['air', 'cave_air', 'void_air']);
const key = (pos) => pos.join(',');
const inArena = ([x, y, z]) =>
    x >= -48 && x < 48 && z >= -48 && z < 48 && y >= 0 && y <= 24;
const inside = (pos, region) =>
    !region || pos.every((v, i) => v >= region.min[i] && v <= region.max[i]);
const round = (value) => Math.round(value * 10000) / 10000;
function histogram(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name, count]) => ({
            name,
            count,
            share: round(count / values.length),
        }));
}
function components(cells) {
    const remaining = new Map(cells.map((c) => [key(c.pos), c.pos]));
    const groups = [];
    while (remaining.size) {
        const first = remaining.entries().next().value;
        remaining.delete(first[0]);
        const queue = [first[1]];
        let minimum = [...first[1]],
            maximum = [...first[1]];
        for (let index = 0; index < queue.length; index++) {
            const pos = queue[index];
            minimum = minimum.map((n, i) => Math.min(n, pos[i]));
            maximum = maximum.map((n, i) => Math.max(n, pos[i]));
            for (let axis = 0; axis < 3; axis++)
                for (const delta of [-1, 1]) {
                    const neighbor = [...pos];
                    neighbor[axis] += delta;
                    const id = key(neighbor);
                    if (remaining.has(id)) {
                        remaining.delete(id);
                        queue.push(neighbor);
                    }
                }
        }
        groups.push({ blocks: queue.length, min: minimum, max: maximum });
    }
    return groups.sort((a, b) => b.blocks - a.blocks);
}
function symmetry(cells, bounds, axis) {
    if (!cells.length) return null;
    const map = new Map(cells.map((c) => [key(c.pos), c.block]));
    let shapeMatches = 0,
        materialMatches = 0;
    for (const cell of cells) {
        const reflected = [...cell.pos];
        reflected[axis] = bounds.min[axis] + bounds.max[axis] - reflected[axis];
        const other = map.get(key(reflected));
        if (other !== undefined) shapeMatches++;
        if (other === cell.block) materialMatches++;
    }
    return {
        shapeIoU: round(shapeMatches / (2 * cells.length - shapeMatches)),
        materialIoU: round(
            materialMatches / (2 * cells.length - materialMatches),
        ),
    };
}
export function buildArchitectureMetrics(
    world,
    { submission = null, baseline = null } = {},
) {
    const observed = new Map();
    for (const cell of world.cells) {
        if (
            !Array.isArray(cell.pos) ||
            cell.pos.length !== 3 ||
            !cell.pos.every(Number.isInteger) ||
            typeof cell.block !== 'string'
        )
            throw new Error('建筑证据包含无效坐标或材料');
        if (observed.has(key(cell.pos)))
            throw new Error('建筑证据包含重复坐标');
        observed.set(key(cell.pos), cell);
    }
    const arena = [...observed.values()].filter((c) => inArena(c.pos));
    const cells = arena.filter(
        (c) => c.pos[1] > 0 && !AIR.has(c.block) && inside(c.pos, submission),
    );
    const ground = arena.filter((c) => c.pos[1] === 0);
    const min = cells.length
        ? [0, 1, 2].map((i) => Math.min(...cells.map((c) => c.pos[i])))
        : null;
    const max = cells.length
        ? [0, 1, 2].map((i) => Math.max(...cells.map((c) => c.pos[i])))
        : null;
    const bounds = min ? { min, max } : null;
    const dimensions = min ? max.map((n, i) => n - min[i] + 1) : null;
    const materials = histogram(cells.map((c) => c.block));
    const footprint = new Set(cells.map((c) => c.pos[0] + ',' + c.pos[2])).size;
    const heightMap = Array.from({ length: 96 }, () => Array(96).fill(0));
    for (const c of cells)
        heightMap[c.pos[2] + 48][c.pos[0] + 48] = Math.max(
            heightMap[c.pos[2] + 48][c.pos[0] + 48],
            c.pos[1],
        );
    let changes = null;
    let existingAboveGround = null;
    if (baseline) {
        const before = new Map(baseline.cells.map((c) => [key(c.pos), c]));
        existingAboveGround = cells
            .filter((c) => {
                const previous = before.get(key(c.pos));
                return (
                    previous?.block === c.block &&
                    JSON.stringify(previous.properties ?? {}) ===
                        JSON.stringify(c.properties ?? {})
                );
            })
            .map((c) => ({ pos: c.pos, block: c.block }));
        const keys = new Set([
            ...baseline.cells.filter((c) => inArena(c.pos) && inside(c.pos,submission)).map((c) => key(c.pos)),
            ...arena.filter((c) => inside(c.pos,submission)).map((c) => key(c.pos)),
        ]);
        let added = 0, removed = 0, replaced = 0;
        for (const id of keys) {
            const old = before.get(id), next = observed.get(id);
            const oldBlock = old?.block ?? 'air', nextBlock = next?.block ?? 'air';
            if (oldBlock === nextBlock && JSON.stringify(old?.properties??{}) === JSON.stringify(next?.properties??{})) continue;
            if (AIR.has(nextBlock)) removed++;
            else if (AIR.has(oldBlock)) added++;
            else replaced++;
        }
        changes = { comparedCells: keys.size, changedCells: added+removed+replaced,
            addedOrReplacedSolids: added+replaced, removedSolids: removed };
    }
    const groups = components(cells);
    return {
        id: 'architecture',
        version: ARCHITECTURE_VERSION,
        sources: ARCHITECTURE_SOURCES,
        coverage: {
            observedArenaCells: arena.length,
            expectedGroundCells: 96 * 96,
            complete: ground.length === 96 * 96,
            observedGroundCells: ground.length,
            note: '坐标x,z=-48..47、y=0..24；快照保存完整地表和地上非空气方块',
        },
        object: {
            blocks: cells.length,
            bounds,
            dimensions,
            widthToDepth: dimensions
                ? round(dimensions[0] / dimensions[2])
                : null,
            heightToWidth: dimensions
                ? round(dimensions[1] / dimensions[0])
                : null,
            heightToDepth: dimensions
                ? round(dimensions[1] / dimensions[2])
                : null,
            footprintCells: footprint,
            footprintRatio: round(footprint / (submission ? (submission.max[0]-submission.min[0]+1)*(submission.max[2]-submission.min[2]+1) : 96*96)),
            boxOccupancy: dimensions
                ? round(cells.length / dimensions.reduce((a, b) => a * b, 1))
                : null,
            layers: Array.from({ length: 24 }, (_, i) => ({
                y: i + 1,
                blocks: cells.filter((c) => c.pos[1] === i + 1).length,
            })),
        },
        composition: {
            axisX: bounds ? symmetry(cells, bounds, 0) : null,
            axisZ: bounds ? symmetry(cells, bounds, 2) : null,
            components: groups,
            note: '连通按共面六邻接计算。独立亭、树木或雕塑可有多个连通块；连通性不能证明实际支撑安全',
        },
        materials: {
            distribution: materials,
            entropyBits: round(
                -materials.reduce((sum, m) => {
                    const probability = m.count / cells.length;
                    return sum + probability * Math.log2(probability);
                }, 0),
            ),
            note: '比例与熵为描述量，无预设最优种类数、材料比例或熵阈值',
        },
        site: {
            arena: { min: [-48, 0, -48], max: [47, 24, 47] },
            submission,
            existingAboveGround,
            groundMaterials: histogram(ground.map((c) => c.block)),
            clearances: bounds
                ? {
                      west: min[0] + 48,
                      east: 47 - max[0],
                      north: min[2] + 48,
                      south: 47 - max[2],
                  }
                : null,
            changes,
        },
        rhythm: {
            heightMapRows: heightMap.map((row) =>
                row
                    .map((y) => (y ? y.toString(36).toUpperCase() : '.'))
                    .join(''),
            ),
            legend: '每行按z=-48..47，每列按x=-48..47，字符为本列最高占用y的36进制值，点表示无地上方块；楼层、楼梯、透空须结合geometry核对',
            xProfile: Array.from({ length: 96 }, (_, x) =>
                Math.max(...heightMap.map((row) => row[x])),
            ),
            zProfile: heightMap.map((row) => Math.max(...row)),
        },
        limits: [
            '由方块坐标与材料名分析三维形态；没有真实纹理、光照、阴影或玩家主观观感数据',
            '比值、对称度、材料熵和连通块数均不直接映射美观分；需结合题目和建筑类型判断',
            '步行、可达性与视线依赖独立验证证据；缺少对应结果时保留unknown',
        ],
    };
}
