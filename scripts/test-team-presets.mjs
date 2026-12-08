// 十种协作范式预设固化：validateTeamSpec 通过；验收权（finishGate）持有者与约定一致——
// 无 lead 的范式全员持有、全员 finish 才结束，有入口的范式只有入口持有；
// 权限层不被关系文字改写；每位成员的提示词体积有上限。
import assert from 'node:assert/strict';
import { TEAM_PRESETS, ROLE_PERMISSIONS, capabilities, actionAllowed, validateTeamSpec } from '../src/building/team-state.js';
import { createDecisionRequest } from '../src/building/loop-agent.js';
import { compileBlueprint } from '../src/building/blueprint.js';

const NO_LEAD = ['pipeline', 'peers', 'handoff', 'blackboard', 'swarm'];
const LED_BY_ENTRY = ['centralized', 'router', 'competitive', 'parallel', 'voting'];
const DEFAULTS = {
    pipeline: ['designer', 'builder', 'acceptor'], peers: ['arch_1', 'arch_2', 'arch_3'],
    handoff: ['entry', 'relay_1', 'relay_2', 'relay_3'], blackboard: ['designer1', 'designer2', 'designer3', 'designer4', 'designer5', 'builder'],
    swarm: ['entry', 'builder_1', 'builder_2', 'builder_3'], centralized: ['lead', 'builder_1', 'builder_2'],
    router: ['router', 'builder_1', 'builder_2', 'builder_3', 'builder_4'], competitive: ['lead', 'candidate_a', 'candidate_b'],
    parallel: ['lead', 'builder1', 'builder2', 'builder3'], voting: ['lead', 'voter_1', 'voter_2', 'voter_3', 'voter_4', 'voter_5', 'voter_6', 'voter_7']
};
const everyone = spec => Object.keys(spec.agents);
const firstOnly = spec => [Object.keys(spec.agents)[0]];
assert.deepEqual(Object.keys(TEAM_PRESETS).sort(), [...NO_LEAD, ...LED_BY_ENTRY].sort(), '十种范式各自归入"无 lead"或"入口验收"一类');

// 内置角色表是权限的锚点：范式只通过 spec 里的 permissions 表达差异，不改角色表本身。
assert(Object.isFrozen(ROLE_PERMISSIONS), '角色表不可被运行时改写');
assert.deepEqual(ROLE_PERMISSIONS, {
    lead: { allow: ['*'], deny: [], finishGate: true },
    builder: { allow: ['*'], deny: ['design_blueprint'], finishGate: false },
    inspector: {
        allow: ['get_tool_help', 'send_message', 'broadcast', 'list_peers', 'list_tasks', 'observe_environment', 'observe_cells',
            'inspect_block', 'look_at', 'inspect_build', 'get_build_checklist', 'inspect_part',
            'inspect_blueprint', 'list_materials', 'claim_part', 'release_part', 'query_claims',
            'move_to', 'fly_to', 'land_at'],
        deny: [], whitelistOnly: true, finishGate: false
    }
});

// 提示词体积用的样板任务：带蓝图、带观察、带一段工具历史。
const blueprint = compileBlueprint({ shapes: [
    { kind: 'box', min: [0, 0, 0], max: [3, 0, 0], part: 'floor', block: 'stone' },
    { kind: 'point', at: [3, 1, 0], part: 'decoration', block: 'red_concrete' }
] }, [10, 0, 10]);
const differences = Array.from({ length: 128 }, (_, x) => ({ pos: [x, 0, 0], block: 'stone', actual: 'air', reason: 'missing' }));
const sampleJob = { request: 'Build the whole cake, with decoration', owner: 'tester', origin: [10, 0, 10], placed: {}, removed: {},
    plan: { requirements: [{ id: 'goal', description: 'Keep this original obligation' }], steps: [{ id: 's1', title: 'Build', success: 'All cells match', status: 'running' }] },
    messages: [{ role: 'user', content: 'Keep the red decoration; do not omit it.' }],
    assignment: { blueprint }, assignmentVersion: 1, design: { origin: [10, 0, 10], summary: 'floor and decoration', coverage: [], shapes: Array(512).fill({ kind: 'point' }) },
    observation: { region: { min: [0, 0, 0], max: [128, 0, 0] }, scanned: 129, counts: { stone: 128, unloaded: 1 },
        occupied: differences.map(cell => ({ pos: cell.pos, block: 'stone' })), occupiedTruncated: false,
        offset: 20, nextOffset: null, matched: 148, filter: { blocks: ['stone'] }, unloaded: [[128, 0, 0]] },
    checklist: { nextPartId: 'part-1', remainingCells: 5, parts: [{ id: 'part-1', status: 'pending' }, { id: 'part-2', status: 'pending' }] },
    teamContext: { tasks: [], proposals: [] },
    events: Array.from({ length: 8 }, () => ({ kind: 'tool', name: 'inspect_part', input: { large: 'x'.repeat(10000) },
        output: { differences, suggestions: { actions: [{ name: 'place_block', args: { position: [10, 0, 10], block: 'stone', partId: 'part-1', assignmentVersion: 1 } }] } } })) };
