import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { parseAction } from '../src/building/action-protocol.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { MATERIALS, GRAVITY_MATERIALS, materialNames } from '../src/building/materials.js';
import { compilePlacement, executePlacement } from '../src/building/placement-actions.js';
import { createBuildingTools } from '../src/building/tools.js';
import { checklistParts } from '../src/building/checklist.js';
import { createBuildingLoop, createDecisionRequest } from '../src/building/loop-agent.js';

const tool = (name, args = {}) => ({ action: 'tool', name, args });
const origin = [11, -60, 1];
function fixture(shapes) {
    const blocks = new Map(), writes = [];
    const world = {
        read: pos => blocks.get(pos.join(',')) ?? (pos[1] < origin[1] ? 'stone' : 'air'),
        snapshot: () => ({ dimension: 'overworld', position: [15, -60, 7], gameMode: 'creative' }),
        async prepare() {},
        async place(cell) { writes.push(cell.pos); blocks.set(cell.pos.join(','), cell.block); return 'placed'; }
    };
    const job = { request: '建造蛋糕', origin, dimension: 'overworld', placed: {}, removed: {}, events: [],
        assignmentVersion: 1, design: { origin, shapes }, plan: { requirements: [{ id: 'goal', description: '建造蛋糕' }], steps: [] },
        assignment: { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes }, origin) } };
    const tools = createBuildingTools({ world, job, checkpoint: async () => {} });
    return { job, world, blocks, writes, tools };
}

// The real regression: a legal action with an explanatory note is accepted.
// Aliases normalize without relaxing validation of the operation itself.
const place = tool('place_cube', { origin: [-3, 0, -2], size: 1, block: 'white_wool', coordinateSpace: 'blueprint' });
assert.deepEqual(parseAction(JSON.stringify({ ...place, note: '先逐层放置' })), place);
assert.deepEqual(parseAction(JSON.stringify({ type: 'tool', tool: 'place_cube', parameters: { ...place.args, comment: '说明' }, notes: ['a', 'b'] })), place);
assert.deepEqual(parseAction(JSON.stringify({ action: 'place_cube', arguments: place.args, explanation: '说明' })), place);
for (const value of [
    { ...place, name: 'exec', note: 'ignore me' },
    { ...place, args: { ...place.args, hollow: true } },
    { ...place, note: { action: 'dig_block' } },
    { ...place, parameters: { origin: [100, 100, 100] } },
    { ...place, type: 'skill' },
    { ...place, actions: [place, place] }
]) assert.throws(() => parseAction(JSON.stringify(value)));
// 追加第二个对象不再整条作废：只取第一个，丢弃说明放在 notes.warnings（见 test-action-tolerance.mjs）。
{
    const notes = {};
    const first = parseAction(JSON.stringify(place) + '\n' + JSON.stringify(place), notes);
    assert.deepEqual(first, place, '动作本身不被附加内部字段');
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /追加了 1 个 JSON 对象/);
}
// 首段本身非法时仍按原参数错误上报，不被容错掩盖。
assert.throws(() => parseAction('{"action":"place_block","args":{"position":[1,2],"block":"stone"}}{"action":"end_turn"}'),
    error => error.code === 'INVALID_ARGUMENT' && error.field === 'args.position');

// Registry policy opens non-cubes; gravity and special blocks are allowed with notes.
{
    const registry = minecraftData('1.21.6');
    const names = materialNames(registry);
    assert(names.length > 900);
    for (const name of ['oak_stairs', 'oak_slab', 'oak_log', 'oak_door', 'red_bed', 'torch', 'lantern', 'chest', 'tnt', 'bedrock', 'sand', 'cake']) {
        assert(names.includes(name), name);
        const single = () => compileBlueprint({ shapes: [{ kind: 'point', at: [0, 0, 0], block: name }] }, origin);
        if (['oak_door','red_bed'].includes(name)) assert.throws(single, /两格/);
        else assert.doesNotThrow(single);
    }
    assert(!MATERIALS.includes('water'), 'fluid/internal states without inventory items are not standalone materials');
    const f = fixture([{ kind: 'point', at: [0, 0, 0], block: 'stone' }]);
    // 重力/特殊方块不再被程序拒绝：可放置，风险走 placementNotes。
    assert.doesNotThrow(() => compilePlacement('place_block', { position: origin, block: 'sand' }));
    const cakeInfo = await f.tools.call('list_materials', { query: 'cake', limit: 1 });
    assert(cakeInfo.notes?.cake?.length, 'cake 应带特殊放置提示');
    const matches = await f.tools.call('list_materials', { query: 'stairs', limit: 2 });
    assert.equal(matches.materials.length, 2);
    assert(matches.materials.every(item => item.name.endsWith('_stairs')));
    assert.equal(matches.nextOffset, 2);
}

