import { coordinates, prepareAssignment } from './blueprint.js';
import { inspectCells } from './inspection.js';
import { scopedParts, taskScope } from './task-scope.js';
import { attachmentFailure } from './placement-actions.js';

const faces = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
const isReady = (cell, world) => cell.block !== 'air' && world.read(cell.pos) === 'air'
    && !attachmentFailure(cell, world);
const unreachableCell = job => job.lastPlacement?.assignmentVersion === job.assignmentVersion
    ? job.lastPlacement?.unreachable?.join(',') : undefined;
// 被队友覆盖的格子不再返修：它们既不算缺失也不算多余，避免两人互相拆成活锁。
const supersededKeys = job => job.superseded instanceof Set ? job.superseded : new Set(job.superseded ?? []);
const liveCells = (cells, superseded) => superseded.size ? cells.filter(cell => !superseded.has(cell.pos.join(','))) : cells;

export function pendingParallelFloor(job, world) {
    if (!world.benchmarkParallel || !job.assignment) return undefined;
    const blocks = job.assignment.blueprint.blocks;
    const planned = new Map(blocks.map(cell => [cell.pos.join(','),cell]));
    const missingBelow = ([x,y,z]) => {
        const below = planned.get([x,y-1,z].join(','));
        return below && world.read(below.pos) !== below.block ? below : undefined;
    };
    let hasNormalPlacement;
    return pos => {
        const below = missingBelow(pos);
        if (!below) return undefined;
        const upper = planned.get(pos.join(','));
        if (world.read(below.pos) === 'air' && upper &&
            attachmentFailure(below,world) && !attachmentFailure(upper,world)) {
            // A model can design an underside supported from above. Permit its
            // anchor only when direct bottom-up work cannot advance anywhere.
            hasNormalPlacement ??= blocks.some(cell => world.read(cell.pos) === 'air' &&
                !missingBelow(cell.pos) && !attachmentFailure(cell,world));
            if (!hasNormalPlacement) return undefined;
        }
        return below;
    };
}

export function taskChecklistParts(job, full = false) {
    const parts = checklistParts(job);
    return job.teamTask ? scopedParts(parts, job.teamTask.partIds, taskScope(job.teamTask, full)) : parts;
}

export function checklistParts(job) {
    const { targets, expected } = prepareAssignment(job.assignment);
    const byKey = new Map(targets.map(cell => [cell.pos.join(','), cell]));
    const source = job.assignment.blueprint.parts;
    let parts;
    if (source !== undefined) {
        if (!Array.isArray(source) || !source.length || source.length > 512) throw new Error('蓝图部件清单无效');
        const ids = new Set(), covered = new Set();
        parts = source.map(part => {
            if (!part || !/^part-[1-9]\d*$/.test(part.id) || ids.has(part.id) || typeof part.title !== 'string' ||
                !part.title.trim() || part.title.length > 100 || !Array.isArray(part.positions) || !part.positions.length) throw new Error('蓝图部件 ID、名称或坐标无效');
            ids.add(part.id);
            const cells = part.positions.map(position => {
                const key = coordinates(position, '部件坐标').join(',');
                if (!byKey.has(key) || covered.has(key)) throw new Error('部件清单包含重复或不属于蓝图的坐标 ' + key);
                covered.add(key);
                return byKey.get(key);
            });
            return { id: part.id, title: part.title, cells };
        });
        if (covered.size !== targets.length) throw new Error('部件清单遗漏蓝图目标方块');
    } else {
        // Old saved tasks acquire a complete checklist without changing geometry.
        const layers = new Map();
        for (const cell of targets) {
            if (!layers.has(cell.pos[1])) layers.set(cell.pos[1], []);
            layers.get(cell.pos[1]).push(cell);
        }
        parts = [...layers].sort(([a], [b]) => a - b).map(([y, cells], i) => ({
            id: 'part-' + (i + 1), title: '世界 Y=' + y + ' 层', cells
        }));
    }
    const air = expected.filter(cell => cell.block === 'air');
    const keys = new Set(expected.map(cell => cell.pos.join(',')));
    for (const key of Object.keys(job.removed ?? {})) if (!keys.has(key)) air.push({ pos: key.split(',').map(Number), block: 'air' });
    if (air.length) parts.push({ id: 'clearance', title: '开口、内部空位及已清理区域', cells: air });
    return parts;
}

