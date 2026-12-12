import assert from 'node:assert/strict';
import { createDecisionRequest } from '../src/building/loop-agent.js';
import { compactDecisionContext, compactObservation, recentModelEvents, actionStats } from '../src/building/decision-context.js';
import { parseAction } from '../src/building/action-protocol.js';
import { TEAM_PRESETS } from '../src/building/team-state.js';
import { createTeamRuntime } from '../src/building/team-runtime.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { createProgressTracker } from '../src/building/progress.js';

const spec = TEAM_PRESETS.centralized(['lead', 'builder_1', 'builder_2']);
const blueprint = compileBlueprint({ shapes: [
    { kind: 'box', min: [0,0,0], max: [3,0,0], part: 'floor', block: 'stone' },
    { kind: 'point', at: [3,1,0], part: 'decoration', block: 'red_concrete' }
] }, [10,0,10]);
const differences = Array.from({ length: 128 }, (_, x) => ({ pos: [x,0,0], block: 'stone', actual: 'air', reason: 'missing' }));
const suggestions = { actions: [{ name: 'place_block', args: { position: [10,0,10], block: 'stone', partId: 'part-1', assignmentVersion: 1 } }] };
{
    const {context}=compactDecisionContext({
        plan:{steps:[]},blueprint:{version:1},
        team:{role:'builder',runtime:true,ownClaimedParts:['part-1'],unallocatedWork:[{partId:'part-1',unallocated:1}],
            recoveryTasks:[{id:'blocked',missingSupport:[{partId:'part-1',pos:[10,0,10]}]}]},
        constructionChecklist:{remainingCells:3},recentEvents:[{kind:'feedback',name:'inspect_part',output:{suggestions}}],
    });
    assert.match(context.nextStep,/已认领 nextPlacement/);
    assert.deepEqual(context.nextPlacement.arguments,suggestions.actions[0].args);
}
{
    const feedback={kind:'feedback',name:'inspect_part',output:{suggestions}};
    const claim={kind:'feedback',name:'batch',output:{steps:[
        {name:'claim_part',result:{status:'claimed',partId:'part-1'}},
        {name:'get_build_checklist',result:{status:'observed'}},
    ]}};
    const view=(journal,version=1,parts=['part-1'])=>compactDecisionContext({
        plan:{steps:[]},blueprint:{version},recentEvents:recentModelEvents(journal),canFinishProject:true,
        constructionChecklist:{remainingCells:3},
        team:{runtime:true,ownClaimedParts:parts,tasks:[{status:'completed'}]},
    }, journal).context;
    const continued=view([feedback,claim]);
    assert.deepEqual(continued.nextPlacement.arguments,suggestions.actions[0].args);
    assert.match(continued.nextStep,/已认领 nextPlacement/);
    assert.equal(view([feedback,claim],2).nextPlacement,undefined,'stale blueprint advice is discarded');
    assert.equal(view([feedback,claim],1,[]).nextPlacement,undefined,'a claim is required');
    assert.equal(view([feedback,claim,{kind:'feedback',name:'place_block',output:{status:'completed'}}]).nextPlacement,
        undefined,'a write invalidates the earlier advice');
}
{
    const repeated=Array.from({length:7},()=>({kind:'feedback',name:'inspect_part',output:{remaining:31,suggestions}}));
    const original=structuredClone(repeated);
    const first=recentModelEvents(repeated);
    assert.equal(first.at(-1).repeats,7);
    assert.deepEqual(first.at(-1).output.suggestions,suggestions,'重复检查仍须保留最新可执行建议');
    assert.deepEqual(repeated,original,'压缩不能修改原始事件');
    assert.deepEqual(recentModelEvents(repeated),first,'同一历史重复压缩必须稳定');
}
const observation = { region: { min: [0,0,0], max: [128,0,0] }, scanned: 129, counts: { stone: 128, unloaded: 1 },
    occupied: differences.map(d => ({ pos: d.pos, block: 'stone' })), occupiedTruncated: false,
    offset: 20, nextOffset: null, matched: 148, filter: { blocks: ['stone'] }, unloaded: [[128,0,0]] };