const base = [
    { kind: 'box', part: '底部两侧', min: [-1, 0, -3], max: [1, 1, -3], block: 'white_wool' },
    { kind: 'box', part: '底部主体', min: [-3, 0, -2], max: [3, 1, 2], block: 'white_wool' },
    { kind: 'box', part: '底部两侧', min: [-1, 0, 3], max: [1, 1, 3], block: 'white_wool' }
];

// The audit fixture has two empty cells surrounded by stone.
{
    const f = fixture([{ kind: 'box', min: [0,0,0], max: [0,1,0], block: 'stone' }]);
    const [x,y,z] = origin;
    for (const dy of [0,1]) for (const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        f.blocks.set([x+dx,y+dy,z+dz].join(','), 'stone');
    }
    f.blocks.set([x,y+2,z].join(','), 'stone');
    const args = { position: [x,y+1,z], block: 'stone', partId: 'part-1', assignmentVersion: 1 };
    const preview = await f.tools.call('place_block', { ...args, preview: true });
    assert.deepEqual(preview.warnings.map(w => w.reason), ['lower_cell_pending','would_enclose_target']);
    assert.deepEqual(f.writes, []);
    assert.equal((await f.tools.call('place_block', args)).status, 'completed');
    assert.deepEqual(f.writes, [args.position]);
}
// Only requested properties count for verification.
{
    const state = { facing: 'east', half: 'bottom' };
    const shape = {kind:'point', at:[0,0,0], block:'oak_stairs', state};
    const f = fixture([shape]);
    f.world.readState = () => ({facing:'west', half:'bottom'});
    const args = {position:origin, block:shape.block};
    const placed = await f.tools.call('place_block', args);
    assert.equal(placed.differences[0].reason, 'state_mismatch');
    assert.equal(f.job.checklist.parts[0].verified, 0);
    f.world.readState = () => ({...state, waterlogged:false});
    assert.equal((await f.tools.call('place_block', args)).status, 'completed');
    assert.equal(f.writes.length, 1);
    assert.throws(() => fixture([{...shape, state:{axis:'x'}}]), /不支持/);
    for (const block of ['pitcher_plant','small_dripleaf']) {
        assert.throws(() => fixture([{kind:'point',at:[0,0,0],block}]), /两格/);
    }
}

// A pending lower cell is visible in preview but never vetoes a supported placement.
{
    const f = fixture([
        { kind: 'box', part: 'floor', min: [0,0,0], max: [1,0,0], block: 'stone' },
        { kind: 'box', part: 'next level', min: [0,1,0], max: [2,1,0], block: 'stone' },
    ]);
    const [x,y,z] = origin;
    f.blocks.set([x,y,z].join(','),'stone');
    const args = { start: [0,1,0], end: [2,1,0], block: 'stone',
        coordinateSpace: 'blueprint', partId: 'part-2', assignmentVersion: 1 };
    const preview = await f.tools.call('place_row', { ...args, preview: true });
    assert(preview.warnings.some(w => w.reason === 'lower_cell_pending' && w.below[0] === x+1));
    assert.equal(f.world.read([x,y+1,z]), 'air');
    assert.equal((await f.tools.call('place_row', args)).status, 'completed');
    assert.equal(f.world.read([x+1,y+1,z]), 'stone');
    f.blocks.set([x+1,y,z].join(','),'stone');
    assert.equal((await f.tools.call('place_row', args)).status, 'completed');
    assert.equal(f.world.read([x+2,y,z]), 'air', 'planned air remains open under the overhang');
}

// An underside may depend on a side-mounted anchor above it. With no direct
// bottom-up move, the anchor can be placed first without changing the design.
{
    const f = fixture([
        { kind: 'point', at: [0,0,0], part: 'underside', block: 'stone' },
        { kind: 'point', at: [0,1,0], part: 'anchor', block: 'stone' },
    ]);
    const [x,y,z] = origin;
    f.world.read = pos => f.blocks.get(pos.join(',')) ?? 'air';
    f.blocks.set([x+1,y+1,z].join(','),'stone');
    const options = { coordinateSpace: 'blueprint', assignmentVersion: 1, block: 'stone' };
    const check = await f.tools.call('inspect_part', { partId: 'part-2' });
    assert.deepEqual(check.suggestions.actions[0].args.position,[0,1,0]);
    assert.equal((await f.tools.call('place_block', { ...options, position: [0,1,0], partId: 'part-2' })).status,'completed');
    assert.equal((await f.tools.call('place_block', { ...options, position: [0,0,0], partId: 'part-1' })).status,'completed');
}

