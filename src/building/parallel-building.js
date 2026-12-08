import { prepareAssignment } from './blueprint.js';

// Partition metadata only: every vertical column stays with one worker, and
// geometry/materials remain identical to the coordinator's approved design.
export function partitionBuilding(assignment, count, axis = 'auto') {
    if (!Number.isInteger(count) || count < 2 || count > 8) throw new Error('并行施工需要 2–8 名施工成员');
    if (!['auto', 'x', 'z'].includes(axis)) throw new Error('分区方向必须为 auto/x/z');
    const { targets } = prepareAssignment(assignment);
    const candidates = (axis === 'auto' ? [0, 2] : [axis === 'x' ? 0 : 2]).flatMap(index => {
        const values = [...new Set(targets.map(cell => cell.pos[index]))].sort((a, b) => a - b);
        if (values.length < count) return [];
        const weights = values.map(value => targets.filter(cell => cell.pos[index] === value).length);
        const ends = [];
        let start = 0, remaining = targets.length;
        for (let zone = 0; zone < count - 1; zone++) {
            const ideal = remaining / (count - zone);
            let end = start, weight = weights[start];
            while (end + 1 < values.length - (count - zone - 1) &&
                Math.abs(weight + weights[end + 1] - ideal) < Math.abs(weight - ideal)) weight += weights[++end];
            ends.push(values[end]); start = end + 1; remaining -= weight;
        }
        const groups = Array.from({ length: count }, () => []);
        const owners = new Map();
        for (const cell of targets) {
            const found = ends.findIndex(end => cell.pos[index] <= end);
            const zone = found < 0 ? count - 1 : found;
            groups[zone].push(cell); owners.set(cell.pos.join(','), zone);
        }
        // A bed is placed as a pair. Never split neighboring bed cells, even
        // when their default facing cannot be determined from the blueprint.
        for (const [zone, cells] of groups.entries()) for (const cell of cells) if (cell.block.endsWith('_bed')) {
            for (const offset of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]) {
                const neighbor = owners.get(cell.pos.map((n, i) => n + offset[i]).join(','));
                if (neighbor != null && neighbor !== zone) return [];
            }
        }
        return [{ index, groups, score: Math.max(...groups.map(cells => cells.length)) }];
    }).sort((a, b) => a.score - b.score);
    if (!candidates.length) throw new Error('无法切成独立施工区：建筑过窄或切分会拆开连体方块，请手动规划依赖');
    const { index, groups } = candidates[0];
    const result = structuredClone(assignment);
    result.blueprint.parts = groups.map((cells, i) => ({ id: 'part-' + (i + 1),
        title: `并行施工区 ${i + 1}（${index === 0 ? 'X' : 'Z'}=${Math.min(...cells.map(c => c.pos[index]))}..${Math.max(...cells.map(c => c.pos[index]))}，自下而上）`,
        positions: cells.map(cell => cell.pos) }));
    return result;
}

export function verifyParallelSite(assignment, world) {
    const { targets, expected } = prepareAssignment(assignment);
    if (expected.some(cell => cell.block === 'air' && world.read(cell.pos) !== 'air')) {
        throw new Error('先完成 clearance 清理并加载场地，再 prepare_parallel_build；最终空位仍由 lead 全局验收');
    }
    const targetMap = new Map(targets.map(cell => [cell.pos.join(','), cell]));
    for (const part of assignment.blueprint.parts) {
        const pending = new Set(part.positions.map(pos => pos.join(',')));
        while (pending.size) {
            const queue = [pending.values().next().value];
            pending.delete(queue[0]);
            let supported = false;
            for (let i = 0; i < queue.length; i++) {
                const cell = targetMap.get(queue[i]);
                const actual = world.read(cell.pos);
                if (actual == null || (actual !== 'air' && actual !== cell.block)) throw new Error('施工区有未加载或需替换的方块，请先处理：' + queue[i]);
                if (actual === cell.block) supported = true;
                const below = [cell.pos[0], cell.pos[1] - 1, cell.pos[2]];
                if (!targetMap.has(below.join(','))) {
                    const support = world.inspectBlock?.(below);
                    if (support?.boundingBox === 'block' || (!support && ['stone', 'dirt', 'grass_block', 'bedrock'].includes(world.read(below)))) supported = true;
                }
                for (const offset of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
                    const key = cell.pos.map((n, j) => n + offset[j]).join(',');
                    if (pending.delete(key)) queue.push(key);
                }
            }
            if (!supported) throw new Error(part.title + ' 有悬空区域，无法确认独立支撑；请调整蓝图或手动设置真实依赖');
        }
    }
}


export function containsPosition(region, pos) {
    return pos.every((n, i) => n >= region.min[i] && n <= region.max[i]);
}

export function enclosingBounds(regions) {
    return {
        min: [0, 1, 2].map(i => Math.min(...regions.map(region => region.min[i]))),
        max: [0, 1, 2].map(i => Math.max(...regions.map(region => region.max[i])))
    };
}

// 局部蓝图聚合：多份局部蓝图允许重叠，冲突格按"后发布者胜出"合并。
// 聚合结果只作为验收参考与冲突可见性，不回写任何人的施工目标。
export function aggregateAssignments(dimension, tasks) {
    const source = tasks.filter(task => task?.assignment);
    if (!source.length) return null;
    // 冲突格按蓝图的发布时间决出胜者（而不是任务创建顺序）；
    // 但 blocks / parts 的列举顺序保持任务创建顺序，结果稳定可核对。
    const byPublish = source.map((task, index) => ({ task, index }))
        .sort((a, b) => (a.task.blueprintAt ?? 0) - (b.task.blueprintAt ?? 0) || a.index - b.index)
        .map(({ task }) => task);
    const writer = new Map();    // pos key -> 后发布的蓝图（冲突格的胜者）
    for (const task of byPublish) {
        for (const cell of prepareAssignment(task.assignment).expected) writer.set(cell.pos.join(','), task);
    }
    const blocks = [], clearance = [], parts = [], regions = [];
    for (const task of source) {
        const { expected, region } = prepareAssignment(task.assignment);
        const solid = [];
        for (const cell of expected) {
            if (writer.get(cell.pos.join(',')) !== task) continue;
            (cell.block === 'air' ? clearance : solid).push(cell.block === 'air' ? cell.pos : cell);
        }
        blocks.push(...solid);
        if (solid.length) parts.push({ id: 'part-' + (parts.length + 1),
            title: task.to + (task.site ? ' 的建筑' : ' 的局部蓝图'), positions: solid.map(cell => cell.pos) });
        regions.push(region);
    }
    if (!blocks.length) return null;
    return { version: 1, dimension, blueprint: { version: 1, bounds: enclosingBounds(regions), blocks, clearance, parts } };
}

// The entry gets a read-only checklist once every independent build is complete.
// Explicit clearance preserves empty areas inside designs without claiming the gaps between sites.
export function independentBuilding(dimension, tasks) {
    const blocks = [], clearance = [], parts = [], regions = [];
    for (const task of tasks) {
        const { expected, targets, region } = prepareAssignment(task.assignment);
        for (const cell of targets) blocks.push(cell);
        for (const cell of expected) if (cell.block === 'air') clearance.push(cell.pos);
        parts.push({ id: 'part-' + (parts.length + 1), title: task.to + ' 的建筑',
            positions: targets.map(cell => cell.pos) });
        regions.push(region);
    }
    return { version: 1, dimension, blueprint: { version: 1, bounds: enclosingBounds(regions), blocks, clearance, parts } };
}