const job = { request: 'Build the whole cake, with decoration', owner: 'tester', origin: [10,0,10], placed: {}, removed: {},
    plan: { requirements: [{ id: 'goal', description: 'Keep this original obligation' }], steps: [{ id: 's1', title: 'Build', success: 'All cells match', status: 'running' }] },
    messages: [{ role: 'user', content: 'Keep the red decoration; do not omit it.' }],
    assignment: { blueprint }, assignmentVersion: 1, design: { origin: [10,0,10], summary: 'floor and decoration', coverage: [], shapes: Array(512).fill({ kind: 'point' }) },
    observation, checklist: { nextPartId: 'part-1', remainingCells: 5, parts: [{ id: 'part-1', status: 'pending' }, { id: 'part-2', status: 'pending' }] },
    teamContext: { tasks: [], proposals: [] },
    events: Array.from({ length: 8 }, () => ({ kind: 'tool', name: 'inspect_part', input: { large: 'x'.repeat(10000) }, output: { differences, suggestions } })) };
const before = JSON.stringify(job);
const team = { self: 'lead', runtime: true, spec: () => spec };
const world = { position: [10,0,10], dimension: 'overworld' };
{
    const competitive=TEAM_PRESETS.competitive();
    const lead={self:'lead',runtime:true,spec:()=>competitive};
    const candidate={id:'winner',to:'candidate_b',partIds:[],status:'queued'};
    const state={...job,events:[],teamContext:{tasks:[candidate],parallelReview:{drafts:[],selection:{taskId:'winner'}}}};
    const waiting=createDecisionRequest(state,world,{},'lead',lead);
    assert(!waiting.nativeFunctions.some(fn=>fn.name==='finish'));
    assert.match(JSON.parse(waiting.turns[0].content).nextStep,/wait_for_team/);
    candidate.status='completed';
    assert(createDecisionRequest(state,world,{},'lead',lead).nativeFunctions.some(fn=>fn.name==='finish'));
}
{
    const competitive = { ...TEAM_PRESETS.competitive(), benchmarkSites: [{ origin: [10, 1, 10] }] };
    const lead = { self: 'lead', runtime: true, spec: () => competitive };
    const drafts = ['draft-a', 'draft-b'].map(id => ({ id, version: 1, status: 'completed', shapeCount: 2 }));
    const page = (draft, offset) => ({ draft, offset, shapes: [{ kind: 'point' }] });
    const first = { kind: 'feedback', name: 'batch', output: { steps: drafts.map(draft =>
        ({ name: 'parallel_drafts', result: page(draft, 0) })) } };
    const last = draft => ({ kind: 'feedback', name: 'parallel_drafts', output: page(draft, 1) });
    const state = { ...job, events: [first, last(drafts[0])], teamContext: { parallelReview: { drafts } } };
    const protocol = () => createDecisionRequest(state, world, {}, 'lead', lead);
    const draftSchema = () => protocol().nativeFunctions.find(fn => fn.name === 'parallel_drafts').parameters;
    assert.deepEqual(draftSchema().properties.operation.enum, ['read', 'select']);
    state.events.push(last(drafts[1]));
    assert.deepEqual(draftSchema().properties.operation.enum, ['select']);
    assert.deepEqual(draftSchema().properties.draftId.enum, ['draft-a', 'draft-b']);
    assert(draftSchema().required.includes('reason'));
    assert(!protocol().nativeFunctions.some(fn => fn.name === 'list_tasks'), 'completed review cannot restart polling');
    state.teamContext.parallelReview.selection = { draftId: 'draft-a' };
    assert.deepEqual(draftSchema().properties.operation.enum, ['read', 'select']);
}
{
    const journal=[
        {kind:'feedback',name:'inspect_part',output:{suggestions}},
        {kind:'feedback',name:'get_tool_help',output:{status:'observed'}},
    ];
    const winner=compactDecisionContext({
        plan:{steps:[]},blueprint:{version:1},recentEvents:recentModelEvents(journal),
        constructionChecklist:{remainingCells:3},
        team:{assignment:{kind:'selected_construction',partIds:['part-1']}},
    },journal).context;
    assert.match(winner.nextStep,/直接调用该函数/);
    assert.deepEqual(winner.nextPlacement.arguments,suggestions.actions[0].args);
    const competitive = TEAM_PRESETS.competitive();
    const worker = { self: 'candidate_a', runtime: true, spec: () => competitive };
    const workerTask = { id: 'winner', kind: 'selected_construction', partIds: ['part-1'] };
    const support = { supportingParts: [{ partId: 'part-1', actions: suggestions.actions }] };
    const events = [{ kind: 'feedback', name: 'inspect_part', output: support }, journal[1]];
    const scoped = createDecisionRequest({ ...job, teamTask: workerTask, events }, world, {}, 'candidate_a', worker, []);
    assert.deepEqual(JSON.parse(scoped.turns[0].content).nextPlacement.arguments, suggestions.actions[0].args);
    assert(scoped.nativeInstructions.includes('place_block ' + JSON.stringify(suggestions.actions[0].args)));
    const two = [...suggestions.actions, { name: 'place_block',
        args: { ...suggestions.actions[0].args, position: [11,0,10] } }];
    events[0].output = { suggestions: { actions: two } };
    const paired = createDecisionRequest({ ...job, teamTask: workerTask, events }, world, {}, 'candidate_a', worker, []);
    assert.deepEqual(JSON.parse(paired.turns[0].content).nextPlacements.map(entry=>entry.arguments), two.map(entry=>entry.args));
    assert.match(paired.nativeInstructions,/一轮内按所列顺序/);
    const stale = createDecisionRequest({ ...job, assignmentVersion: 2, teamTask: workerTask, events }, world, {}, 'candidate_a', worker, []);
    assert.equal(JSON.parse(stale.turns[0].content).nextPlacement, undefined);
}
{
    const rejected = { ...job, assignment:null, design:null, events:[], benchmarkDesignRepair:{
        feedback:{code:'INVALID_BLUEPRINT_GEOMETRY',field:'shapes[4].kind',message:'frame 必须是平面边框'},
    }};
    const view=JSON.parse(createDecisionRequest(rejected,world,{}).turns[0].content);
    assert.equal(view.blueprintRepair.field,'shapes[4].kind');
    assert.match(view.nextStep,/design_blueprint.*继续修正同一份草案/);
}
const request = createDecisionRequest(job, world, {}, 'lead', team);
const context = JSON.parse(request.turns[0].content);
assert.equal(context.ORIGINAL_GOAL, job.request);
assert.deepEqual(context.messages, job.messages);
assert.deepEqual(context.plan, job.plan);
assert.deepEqual(context.constructionChecklist, job.checklist);
assert.equal(context.blueprint.version, 1);
assert.equal(context.blueprint.design.shapes, undefined, 'geometry is retrieved on demand');
assert.deepEqual(context.recentEvents.at(-1).output.suggestions, suggestions, 'retain current executable repair advice');
assert(context.recentEvents.slice(0,-1).every(event => !event.output.suggestions));
assert.equal(JSON.stringify(job), before, 'compaction must never mutate saved facts/audit');
// 2026-12-10：12000 → 12500。加入"建议在首次放置前观察施工范围"这句（276 字符）前，
// 这条提示词已经是 11990，只剩 10 字符余量，任何一句话都放不进去。用户选择提高上限
// 而不是裁剪现有指令（与 2026-11-16 的 11000 → 12000 同一取舍）。
const PROMPT_LIMIT = 12500;
assert(request.instructions.length < PROMPT_LIMIT,
    'system prompt must not grow back to 26k chars (now ' + request.instructions.length + ', limit ' + PROMPT_LIMIT + ')');
