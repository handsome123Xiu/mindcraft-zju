import { bounds, coordinates } from './blueprint.js';
import { assertMaterial } from './materials.js';
import { inspectCells } from './inspection.js';

export const MAX_ACTION_BLOCKS = 32768;
export const PLACEMENT_ACTIONS = Object.freeze(['place_block', 'place_row', 'place_rectangle', 'place_cube']);
const OFFSETS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

export function attachmentFailure(cell, world) {
    if (typeof world.attachmentFailure === 'function') return world.attachmentFailure(cell);
    const solid = pos => { const name = world.read(pos); return name != null && !['air', 'water', 'lava'].includes(name); };
    return OFFSETS.some(offset => solid(cell.pos.map((n, i) => n + offset[i]))) ? null : 'missing_reference';
}

export function enclosedByPlacement(position, read, isPendingTarget) {
    const adjacent = (pos,offset)=>pos.map((n,i)=>n+offset[i]);
    return OFFSETS.map(offset=>adjacent(position,offset)).find(target=>{
        if (!isPendingTarget(target) || read(target)!=='air') return false;
        return OFFSETS.every(offset=>{
            const side=adjacent(target,offset);
            if(side.every((n,i)=>n===position[i])) return true;
            const block=read(side);
            return block!=null && !['air','cave_air','void_air','water','lava'].includes(block);
        });
    });
}

// Compile exactly one explicit primitive, with no blueprint lookup or decomposition.
export function compilePlacement(name, args) {
    if (!PLACEMENT_ACTIONS.includes(name)) throw new Error('未知放置动作：' + name);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('放置参数必须为对象');
    assertMaterial(args.block);
    const failurePolicy = args.failurePolicy ?? 'stop';
    if (!['stop', 'continue'].includes(failurePolicy)) throw new Error('failurePolicy must be stop or continue');
    let region;
    let positions;
    if (name === 'place_block') {
        const position = coordinates(args.position, 'position');
        region = bounds({ min: position, max: position });
        positions = [position];
    } else if (name === 'place_row') {
        const start = coordinates(args.start, 'start');
        const end = coordinates(args.end, 'end');
        const delta = end.map((n, i) => n - start[i]);
        if (delta.filter(n => n !== 0).length > 1) throw new Error('一排方块必须沿 X、Y 或 Z 轴');
        region = bounds({ min: start.map((n, i) => Math.min(n, end[i])),
            max: start.map((n, i) => Math.max(n, end[i])) });
        const length = Math.max(...delta.map(Math.abs)) + 1;
        positions = Array.from({ length }, (_, index) => start.map((n, i) => n + index * Math.sign(delta[i])));
    } else {
        if (name === 'place_rectangle') {
            region = bounds(args);
            if (region.min.every((n, i) => n !== region.max[i])) {
                const size = region.max.map((n, i) => n - region.min[i] + 1);
                throw Object.assign(new Error('矩形必须位于 XY、XZ 或 YZ 平面，不能有三维厚度；当前为 ' + size.join('×') +
                    ' 长方体。蓝图 box 不是 place_rectangle：请固定一个轴后分层放置，或调用 inspect_part 获取合法动作建议'),
                { code: 'PRIMITIVE_GEOMETRY', field: 'args.min/args.max', expected: 'At least one min[i] === max[i]; cube requires equal edge lengths.' });
            }
        } else {
            const origin = coordinates(args.origin, 'origin');
            if (!Number.isInteger(args.size) || args.size < 1 || args.size > 32) throw new Error('立方体边长 size 必须为 1–32');
            region = bounds({ min: origin, max: origin.map(n => n + args.size - 1) });
        }
        const volume = region.max.reduce((total, n, i) => total * (n - region.min[i] + 1), 1);
        if (volume > MAX_ACTION_BLOCKS) throw new Error('单次动作最多 ' + MAX_ACTION_BLOCKS + ' 格，请由 Agent 拆成更小动作');
        positions = [];
        for (let y = region.min[1]; y <= region.max[1]; y++) {
            for (let x = region.min[0]; x <= region.max[0]; x++) {
                const reverse = (x - region.min[0]) % 2 !== 0;
                for (let z = region.min[2]; z <= region.max[2]; z++) {
                    positions.push([x, y, reverse ? region.max[2] - (z - region.min[2]) : z]);
                }
            }
        }
    }
    // Prefer lower attachment points; gravity materials are prohibited.
    positions.sort((a, b) => a[1] - b[1]);
    return { name, region, failurePolicy, cells: positions.map(pos => ({ pos, block: args.block })) };
}