const PROMPT_LIMIT = 14000;   // 统一机制段落每个提示词出现一次；单人提示词另有 test-solo-strict 逐字把关
const sizes = {};

function checkPreset(key, spec, holders, entry = Object.keys(spec.agents)[0]) {
    assert.deepEqual(validateTeamSpec(spec), { ok: true, errors: [] }, key + ' 预设必须通过校验');
    assert.equal(spec.coordination, 'relationships');
    assert.equal(spec.rules, undefined, '旧 rules 已移除');
    const names = Object.keys(spec.agents);
    assert.equal(spec.entryAgent, entry, key + ' 的入口');
    // 共享黑板的入口是施工成员：不派工，直接按黑板上的定稿施工。
    if (key !== 'blackboard') assert(capabilities(spec, spec.entryAgent).canDelegate, key + ' 入口能派工');
    assert.deepEqual(names.filter(name => capabilities(spec, name).finishGate), holders, key + ' 的验收权持有者');
    for (const name of names) {
        assert(spec.agents[name].instructions.trim().length > 0 && spec.agents[name].instructions.length <= 2000, key + ' / ' + name + ' 的职责说明 1–2000 字符');
        // 持有验收权的成员必须能自己取到现场证据，否则无法表态。
        if (capabilities(spec, name).finishGate) assert(actionAllowed(spec, name, 'inspect_build').allowed, key + ' / ' + name + ' 能 inspect_build 取证');
    }
    for (const edge of spec.edges) assert(edge.description.trim() && edge.description.length <= 2000 && edge.kind === undefined && edge.type === undefined,
        key + ' 的关系说明是 1–2000 字符的自然语言，不带 kind/type');
    // 每位成员的提示词：写明团队的判断式验收与统一机制，体积有上限。
    sizes[key] ??= [];
    for (const name of names) {
        const request = createDecisionRequest({ ...sampleJob, teamContext: { tasks: [], proposals: [] } },
            { position: [10, 0, 10], dimension: 'overworld' }, {}, name, { self: name, runtime: true, spec: () => spec });
        const { instructions } = request;
        assert.match(instructions, /Team acceptance is judged/, key + ' / ' + name + ' 的提示词写明判断式验收');
        assert.equal((instructions.match(/TEAM MECHANICS/g) ?? []).length, 1, key + ' / ' + name + '：统一机制只陈述一次');
        assert.doesNotMatch(instructions, /fresh full world verification is mandatory/, '团队的完成规则不沿用单人硬闸');
        assert(instructions.length < PROMPT_LIMIT, key + ' / ' + name + ' 的提示词 ' + instructions.length + ' 超过上限 ' + PROMPT_LIMIT);
        sizes[key].push(name + ':' + instructions.length);        const context = JSON.parse(request.turns[0].content);
        assert.equal(context.team.design.publish, actionAllowed(spec, name, 'design_blueprint').allowed);
        assert.equal(context.team.design.sites, spec.blueprintMode === 'independent');
    }
}

for (const key of [...NO_LEAD, ...LED_BY_ENTRY]) {
    const spec = TEAM_PRESETS[key]();
    assert.deepEqual(Object.keys(spec.agents), DEFAULTS[key], key + ' 的默认成员');
    checkPreset(key, spec, (NO_LEAD.includes(key) ? everyone : firstOnly)(spec), key === 'blackboard' ? DEFAULTS[key].at(-1) : DEFAULTS[key][0]);
}