// 搭建前先看一眼场地：弱约束。日志里 30 个有施工的 run 有 26 个从未观察就直接 place，
// 放置只检查要写的格子，范围外的地形/建筑/队友工程要撞上 occupied 才发现。
// 这句必须留在提示词里、只出现一次，并且保持"建议"——不能悄悄变成强制闸门。
{
    const observe = request.instructions.slice(request.instructions.indexOf('Observation:'));
    const start = observe.indexOf('Recommended, not required: before the first placement');
    assert(start >= 0, '提示词建议在首次放置前观察施工范围及周边');
    assert.equal(request.instructions.split('Recommended, not required: before the first placement').length - 1, 1, '这句只说一次');
    const sentence = observe.slice(start, observe.indexOf('observedAt,', start));
    assert.match(sentence, /inspect_part, observe_cells or observe_environment/, '给出可用的观察工具');
    assert.match(sentence, /placement only checks the cells it writes/, '说明原因：范围外的东西不会被发现');
    assert.match(sentence, /teammates' work/, '点名队友的工程，防止建筑冲突');
    assert.match(sentence, /Recommended, not required/, '是建议，不是强制');
    assert.doesNotMatch(sentence, /\bmust\b|\brequired before\b|\bnever place\b/, '弱约束：不写成硬性拦截');
}
// 没有强制拦截：未观察就提交放置，执行层照常执行，不因缺少观察被拒。
{
    const { createBuildingTools } = await import('../src/building/tools.js');
    // 目标格正下方垫一块支撑面：放置需要一个可以贴合的相邻面，这是放置本来的规则。
    const blocks = new Map([['0,-1,0', 'stone']]);
    const tools = createBuildingTools({ world: {
        read: pos => blocks.get(pos.join(',')) ?? 'air',
        snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {},
        inspectBlock: () => ({ status: 'observed' }), async lookAt() { return {}; },
        async place(cell) { blocks.set(cell.pos.join(','), cell.block); return 'placed'; }
    }, job: { origin: [0, 0, 0], dimension: 'overworld', owner: 'user', placed: {}, removed: {}, placementAttempts: 0,
        observation: undefined, blockObservations: [],
        assignment: { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [{ kind: 'point', at: [0, 0, 0], block: 'stone' }] }, [0, 0, 0]) }, assignmentVersion: 1,
        plan: { requirements: [{ id: 'goal', description: 'x' }], steps: [] }, events: [] } });
    const placed = await tools.call('place_block', { position: [0, 0, 0], block: 'stone' });
    assert.equal(placed.status, 'completed', '没有观察记录也能放置：弱约束只在提示词里。实际：' + JSON.stringify(placed.differences));
    assert.equal(blocks.get('0,0,0'), 'stone');
}
assert(request.turns[0].content.length < 6500, 'large old tool results cannot dominate decisions');
assert.equal(context.observation.nextOffset, 32, 'continue from visible page, not original longer page');
assert.equal(context.observation.occupiedTruncated, true);
assert.deepEqual(context.observation.counts, observation.counts);
assert.deepEqual(context.observation.unloaded, observation.unloaded);
assert.deepEqual(context.observation.filter, observation.filter);
assert.equal(compactObservation({ occupied: [] }).occupied.length, 0);
const error = { kind: 'feedback', name: 'decision_error', output: { code: 'INVALID_ARGUMENT', field: 'args.partId',
    expected: { type: 'string' }, recovery: 'Read the exact part ID from checklist.' } };