// Continue only past known local obstacles. Authorization, cancellation,
// unloaded terrain and unexpected adapter failures stop the entire action.
const localFailures = new Set(['entity_in_way', 'occupied', 'unreachable', 'missing_reference',
    'changed_during_placement', 'placement_rejected']);

function summarizePlacement(primitive, result) {
    const reasons = {};
    for (const cell of result.differences) {
        const key = cell.reason;
        reasons[key] = (reasons[key] ?? 0) + 1;
    }
    const success = !result.differences.length;
    return { action: primitive.name, region: primitive.region, ...result,
        failurePolicy: primitive.failurePolicy, status: success ? 'completed' : 'blocked',
        ...(success ? {} : { failureSummary: { reasons, remaining: result.differences.length,
            partial: result.verified > 0, attempts: result.attempts } }) };
}

export async function executePlacement(primitive, world, { dimension, signal, onProgress } = {}) {
    signal?.throwIfAborted();
    for (const cell of primitive.cells) assertMaterial(cell.block);
    await world.prepare(dimension, primitive.region, signal);
    signal?.throwIfAborted();
    let attempts = 0;
    const initial = inspectCells(primitive.cells, world);
    const continuing = primitive.failurePolicy === 'continue';
    if (initial.differences.some(c => c.reason !== 'missing' && !(continuing && c.reason === 'occupied')))
        return summarizePlacement(primitive, initial);
    const failures = new Map();
    const pending = initial.differences.filter(c => c.reason === 'missing').map(({actual, reason, ...cell}) => cell);
    let verified = initial.verified;
    let reportedAt = Date.now();
    if (pending.length) await onProgress?.({ attempts, verified, total: primitive.cells.length });
    while (pending.length) {
        signal?.throwIfAborted();
        // Pick an attachable cell inside THIS primitive only. This permits an
        // overhang to grow outward from its supported middle, without scaffolds.
        const index = pending.findIndex(cell => {
            if (world.read(cell.pos) === cell.block) return true;
            return !attachmentFailure(cell, world);
        });
        if (index < 0) {
            for (const cell of pending) {
                failures.set(cell.pos.join(','), { reason: attachmentFailure(cell, world) });
                if (!continuing) break;
            }
            break;
        }
        const [cell] = pending.splice(index, 1);
        if (world.read(cell.pos) === cell.block) {
            verified++;
            continue;
        }
        attempts++;
        let reason, detail;
        try { reason = await world.place(cell, signal); }
        catch (error) {
            signal?.throwIfAborted();
            reason = 'placement_error';
            detail = error.message;
        }
        signal?.throwIfAborted();
        if (world.read(cell.pos) !== cell.block || reason === 'multiblock_unconfirmed') {
            if (['placed', 'already_present', null, undefined].includes(reason)) reason = 'placement_unconfirmed';
            failures.set(cell.pos.join(','), { reason, ...(detail ? { detail } : {}) });
            if (continuing && localFailures.has(reason)) continue;
            break;
        }
        verified++;
        if (onProgress && (attempts % 25 === 0 || Date.now() - reportedAt >= 10000)) {
            reportedAt = Date.now();
            await onProgress({ attempts, verified, total: primitive.cells.length });
        }
    }
    const result = inspectCells(primitive.cells, world, attempts);
    for (const [key, failure] of failures) {
        if (failure.reason !== 'multiblock_unconfirmed') continue;
        const cell = primitive.cells.find(item => item.pos.join(',') === key);
        if (world.read(cell.pos) === cell.block) {
            result.verified--;
            result.differences.push({ ...cell, actual: cell.block, reason: 'multiblock_unconfirmed' });
        }
    }
    for (const cell of result.differences) {
        const failure = failures.get(cell.pos.join(','));
        if (failure) {
            Object.assign(cell, failure);
            if (failure.reason === 'entity_in_way') {
                cell.blockers = world.blockingEntities?.(cell.pos) ?? [];
                cell.recovery = 'Move yourself clear, or ask the named player/teammate to move; then inspect and retry. Do not repeatedly redesign or poll unchanged cells.';
            }
        } else if (cell.reason === 'missing' && failures.size) cell.reason = 'not_attempted';
    }
    return summarizePlacement(primitive, result);
}