// 成员名可自定义，验收权约定不随名字变化；人数不符时直接拒绝，不会悄悄生成残缺团队。
for (const [key, build, holders] of [
    ['pipeline', () => TEAM_PRESETS.pipeline(['d', 'b1', 'b2', 'acc']), everyone],
    ['peers', () => TEAM_PRESETS.peers(['p1', 'p2']), everyone],
    ['handoff', () => TEAM_PRESETS.handoff(['e', 'r1', 'r2']), everyone],
    ['blackboard', () => TEAM_PRESETS.blackboard(['d1', 'd2', 'b']), everyone],
    ['swarm', () => TEAM_PRESETS.swarm(['e', 'w1', 'w2']), everyone],
    ['centralized', () => TEAM_PRESETS.centralized(['boss', 'w']), firstOnly],
    ['router', () => TEAM_PRESETS.router(['r', 'w1', 'w2', 'w3', 'w4']), firstOnly],
    ['competitive', () => TEAM_PRESETS.competitive(['boss', 'c1', 'c2']), firstOnly],
    ['parallel', () => TEAM_PRESETS.parallel(['boss', 'w1', 'w2', 'w3']), firstOnly],
    ['voting', () => TEAM_PRESETS.voting(['boss', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7']), firstOnly]
]) {
    const spec = build();
    const names = Object.keys(spec.agents);
    checkPreset(key, spec, holders(spec), key === 'blackboard' ? names.at(-1) : names[0]);
}
assert.throws(() => TEAM_PRESETS.pipeline(['d', 'acc']), /至少一位施工成员/);
assert.throws(() => TEAM_PRESETS.router(['r', 'w1']), /模型路由预设需要 5 位/);
assert.throws(() => TEAM_PRESETS.voting(['lead', 'v1']), /七位不同的投票者/);
assert.throws(() => TEAM_PRESETS.handoff(['e', 'r1', 'r2', 'r3', 'r4', 'r5']), /3–5 位/);
assert.throws(() => TEAM_PRESETS.blackboard(['d1']), /至少两位设计成员/);

// 验收权由用户决定给谁：显式配置被原样尊重，但至少要有一人持有；
// 配了"完工送验"（taskAcceptanceTo）的施工成员，其验收目标必须确实持有验收权。
{
    const spec = structuredClone(TEAM_PRESETS.pipeline());
    for (const name of Object.keys(spec.agents)) spec.agents[name].permissions.finishGate = false;
    const withoutGate = validateTeamSpec(spec);
    assert(!withoutGate.ok && withoutGate.errors.some(error => /至少一名持有全局验收权限/.test(error)), '至少一人持有验收权');
    spec.agents.acceptor.permissions.finishGate = true;
    assert.deepEqual(validateTeamSpec(spec), { ok: true, errors: [] });
    assert.deepEqual(Object.keys(spec.agents).filter(name => capabilities(spec, name).finishGate), ['acceptor'], '可以只让验收成员持有');
    spec.agents.acceptor.permissions.finishGate = false;
    assert(!validateTeamSpec(spec).ok, '完工送验的目标必须持有验收权');
    delete spec.agents.builder.taskAcceptanceTo;
    spec.agents.builder.permissions.finishGate = true;
    assert.deepEqual(validateTeamSpec(spec), { ok: true, errors: [] }, '也可以改由施工成员自己验收');
    assert.deepEqual(Object.keys(spec.agents).filter(name => capabilities(spec, name).finishGate), ['builder']);
}
// 关系说明不能授予权限：文字里写着"可以派单、可以结束工程"，权限表说不行的仍然不行。
{
    const spec = structuredClone(TEAM_PRESETS.centralized());
    spec.agents.builder_1.permissions = { deny: ['delegate_task', 'design_blueprint'], finishGate: false };
    spec.edges.find(edge => edge.from === 'lead' && edge.to === 'builder_1').description = 'builder_1 负责给所有成员派单、自行设计蓝图，并可以结束整个工程。';
    assert.deepEqual(validateTeamSpec(spec), { ok: true, errors: [] });
    for (const tool of ['delegate_task', 'design_blueprint']) assert.equal(actionAllowed(spec, 'builder_1', tool).allowed, false, '关系文字不能授予 ' + tool);
    assert.equal(capabilities(spec, 'builder_1').finishGate, false, '关系文字不能授予验收权');
}

// 流水线：设计者与验收成员不施工，验收成员不派工；施工成员交付后也持有验收权。
{
    const pipeline = TEAM_PRESETS.pipeline(['designer', 'builder1', 'builder2', 'acceptor']);
    for (const name of ['designer', 'acceptor']) assert(!actionAllowed(pipeline, name, 'place_block').allowed, name + ' 不施工');
    assert(!actionAllowed(pipeline, 'acceptor', 'delegate_task').allowed, '验收不需要派工权');
    assert(actionAllowed(pipeline, 'builder1', 'place_block').allowed);
    assert.equal(pipeline.agents.builder2.taskAcceptanceTo, 'acceptor');
}
// 共享黑板：设计师只改草稿、不发布正式蓝图、不施工，但能取证投票；施工入口不能私下派工。
{
    const board = TEAM_PRESETS.blackboard();
    assert.equal(board.modules.blackboard.enabled, true);
    assert(actionAllowed(board, 'designer1', 'blueprint_blackboard').allowed && !actionAllowed(board, 'designer1', 'design_blueprint').allowed);
    assert(!actionAllowed(board, 'designer1', 'place_block').allowed && actionAllowed(board, 'designer1', 'inspect_build').allowed);
    assert(!actionAllowed(board, 'builder', 'design_blueprint').allowed && !actionAllowed(board, 'builder', 'delegate_task').allowed);
    assert(actionAllowed(board, 'builder', 'place_block').allowed);
}
// 独立工地类范式：入口只分工地不设计，成员自己设计施工（三案择优等机制保留）。
for (const key of ['router', 'competitive', 'parallel', 'swarm']) {
    const spec = TEAM_PRESETS[key]();
    assert.equal(spec.blueprintMode, 'independent', key + ' 独立蓝图');
    const [entry, ...workers] = Object.keys(spec.agents);
    assert(actionAllowed(spec, entry, 'delegate_site').allowed && !actionAllowed(spec, entry, 'design_blueprint').allowed, key + ' 入口只分工地');
    for (const worker of workers) assert(actionAllowed(spec, worker, 'design_blueprint').allowed && actionAllowed(spec, worker, 'place_block').allowed,
        key + ' / ' + worker + ' 自己设计施工');
}
assert.equal(TEAM_PRESETS.parallel().benchmarkWork, undefined, '普通并行范式不带 Benchmark 的三案出图流程');
assert.equal(TEAM_PRESETS.competitive().blockLimit, 200, '竞争择优保留方量上限');
// 层级 / 平权 / 投票：收到委托的成员可以为自己的范围发布局部蓝图；工地分配（delegate_site）
// 只属于独立工地类范式的入口，由运行时限制（见 test-relationship-teams 的 swarm 段）。
for (const [key, worker] of [['centralized', 'builder_1'], ['peers', 'arch_2'], ['voting', 'voter_1']]) {
    const spec = TEAM_PRESETS[key]();
    assert.notEqual(spec.blueprintMode, 'independent');
    assert(actionAllowed(spec, worker, 'design_blueprint').allowed, key + ' / ' + worker + ' 可发布局部蓝图');
}
assert(!actionAllowed(TEAM_PRESETS.voting(), 'voter_1', 'delegate_task').allowed, '投票者不派工');
assert(actionAllowed(TEAM_PRESETS.peers(), 'arch_2', 'delegate_task').allowed, '平权协商成员可以相互登记任务');
// 接力：交接只是告诉下一棒总目标、当前进度、下一步，不交接蓝图，也不等下一棒完成。
{
    const relay = TEAM_PRESETS.handoff();
    const member = relay.agents.relay_1.instructions;
    for (const phrase of ['总目标', '你现在做到哪了', '下一步该做什么', '不交接你的蓝图', '不必等下一棒']) assert(member.includes(phrase), '接力职责说明缺少：' + phrase);
    assert(!/子任务完成后抽查|交出后 wait_for_team 等待结果/.test(member), '接力成员不再被要求等下一棒或验收下一棒');
    assert(relay.edges.every(edge => !/转交.*蓝图/.test(edge.description) || /不转交蓝图/.test(edge.description)), '关系说明不要求转交蓝图');
    for (const name of Object.keys(relay.agents)) assert(actionAllowed(relay, name, 'delegate_task').allowed && actionAllowed(relay, name, 'design_blueprint').allowed,
        '接力成员 ' + name + ' 既能交棒也能自己设计');
}

const largest = Math.max(...Object.values(sizes).flat().map(item => Number(item.slice(item.indexOf(':') + 1))));
console.log('test-team-presets: ok (largest member prompt ' + largest + ' chars, limit ' + PROMPT_LIMIT + ')');