assert.equal(recentModelEvents([error])[0].output.recovery, error.output.recovery);

// 折叠与统计：重复检查在全历史维度折叠为 repeats 计数，统计呈现动作分布。
{
    const repeat = output => ({ kind: 'feedback', name: 'inspect_part', input: {}, output });
    const same = { status: 'pending', remaining: 9 };
    const events = [
        { kind: 'tool', name: 'observe_environment', input: {}, output: { status: 'observed' } },
        repeat(same), repeat(same), repeat(same), repeat(same), repeat(same), repeat(same), repeat(same),
        { kind: 'user', name: 'message', input: {}, output: { status: 'received' } }
    ];
    const window = recentModelEvents(events);
    const folded = window.find(event => event.name === 'inspect_part');
    assert.equal(folded?.repeats, 7, '七份相同反馈折叠为一条 ×7');
    assert.equal(window.filter(event => event.name === 'inspect_part').length, 1);
    assert(window.some(event => event.name === 'message'), '用户消息不折叠');
    // 中断后重新开始的重复不合并（内容变化）。
    const changed = recentModelEvents([...events.slice(0, 4), repeat({ status: 'pending', remaining: 4 })]);
    assert.equal(changed.filter(event => event.name === 'inspect_part').length, 2, '输出变化不折叠');
    // 统计：决策数、动作计数、batch 展开。
    const stats = actionStats([
        { kind: 'tool', name: 'place_block', input: {}, output: {} },
        { kind: 'feedback', name: 'batch', input: {}, output: { steps: [{ name: 'inspect_part' }, { name: 'inspect_part' }, { name: 'update_plan' }] } },
        { kind: 'user', name: 'message', input: {}, output: {} }
    ], 5);
    assert.equal(stats.decisionsSoFar, 5);
    assert.equal(stats.actionCounts.inspect_part, 2, 'batch 子步骤计入统计');
    assert.equal(stats.actionCounts.place_block, 1);
    assert.equal(stats.actionCounts.message, undefined, '用户消息不计入');
    assert(!stats.note.includes('必须'), '统计只陈述事实，不下指令');
}