function describePart(part, world, origin, superseded = new Set()) {
    const cells = liveCells(part.cells, superseded);
    const inspection = inspectCells(cells, world);
    const reasons = {};
    for (const cell of inspection.differences) reasons[cell.reason] = (reasons[cell.reason] ?? 0) + 1;
    const verified = cells.length - inspection.differences.length;
    const sample = cells[0]?.pos ?? part.cells[0].pos;
    const min = sample.map((_, i) => Math.min(...cells.map(cell => cell.pos[i]), sample[i]) - origin[i]);
    const max = sample.map((_, i) => Math.max(...cells.map(cell => cell.pos[i]), sample[i]) - origin[i]);
    return { id: part.id, title: part.title, status: !inspection.differences.length ? 'verified' :
        reasons.occupied || reasons.unloaded ? 'blocked' : verified ? 'partial' : 'pending',
        total: cells.length, verified, remaining: inspection.differences.length, reasons,
        ...(superseded.size ? { superseded: part.cells.length - cells.length } : {}),
        relativeBounds: { min, max }, missingSample: inspection.differences.slice(0, 2).map(cell => ({
            relative: cell.pos.map((n, i) => n - origin[i]), block: cell.block, actual: cell.actual
        })) };
}

export function refreshChecklist(job, world) {
    if (!job.assignment) { job.checklist = null; return null; }
    const superseded = supersededKeys(job);
    const parts = taskChecklistParts(job);
    const origin = job.design?.origin ?? job.origin;
    const summaries = parts.map(part => describePart(part, world, origin, superseded));
    const deferred = unreachableCell(job);
    job.checklist = { assignmentVersion: job.assignmentVersion, origin,
        verifiedParts: summaries.filter(part => part.status === 'verified').length, totalParts: summaries.length,
        remainingCells: summaries.reduce((n, part) => n + part.remaining, 0),
        ...(superseded.size ? { supersededCells: summaries.reduce((n, part) => n + (part.superseded ?? 0), 0) } : {}),
        nextPartId: parts.find(part => liveCells(part.cells, superseded).some(cell =>
            cell.pos.join(',') !== deferred && isReady(cell, world)))?.id
            ?? summaries.find(part => part.status !== 'verified')?.id ?? null, parts: summaries };
    return job.checklist;
}