// Reproduce the actual cake omission: the 70-cell center is built, but 12 side
// cells remain. They stay visible even after 20 later tool feedback entries.
{
    const f = fixture(base);
    for (const cell of f.job.assignment.blueprint.blocks) if (cell.pos[2] >= -1 && cell.pos[2] <= 3) f.blocks.set(cell.pos.join(','), cell.block);
    f.job.events = Array.from({ length: 20 }, () => ({ kind: 'feedback', name: 'place_row', output: { status: 'completed' } }));
    const check = (await f.tools.call('get_build_checklist')).checklist;
    assert.equal(check.parts.find(part => part.title === '底部两侧').remaining, 12);
    assert.equal(check.parts.find(part => part.title === '底部主体').verified, 70);
    const context = JSON.parse(createDecisionRequest(f.job, f.world.snapshot(), {}).turns[0].content);
    assert.equal(context.constructionChecklist.parts[0].remaining, 12);
    const inspected = await f.tools.call('inspect_part', { partId: 'part-1' });
    assert.equal(inspected.suggestions.actions.length, 4);
    assert.equal(f.writes.length, 0, 'inspection never executes its suggestions');
    for (const action of inspected.suggestions.actions) await f.tools.call(action.name, action.args);
    assert.equal(f.tools.inspect().verified, 82);
    assert(f.job.checklist.parts.every(part => part.status === 'verified'));
    // A verified part can regress; neither a cached checkbox nor old evidence wins.
    f.blocks.delete('10,-60,-2');
    assert.equal(f.tools.refreshChecklist().parts[0].remaining, 1);
    assert.equal(f.tools.inspect().differences.length, 1);
    f.job.assignment.blueprint.parts[0].positions.pop();
    assert.throws(() => checklistParts(f.job), /遗漏/);
}

// A box that confused the live model yields exactly two planar suggestions.
// A frame's suggestions contain its 16 boundary cells, never its 9 air cells.
{
    const box = fixture([base[1]]);
    assert.throws(() => compilePlacement('place_rectangle', { min: [-3, 0, -2], max: [3, 1, 2], block: 'white_wool' }),
        error => error.code === 'PRIMITIVE_GEOMETRY' && error.message.includes('inspect_part'));
    const suggestions = (await box.tools.call('inspect_part', { partId: 'part-1' })).suggestions.actions;
    assert.equal(suggestions.length, 2);
    assert(suggestions.every(action => action.name === 'place_rectangle' && action.args.min[1] === action.args.max[1]));
    const frame = fixture([{ kind: 'frame', part: '奶油边框', min: [-2, 0, -2], max: [2, 0, 2], block: 'white_concrete' }]);
    const actions = (await frame.tools.call('inspect_part', { partId: 'part-1' })).suggestions.actions;
    const cells = actions.flatMap(action => compilePlacement(action.name, action.args).cells);
    assert.equal(cells.length, 16);
    assert(cells.every(cell => Math.abs(cell.pos[0]) === 2 || Math.abs(cell.pos[2]) === 2));
    for (const action of actions) await frame.tools.call(action.name, action.args);
    frame.blocks.set(origin.join(','), 'stone');
    const clearance = await frame.tools.call('inspect_part', { partId: 'clearance' });
    assert.equal(clearance.status, 'blocked');
    assert.equal(clearance.remaining, 1);
    // An occupied clearance cell now yields a dig suggestion with the observed block.
    const dig = clearance.suggestions.actions;
    assert.equal(dig.length, 1);
    assert.equal(dig[0].name, 'dig_block');
    assert.equal(dig[0].args.expectedBlock, 'stone');
    assert.equal(frame.tools.inspect().status, 'blocked');
    frame.blocks.set(origin.join(','), 'air');
    assert.equal((await frame.tools.call('inspect_part', { partId: 'clearance' })).suggestions.actions.length, 0);
    assert.equal(frame.tools.inspect().status, 'completed');
}

// Replacement and openings produce a single, non-overlapping final ownership
// map. Stale suggestions cannot silently execute against a newer blueprint.
{
    const f = fixture([
        { kind: 'box', part: '主体', min: [0, 0, 0], max: [2, 0, 2], block: 'quartz_block' },
        { kind: 'replace', part: '红色装饰', min: [1, 0, 1], max: [1, 0, 1], from: 'quartz_block', block: 'red_concrete' },
        { kind: 'opening', min: [0, 0, 0], max: [0, 0, 0] }
    ]);
    assert.equal(f.job.assignment.blueprint.parts.reduce((n, part) => n + part.positions.length, 0), 8);
    const p = await f.tools.call('inspect_part', { partId: 'part-1' });
    for (const action of p.suggestions.actions) for (const cell of compilePlacement(action.name, action.args).cells) {
        assert.notDeepEqual(cell.pos, [1, 0, 1]);
        assert.notDeepEqual(cell.pos, [0, 0, 0]);
    }
    f.job.assignmentVersion = 2;
    await assert.rejects(f.tools.call(p.suggestions.actions[0].name, p.suggestions.actions[0].args), /版本已变化/);
    assert.equal(f.writes.length, 0);
    delete f.job.assignment.blueprint.parts;
    assert.equal((await f.tools.call('get_build_checklist')).checklist.parts.filter(part => part.id !== 'clearance').length, 1,
        'old saved blueprints get complete layer-based parts');
}

