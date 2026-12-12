// 十种协作范式预设固化：validateTeamSpec 通过；验收权（finish）默认按角色给、用户可以在前端改——
// 流水线只有验收成员持有，群体协作全员持有，其余默认由入口验收。
// 权限层不被关系文字改写；每位成员的提示词体积有上限。
import assert from 'node:assert/strict';
import { TEAM_PRESETS, ROLE_PERMISSIONS, capabilities, actionAllowed, refreshSwarmInstructions, validateTeamSpec } from '../src/building/team-state.js';
import { createDecisionRequest } from '../src/building/loop-agent.js';
import { decisionInstructions } from '../src/building/decision-context.js';
import { createBuildingTools } from '../src/building/tools.js';
import { compileBlueprint } from '../src/building/blueprint.js';

const EVERYONE = ['swarm'];
const ENTRY_ONLY = ['centralized', 'router', 'competitive', 'parallel', 'voting', 'peers', 'blackboard', 'handoff'];
const LAST_MEMBER = ['pipeline'];
const DEFAULTS = {
    pipeline: ['designer', 'builder', 'acceptor'], peers: ['arch_1', 'arch_2', 'arch_3'],
    handoff: ['entry', 'relay_1', 'relay_2', 'relay_3'], blackboard: ['designer1', 'designer2', 'designer3', 'designer4', 'designer5', 'builder'],
    swarm: ['entry', 'builder_1', 'builder_2', 'builder_3'], centralized: ['lead', 'builder_1', 'builder_2'],
    router: ['router', 'builder_1', 'builder_2', 'builder_3', 'builder_4'], competitive: ['lead', 'candidate_a', 'candidate_b'],
    parallel: ['lead', 'builder1', 'builder2', 'builder3'], voting: ['lead', 'voter_1', 'voter_2', 'voter_3', 'voter_4', 'voter_5', 'voter_6', 'voter_7']
};
const everyone = spec => Object.keys(spec.agents);
const firstOnly = spec => [Object.keys(spec.agents)[0]];
// 默认的验收权持有者：全员类是所有人，流水线是末位（验收成员），共享黑板是末位（施工入口），其余是首位（入口）。
const acceptors = (key, spec) => EVERYONE.includes(key) ? everyone(spec) : ['pipeline', 'blackboard'].includes(key) ? [Object.keys(spec.agents).at(-1)] : firstOnly(spec);
const entryOf = (key, spec) => key === 'blackboard' ? Object.keys(spec.agents).at(-1) : Object.keys(spec.agents)[0];
assert.deepEqual(Object.keys(TEAM_PRESETS).sort(), [...EVERYONE, ...ENTRY_ONLY, ...LAST_MEMBER].sort(), '十种范式各自归入"全员 / 入口 / 验收成员"一类');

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
        // 不是全员持有的范式：职责说明不能让成员以为自己默认就要 finish。
        if (holders.length !== names.length) assert(!/全员都持有验收权|全员 finish|你也持有验收权|你持有验收权，/.test(spec.agents[name].instructions),
            key + ' / ' + name + ' 的职责说明不宣称自己默认持有验收权');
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
        sizes[key].push(name + ':' + instructions.length);
        const context = JSON.parse(request.turns[0].content);
        assert.equal(context.team.design.publish, actionAllowed(spec, name, 'design_blueprint').allowed);
        assert.equal(context.team.design.sites, spec.blueprintMode === 'independent');
        // 下一步提示用的能力位：本成员有设计权限，且其他成员都没有（按范围委托就没人能设计）。
        const publishers = names.filter(peer => actionAllowed(spec, peer, 'design_blueprint').allowed);
        assert.equal(context.team.design.onlyPublisher, context.team.design.publish && publishers.length === 1,
            key + ' / ' + name + ' 的 onlyPublisher 标记');
    }
}

for (const key of [...EVERYONE, ...ENTRY_ONLY, ...LAST_MEMBER]) {
    const spec = TEAM_PRESETS[key]();
    assert.deepEqual(Object.keys(spec.agents), DEFAULTS[key], key + ' 的默认成员');
    checkPreset(key, spec, acceptors(key, spec), entryOf(key, spec));
}