const child = { ...job, teamTask: { id: 'child', partIds: ['part-1'], from: 'lead', success: 'exact cells', scope: { positions: [[10,0,10]] } } };
const worker = createDecisionRequest(child, world, {}, 'builder_1', { ...team, self: 'builder_1' });
const actions = worker.actionContract.anyOf.map(schema => schema.properties.action.const);
assert(!actions.includes('skill') && !actions.includes('finish'));
assert(actions.includes('complete_task'));
const names = worker.actionContract.anyOf.find(schema => schema.properties.action.const === 'tool').properties.name.enum;
assert(names.includes('delegate_task') && names.includes('propose_task_share'), 'permitted members can delegate their own scopes');
assert.equal(JSON.parse(worker.turns[0].content).team.assignment.workScope.count, 1);
const coordination = createDecisionRequest({ ...job, teamCoordination: true }, world, {}, 'builder_2', { ...team, self: 'builder_2' });
assert.deepEqual(coordination.actionContract.anyOf.map(s => s.properties.action.const), ['tool','batch','end_turn','blocked']);
assert(!coordination.instructions.includes('"place_block":'));

// A later invalid step rejects the batch before any earlier step is dispatched.
assert.throws(() => parseAction(JSON.stringify({ action: 'batch', steps: [
    { name: 'send_message', args: { text: 'must not be sent yet' } },
    { name: 'place_block', args: { position: [0,0,0], block: 'stone', invented: true } }
] })), error => error.code === 'INVALID_ARGUMENT' && error.field === 'steps[1].args.invented');
assert.throws(() => parseAction('{"action":"build_all"}'));