// Full loop completion still re-reads the world after all parts were checked.
// A tampered saved checkbox cannot authorize completion after a block vanished.
{
    const f = fixture([{ kind: 'box', part: '平台', min: [0, 0, 0], max: [5, 0, 4], block: 'stone' }]);
    const done = { action: 'update_plan', steps: [{ id: 's1', title: '施工', success: '现场三十格正确', status: 'done', evidence: '部件通过' }] };
    const finish = { action: 'finish', summary: '完成', requirementReview: [{ requirementId: 'goal', satisfied: true, evidence: '现场通过' }] };
    const script = [tool('observe_environment', { region: { min: origin.map((n, i) => n - (i === 1 ? 1 : 0)),
        max: origin.map(n => n + 2) } }), done, { action: 'skill', name: 'design_blueprint', args: {} },
        { summary: '平台', coverage: [{ requirementId: 'goal', evidence: '三十格平台' }], shapes: f.job.design.shapes },
        tool('place_rectangle', { min: [0, 0, 0], max: [5, 0, 4], block: 'stone', coordinateSpace: 'blueprint' }),
        tool('inspect_part', { partId: 'part-1' }),
        () => { f.blocks.delete(origin.join(',')); return finish; }, { action: 'blocked', reason: '需要修复缺失格' }];
    const files = new Map();
    const progress = [];
    const agent = createBuildingLoop({ world: f.world, model: { async sendRequest() {
        const item = script.shift(); return JSON.stringify(typeof item === 'function' ? item() : item);
    } }, save: async (id, type, data) => {
        files.set(type, structuredClone(data));
        if (type === 'state' && data.placementProgress) {
            assert.equal(data.status, 'building');
            assert.equal(agent.placementProgress().verified, data.placementProgress.verified);
            progress.push([data.placementProgress.verified, data.placementProgress.total, Object.keys(data.placed).length]);
        }
    } });
    const result = await agent.start({ request: '建造平台', origin, dimension: 'overworld', owner: 'tester' });
    assert.equal(result.status, 'blocked');
    assert.deepEqual(progress, [[0, 30, 0], [25, 30, 25]]);
    assert.equal(agent.placementProgress(), undefined);
    assert(agent.snapshot().events.some(event => event.output.message?.includes('现场验收尚未通过')));
    const saved = files.get('state');
    saved.checklist.parts.forEach(part => { part.status = 'verified'; part.remaining = 0; });
    const resumed = createBuildingLoop({ world: f.world, model: { async sendRequest() { return JSON.stringify({ action: 'blocked', reason: '先看清单' }); } }, save: async () => {} });
    resumed.restore(saved);
    await resumed.resume();
    assert.equal(resumed.snapshot().checklist.parts.find(part => part.id === 'part-1').remaining, 1);
}

// A teammate standing on the first target must not hold up the rest of a row.
{
    const h = fixture([{ kind: 'box', part: '平台', min: [0, 0, 0], max: [3, 0, 0], block: 'stone' }]);
    let standsOnSite = true;
    h.world.blockingEntities = pos => standsOnSite && pos.join(',') === origin.join(',') ? [{ name: 'designer1', self: false }] : [];
    const inspect = () => h.tools.call('inspect_part', { partId: 'part-1' });
    const first = await inspect();
    assert.deepEqual(first.suggestions.entityBlockedCells, [{ pos: origin, blockers: [{ name: 'designer1', self: false }] }]);
    assert.deepEqual(first.suggestions.actions[0].args.start, [1, 0, 0], 'recommend the clear remainder of the row');
    const alternative = first.suggestions.actions[0];
    await h.tools.call(alternative.name, alternative.args);
    assert.equal((await inspect()).remaining, 1, 'deferred cells still count toward acceptance');
    standsOnSite = false;
    const last = await inspect();
    assert.deepEqual(last.suggestions.actions[0].args.position, [0, 0, 0], 'resume the deferred cell when the designer moves');
    await h.tools.call(last.suggestions.actions[0].name, last.suggestions.actions[0].args);
    assert.equal((await inspect()).remaining, 0);
}

console.log('Checklist checks passed: metadata compatibility, registry materials/gravity policy, missing cake sides, geometric suggestions, part/air verification, revisions and resume.');