// 成员名可自定义，验收权约定不随名字变化；人数不符时直接拒绝，不会悄悄生成残缺团队。
for (const key of [...EVERYONE, ...ENTRY_ONLY, ...LAST_MEMBER]) {
    const names = { pipeline: ['d', 'b1', 'b2', 'acc'], peers: ['p1', 'p2'], handoff: ['e', 'r1', 'r2'],
        blackboard: ['d1', 'd2', 'b'], swarm: ['e', 'w1', 'w2'], centralized: ['boss', 'w'],
        router: ['r', 'w1', 'w2', 'w3', 'w4'], competitive: ['boss', 'c1', 'c2'], parallel: ['boss', 'w1', 'w2', 'w3'],
        voting: ['boss', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'] }[key];
    const spec = TEAM_PRESETS[key](names);
    assert.deepEqual(Object.keys(spec.agents), names, key + ' 的自定义成员名');
    checkPreset(key, spec, acceptors(key, spec), entryOf(key, spec));
}
assert.throws(() => TEAM_PRESETS.pipeline(['d', 'acc']), /至少一位施工成员/);
assert.throws(() => TEAM_PRESETS.router(['r', 'w1']), /模型路由预设需要 5 位/);
assert.throws(() => TEAM_PRESETS.voting(['lead', 'v1']), /七位不同的投票者/);
assert.throws(() => TEAM_PRESETS.handoff(['e', 'r1', 'r2', 'r3', 'r4', 'r5']), /3–5 位/);
assert.throws(() => TEAM_PRESETS.blackboard(['d1']), /至少两位设计成员/);

{
    const spec = TEAM_PRESETS.handoff();
    assert(validateTeamSpec(spec).ok);
    spec.agents.entry.permissions.finishGate = false;
    spec.agents.relay_1.permissions.finishGate = true;
    const validation = validateTeamSpec(spec);
    assert.equal(validation.ok, false);
    assert(validation.errors.some(error => /接力协作入口必须持有全局验收权限/.test(error)));
    spec.agents.entry.permissions.finishGate = true;
    assert(validateTeamSpec(spec).errors.some(error => /接力协作仅由入口全局验收.*relay_1/.test(error)));
    spec.agents.relay_1.permissions.finishGate = false;
    assert(validateTeamSpec(spec).ok);
}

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

// 流水线：设计者发布共享蓝图；施工成员只按蓝图建造（没有设计权限、默认没有验收权）；
// 验收成员不施工、不派工、不设计，独自持有验收权。
{
    const pipeline = TEAM_PRESETS.pipeline(['designer', 'builder1', 'builder2', 'acceptor']);
    for (const name of ['designer', 'acceptor']) assert(!actionAllowed(pipeline, name, 'place_block').allowed, name + ' 不施工');
    assert(!actionAllowed(pipeline, 'acceptor', 'delegate_task').allowed, '验收不需要派工权');
    assert(!actionAllowed(pipeline, 'acceptor', 'design_blueprint').allowed, '验收成员不设计');
    assert(actionAllowed(pipeline, 'designer', 'design_blueprint').allowed, '设计者发布共享蓝图');
    assert(actionAllowed(pipeline, 'builder1', 'place_block').allowed);
    for (const name of ['builder1', 'builder2']) {
        assert(!actionAllowed(pipeline, name, 'design_blueprint').allowed, name + ' 只按蓝图建造，不设计');
        assert(pipeline.agents[name].instructions.includes('你没有设计权限，不要调用 design_blueprint'), name + ' 的职责说明写明不设计');
        assert(!/你持有验收权，|全员 finish/.test(pipeline.agents[name].instructions), '施工成员默认没有验收权');
    }
    for (const phrase of ['蓝图设计者', '再用 design_blueprint 发布共享蓝图', '验收默认由 acceptor 完成'])
        assert(pipeline.agents.designer.instructions.includes(phrase), '设计者职责说明缺少：' + phrase);
    assert(!pipeline.agents.designer.instructions.includes('共享蓝图不是前置'), '流水线的设计者必须先发布共享蓝图');
    assert.equal(pipeline.agents.builder2.taskAcceptanceTo, 'acceptor');
}
// 共享黑板：设计师只改草稿、不发布正式蓝图、不施工，默认也不持有验收权；施工入口不能私下派工。
{
    const board = TEAM_PRESETS.blackboard();
    assert.equal(board.modules.blackboard.enabled, true);
    assert(actionAllowed(board, 'designer1', 'blueprint_blackboard').allowed && !actionAllowed(board, 'designer1', 'design_blueprint').allowed);
    assert(!actionAllowed(board, 'designer1', 'place_block').allowed && !actionAllowed(board, 'designer1', 'inspect_build').allowed);
    assert(board.agents.designer1.instructions.includes('验收默认由 Builder 负责'), '设计师职责说明写明验收默认由施工入口负责');
    assert(!actionAllowed(board, 'builder', 'design_blueprint').allowed && !actionAllowed(board, 'builder', 'delegate_task').allowed);
    assert(actionAllowed(board, 'builder', 'place_block').allowed);
}
// 验收权是用户配置的：只在前端勾上 finishGate（白名单里没有 inspect_build）也足以让该成员取证并表态。
{
    const board = structuredClone(TEAM_PRESETS.blackboard(['d1', 'd2', 'b']));
    board.agents.d1.permissions.finishGate = true;
    assert.deepEqual(validateTeamSpec(board), { ok: true, errors: [] }, '前端可以把验收权配置给任何成员');
    assert.deepEqual(Object.keys(board.agents).filter(name => capabilities(board, name).finishGate), ['d1', 'b'], '所有持有者都提交才结束');
    const team = { self: 'd1', runtime: true, spec: () => board };
    const job = { owner: 'tester', request: '验收', origin: [0, 0, 0], dimension: 'overworld', placed: {}, removed: {}, events: [],
        plan: { requirements: [{ id: 'goal', description: '验收' }], steps: [] }, teamContext: { tasks: [], proposals: [] } };
    // 协调回合：验收者要能 inspect_build，并且这一轮就提供 finish 动作。
    const protocol = decisionInstructions({ ...job, teamCoordination: true }, team, 'd1');
    assert(protocol.instructions.includes('"inspect_build":{'), '白名单外的 inspect_build 出现在验收者的工具里');
    assert(protocol.instructions.includes('"finish":{'), '协调回合提供 finish');
    assert(!protocol.instructions.includes('"place_block":{'), '验收权不授予施工');
    const evidenceJob = { ...job, teamCoordination: true, assignment: { version: 1, dimension: 'overworld', blueprint },
        assignmentVersion: 1, design: { origin: [10, 0, 10] } };
    const world = { snapshot: () => ({ dimension: 'overworld' }), read: () => 'stone' };
    const report = await createBuildingTools({ team, job: evidenceJob, world }).call('inspect_build', {});
    assert.equal(report.project, true, '验收成员的 inspect_build 返回全场现场证据');
    await assert.rejects(createBuildingTools({ team, job: { ...evidenceJob, teamCoordination: false }, world })
        .call('place_block', { position: [10, 1, 10], block: 'stone', partId: 'part-1', assignmentVersion: 1 }),
        /团队角色 .* 不允许执行 place_block/, '验收权不放宽其他工具的权限');
    // 同一成员没有勾验收权时：协调回合不提供 finish，也不放行 inspect_build。
    const plain = decisionInstructions({ ...job, teamCoordination: true }, { ...team, self: 'd2', spec: () => board }, 'd2');
    assert(!plain.instructions.includes('"finish":{') && !plain.instructions.includes('"inspect_build":{'), '没有验收权就没有 finish 与取证');
}
// 下一步提示与成员的实际权限一致（以流水线为例）：设计者是唯一的蓝图发布者，被引导先发布
// 共享蓝图再派工；施工段按已发布蓝图施工、交付后不被引导设计或 finish；验收成员持有只读验收任务时直接取证并 finish。
{
    const pipeline = TEAM_PRESETS.pipeline();
    const world = { position: [10, 0, 10], dimension: 'overworld' };
    const request = (name, patch) => {
        const result = createDecisionRequest({ ...sampleJob, teamContext: { tasks: [], proposals: [] }, ...patch }, world, {}, name,
            { self: name, runtime: true, spec: () => pipeline });
        return { instructions: result.instructions, context: JSON.parse(result.turns[0].content) };
    };
    const stage = { id: 'stage-1', key: 'stage-1', to: 'builder', partIds: ['part-1'], status: 'running', dependsOn: [] };
    const designer = request('designer', { assignment: null, design: null });
    assert.equal(designer.context.team.design.onlyPublisher, true, '施工成员没有设计权限：设计者是唯一的蓝图发布者');
    assert.match(designer.context.nextStep, /先用 design_blueprint 发布共享蓝图，再按 partIds 派工/);
    assert(!/直接用 delegate_task \+ scope\.region/.test(designer.context.nextStep), '不给设计者"直接按范围委托"的选项（施工段无法自行设计）');
    assert.match(request('designer', { teamContext: { tasks: [stage], proposals: [] } }).context.nextStep, /委托在途：用 wait_for_team 等待交付/,
        '已有共享蓝图时，委托在途的提示不再引导设计');
    assert.match(request('designer', { teamContext: { tasks: [{ ...stage, status: 'completed' }], proposals: [] } }).context.nextStep,
        /全部委托已交付，验收权不在你手上/, '没有验收权的协调者等验收成员提交 finish');
    const builder = request('builder', { teamTask: { id: stage.id, partIds: ['part-1'], from: 'designer', success: '按蓝图完成', scope: null },
        checklist: { ...sampleJob.checklist, remainingCells: 0 },
        plan: { ...sampleJob.plan, steps: [{ id: 's1', title: 'Build', success: 'All cells match', status: 'done' }] },
        teamContext: { tasks: [stage], proposals: [] } });
    assert.match(builder.instructions, /Follow the published blueprint; design is not yours\./, '施工段被引导按已发布蓝图施工');
    assert(!builder.instructions.includes('"skill":{'), '施工段没有设计权限，不提供 design 所在的 skill 动作');
    assert.match(builder.context.nextStep, /本范围已全部施工并核验。下一步单独调用 complete_task 交付。$/, '施工段交付提示不包含 finish');
    const acceptor = request('acceptor', { teamTask: { id: 'acceptance', kind: 'acceptance', partIds: ['part-1'], from: 'builder', success: '验收', scope: null },
        teamContext: { tasks: [{ ...stage, id: 'acceptance', to: 'acceptor', kind: 'acceptance' }], proposals: [] } });
    assert.match(acceptor.context.nextStep, /这是全场只读验收任务：调用 inspect_build 取现场证据/, '验收任务持有者直接取证');
    assert(acceptor.context.nextStep.includes('单独调用 finish') && !acceptor.context.nextStep.includes('complete_task'), '只读验收任务不用 complete_task 交付');
}
// 独立工地类范式：入口只分工地不设计，成员自己设计施工（草案竞争与三案择优保留）。
for (const key of ['router', 'competitive', 'swarm']) {
    const spec = TEAM_PRESETS[key]();
    assert.equal(spec.blueprintMode, 'independent', key + ' 独立蓝图');
    const [entry, ...workers] = Object.keys(spec.agents);
    assert(actionAllowed(spec, entry, key === 'router' ? 'delegate_task' : 'delegate_site').allowed &&
        !actionAllowed(spec, entry, 'design_blueprint').allowed, key + ' 入口只派工');
    if (key === 'router') assert(!actionAllowed(spec, entry, 'delegate_site').allowed, 'Router 只派发带局部说明的范围任务');
    for (const worker of workers) assert(actionAllowed(spec, worker, 'design_blueprint').allowed && actionAllowed(spec, worker, 'place_block').allowed,
        key + ' / ' + worker + ' 自己设计施工');
}
{
    const saved = TEAM_PRESETS.swarm();
    saved.agents.entry.instructions = '你是群体并行协作的传令成员：分开派地。若有成员 blocked，核对原因后用 reassign_task 恢复原任务。\n用户备注';
    saved.agents.builder_1.instructions = '你是群体并行协作的成员，独立完成建筑。若发现场地条件无法满足原始要求，用 blocked 报告具体坐标和原因。';
    saved.agents.builder_2.instructions = '自定义的职责';
    const loaded = refreshSwarmInstructions(saved);
    assert.match(loaded.agents.entry.instructions, /相同的 region 和 origin/);
    assert.match(loaded.agents.entry.instructions, /用户备注$/);
    assert.match(loaded.agents.builder_1.instructions, /自主选定该作品的一项局部贡献/);
    assert.equal(loaded.agents.builder_2.instructions, saved.agents.builder_2.instructions);
}
// 竞争择优 = 设计竞争：候选只交草案，入口择优后只有胜者施工。
{
    const competition = TEAM_PRESETS.competitive();
    assert.equal(competition.draftCompetition, true, '竞争择优走草案竞争');
    assert.equal(competition.blockLimit, 200, '竞争择优保留方量上限');
    assert(actionAllowed(competition, 'lead', 'parallel_drafts').allowed, '入口可以审阅和选案');
    assert(!actionAllowed(competition, 'lead', 'design_blueprint').allowed && !actionAllowed(competition, 'lead', 'place_block').allowed, '入口不设计不施工');
    for (const name of ['candidate_a', 'candidate_b']) {
        assert(!actionAllowed(competition, name, 'parallel_drafts').allowed, name + ' 不能自己选案');
        assert(competition.agents[name].instructions.includes('只做设计竞争'), name + ' 的职责说明写明只交草案');
    }
}
// 并行施工：入口发布共享蓝图并分区，施工成员只按蓝图建造自己的一块。
{
    const parallel = TEAM_PRESETS.parallel();
    assert.notEqual(parallel.blueprintMode, 'independent', '并行施工不是独立工地');
    assert(actionAllowed(parallel, 'lead', 'design_blueprint').allowed, '入口设计共享蓝图');
    assert(actionAllowed(parallel, 'lead', 'prepare_parallel_build').allowed, '入口可自动分区');
    assert(actionAllowed(parallel, 'lead', 'delegate_task').allowed, '入口可按 partIds 分区');
    assert(!actionAllowed(parallel, 'lead', 'delegate_site').allowed, '共享蓝图不按工地委托');
    for (const name of ['builder1', 'builder2', 'builder3']) {
        assert(!actionAllowed(parallel, name, 'design_blueprint').allowed, name + ' 不设计');
        assert(actionAllowed(parallel, name, 'place_block').allowed, name + ' 按蓝图施工');
        assert(!actionAllowed(parallel, name, 'delegate_task').allowed, name + ' 不派工');
        assert(!capabilities(parallel, name).finishGate, name + ' 默认没有验收权');
    }
    assert(capabilities(parallel, 'lead').finishGate, '入口验收');
    assert(parallel.agents.builder1.instructions.includes('你没有设计权限'), '施工成员职责说明写明不设计');
}
assert.equal(TEAM_PRESETS.competitive().blockLimit, 200, '竞争择优保留方量上限');
// 层级 / 平权 / 投票：收到委托的成员可以为自己的范围发布局部蓝图；工地分配（delegate_site）
// 只属于独立工地类范式的入口，由运行时限制（见 test-relationship-teams 的 swarm 段）。
for (const [key, worker] of [['centralized', 'builder_1'], ['peers', 'arch_2'], ['voting', 'voter_1']]) {
    const spec = TEAM_PRESETS[key]();
    assert.notEqual(spec.blueprintMode, 'independent');
    assert(actionAllowed(spec, worker, 'design_blueprint').allowed, key + ' / ' + worker + ' 可发布局部蓝图');
}
assert(!actionAllowed(TEAM_PRESETS.voting(), 'voter_1', 'delegate_task').allowed, '投票者不派工');
// The vote wait is bounded by the client (COORDINATION_WAIT_TIMEOUT_MS = 3 min); the
// lead's instructions must say so, or it keeps waiting for members who never answer.
assert.match(TEAM_PRESETS.voting().agents.lead.instructions, /等待有 3 分钟时限.*按已收到的票数计票并公布结果，不要继续等他们/,
    '投票入口文案写明等待时限与超时后的做法');
assert(actionAllowed(TEAM_PRESETS.peers(), 'arch_2', 'delegate_task').allowed, '平权协商成员可以相互登记任务');
// 接力成员提交现场证据，交付后下一棒才可领取。
{
    const relay = TEAM_PRESETS.handoff();
    const member = relay.agents.relay_1.instructions;
    for (const phrase of ['总目标', '已完成部分的实际坐标', '下一步', '下一棒独立设计', '下一棒在你交付后才可领取']) assert(member.includes(phrase), '接力职责说明缺少：' + phrase);
    assert(!/子任务完成后抽查|交出后 wait_for_team 等待结果/.test(member), '接力成员不再被要求等下一棒或验收下一棒');
    assert(relay.edges.every(edge => !/转交.*蓝图/.test(edge.description) || /不转交蓝图/.test(edge.description)), '关系说明不要求转交蓝图');
    assert(actionAllowed(relay, 'entry', 'delegate_task').allowed && !actionAllowed(relay, 'entry', 'design_blueprint').allowed);
    const protocol = (self, overrides = {}) => decisionInstructions(
        { events: [], plan: { steps: [] }, ...overrides },
        { runtime: true, self, spec: () => relay }, self);
    const assertPlanField = (result, expected) => {
        const native = result.nativeFunctions.find(tool => tool.name === 'delegate_task');
        assert(native, 'delegate_task must remain available for the relay workflow');
        assert.equal(Object.hasOwn(native.parameters.properties, 'handoffPlan'), expected);
        assert.equal(Object.hasOwn(result.actionContract.$defs.delegate_task.properties, 'handoffPlan'), expected);
    };
    assertPlanField(protocol('entry'), true);
    assertPlanField(protocol('entry', { teamContext: { handoff: { projectRegion: { min: [0, 0, 0], max: [2, 2, 2] } } } }), false);
    assertPlanField(protocol('relay_1', { assignment: {}, teamTask: { id: 'first', from: 'entry' } }), false);
    for (const name of Object.keys(relay.agents).filter(name => name !== 'entry')) assert(actionAllowed(relay, name, 'delegate_task').allowed && actionAllowed(relay, name, 'design_blueprint').allowed,
        '接力成员 ' + name + ' 既能交棒也能自己设计');
}

const largest = Math.max(...Object.values(sizes).flat().map(item => Number(item.slice(item.indexOf(':') + 1))));
console.log('test-team-presets: ok (largest member prompt ' + largest + ' chars, limit ' + PROMPT_LIMIT + ')');