// Suggestions contain only missing cells in ONE selected part, after all design
// replacement/opening operations. They are never executed by this function.
// Extra/wrong-material blocks become dig suggestions with the
// actually observed material as expectedBlock.
export function suggestPartActions(part, world, origin, assignmentVersion, limit = 8, deferred = new Set(), superseded = new Set(), pendingFloor) {
    const cells = liveCells(part.cells, superseded);
    const pending = new Map(cells.filter(cell => cell.block !== 'air' && world.read(cell.pos) === 'air')
        .sort((a, b) => a.pos[1] - b.pos[1] || a.pos[0] - b.pos[0] || a.pos[2] - b.pos[2])
        .map(cell => [cell.pos.join(','), cell.block]));
    const deferredCells = [...deferred].filter(key => pending.delete(key));
    const lowerTargets = new Map();
    if (pendingFloor) for (const key of pending.keys()) {
        const below = pendingFloor(key.split(',').map(Number));
        if (!below) continue;
        pending.delete(key);
        lowerTargets.set(below.pos.join(','),below);
    }
    const occupiedCells = [];
    let occupiedCount = 0;
    if (world.blockingEntities) for (const key of pending.keys()) {
        const pos = key.split(',').map(Number);
        const blockers = world.blockingEntities(pos).filter(entity => !entity.self);
        if (!blockers.length) continue;
        pending.delete(key);
        occupiedCount++;
        if (occupiedCells.length < 8) occupiedCells.push({ pos, blockers });
    }
    const extra = new Map(cells.filter(cell => world.read(cell.pos) != null &&
        world.read(cell.pos) !== 'air' && world.read(cell.pos) !== cell.block)
        .sort((a, b) => b.pos[1] - a.pos[1] || a.pos[0] - b.pos[0] || a.pos[2] - b.pos[2])
        .map(cell => [cell.pos.join(','), world.read(cell.pos)]));
    const actions = [];
    // Extra (occupied) cells become dig suggestions, top-down first so covering
    // blocks are removed before partially hidden ones become reachable.
    while (extra.size && actions.length < limit) {
        const [key, block] = extra.entries().next().value;
        const [x, y, z] = key.split(',').map(Number);
        let width = 1;
        while (extra.get([x + width, y, z].join(',')) === block) width++;
        for (let dx = 0; dx < width; dx++) extra.delete([x + dx, y, z].join(','));
        const args = { expectedBlock: block, coordinateSpace: 'blueprint', partId: part.id, assignmentVersion };
        const name = width === 1 ? 'dig_block' : 'dig_row';
        Object.assign(args, name === 'dig_block' ? { position: [x, y, z].map((n, i) => n - origin[i]) }
            : { start: [x, y, z].map((n, i) => n - origin[i]), end: [x + width - 1, y, z].map((n, i) => n - origin[i]) });
        actions.push({ action: 'tool', name, args });
    }
    const scheduled = new Set();
    while (pending.size && actions.length < limit) {
        const seed = [...pending].find(([key, block]) => {
            const pos = key.split(',').map(Number);
            return !attachmentFailure({ pos, block }, world)
                || faces.some(step => scheduled.has(pos.map((n, i) => n + step[i]).join(',')));
        });
        if (!seed) break;
        const [key, block] = seed;
        const [x, y, z] = key.split(',').map(Number);
        let width = 1, depth = 1;
        while (width < 256 && pending.get([x + width, y, z].join(',')) === block) width++;
        while (depth < 256 && width * (depth + 1) <= 32768 && Array.from({ length: width }, (_, dx) => dx)
            .every(dx => pending.get([x + dx, y, z + depth].join(',')) === block)) depth++;
        for (let dx = 0; dx < width; dx++) for (let dz = 0; dz < depth; dz++) {
            const coordinate = [x + dx, y, z + dz].join(',');
            pending.delete(coordinate);
            scheduled.add(coordinate);
        }
        const min = [x, y, z].map((n, i) => n - origin[i]);
        const max = [x + width - 1, y, z + depth - 1].map((n, i) => n - origin[i]);
        const args = { block, coordinateSpace: 'blueprint', partId: part.id, assignmentVersion };
        const name = width * depth === 1 ? 'place_block' : width === 1 || depth === 1 ? 'place_row' : 'place_rectangle';
        Object.assign(args, name === 'place_block' ? { position: min } : name === 'place_row' ? { start: min, end: max } : { min, max });
        actions.push({ action: 'tool', name, args });
    }
    return { actions, moreMissingCells: pending.size + extra.size + deferredCells.length + occupiedCount + lowerTargets.size,
        ...(lowerTargets.size ? { pendingFloor: [...lowerTargets.values()].slice(0,8), pendingFloorCount: lowerTargets.size } : {}),
        ...(deferredCells.length ? { deferredUnreachable: deferredCells.map(key => key.split(',').map(Number)) } : {}),
        ...(occupiedCount ? { entityBlockedCount: occupiedCount, entityBlockedCells: occupiedCells } : {}),
        note: '缺失格子给出 place，多余或材料错误的占位给出 dig（expectedBlock 为现场材料，自上而下）。dig 后重新 inspect_part 确认空气再放置；未知区块先观察。建议不是拆除授权，执行仍受任务范围、租约及站位核验。逐项调用对应函数，不要调用 batch。' };
}

function outsideSupportFor(job, world, parts, neighbors) {
    const local = new Set(parts.flatMap(({ cells }) => cells.map(cell => cell.pos.join(','))));
    return checklistParts(job).flatMap(({id, cells}) => {
        const missing = cells.filter(cell => cell.block !== 'air' && neighbors.has(cell.pos.join(',')) &&
            !local.has(cell.pos.join(',')) && world.read(cell.pos) === 'air');
        if (!missing.length) return [];
        const owners = (job.teamContext?.tasks ?? []).filter(task => task.id !== job.teamTask.id && task.kind !== 'acceptance' &&
            task.blueprintVersion === job.assignmentVersion && ['queued','running','blocked'].includes(task.status) &&
            task.partIds.includes(id) && missing.some(({ pos }) => {
                const scope = task.workScope ?? task.scope;
                return scope?.kind === 'whole-module' || scope?.bounds &&
                    pos.every((v,i) => v >= scope.bounds.min[i] && v <= scope.bounds.max[i]);
            }));
        return [{partId:id, missingNeighborCells:missing.length, sampleWorld:missing.slice(0,4).map(cell=>cell.pos),
            possibleOwners:owners.map(({id,to,status})=>({id,to,status}))}];
    }).sort((a,b)=>b.missingNeighborCells-a.missingNeighborCells).slice(0,4);
}