// Reproduce the cake dispatch failure: a region intersects only some of the
// listed semantic parts. Both independent scopes can actually be taken.
const runtime = createTeamRuntime({ spec });
try {
    const sessions = Object.fromEntries(Object.keys(spec.agents).map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    call('lead', 'open_run', { id: 'cake', request: job.request, origin: job.origin, owner: job.owner, dimension: 'overworld' });
    call('lead', 'publish', { runId: 'cake', previousVersion: 0, assignment: { version: 1, dimension: 'overworld', blueprint }, design: { origin: job.origin } });
    const delegate = (key, recipient, min, max) => ({ runId: 'cake', blueprintVersion: 1, key, recipient,
        partIds: ['part-1','part-2'], description: 'Build scoped cells', success: 'All scoped cells verified', scope: { region: { min, max } } });
    const args = delegate('first', 'builder_1', [10,0,10], [11,1,10]);
    const first = call('lead', 'delegate', args);
    assert.deepEqual(first.partIds, ['part-1']);
    assert.equal(first.scope.count, 2);
    const allocated = call('lead', 'context', { runId: 'cake' }).allocation;
    assert.equal(allocated.find(part => part.partId === 'part-1').unallocated, 2);
    assert.equal(allocated.find(part => part.partId === 'part-2').unallocated, 1);
    assert.deepEqual(call('lead', 'delegate', args), first, 'retry returns the same effective scope');
    const second = call('lead', 'delegate', delegate('second', 'builder_2', [12,0,10], [13,1,10]));
    assert.deepEqual(second.partIds, ['part-1','part-2']);
    assert.equal(second.scope.count, 3);
    assert(call('lead', 'context', { runId: 'cake' }).allocation.filter(part => part.partId !== 'clearance').every(part => part.unallocated === 0));
    const a = call('builder_1', 'take_task'), b = call('builder_2', 'take_task');
    assert(a && b, 'both scopes are runnable concurrently without artificial dependency');
    assert.deepEqual(a.task.partIds, first.partIds);
    assert.throws(() => call('builder_1', 'assert_write', { runId: 'cake', blueprintVersion: 1, taskId: a.task.id,
        token: a.task.token, partId: 'part-2', positions: [[13,1,10]] }), /超出/);
    assert.throws(() => call('lead', 'delegate', delegate('empty', 'builder_1', [90,0,90], [91,1,90])), /范围为空/);
} finally { runtime.close(); }

const track = createProgressTracker(job, { snapshot: () => world });
assert(track({ action: 'tool', name: 'delegate_task' }, { taskId: 'new-task', status: 'queued' }).progressed);
assert(!track({ action: 'tool', name: 'delegate_task' }, { taskId: 'new-task', status: 'queued' }).progressed, 'same retry is not progress');

{
    const trackReview = createProgressTracker(job, { snapshot: () => world });
    const review = (offset, length, id = 'draft-a') => ({ status: 'observed',
        draft: { id, version: 1, shapeCount: 81 }, offset, nextOffset: offset + length < 81 ? offset + length : null,
        shapes: Array.from({ length }, () => ({ kind: 'box' })) });
    const batch = (...pages) => ({ status: 'completed',
        steps: pages.map(result => ({ name: 'parallel_drafts', status: 'observed', result })) });
    const read = { action: 'tool', name: 'parallel_drafts' };
    const readTogether = { action: 'batch' };
    assert(trackReview(read, review(0, 32)).progressed);
    assert(trackReview(readTogether, batch(review(32, 32), review(0, 32, 'draft-b'))).progressed);
    const lastPages = batch(review(64, 17), review(32, 32, 'draft-b'));
    assert(trackReview(readTogether, lastPages).progressed);
    assert(!trackReview(read, review(24, 32)).progressed, 'overlapping rereads do not count as review progress');
    assert(!trackReview(readTogether, batch(review(64, 17))).progressed, 'repeating the terminal page does not count');
    const events = recentModelEvents([{ kind: 'feedback', name: 'batch', output: lastPages }]);
    assert.deepEqual(events[0].output.steps.map(step => step.result.nextOffset), [null, 64],
        'the model sees the actual pagination returned by bundled draft reads');
    const { context } = compactDecisionContext({ plan: { steps: [] },
        team: { assignment: { kind: 'blueprint_draft' } }, blueprintRepair: { code: 'BENCHMARK_BLOCK_LIMIT' } });
    assert.match(context.nextStep, /design_blueprint，省略全部参数/);
}

// 协商进展也算进展（run 50d8f16e：入口等成员【同意】期间被判空转并熔断，
// 而两位成员同意已经到达）。自己的消息不算，别人表态/新团队事件才算。
{
    const consensusJob = { plan: { steps: [] }, events: [], placed: {}, removed: {}, teamEventRevision: 0,
        teamContext: { tasks: [], proposals: [],
            consensus: { round: 1, agreed: [], objected: [], pending: ['arch_2', 'arch_3'], passed: false } } };
    const trackConsensus = createProgressTracker(consensusJob, { snapshot: () => ({}) });
    const send = { action: 'tool', name: 'send_message' };
    assert.equal(trackConsensus(send, { status: 'delivered' }).progressed, false, '自己发消息不是进展');
    consensusJob.teamContext.consensus = { ...consensusJob.teamContext.consensus, agreed: ['arch_2'], pending: ['arch_3'] };
    assert.equal(trackConsensus(send, { status: 'delivered' }).progressed, true, '成员同意到达算进展');
    consensusJob.teamEventRevision = 1;
    assert.equal(trackConsensus({ action: 'wait_for_team' }, { status: 'received' }).progressed, true, '收到新的团队事件算进展');
    assert.equal(trackConsensus({ action: 'wait_for_team' }, { status: 'waiting_team' }).progressed, false, '没有任何新事实时仍然算空转');
}

// 上下文瘦身：团队生命周期只进短 feed；任务视图紧凑；重复大块（checklist/
// inspect_build）在 recentEvents 只留元数据；JSON 指令仅给 focus 工具完整 schema。
{
    const heavyJob = { ...job,
        teamContext: { tasks: [{ id: 't1', key: 'k', to: 'builder_1', partIds: ['part-1'], status: 'completed',
            attempt: 1, dependsOn: [], description: '长'.repeat(200), summary: '果'.repeat(200), scope: null,
            evidence: [{ partId: 'part-1', total: 3, remaining: 0 }] },
            { id: 't2', key: 'k2', to: 'builder_2', partIds: ['part-2'], status: 'blocked', attempt: 2, dependsOn: ['t1'],
                description: '阻'.repeat(120), reason: '因'.repeat(200), scope: { region: { min: [0,0,0], max: [3,3,3] } } }],
            proposals: [], peers: [] },
        teamFeed: [{ at: 't', kind: 'task_unclaimed', from: 'runtime', text: '[团队 task_unclaimed] 超时未领取' }],
        events: [...job.events,
            { kind: 'feedback', name: 'get_build_checklist', input: {}, output: { status: 'observed',
                checklist: { verifiedParts: 0, totalParts: 2, remainingCells: 5, nextPartId: 'part-1', parts: [{ id: 'part-1' }, { id: 'part-2' }] } } },
            { kind: 'feedback', name: 'inspect_build', input: {}, output: { status: 'blocked',
                differences: Array.from({ length: 40 }, (_, i) => ({ pos: [i,0,0], reason: 'missing' })),
                differenceCount: 40, differenceReasons: { missing: 40 }, verified: 3 } }] };
    const view = createDecisionRequest(heavyJob, world, {}, 'lead', team);
    const ctx = JSON.parse(view.turns[0].content);
    // 任务紧凑视图：长文本截断、scope 摘要化、凭据不携带。
    const t1 = ctx.team.tasks.find(task => task.id === 't1');
    assert.equal(t1.description.length, 81, '描述截到 80 字符 + 省略号');
    assert(t1.description.endsWith('…'));
    assert(t1.summary.length <= 101);
    assert.equal(t1.evidence, undefined, '完成凭据不进上下文，走 list_tasks');
    const t2 = ctx.team.tasks.find(task => task.id === 't2');
    assert(t2.reason.length <= 121);
    assert.equal(t2.scope.kind, 'region');
    assert.deepEqual(ctx.team.feed, heavyJob.teamFeed);
    // checklist/inspect_build 事件只留计数元数据。
    const checklistEvent = ctx.recentEvents.find(event => event.name === 'get_build_checklist');
    assert.deepEqual(Object.keys(checklistEvent.output).sort(), ['details', 'nextPartId', 'remainingCells', 'status', 'totalParts', 'verifiedParts']);
    const inspectionEvent = ctx.recentEvents.find(event => event.name === 'inspect_build');
    assert.equal(inspectionEvent.output.differenceCount, 40);
    assert.equal(inspectionEvent.output.differences, undefined, '差异坐标走 inspect_build 重查');
    // JSON 指令：focus 工具有完整 schema，非 focus 仅列名。
    assert(view.instructions.includes('"place_block"'));
    const toolsLine = view.instructions.split('\n').find(line => line.startsWith('TOOLS'));
    const otherLine = view.instructions.split('\n').find(line => line.includes('get exact fields via get_tool_help'));
    assert(otherLine && otherLine.includes('query_claims'), '非 focus 工具只列名并指向 get_tool_help');
    assert(toolsLine.length < 2600, 'focus schema 行不随工具目录整体膨胀');
    // 最坏情况上下文上限（40 条千字消息 + 大清单 + 双任务）。
    const worst = { ...heavyJob, messages: Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
        ...(i % 2 ? { to: 'tester' } : { from: 'tester' }), content: '字'.repeat(1000) })) };
    const worstView = createDecisionRequest(worst, world, {}, 'lead', team);
    assert(JSON.parse(worstView.turns[0].content).messages.length === 40);
    assert(worstView.turns[0].content.length < 62000, '最坏上下文仍远小于响应截断上限');
}

{
    const debating=TEAM_PRESETS.peers();
    const team={self:'arch_1',runtime:true,spec:()=>debating};
    const view=createDecisionRequest({...job,events:[]},world,{},'arch_1',team);
    assert(view.nativeFunctions.some(fn=>fn.name==='claim_part'),'the Debating entry can claim its own part without discovering the tool again');
    assert.match(view.nativeInstructions,/first dispatch is gated/);
    const meeting=createDecisionRequest({...job,teamCoordination:true,events:[]},world,{},'arch_1',team);
    assert(!meeting.nativeFunctions.some(fn=>fn.name==='claim_part'),'a coordination-only turn cannot claim construction');
}
console.log('Decision context checks passed: immutable obligations, compact history, paged retrieval, role protocols, batch preflight and intersected concurrent scopes.');