export function inspectPart(job, world, partId, { offset = 0, limit = 32, fullTask = false } = {}) {
    const parts = taskChecklistParts(job, fullTask);
    const part = parts.find(entry => entry.id === partId);
    if (!part) throw new Error('未知部件 ' + partId + '；请先 get_build_checklist 查看当前版本的部件 ID');
    const origin = job.design?.origin ?? job.origin;
    const superseded = supersededKeys(job);
    const cells = liveCells(part.cells, superseded);
    const result = inspectCells(cells, world);
    const unreachable = unreachableCell(job);
    const deferred = new Set(unreachable ? [unreachable] : []);
    const pendingFloor = pendingParallelFloor(job, world);
    const suggestions = suggestPartActions(part, world, origin, job.assignmentVersion, 8, deferred, superseded, pendingFloor);
    const supportingParts = [];
    let outsideSupport = [];
    if (result.differences.some(cell => cell.reason === 'missing') && !suggestions.actions.length) {
        const positions = new Set(suggestions.pendingFloor?.map(({pos})=>pos.join(',')) ??
            cells.filter(cell => cell.block !== 'air' && world.read(cell.pos) === 'air')
                .flatMap(cell => faces.map(step => cell.pos.map((n, i) => n + step[i]).join(','))));
        const others = parts.filter(other => other.id !== partId);
        const candidates = others.filter(other => liveCells(other.cells, superseded).some(cell => cell.block !== 'air'
            && world.read(cell.pos) === 'air' && positions.has(cell.pos.join(','))));
        for (const other of [...candidates, ...others.filter(other => !candidates.includes(other))]) {
            const actions = suggestPartActions(other, world, origin, job.assignmentVersion, 1, deferred, superseded, pendingFloor).actions;
            if (actions.length) supportingParts.push({ partId: other.id, title: other.title, actions });
            if (supportingParts.length === 2) break;
        }
        if(job.teamTask && !fullTask && !candidates.some(other => supportingParts.some(support=>support.partId===other.id)))
            outsideSupport = outsideSupportFor(job, world, parts, positions);
    }
    return { ...describePart(part, world, origin, superseded), assignmentVersion: job.assignmentVersion,
        differences: result.differences.slice(offset, offset + limit), differenceCount: result.differences.length,
        nextOffset: offset + limit < result.differences.length ? offset + limit : null,
        suggestions, supportingParts,
        ...(superseded.size ? { supersededNote: '被队友覆盖的格子已从差异与建议中剔除；不要反复拆改别人的成果。' } : {}),
        ...(outsideSupport.length ? { outsideSupport } : {}),
        ...(suggestions.entityBlockedCount ? {
            movementRecovery: 'entityBlockedCells 是仍有人或生物占用的世界坐标。优先执行 suggestions 中的可施工动作；仅在现场让开后补这些格。'
        } : suggestions.deferredUnreachable?.length ? {
            movementRecovery: 'deferredUnreachable 是上一次放置未能抵达的世界坐标。先做其余可执行格，或者观察站位后从另一侧接近，确认路径变化再单格重试。'
        } : {}),
        ...(outsideSupport.length ? {
            recovery: 'outsideSupport 是其他委托范围内尚未建好的相邻蓝图方块。把部件、坐标和可能负责的任务 ID 发给分派者，由团队决定施工顺序或重派。'
        } : supportingParts.length ? { recovery: '先执行 supportingParts 中本委托范围内可推进施工的动作，再复查当前部件。' } :
            suggestions.pendingFloorCount ? { recovery: '先等或施工尚未核验的下层格（见 suggestions.pendingFloor），再覆盖相同 X/Z；可先施工其他已就绪的位置。' } : {}) };
}
