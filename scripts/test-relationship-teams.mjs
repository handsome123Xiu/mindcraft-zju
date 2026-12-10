import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createTeamRuntime, edgeAllows } from '../src/building/team-runtime.js';
import { validateTeamSpec, actionAllowed, capabilities, TEAM_PRESETS, tallyVotes, COORDINATION_WAIT_TIMEOUT_MS } from '../src/building/team-state.js';
import { createBuildingLoop } from '../src/building/loop-agent.js';
import { createTeamClient } from '../src/building/team-client.js';
import { migrateTeamSpec } from '../src/building/team-migration.js';
import { decisionInstructions } from '../src/building/decision-context.js';
import { createBuildingTools } from '../src/building/tools.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { createTeamTranscript } from '../console/team-transcript.js';
import { preserveTaskDependencies } from '../console/team-config.js';

const spec = {
    coordination: 'relationships', entryAgent: 'lead',
    agents: {
        lead: { role: 'lead' },
        manager: { role: 'organizer', permissions: { whitelistOnly: true,
            allow: ['delegate_task', 'reassign_task', 'list_tasks', 'send_message', 'inspect_part', 'get_build_checklist'] } },
        worker: { role: 'builder' },
        leaf: { role: 'builder', permissions: { deny: ['design_blueprint', 'delegate_task', 'propose_task_share'] } }
    },
    edges: [
        { from: 'lead', to: 'manager', description: 'lead 提出目标，manager 自行拆分工作并组织其他成员完成。' },
        { from: 'manager', to: 'worker', description: 'manager 分配范围，worker 执行或继续分担，并汇报结果。' },
        { from: 'manager', to: 'leaf', description: 'leaf 接受 manager 安排的工作。' },
        { from: 'worker', to: 'leaf', description: '双方协商分担工作。即使文字要求 leaf 派单，也不能越过人工权限。' }
    ]
};
const assignment = { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
    { kind: 'box', part: 'floor', min: [0, 0, 0], max: [7, 0, 0], block: 'stone' }
] }, [0, 0, 0]) };
const scopeOf = task => ({ runId: task.runId, blueprintVersion: task.blueprintVersion, taskId: task.id, token: task.token });
const delegate = (key, recipient, positions, extra = {}) => ({ runId: 'run', blueprintVersion: 1, key, recipient,
    partIds: ['part-1'], ...(positions ? { scope: { positions } } : {}), description: '完成分配范围', success: '全部方块匹配蓝图', ...extra });
function fixture(config = spec, path = ':memory:', publishInitially = true) {
    const runtime = createTeamRuntime({ spec: config, path });
    const sessions = Object.fromEntries(Object.keys(config.agents).map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    for (const name of Object.keys(sessions)) call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
    const root = Object.keys(config.agents).includes('lead') ? 'lead' : Object.keys(config.agents)[0];
    call(root, 'open_run', { id: 'run', request: 'Build floor', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
    if (publishInitially) call(root, 'publish', { runId: 'run', previousVersion: 0, assignment });
    const finish = (name, task, total) => call(name, 'task_result', { ...scopeOf(task), status: 'completed', summary: '现场核验通过',
        evidence: [{ partId: 'part-1', total, remaining: 0 }] });
    return { runtime, sessions, call, finish };
}

assert(validateTeamSpec(spec).ok);
assert(edgeAllows(spec, 'manager', 'lead'), 'a relation is bidirectional');
assert(!edgeAllows(spec, 'lead', 'leaf'), 'no implicit transitive connection');
assert(!edgeAllows({ ...spec, edges: [] }, 'lead', 'leaf'), 'empty new graph never grants all-to-all access');
assert(!validateTeamSpec({ ...spec, edges: [] }).ok);
assert(!validateTeamSpec({ ...spec, edges: [{ from: 'lead', to: 'manager', description: '' }] }).ok);
assert(!validateTeamSpec({ ...spec, edges: spec.edges.map(e => ({ ...e, kind: 'message' })) }).ok);
assert(!actionAllowed(spec, 'leaf', 'delegate_task').allowed, 'relationship prose cannot grant permissions');

// Three levels, scoped writes, dependencies, parent evidence, IPC checkpointing.
{
    const { runtime, sessions, call, finish } = fixture();
    let client;
    try {
        call('lead', 'delegate', delegate('whole', 'manager'));
        const manager = call('manager', 'take_task').task;
        assert.throws(() => call('manager', 'assert_write', { ...scopeOf(manager), partId: 'part-1', positions: [[0, 0, 0]] }), /施工权限/);
        assert.throws(() => call('leaf', 'delegate', delegate('denied', 'worker')), /权限不足/);
        assert.throws(() => call('lead', 'delegate', delegate('unconnected', 'leaf')), /连线/);
        assert.throws(() => call('manager', 'delegate', delegate('cycle', 'worker', [[0, 0, 0]], { ...scopeOf(manager), dependsOn: [manager.id] })), /循环等待/);
        assert.throws(() => call('manager', 'delegate', delegate('back', 'lead', [[0, 0, 0]], scopeOf(manager))), /上级任务/);

        const channel = new EventEmitter();
        channel.connected = true;
        channel.send = (message, callback) => {
            let response;
            try { response = { result: runtime.request('manager', sessions.manager, message.method, message.args) }; }
            catch (error) { response = { error: error.message }; }
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, ...response }));
            callback?.();
        };
        client = createTeamClient({ name: 'manager', spec, channel });
        const job = { teamRunId: 'run', teamTask: manager, assignment, assignmentVersion: 1, origin: [0, 0, 0],
            dimension: 'overworld', placed: {}, removed: {}, plan: { requirements: [], steps: [] }, events: [] };
        let checkpointed;
        const tools = createBuildingTools({ job, team: client,
            world: { read: () => 'air', snapshot: () => ({ dimension: 'overworld', position: [0, 0, 2], gameMode: 'creative' }) },
            checkpoint: async () => { checkpointed = structuredClone(job.teamTask); } });
        const args = { key: 'child', recipient: 'worker', partIds: ['part-1'], scope: { positions: [[0, 0, 0], [1, 0, 0]] }, description: '完成两格', success: '匹配蓝图' };
        const first = await tools.call('delegate_task', args);
        assert.equal(job.teamTask.workScope.positions.length, 6);
        assert.equal(checkpointed.workScope.positions.length, 6, 'client scope and checkpoint change before next action');
        assert.equal((await tools.call('delegate_task', args)).taskId, first.taskId, 'lost-response retry transfers no extra cells');
        call('manager', 'delegate', delegate('after', 'leaf', [[2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0], [6, 0, 0], [7, 0, 0]],
            { ...scopeOf(manager), dependsOn: [first.taskId] }));
        assert.equal(call('leaf', 'take_task'), null);
        const worker = call('worker', 'take_task').task;
        assert.equal((await tools.call('delegate_task', args)).taskId, first.taskId, 'retry remains idempotent after child starts');
        assert.throws(() => call('manager', 'delegate', delegate('busy', 'worker', [[0, 0, 0]], scopeOf(manager))), /接收者仍在执行/);
        assert.throws(() => call('worker', 'delegate', delegate('outside', 'leaf', [[2, 0, 0]], scopeOf(worker))), /自己施工范围/);
        assert.throws(() => call('worker', 'delegate', delegate('ancestor', 'manager', [[0, 0, 0]], scopeOf(worker))), /上级任务/);
        const waitingSibling = runtime.snapshot().tasks.find(t => t.key === 'after');
        assert.throws(() => call('worker', 'delegate', delegate('indirect-cycle', 'leaf', [[0, 0, 0]], { ...scopeOf(worker), dependsOn: [waitingSibling.id] })), /循环等待/);
        call('worker', 'delegate', delegate('child', 'leaf', [[1, 0, 0]], scopeOf(worker)));
        assert.throws(() => call('worker', 'assert_write', { ...scopeOf(worker), partId: 'part-1', positions: [[1, 0, 0]] }), /超出/);
        assert.equal(call('worker', 'assert_write', { ...scopeOf(worker), partId: 'part-1', positions: [[0, 0, 0]] }).status, 'allowed');
        const leaf = call('leaf', 'take_task').task;
        assert.equal(leaf.parentId, worker.id, 'the runnable descendant skips the blocked sibling');
        assert.throws(() => finish('worker', worker, 2), /子任务尚未完成/);
        finish('leaf', leaf, 1);
        finish('worker', worker, 2);
        assert(call('manager', 'inbox').some(e => e.kind === 'task_result' && e.payload.taskId === leaf.id), 'ancestor receives descendant results');
        const next = call('leaf', 'take_task').task;
        assert.equal(next.id, waitingSibling.id);
        finish('leaf', next, 6);
        assert.throws(() => finish('manager', manager, 0), /证据/);
        finish('manager', manager, 8);
        assert.equal(call('lead', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { client?.close(); runtime.close(); }
}

// A stale worker cannot create children; takeover uses its parent's connections.
{
    const { runtime, sessions, call } = fixture();
    try {
        call('lead', 'delegate', delegate('whole', 'manager'));
        const parent = call('manager', 'take_task').task;
        call('manager', 'delegate', delegate('child', 'worker', [[0, 0, 0]], scopeOf(parent)));
        const worker = call('worker', 'take_task').task;
        runtime.disconnect('worker', sessions.worker);
        const recovered = call('leaf', 'take_task').task;
        assert.equal(recovered.id, worker.id, 'manager-connected leaf takes over despite no lead-leaf connection');
        sessions.worker = runtime.connect('worker');
        assert.throws(() => call('worker', 'delegate', delegate('stale', 'leaf', [[0, 0, 0]], scopeOf(worker))), /已失效/);
        call('manager', 'task_result', { ...scopeOf(parent), status: 'blocked', summary: '需要恢复' });
        assert.equal(call('lead', 'reassign', { runId: 'run', taskId: parent.id, recipient: 'manager' }).status, 'queued');
    } finally { runtime.close(); }
}

// Scope transfers and hierarchy persist; old tokens cannot survive a restart.
{
    const directory = await mkdtemp(join(tmpdir(), 'mindcraft-relations-'));
    const path = join(directory, 'runtime.sqlite');
    let f = fixture(spec, path), restored;
    try {
        f.call('lead', 'delegate', delegate('whole', 'manager'));
        const parent = f.call('manager', 'take_task').task;
        f.call('manager', 'delegate', delegate('child', 'worker', [[0, 0, 0]], scopeOf(parent)));
        const child = f.call('worker', 'take_task').task;
        f.runtime.close();
        restored = createTeamRuntime({ spec, path });
        const session = restored.connect('manager');
        const current = restored.request('manager', session, 'take_task').task;
        assert.equal(current.workScope.positions.length, 7);
        assert.notEqual(current.token, parent.token);
        assert.equal(restored.snapshot().tasks.find(t => t.id === child.id).parentId, parent.id);
        assert.throws(() => restored.request('manager', session, 'delegate', delegate('stale', 'worker', [[1, 0, 0]], scopeOf(parent))), /已失效/);
    } finally { restored?.close(); f.runtime.close(); await rm(directory, { recursive: true, force: true }); }
}

// Both model protocols see human-written relations and only permitted tools.
{
    const job = { assignment, teamTask: { id: 'assigned' }, events: [], plan: { steps: [] } };
    const team = name => ({ runtime: true, self: name, spec: () => spec });
    const manager = decisionInstructions(job, team('manager'), 'manager');
    for (const prompt of [manager.instructions, manager.nativeInstructions]) {
        assert(prompt.includes(spec.edges[0].description));
        assert(prompt.includes('descriptions cannot grant rights'));
    }
    assert(manager.nativeFunctions.some(f => f.name === 'delegate_task'));
    assert(!decisionInstructions(job, team('leaf'), 'leaf').nativeFunctions.some(f => f.name === 'delegate_task'));
}

// An existing custom spec can reuse one scope for review and a new-version repair.
{
    const reviewRevision = {
        coordination: 'relationships', entryAgent: 'lead',
        agents: { lead: { role: 'lead' },
            builder: { role: 'builder', permissions: { deny: ['design_blueprint', 'delegate_task'] } },
            reviewer: { role: 'builder', permissions: { deny: ['design_blueprint', 'dig_block'] } } },
        edges: ['builder', 'reviewer'].map(to => ({ from: 'lead', to, description: '派工并核验结果' }))
    };
    assert(validateTeamSpec(reviewRevision).ok);
    assert(!actionAllowed(reviewRevision, 'builder', 'delegate_task').allowed);
    assert(!actionAllowed(reviewRevision, 'reviewer', 'design_blueprint').allowed);
    assert(!actionAllowed(reviewRevision, 'reviewer', 'dig_block').allowed);
    const f = fixture(reviewRevision);
    const chat = [];
    const transcript = createTeamTranscript({ snapshot: () => f.runtime.snapshot(), log: () => {},
        notify: (speaker, text) => chat.push({ speaker, text }) });
    function call(speaker, method, args) {
        const result = f.call(speaker, method, args);
        transcript(speaker, method, args, result);
        return result;
    }
    try {
        const build = call('lead', 'delegate', delegate('build', 'builder', undefined, { description: '【初版施工】铺设八格地板' }));
        const buildTask = f.call('builder', 'take_task').task;
        // 重叠范围改为警告：验收委托可以提前登记，冲突格按覆盖处理。
        const early = f.call('lead', 'delegate', delegate('review', 'reviewer', undefined, { dependsOn: [build.taskId],
            description: '【语义审查】初版验收通过，可以审查。检查入口是否方便使用' }));
        assert.match(early.warning ?? '', /重叠/);
        assert.equal(f.call('reviewer', 'take_task'), null, '依赖未满足前不能领取');
        call('builder', 'task_result', { ...scopeOf(buildTask), status: 'completed', summary: '【初版交接】八格地板验收通过',
            evidence: [{ partId: 'part-1', total: 8, remaining: 0 }] });
        const review = f.call('reviewer', 'take_task');
        assert.equal(review.run.request, 'Build floor', 'reviewer receives the project goal alongside the assigned task');
        assert.throws(() => f.call('reviewer', 'publish', { runId: 'run' }), /design_blueprint/);
        const summary = '必须修复：入口缺少阶梯。可选点缀：增加照明。';
        call('reviewer', 'message', { runId: 'run', recipient: 'lead', text: '【审查意见】入口缺少阶梯，建议修订。' });
        call('reviewer', 'task_result', { ...scopeOf(review.task), status: 'completed', summary,
            evidence: [{ partId: 'part-1', total: 8, remaining: 0 }] });
        const leadContext = f.call('lead', 'context', { runId: 'run' });
        assert(leadContext.tasks.some(task => task.key === 'review' && task.summary === summary));
        const revised = { ...assignment, blueprint: compileBlueprint({ shapes: [
            { kind: 'box', part: 'floor', min: [0, 0, 0], max: [7, 0, 0], block: 'stone' },
            { kind: 'point', part: 'fix', at: [0, 1, 0], block: 'stone_bricks' }
        ] }, [0, 0, 0]) };
        const removal = { runId: 'run', blueprintVersion: 1, partId: 'part-1' };
        assert.equal(f.call('lead', 'claim', removal).status, 'claimed');
        assert.equal(f.call('lead', 'assert_write', { ...removal, positions: [[0, 0, 0]] }).status, 'allowed');
        const revision = { runId: 'run', previousVersion: 1, assignment: revised };
        assert.throws(() => f.call('lead', 'publish', revision), /先释放施工租约/);
        f.call('lead', 'release', removal);
        assert.deepEqual(call('lead', 'publish', revision), { assignmentVersion: 2 });
        call('lead', 'delegate', delegate('repair', 'reviewer', [[0, 1, 0]], { blueprintVersion: 2, partIds: ['part-2'],
            description: '【新版修补】修订蓝图已发布，可以施工。v2 加入口阶梯' }));
        const repair = f.call('reviewer', 'take_task').task;
        assert.equal(repair.blueprintVersion, 2);
        assert.equal(f.call('reviewer', 'assert_write', { ...scopeOf(repair), partId: 'part-2', positions: [[0, 1, 0]] }).status, 'allowed');
        assert.throws(() => f.call('reviewer', 'assert_write', { ...scopeOf(repair), partId: 'part-2', positions: [[1, 1, 0]] }), /超出认领部件/);
        call('reviewer', 'task_result', { ...scopeOf(repair), status: 'completed', summary: '【复核结果】已加台阶并复核入口。',
            evidence: [{ partId: 'part-2', total: 1, remaining: 0 }] });
        assert.equal(f.call('lead', 'finish_run', { runId: 'run' }).status, 'completed');
        assert.deepEqual(chat.map(event => event.speaker), ['lead', 'builder', 'reviewer', 'reviewer', 'lead', 'lead', 'reviewer']);
        assert(chat[1].text.startsWith('[-> lead] [完工') && chat[1].text.includes('【初版交接】'));
        assert.equal(chat[2].text, '[-> lead] 【审查意见】入口缺少阶梯，建议修订。');
        assert(chat[3].text.includes('必须修复：入口缺少阶梯'));
        assert(chat[4].text.startsWith('[发布蓝图 v2]'));
        assert(chat[5].text.includes('【新版修补】修订蓝图已发布'));
        assert(chat[6].text.includes('【复核结果】'));
    } finally { f.runtime.close(); }
}

// Router can delegate a single-specialty build in one scoped task. Its selected
// Builder designs the blueprint, builds it and verifies it before project finish.
{
    const routing = TEAM_PRESETS.router();
    assert(validateTeamSpec(routing).ok);
    assert.equal(routing.entryAgent, 'router');
    assert.equal(routing.blueprintMode, 'independent');
    assert.deepEqual(Object.keys(routing.agents), ['router', 'builder_1', 'builder_2', 'builder_3', 'builder_4']);
    // Router routes and inspects but never designs or builds.
    assert(!actionAllowed(routing, 'router', 'delegate_site').allowed);
    assert(!actionAllowed(routing, 'router', 'design_blueprint').allowed);
    assert(!actionAllowed(routing, 'router', 'place_block').allowed);
    assert(capabilities(routing, 'router').finishGate);
    // Each builder designs and builds its own site, but never routes.
    for (const name of ['builder_1', 'builder_2', 'builder_3', 'builder_4']) {
        assert(actionAllowed(routing, name, 'design_blueprint').allowed);
        assert(capabilities(routing, name).canBuild);
        assert(!actionAllowed(routing, name, 'delegate_site').allowed);
        assert(!actionAllowed(routing, name, 'delegate_task').allowed);
    }
    // The router prompt surfaces each builder's specialty and the routing tool.
    const team = { runtime: true, self: 'router', spec: () => routing };
    const decision = decisionInstructions({ assignment, teamTask: null, events: [] }, team, 'router');
    assert.match(decision.instructions, /石材与砖类/);
    assert(!decision.nativeFunctions.some(fn => fn.name === 'delegate_site'));
    assert(decision.nativeFunctions.some(fn => fn.name === 'delegate_task'), '路由入口可以按专长把工作拆给多人');
    assert(!decision.nativeFunctions.some(fn => fn.name === 'design_blueprint' || fn.name === 'place_block'));

    const f = fixture(routing, ':memory:', false);
    try {
        // The router chooses builder_3 and hands over the whole task as one site.
        const { taskId } = f.call('router', 'delegate', { runId: 'run', recipient: 'builder_3', key: 'floor',
            description: '建石质地板', success: '核验地板', scope: { region: { min: [0, 0, 0], max: [2, 0, 2] } } });
        assert(taskId);
        // Unselected builders receive no task.
        assert.equal(f.call('builder_1', 'take_task'), null);
        assert.equal(f.call('builder_2', 'take_task'), null);
        assert.equal(f.call('builder_4', 'take_task'), null);
        const {task, run} = f.call('builder_3', 'take_task');
        // The chosen builder designs its own blueprint at the site origin.
        f.call('builder_3', 'publish', { runId: 'run', taskId: task.id, token: task.token, previousVersion: 0,
            design: { origin: run.origin, summary: '独立设计石质地板' },
            assignment: { version: 1, dimension: 'overworld',
                blueprint: compileBlueprint({ shapes: [
                    { kind: 'box', part: 'floor', min: [-1, 0, -1], max: [1, 0, 1], block: 'stone' }
                ] }, run.origin) } });
        f.call('builder_3', 'task_result', { runId: 'run', taskId: task.id, token: task.token,
            blueprintVersion: 1, status: 'completed', summary: '石质地板施工验收通过',
            evidence: [{ partId: 'part-1', total: 9, remaining: 0 }] });
        assert.equal(f.call('router', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { f.runtime.close(); }
    // Router cannot skip an outstanding construction segment.
    {
        const early = fixture(routing, ':memory:', false);
        try {
            early.call('router', 'delegate', { runId: 'run', recipient: 'builder_3', key: 'floor',
                description: '建石质地板', success: '核验地板', scope: { region: { min: [0, 0, 0], max: [3, 0, 3] } } });
            assert.throws(() => early.call('router', 'finish_run', { runId: 'run' }), /所有施工段完成验收/);
        } finally { early.runtime.close(); }
    }
}



// Competitive is draft-first: candidates submit complete blueprints on their own
// sites; the lead compares and selects one; only the winner builds the locked
// blueprint. blockLimit caps each draft at the publish gate.
{
    const competition = TEAM_PRESETS.competitive();
    assert(validateTeamSpec(competition).ok);
    assert.equal(competition.entryAgent, 'lead');
    assert.equal(competition.blueprintMode, 'independent');
    assert.equal(competition.draftCompetition, true);
    assert.equal(competition.blockLimit, 200);
    assert.deepEqual(Object.keys(competition.agents), ['lead', 'candidate_a', 'candidate_b']);
    // Lead delegates sites, reviews drafts and accepts, but never designs or builds.
    assert(actionAllowed(competition, 'lead', 'delegate_site').allowed);
    assert(actionAllowed(competition, 'lead', 'parallel_drafts').allowed);
    assert(!actionAllowed(competition, 'lead', 'design_blueprint').allowed);
    assert(!actionAllowed(competition, 'lead', 'place_block').allowed);
    assert(!actionAllowed(competition, 'lead', 'delegate_task').allowed);
    assert(capabilities(competition, 'lead').finishGate);
    // Each candidate designs and (if selected) builds its own site, but never delegates.
    for (const name of ['candidate_a', 'candidate_b']) {
        assert(actionAllowed(competition, name, 'design_blueprint').allowed);
        assert(capabilities(competition, name).canBuild);
        assert(!actionAllowed(competition, name, 'delegate_site').allowed);
        assert(!actionAllowed(competition, name, 'delegate_task').allowed);
        assert(!actionAllowed(competition, name, 'parallel_drafts').allowed);
    }
    // The lead prompt carries the judging rubric and the site/selection tools only.
    const team = { runtime: true, self: 'lead', spec: () => competition };
    const decision = decisionInstructions({ assignment, teamTask: null, events: [] }, team, 'lead');
    assert.match(decision.instructions, /美观/);
    assert(decision.nativeFunctions.some(fn => fn.name === 'delegate_site'));
    assert(!decision.nativeFunctions.some(fn => fn.name === 'design_blueprint' || fn.name === 'place_block' || fn.name === 'delegate_task'));

    const f = fixture(competition, ':memory:', false);
    try {
        // The lead gives each candidate its own site; both receive a draft task only.
        const siteA = f.call('lead', 'delegate_site', { runId: 'run', recipient: 'candidate_a',
            origin: [0, 0, 0], region: { min: [0, 0, 0], max: [6, 0, 6] } });
        const siteB = f.call('lead', 'delegate_site', { runId: 'run', recipient: 'candidate_b',
            origin: [0, 0, 10], region: { min: [0, 0, 10], max: [6, 0, 16] } });
        assert(siteA.taskId && siteB.taskId);
        assert.throws(() => f.call('lead', 'finish_run', { runId: 'run' }), /先选定一份草案/);
        const drafts = [];
        for (const [name, site] of [['candidate_a', siteA], ['candidate_b', siteB]]) {
            const task = f.call(name, 'take_task').task;
            assert.equal(task.id, site.taskId);
            assert.equal(task.kind, 'blueprint_draft', '候选只提交草案，不施工');
            // Over-limit drafts are rejected at the runtime publish gate.
            assert.throws(() => f.call(name, 'publish', { runId: 'run', taskId: task.id, token: task.token,
                previousVersion: 0, design: { origin: task.site.origin, summary: '超限设计' },
                assignment: { version: 1, dimension: 'overworld',
                    blueprint: compileBlueprint({ shapes: [
                        { kind: 'box', part: 'floor', min: [0, 0, 0], max: [19, 0, 19], block: 'stone' }
                    ] }, task.site.origin) } }), /超过上限/);
            // A compliant draft fits the site and submits.
            const draftShapes = [{ kind: 'box', part: 'floor', min: [0, 0, 0], max: [3, 0, 3], block: name === 'candidate_a' ? 'stone' : 'oak_planks' }];
            assert.equal(f.call(name, 'publish', { runId: 'run', taskId: task.id, token: task.token, previousVersion: 0,
                design: { origin: task.site.origin, summary: '候选草案 ' + name, shapes: draftShapes },
                assignment: { version: 1, dimension: 'overworld',
                    blueprint: compileBlueprint({ shapes: draftShapes }, task.site.origin) } }).draftSubmitted, true);
            drafts.push(task);
        }
        // 草案阶段没有施工授权；候选不能自己选案。
        assert.equal(f.runtime.snapshot().tasks.filter(task => task.kind === 'blueprint_draft' && task.status === 'completed').length, 2);
        assert.equal(f.call('lead', 'context', { runId: 'run' }).parallelReview.drafts.length, 2);
        const read = f.call('lead', 'parallel_drafts', { runId: 'run', operation: 'read', draftId: drafts[1].id });
        assert.equal(read.draft.author, 'candidate_b');
        assert.equal(read.shapes[0].part, 'floor');
        assert.throws(() => f.call('candidate_a', 'parallel_drafts', { runId: 'run', operation: 'read' }), /权限/);
        // 择优：同一份草案锁定，重复选择幂等，换一份被拒。
        const selected = f.call('lead', 'parallel_drafts', { runId: 'run', operation: 'select', draftId: drafts[1].id, reason: '材料更合适' });
        assert.equal(f.call('lead', 'parallel_drafts', { runId: 'run', operation: 'select', draftId: drafts[1].id, reason: '重试' }).taskId, selected.taskId);
        assert.throws(() => f.call('lead', 'parallel_drafts', { runId: 'run', operation: 'select', draftId: drafts[0].id, reason: '换一份' }), /锁定/);
        // 只有胜者拿到施工任务；获选蓝图锁定，不能重新设计。
        assert.equal(f.call('candidate_a', 'take_task'), null);
        const build = f.call('candidate_b', 'take_task').task;
        assert.equal(build.kind, 'selected_construction');
        assert.throws(() => f.call('candidate_b', 'publish', { runId: 'run', taskId: build.id, token: build.token,
            previousVersion: build.blueprintVersion, design: { origin: build.site.origin, summary: '重设计' },
            assignment: { version: 1, dimension: 'overworld',
                blueprint: compileBlueprint({ shapes: [{ kind: 'point', part: 'x', at: [0, 0, 0], block: 'stone' }] }, build.site.origin) } }),
            /锁定/);
        f.call('candidate_b', 'task_result', { runId: 'run', taskId: build.id, token: build.token,
            blueprintVersion: build.blueprintVersion, status: 'completed', summary: '按获选蓝图施工完成',
            evidence: [{ partId: 'part-1', total: 16, remaining: 0 }] });
        assert.equal(f.call('lead', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { f.runtime.close(); }
}

// Inspection handoff is explicit, completion-only and safe to retry after repair.
{
    const config=TEAM_PRESETS.pipeline(['designer','builder1','builder2','acceptor']);
    const f=fixture(config);
    try {
        const a=f.call('designer','delegate',delegate('a','builder1',[[0,0,0],[1,0,0],[2,0,0],[3,0,0]]));
        const b=f.call('designer','delegate',delegate('b','builder2',[[4,0,0],[5,0,0],[6,0,0],[7,0,0]]));
        const first=f.call('builder1','take_task');f.finish('builder1',first.task,4);
        const second=f.call('builder2','take_task');
        f.call('builder2','task_result',{...scopeOf(second.task),status:'blocked',summary:'movement unavailable'});
        assert(!f.runtime.snapshot().tasks.some(t=>t.kind==='acceptance'),'blocked is not a successful handoff');
        f.call('designer','reassign',{runId:'run',blueprintVersion:1,taskId:b.taskId,recipient:'builder2'});
        const restored=f.call('builder2','take_task');f.finish('builder2',restored.task,4);
        const acceptance=f.call('acceptor','take_task');assert(acceptance);
        assert.throws(()=>f.call('acceptor','assert_write',{...scopeOf(acceptance.task),partId:'part-1',positions:[[0,0,0]]}),/施工权限/);
        f.call('acceptor','task_result',{...scopeOf(acceptance.task),status:'blocked',summary:'difference at 0,0,0'});
        const repair=f.call('designer','delegate',delegate('repair','builder1',[[0,0,0]]));
        const team={runtime:true,self:'builder2',spec:()=>config,
            reassign:(job,args)=>f.call('builder2','reassign',{runId:'run',blueprintVersion:1,...args})};
        const job={teamRunId:'run',teamCoordination:true,owner:'tester',request:'recover inspection',
            origin:[0,0,0],dimension:'overworld',placed:{},removed:{},events:[{name:'get_tool_help',output:{name:'reassign_task'}}],plan:{steps:[],requirements:[]}};
        const protocol=decisionInstructions(job,team,'builder2');
        assert(protocol.nativeFunctions.some(fn=>fn.name==='reassign_task'),'the source can recover its inspection in a coordination turn');
        const tools=createBuildingTools({team,job,world:{snapshot:()=>({dimension:'overworld'}),read:()=> 'stone'}});
        await tools.call('reassign_task',{taskId:acceptance.task.id,recipient:'acceptor'});
        assert.equal(f.call('acceptor','take_task'),null,'new repair work must finish before re-inspection');
        const repairTask=f.call('builder1','take_task');assert.equal(repairTask.task.id,repair.taskId);
        f.finish('builder1',repairTask.task,1);
        assert(f.call('acceptor','take_task'),'the existing inspection becomes runnable after repair');
        assert.equal(f.runtime.snapshot().tasks.filter(t=>t.kind==='acceptance').length,1);
    } finally { f.runtime.close(); }
}

// Pipeline (designer publishes the shared blueprint -> builders build from it ->
// acceptor holds the acceptance gate) drives the real clients and scoped building
// tools without entry approval; the acceptor finishes the run itself.
{
    const template = TEAM_PRESETS.pipeline(['designer', 'builder1', 'builder2', 'acceptor']);
    const stale = structuredClone(template);
    for (const node of Object.values(stale.agents)) { delete node.taskAfter; delete node.taskAcceptanceTo; }
    const { spec: pipeline, preserved } = preserveTaskDependencies(stale, template);
    assert.deepEqual(preserved, ['builder2', 'acceptor']);
    assert.equal(stale.agents.builder2.taskAfter, undefined, 'save reconciliation must not mutate the request');
    const cleared = structuredClone(template);
    cleared.agents.acceptor.taskAfter = null;
    assert.equal(preserveTaskDependencies(cleared, template).spec.agents.acceptor.taskAfter, null);
    const centralized = TEAM_PRESETS.centralized();
    assert.deepEqual(preserveTaskDependencies(centralized, template).spec, centralized, 'changing paradigms must not inherit pipeline dependencies');
    const changedRoute = structuredClone(stale);
    changedRoute.agents.builder1.taskReportTo = 'acceptor';
    assert.equal(preserveTaskDependencies(changedRoute, template).spec.agents.builder1.taskAfter, undefined);
    assert.equal(pipeline.entryAgent, 'designer');
    // 验收权默认按角色：流水线只有验收成员持有；用户可以在前端把它配置给其他成员。
    assert.equal(capabilities(pipeline, 'designer').finishGate, false, 'the designer designs and dispatches; it holds no acceptance vote by default');
    assert.equal(capabilities(pipeline, 'builder1').finishGate, false, 'stages build from the published blueprint without an acceptance vote');
    assert.equal(capabilities(pipeline, 'acceptor').finishGate, true, 'the acceptance gate stays on the acceptor');
    assert(!actionAllowed(pipeline, 'acceptor', 'place_block').allowed, 'the acceptor never builds');
    assert(!actionAllowed(pipeline, 'designer', 'place_block').allowed, 'the designer never builds');
    assert(actionAllowed(pipeline, 'designer', 'design_blueprint').allowed, 'the designer publishes the shared blueprint');
    assert(!actionAllowed(pipeline, 'builder1', 'design_blueprint').allowed, 'stages never design: they build the published blueprint');
    assert(actionAllowed(pipeline, 'designer', 'inspect_build').allowed, 'the designer can read the site it designed');
    assert.equal(pipeline.agents.builder1.taskReportTo, 'builder2');
    assert.equal(pipeline.agents.builder2.taskReportTo, 'acceptor');
    assert.equal(pipeline.agents.acceptor.taskAfter, 'builder2');
    assert.equal(pipeline.edges.length, 4);
    assert(!edgeAllows(pipeline,'designer','acceptor'),'the preset has no direct design/acceptance channel');
    assert.equal(pipeline.agents.builder2.taskAcceptanceTo,'acceptor');
    assert(!actionAllowed(pipeline,'acceptor','delegate_task').allowed,'inspection needs no dispatch permission');
    const unsafe=structuredClone(pipeline);
    unsafe.agents.acceptor.permissions.allow.push('place_row');
    assert(!validateTeamSpec(unsafe).ok,'automatic inspection handoff cannot grant writes');
    const disconnected=structuredClone(pipeline);
    disconnected.edges=disconnected.edges.filter(e=>![e.from,e.to].includes('acceptor'));
    assert(!validateTeamSpec(disconnected).ok,'handoff target must have an actual relationship');
    const cyclic = structuredClone(pipeline);
    cyclic.agents.builder1.taskAfter = 'builder2';
    assert(!validateTeamSpec(cyclic).ok, 'workflow prerequisites cannot contain a cycle');
    const invalid = structuredClone(pipeline);
    invalid.agents.builder1.taskReportTo = 'acceptor';
    assert(!validateTeamSpec(invalid).ok, 'handoffs require an actual relationship');
    const gateless = structuredClone(pipeline);
    gateless.agents.acceptor.permissions.finishGate = false;
    assert(!validateTeamSpec(gateless).ok, 'some member must still hold the acceptance gate');
    // 用户在前端把验收权也给设计者：两位持有者都提交 finish 才结束工程。
    const sharedGate = structuredClone(pipeline);
    sharedGate.agents.designer.permissions.finishGate = true;
    assert(validateTeamSpec(sharedGate).ok, 'the user may grant the acceptance gate to more members');
    {
        const g = fixture(sharedGate);
        try {
            const vote = g.call('designer', 'finish_run', { runId: 'run' });
            assert.equal(vote.status, 'finish_pending');
            assert.deepEqual(vote.waiting, ['acceptor']);
            assert.throws(() => g.call('builder1', 'finish_run', { runId: 'run' }), /全局验收权限/);
            assert.equal(g.runtime.snapshot().runs[0].status, 'active', 'the run waits for the acceptor');
            assert.equal(g.call('acceptor', 'finish_run', { runId: 'run' }).status, 'completed');
        } finally { g.runtime.close(); }
    }
    // 没有共享蓝图时，也不能把范围直接交给没有设计权限的施工段：它们只按设计者发布的蓝图建造。
    {
        const g = fixture(pipeline, ':memory:', false);
        try {
            assert.throws(() => g.call('designer', 'delegate', { runId: 'run', key: 'by-region', recipient: 'builder1',
                scope: { region: { min: [0, 0, 0], max: [3, 0, 0] } }, description: '按范围施工', success: '完成' }),
                /没有设计权限：请先 design_blueprint 发布共享蓝图，再按 partIds 派工/);
            assert.equal(g.runtime.snapshot().tasks.length, 0, '被拒绝的委托不登记任务');
        } finally { g.runtime.close(); }
    }
    const f = fixture(pipeline);
    const chat = [], events = [], requests = [], started = [], clients = [], errors = [];
    const cells = new Map();
    const world = {
        snapshot: () => ({ dimension: 'overworld', position: [0, 0, 2], gameMode: 'creative' }),
        read: pos => cells.get(pos.join(',')) ?? (pos[1] < 0 ? 'stone' : 'air'),
        async prepare() {},
        async place({ pos, block, authorize }) {
            await authorize([pos]);
            cells.set(pos.join(','), block);
            return 'placed';
        }
    };
    const transcript = createTeamTranscript({ snapshot: () => f.runtime.snapshot(), log: () => {},
        notify: (speaker, text) => chat.push({ speaker, text }) });
    const call = (name, method, args = {}) => {
        requests.push({ name, method });
        const result = f.call(name, method, args);
        transcript(name, method, args, result);
        return result;
    };
    const until = async predicate => {
        const deadline = Date.now() + 10000;
        while (!predicate()) {
            if (errors.length) throw errors[0];
            if (Date.now() >= deadline) throw new Error('pipeline client handoff timed out');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    let releaseFirst, releaseInspection;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const inspectionGate = new Promise(resolve => { releaseInspection = resolve; });
    const completedSources = [];
    try {
        assert.throws(() => call('designer', 'finish_run', { runId: 'run' }), /全局验收权限/,
            '验收权默认只在验收成员：设计者不能提交 finish');
        assert.throws(() => call('builder1', 'finish_run', { runId: 'run' }), /全局验收权限/,
            '施工成员只按蓝图建造，不提交 finish');
        assert.throws(()=>call('designer','message',{runId:'run',recipient:'acceptor',text:'direct message'}),/连线/);
        assert.throws(()=>call('designer','delegate',delegate('acceptance','acceptor')),/连线/);
        const stage1 = call('designer', 'delegate', delegate('stage-1', 'builder1', [[0,0,0], [1,0,0], [2,0,0], [3,0,0]]));
        const stage2 = call('designer', 'delegate', delegate('stage-2', 'builder2', [[4,0,0], [5,0,0], [6,0,0], [7,0,0]]));
        const queued = f.runtime.snapshot().tasks;
        assert.deepEqual(queued.find(task => task.to === 'builder2').dependsOn, [stage1.taskId]);
        assert(!queued.some(task=>task.to==='acceptor'),'inspection is not queued by the designer');
        requests.length = 0;
        for (const name of ['builder1', 'builder2', 'acceptor']) {
            const channel = new EventEmitter();
            channel.connected = true;
            channel.send = (message, callback) => {
                let response;
                try { response = { result: call(name, message.method, message.args) }; }
                catch (error) { response = { error: error.message }; }
                queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, ...response }));
                callback?.();
            };
            const team = createTeamClient({ name, spec: pipeline, channel, onError: error => errors.push(error) });
            clients.push(team);
            let status = 'idle';
            team.attach({
                status: () => status,
                canAcceptTask: () => status === 'idle' || status === 'completed',
                async receiveTeamEvent(event) {
                    events.push({ recipient: name, ...event });
                    return true;
                },
                async acceptTask({ task, run }) {
                    status = 'building';
                    started.push(name);
                    if (name === 'builder1') await firstGate;
                    const job = { teamRunId: run.id, teamTask: task, request: task.description, origin: run.origin,
                        assignment: run.assignment, assignmentVersion: run.blueprintVersion, design: run.design,
                        dimension: run.dimension, placed: {}, removed: {}, events: [],
                        plan: { requirements: [{ id: 'goal', description: run.request }], steps: [] } };
                    const tools = createBuildingTools({ team, job, world, checkpoint: async () => {} });
                    if (name === 'acceptor') {
                        // The acceptance stage inspects the whole site and then
                        // finishes the run itself, settling its own running task.
                        await inspectionGate;
                        const loop=createBuildingLoop({team,agentName:name,world,save:async()=>{},
                            model:{async sendRequest(turns){
                                const context=JSON.parse(turns[0].content);
                                if(!context.plan.steps.length)return JSON.stringify({action:'update_plan',steps:[{id:'inspect',title:'核验全场',success:'8格全部核验通过'}]});
                                if(!context.lastInspection)return JSON.stringify({action:'tool',name:'inspect_build',args:{}});
                                assert.equal(context.lastInspection.verified,8,'inspection covers every construction stage');
                                if(context.plan.steps.some(step=>step.status!=='done'))return JSON.stringify({action:'update_plan',patch:true,steps:[{id:'inspect',status:'done',evidence:'全场8格均符合蓝图'}]});
                                return JSON.stringify({action:'finish',summary:'全场核验通过',requirementReview:context.plan.requirements.map(item=>({requirementId:item.id,satisfied:true,evidence:'全场8格现场核验无差异'}))});
                            }}});
                        const result=await loop.acceptTask({task,run});
                        assert.equal(result.status,'completed','the real acceptance loop submits finish :: '+JSON.stringify(loop.snapshot().events.slice(-3).map(e=>({t:e.type,n:e.name,o:e.output}))));
                    } else {
                        for (const position of task.scope.positions) {
                            await tools.call('place_block', { position, block: 'stone', partId: 'part-1', assignmentVersion: 1 });
                        }
                        completedSources.push(task);
                        await team.settle(job, { status: 'completed', summary: name + ' 现场 remaining=0',
                            teamEvidence: tools.inspectTask() });
                        // 施工成员没有验收权：交付即结束本段，不提交 finish。
                    }
                    status = 'completed';
                },
                async stop() {}
            });
        }
        await until(() => started.length === 1);
        assert.deepEqual(started, ['builder1']);
        assert.equal(f.runtime.snapshot().tasks.find(task => task.to === 'builder2').status, 'queued');
        assert.equal(call('designer', 'inbox').length, 0, 'the designer stays asleep while stages run');
        requests.length = 0;
        releaseFirst();
        await until(()=>started.includes('acceptor'));
        const inspection=f.runtime.snapshot().tasks.find(task=>task.kind==='acceptance');
        assert.equal(inspection.from,'builder2');
        assert.equal(inspection.sourceTaskId,stage2.taskId);
        assert.equal(inspection.parentId,undefined,'inspection must not become a child waiting on its parent');
        assert.deepEqual(inspection.dependsOn,[stage1.taskId,stage2.taskId]);
        const last=completedSources.find(task=>task.to==='builder2');
        const retry=call('builder2','task_result',{...scopeOf(last),status:'completed',summary:'retry',evidence:[{partId:'part-1',total:4,remaining:0}]});
        assert.equal(retry.acceptanceTaskId,inspection.id);
        assert.equal(f.runtime.snapshot().tasks.filter(task=>task.kind==='acceptance').length,1,'retried completion creates one inspection');
        releaseInspection();
        await until(() => f.runtime.snapshot().tasks.every(task => task.status === 'completed'));
        await until(() => events.some(event => event.recipient === 'builder2' && event.kind === 'task_result'));
        assert.deepEqual(started, ['builder1', 'builder2', 'acceptor']);
        assert(f.runtime.snapshot().runs[0] === undefined || f.runtime.snapshot().runs.every(run => run.status === 'completed'), 'the acceptor finished the whole run');
        assert(!requests.some(request => request.name === 'designer'), 'all stages advance without another entry request');
        assert(requests.some(request => request.name === 'acceptor' && request.method === 'finish_run'), 'the acceptor executed finish_run itself');
        assert.deepEqual(requests.filter(request => request.method === 'finish_run').map(request => request.name), ['acceptor'],
            'the acceptance member is the only finish submitter');
        assert(!requests.some(request => request.method === 'message'), 'completion itself delivers the handoff');
        assert(events.some(event => event.recipient === 'builder2' && event.from === 'builder1' && event.payload.status === 'completed'));
        assert(events.some(event => event.recipient === 'acceptor' && event.from === 'builder2' && event.payload.status === 'completed'));
        // finish_run 由验收者自己执行：工程结束时清空旧消息，只给其余成员留一条"工程已完成"通知——
        // 没有验收权、还在 wait_for_team 的设计者据此结束等待（见 test-unified-mechanics 的流水线场景）。
        assert.deepEqual(call('designer', 'inbox').map(message => [message.kind, message.from, message.payload.action]),
            [['control', 'acceptor', 'completed']], '工程结束后设计者只收到完成通知，不再持有验收结果');
        assert.deepEqual(call('builder1', 'inbox').map(message => [message.kind, message.payload.action]), [['control', 'completed']]);
        assert.equal(cells.size, 8);
        for (const [speaker, recipient] of [['builder1', 'builder2'], ['builder2', 'acceptor']]) {
            assert(chat.some(item => item.speaker === speaker && item.text.includes('[-> ' + recipient + ']') && item.text.includes('阶段交付')),
                speaker + ' hands over to ' + recipient);
        }
        // acceptor 的验收任务没有 taskReportTo：聊天里不会出现它向 designer 的
        // "阶段交付"（工程由它直接结束），只有领工播报和 [整体验收通过] 广播。
        assert(!chat.some(item => item.speaker === 'acceptor' && item.text.includes('[-> designer]') && item.text.includes('阶段交付')));
        assert(chat.some(item => item.text.includes('整体验收通过')), 'finish_run is announced on the game chat');
        assert.deepEqual(errors, []);
    } finally {
        releaseFirst(); releaseInspection();
        for (const client of clients) client.close();
        f.runtime.close();
    }
}

{
    // Parallel is construction parallelism: the lead publishes ONE shared blueprint,
    // splits it into regions for every builder, and they build concurrently. Builders
    // never design; the lead recovers blockers and accepts the whole project.
    const parallel = TEAM_PRESETS.parallel();
    assert(validateTeamSpec(parallel).ok);
    assert.notEqual(parallel.blueprintMode, 'independent');
    assert(actionAllowed(parallel, 'lead', 'design_blueprint').allowed);
    assert(actionAllowed(parallel, 'lead', 'prepare_parallel_build').allowed);
    for (const name of ['builder1', 'builder2', 'builder3'])
        assert(!actionAllowed(parallel, name, 'design_blueprint').allowed, name + ' 不设计');
    const f = fixture(parallel, ':memory:', false);
    const names = ['builder1', 'builder2', 'builder3'];
    const cells = new Map();
    const world = { read: pos => cells.get(pos.join(',')) ?? (pos[1] < 0 ? 'stone' : 'air'),
        snapshot: () => ({ dimension: 'overworld', position: [0, 0, 2], gameMode: 'creative' }),
        async prepare() {},
        async place({ pos, block, authorize }) {
            await authorize([pos]);
            cells.set(pos.join(','), block);
            return true;
        } };
    const clients = [];
    const chat = [];
    const transcript = createTeamTranscript({ snapshot: () => f.runtime.snapshot(), log: () => {},
        notify: (speaker, text) => chat.push({ speaker, text }) });
    const call = (name, method, args) => {
        const result = f.call(name, method, args);
        transcript(name, method, args ?? {}, result);
        return result;
    };
    const run = { runId: 'run' };
    const setup = (name, claimed) => {
        const channel = new EventEmitter();
        channel.connected = true;
        channel.send = (message, callback) => {
            let response;
            try { response = { result: call(name, message.method, message.args) }; }
            catch (error) { response = { error: error.message }; }
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, ...response }));
            callback?.();
        };
        const team = createTeamClient({ name, spec: parallel, channel });
        clients.push(team);
        const job = { teamRunId: 'run', teamTask: claimed?.task, origin: claimed?.run.origin ?? [0, 0, 0],
            originLocked: true, request: claimed?.run.request ?? 'Build floor',
            assignment: claimed?.run.assignment ?? null, assignmentVersion: claimed?.run.blueprintVersion ?? 0,
            design: claimed?.run.design ?? null, dimension: 'overworld', placed: {}, removed: {},
            plan: { requirements: [{ id: 'goal', description: 'Build floor' }], steps: [] }, events: [] };
        return { team, job };
    };
    try {
        const lead = setup('lead');
        const dispatch = createBuildingTools({ ...lead, world, checkpoint: async () => {},
            design: async ({ origin }) => {
                const shapes = [{ kind: 'box', part: 'floor', min: [0, 0, 0], max: [3, 0, 2], block: 'stone' }];
                return { blueprint: compileBlueprint({ shapes }, origin), shapes, summary: '共享地面',
                    coverage: [{ requirementId: 'goal', evidence: '地面' }] };
            } });
        // 入口发布唯一的共享蓝图。
        await dispatch.useSkill('design_blueprint', {});
        assert.equal(lead.job.assignmentVersion, 1);
        assert.equal(lead.job.assignment.blueprint.blocks.length, 12);
        // 分区：同一份蓝图按 X/Z 均分给全部施工成员（版本号随分区递增）。
        const split = await dispatch.call('prepare_parallel_build', {});
        assert.equal(split.tasks.length, 3);
        assert.equal(lead.job.assignmentVersion, 2);
        const workers = names.map(name => setup(name, call(name, 'take_task')));
        assert(workers.every(worker => worker.job.teamTask), '每位施工成员领到一块');
        assert.deepEqual(workers.map(worker => worker.job.teamTask.partIds.length), [1, 1, 1]);
        assert.equal(f.runtime.snapshot().tasks.filter(task => task.status === 'running').length, 3);
        // 施工成员没有设计权：不能重发布蓝图。
        assert.throws(() => call('builder1', 'publish', { ...run, taskId: workers[0].job.teamTask.id,
            token: workers[0].job.teamTask.token, previousVersion: workers[0].job.teamTask.blueprintVersion,
            assignment: { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
                { kind: 'point', part: 'x', at: [0, 0, 0], block: 'stone' }] }, [0, 0, 0]) },
            design: { origin: [0, 0, 0], summary: '重新设计' } }), /design_blueprint/);
        for (const [index, worker] of workers.entries()) {
            const task = worker.job.teamTask;
            const part = worker.job.assignment.blueprint.parts.find(item => item.id === task.partIds[0]);
            assert(part.positions.length > 0);
            const blockAt = new Map(worker.job.assignment.blueprint.blocks.map(cell => [cell.pos.join(','), cell.block]));
            const tools = createBuildingTools({ ...worker, world, checkpoint: async () => {} });
            for (const pos of part.positions) await tools.call('place_block', { position: pos, block: blockAt.get(pos.join(',')),
                partId: part.id, assignmentVersion: task.blueprintVersion });
            await worker.team.settle(worker.job, { status: 'completed', summary: names[index] + ' 现场 remaining=0',
                teamEvidence: tools.inspectTask() });
        }
        await lead.team.refresh(lead.job);
        assert.equal(cells.size, 12, '每块都由自己的施工成员建完');
        assert.equal(dispatch.inspect().differences.length, 0, '共享蓝图全场零差异');
        assert.equal(call('lead', 'finish_run', run).status, 'completed');
        assert(chat.length > 0);
    } finally {
        for (const client of clients) client.close();
        f.runtime.close();
    }
}
{
    // Custom shared-blueprint delegation can still transfer subsets recursively
    // and use multiple project finishers.
    const config = TEAM_PRESETS.handoff();
    config.agents.entry.role = 'custom';
    for (const agent of Object.values(config.agents)) agent.permissions = { allow: ['*'], deny: [], finishGate: true };
    const f = fixture(config);
    const chat = [];
    const transcript = createTeamTranscript({ snapshot: () => f.runtime.snapshot(), log: () => {},
        notify: (speaker, text) => chat.push({ speaker, text }) });
    function call(speaker, method, args) {
        const result = f.call(speaker, method, args);
        transcript(speaker, method, args, result);
        return result;
    }
    try {
        // The entry hands the whole task to a freely chosen first leg.
        f.call('entry', 'delegate', delegate('wall', 'relay_1'));
        const first = f.call('relay_1', 'take_task').task;
        // Relay members never delegate back to the entry (it stays free for final acceptance).
        assert.throws(() => call('relay_1', 'delegate', delegate('back', 'entry', [[4,0,0]], scopeOf(first))), /入口/);
        // relay_1 keeps the front four cells and hands the rest to a self-chosen next leg.
        const rest = [[4,0,0], [5,0,0], [6,0,0], [7,0,0]];
        const child = call('relay_1', 'delegate', delegate('baton', 'relay_2', rest, scopeOf(first))).taskId;
        const second = f.call('relay_2', 'take_task').task;
        assert.equal(second.id, child);
        assert.equal(second.parentId, first.id);
        // Re-read the parent after delegation: its live workScope shrank to the kept cells.
        const shrunk = f.runtime.snapshot().tasks.find(task => task.id === first.id);
        assert.equal(shrunk.workScope.count, 4, 'the delegator keeps the untransferred scope');
        assert.throws(() => f.call('relay_1', 'assert_write', { ...scopeOf(first), partId: 'part-1', positions: [[4,0,0]] }), /超出/);
        assert.throws(() => f.finish('relay_1', first, 8), /子任务尚未完成/);
        // The next leg itself relays the tail to a third member (recursive selection).
        const tail = [[6,0,0], [7,0,0]];
        const grandchild = call('relay_2', 'delegate', delegate('tail', 'relay_3', tail, scopeOf(second))).taskId;
        const third = f.call('relay_3', 'take_task').task;
        assert.equal(third.parentId, second.id);
        f.finish('relay_3', third, 2);
        f.finish('relay_2', second, 4);
        f.finish('relay_1', first, 8);
        // Every relay member holds finishGate: any of them may submit its acceptance
        // first, and the run closes once every gate member has voted — no return to
        // the entry for permission is needed, only for its own vote.
        const vote = call('relay_3', 'finish_run', { runId: 'run' });
        assert.equal(vote.status, 'finish_pending');
        assert.deepEqual(vote.waiting, ['entry', 'relay_1', 'relay_2']);
        call('relay_1', 'finish_run', { runId: 'run' });
        call('relay_2', 'finish_run', { runId: 'run' });
        assert.equal(f.runtime.snapshot().runs[0].status, 'active', 'the run waits for every acceptance-gate member');
        assert.equal(call('entry', 'finish_run', { runId: 'run' }).status, 'completed');
        assert(chat.some(item => item.speaker === 'relay_3' && item.text.includes('提交验收')), 'an early vote is reported as pending, not as a passed acceptance');
        assert(chat.some(item => item.speaker === 'entry' && item.text.includes('整体验收通过')), 'the last acceptance vote closes the run');
        assert(chat.filter(item => item.speaker === 'entry').every(item => item.text.includes('整体验收通过')),
            'the entry never had to act after dispatch except for its own acceptance vote');
    } finally { f.runtime.close(); }
}
{
    const board=TEAM_PRESETS.blackboard();
    assert.equal(board.entryAgent,'builder');
    assert.equal(board.modules.blackboard.enabled,true);
    assert.equal(Object.keys(board.agents).length,6);
    assert.equal(board.edges.length,0,'resource access never grants direct messaging');
    assert(validateTeamSpec(board).ok);
    for(const name of Object.keys(board.agents)) assert(actionAllowed(board,name,'read_blackboard').allowed);
}

{
    // Swarm members independently design contributions to one artifact in one site.
    const f = fixture(TEAM_PRESETS.swarm(), ':memory:', false);
    try {
        const site = { origin: [0,0,0], region: { min: [-3,0,-3], max: [10,14,10] } };
        const dispatch = (recipient, location = site) => f.call('entry', 'delegate_site', { runId: 'run', recipient, ...location });
        const first = dispatch('builder_1');
        assert.equal(dispatch('builder_1').taskId, first.taskId, 'retry preserves the original task');
        assert.throws(() => dispatch('builder_2', {
            origin: [20,0,0], region: { min: [17,0,-3], max: [30,14,10] }
        }), /同一工地和原点/);
        assert.throws(() => dispatch('builder_2', { ...site, origin: [1,0,0] }), /同一工地和原点/);
        assert.deepEqual(f.call('entry', 'context', { runId: 'run' }).swarm, { site, unassigned: ['builder_2','builder_3'] });
        dispatch('builder_2');
        dispatch('builder_3');
        const s1 = f.call('builder_1', 'take_task');
        const s2 = f.call('builder_2', 'take_task');
        const s3 = f.call('builder_3', 'take_task');
        assert.deepEqual(f.runtime.snapshot().tasks.map(task => [task.to, task.status]),
            [['builder_1', 'running'], ['builder_2', 'running'], ['builder_3', 'running']],
            'all members build in parallel with no dependencies');
        assert([s1,s2,s3].every(({task}) => task.site.origin.join() === site.origin.join() && task.success.includes('局部贡献')));
        // Each member chooses a separate layer of the same pyramid, with no shared design.
        const own = (block, min, max) => compileBlueprint({ shapes: [
            { kind: 'box', part: 'tier', min, max, block } ] }, site.origin);
        f.call('builder_1', 'publish', { runId: 'run', taskId: s1.task.id, token: s1.task.token, previousVersion: 0,
            assignment: { version: 1, dimension: 'overworld', blueprint: own('sandstone', [-2,0,-2], [2,0,2]) },
            design: { origin: site.origin, summary: 'private-bottom-tier' } });
        const peerView = f.call('builder_2', 'context', { runId: 'run', taskId: s2.task.id, token: s2.task.token });
        assert.equal(peerView.sharedAssignment, undefined);
        assert(!JSON.stringify(peerView).includes('private-bottom-tier'));
        f.call('builder_2', 'publish', { runId: 'run', taskId: s2.task.id, token: s2.task.token, previousVersion: 0,
            assignment: { version: 1, dimension: 'overworld', blueprint: own('cut_sandstone', [-1,1,-1], [1,1,1]) },
            design: { origin: site.origin, summary: 'middle tier' } });
        f.call('builder_3', 'publish', { runId: 'run', taskId: s3.task.id, token: s3.task.token, previousVersion: 0,
            assignment: { version: 1, dimension: 'overworld', blueprint: own('gold_block', [0,2,0], [0,2,0]) },
            design: { origin: site.origin, summary: 'top tier' } });
        assert.throws(() => f.call('builder_2', 'publish', { runId: 'run', taskId: s2.task.id, token: s2.task.token, previousVersion: 1,
            assignment: { version: 1, dimension: 'overworld', blueprint: own('glass', [0,0,0], [11,0,0]) },
            design: { origin: site.origin, summary: '越界的地板' } }), /被委托的范围/);
        const settle = (member, taken, total) => f.call(member, 'task_result', { runId: 'run',
            taskId: taken.task.id, token: taken.task.token, blueprintVersion: 1,
            status: 'completed', summary: member + ' remaining=0',
            evidence: [{ partId: 'part-1', total, remaining: 0 }] });
        settle('builder_1', s1, 25);
        settle('builder_2', s2, 9);
        assert(!f.call('entry', 'context', { runId: 'run' }).sharedAssignment, 'the aggregate waits for every contribution');
        assert.throws(() => f.call('entry', 'finish_run', { runId: 'run' }), /局部贡献/);
        settle('builder_3', s3, 1);
        assert.equal(f.call('entry', 'context', { runId: 'run' }).sharedAssignment.blueprint.blocks.length, 35);
        // The dispatcher and every member hold the acceptance gate: the dispatcher's
        // finish is recorded first and the run closes after all builders have voted.
        const vote = f.call('entry', 'finish_run', { runId: 'run' });
        assert.equal(vote.status, 'finish_pending');
        assert.deepEqual(vote.waiting, ['builder_1', 'builder_2', 'builder_3']);
        for (const member of ['builder_1', 'builder_2']) f.call(member, 'finish_run', { runId: 'run' });
        assert.equal(f.runtime.snapshot().runs[0].status, 'active', 'the run waits for every acceptance-gate member');
        assert.equal(f.call('builder_3', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { f.runtime.close(); }
}



// A task description naming the upper layer does not grant that layer.
{
    const oldChain = TEAM_PRESETS.centralized();
    oldChain.edges = [{ from: 'lead', to: 'builder_1', description: '委托完整工作' },
        { from: 'builder_1', to: 'builder_2', description: '正式转派子任务' }];
    const f = fixture(oldChain, ':memory:', false);
    try {
        const pyramid = { ...assignment, blueprint: compileBlueprint({ shapes: [
            { kind: 'box', part: 'base', min: [0,0,0], max: [1,0,0], block: 'stone' },
            { kind: 'point', part: 'upper', at: [0,1,0], block: 'stone' }
        ] }, [0,0,0]) };
        f.call('lead', 'publish', { runId: 'run', previousVersion: 0, assignment: pyramid });
        f.call('lead', 'delegate', delegate('base-only', 'builder_1', undefined, { description: '建底层，并把 part-2 交给 builder_2' }));
        const base = f.call('builder_1', 'take_task').task;
        assert.throws(() => f.call('builder_1', 'delegate', delegate('upper', 'builder_2', undefined,
            { ...scopeOf(base), partIds: ['part-2'] })), /自己施工范围以外/);
        f.finish('builder_1', base, 2);
        f.call('lead', 'delegate', delegate('whole-chain', 'builder_1', undefined, { partIds: ['part-1', 'part-2'] }));
        const parent = f.call('builder_1', 'take_task').task;
        f.call('builder_1', 'delegate', delegate('upper', 'builder_2', undefined,
            { ...scopeOf(parent), partIds: ['part-2'] }));
        const upper = f.call('builder_2', 'take_task').task;
        assert.equal(upper.parentId, parent.id);
        assert.deepEqual(upper.partIds, ['part-2']);
        f.call('builder_2', 'task_result', { ...scopeOf(upper), status: 'completed', summary: '上层验收通过',
            evidence: [{ partId: 'part-2', total: 1, remaining: 0 }] });
        f.call('builder_1', 'task_result', { ...scopeOf(parent), status: 'completed', summary: '底层和上层验收通过',
            evidence: [{ partId: 'part-1', total: 2, remaining: 0 }, { partId: 'part-2', total: 1, remaining: 0 }] });
        assert.equal(f.call('lead', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { f.runtime.close(); }
}

// Voting transport and execution path. Ballots are scripted: this tests framework
// wiring and permissions, not an LLM's tally or a nonexistent automatic vote gate.
{
    const voting = TEAM_PRESETS.voting();
    const f = fixture(voting, ':memory:', false);
    try {
        const voters = ['voter_1', 'voter_2', 'voter_3'];
        const brief = '【征集投票#1】A 石地板，B 木地板；同一平坦场地，按原始要求投票。';
        for (const [index, voter] of voters.entries()) {
            f.call('lead', 'message', { runId: 'run', recipient: voter, text: brief });
            const [invitation] = f.call(voter, 'inbox');
            assert.equal(invitation.payload.text, brief);
            assert.equal(invitation.payload.context.request, 'Build floor');
            f.call(voter, 'ack', { ids: [invitation.id] });
            f.call(voter, 'message', { runId: 'run', recipient: 'lead', text: '【投票#1】' + (index === 0 ? 'B' : 'A') + '｜独立选择' });
            assert.equal(f.call(voter, 'take_task'), null, 'ballot alone grants no construction task');
            // 投票者拿到设计权限是为了在正式委托后发布自己的局部蓝图；派工权仍在 Lead。
            // 这里只读检查，不改变工程版本。
            assert(actionAllowed(voting, voter, 'design_blueprint').allowed, 'tasked voters may publish their own local blueprint');
            assert(!actionAllowed(voting, voter, 'delegate_task').allowed, 'dispatch stays with the lead');
            const prompt = decisionInstructions({ teamCoordination: true, events: [], plan: { steps: [] } },
                { runtime: true, self: voter, spec: () => voting }, voter);
            assert(prompt.nativeFunctions.some(fn => fn.name === 'send_message'));
            assert(!prompt.nativeFunctions.some(fn => ['place_block', 'delegate_task', 'design_blueprint'].includes(fn.name)),
                'coordination turn cannot construct, delegate or publish');
        }
        assert.throws(() => f.call('voter_1', 'message', { runId: 'run', recipient: 'voter_2', text: '看我的选票' }), /连线/);
        // 没有共享蓝图时不能按 partIds 派工；按 scope.region 委托则由成员自行设计局部蓝图。
        assert.throws(() => f.call('lead', 'delegate', delegate('before-blueprint', 'voter_1')), /scope\.region/);
        const ballots = f.call('lead', 'inbox').filter(event => event.kind === 'message');
        assert.deepEqual(ballots.map(event => event.from), voters, 'sender identity remains available to the Lead');
        assert.equal(ballots.length, 3);
        for (const voter of voters) assert.deepEqual(f.call(voter, 'inbox'), [], 'private ballots do not leak to other voters');
        // Script the Lead accepting A (two votes), then selecting the B voter to build.
        f.call('lead', 'publish', { runId: 'run', previousVersion: 0, assignment });
        f.call('lead', 'delegate', delegate('voted-build', 'voter_1'));
        const builder = f.call('voter_1', 'take_task').task;
        assert.equal(f.call('voter_2', 'take_task'), null);
        assert.equal(f.call('voter_3', 'take_task'), null);
        const grant = { ...scopeOf(builder), partId: 'part-1', positions: [[0,0,0]] };
        assert.equal(f.call('voter_1', 'assert_write', grant).status, 'allowed');
        assert.throws(() => f.call('voter_2', 'assert_write', grant), /任务或执行租约已失效/);
        assert.throws(() => f.call('voter_1', 'delegate', delegate('unauthorized-child', 'lead', undefined, scopeOf(builder))), /权限不足/);
        assert.throws(() => f.call('voter_1', 'finish_run', { runId: 'run' }), /全局验收权限/, 'only the lead holds the acceptance gate');
        f.finish('voter_1', builder, 8);
        assert.equal(f.call('lead', 'finish_run', { runId: 'run' }).status, 'completed');
        assert.equal(f.runtime.snapshot().tasks.length, 1, 'one selected builder, no redundant build tasks');
    } finally { f.runtime.close(); }
}

// Entry can wait for teammate replies on either side of blueprint publication.
{
    const config = TEAM_PRESETS.peers();
    const channel = new EventEmitter();
    const inbox = [];
    channel.connected = true;
    let status = 'thinking';
    let reason = '';
    let resumed = 0;
    let sharedBlueprint = null;
    const received = [];
    channel.send = (message, callback) => {
        const { method, args, id } = message;
        const result = method === 'inbox' ? [...inbox] : null;
        if (method === 'ack') {
            for (const ack of args.ids) inbox.splice(inbox.findIndex(event => event.id === ack), 1);
        }
        queueMicrotask(() => channel.emit('message', { type: 'team_response', id, result }));
        callback?.();
    };
    const errors = [];
    const client = createTeamClient({ name: 'arch_1', spec: config, channel, onError: error => errors.push(error) });
    const receive = (id, kind = 'message', runId = 'run') => inbox.push({ id, from: 'arch_2', kind, runId });
    async function until(condition) {
        const deadline = Date.now() + 3500;
        while (!condition()) {
            assert(Date.now() < deadline, 'timed out waiting for team communication');
            await new Promise(resolve => setTimeout(resolve, 30));
        }
    }
    try {
        receive('arrives-early');
        client.attach({
            status: () => status,
            stop: async () => {},
            canAcceptTask: () => false,
            snapshot: () => ({ teamRunId: 'run', assignment: sharedBlueprint, result: { reason } }),
            receiveTeamEvent: async event => { received.push(event.id); return true; },
            resume: async () => { resumed++; status = 'thinking'; }
        });
        await until(() => received.includes('arrives-early'));
        status = 'waiting_user';
        reason = '【等队友】待收协作方案';
        await until(() => resumed === 1);
        status = 'waiting_user';
        receive('not-a-reply', 'task_result');
        await until(() => received.includes('not-a-reply'));
        assert.equal(resumed, 1);
        sharedBlueprint = assignment;
        reason = '【等队友】蓝图已发布，等待分工确认';
        receive('arrives-late');
        await until(() => resumed === 2);
        status = 'waiting_user';
        reason = '需要用户选择施工位置';
        receive('during-user-question');
        await until(() => received.includes('during-user-question'));
        assert.equal(resumed, 2, 'a genuine player question stays pending');
        assert.deepEqual(errors, []);
    } finally { client.close(); }
}

// A coordination wait is bounded. voter_2 (kicked: server_full) and voter_5
// (HTTP 429) never answered in run 64cd80a1, so the lead waited forever on
// "尚待 voter_5 回票" with A already at 5 votes. The client now wakes the
// entry agent once the wait times out and hands it a deterministic tally.
{
    const config = TEAM_PRESETS.voting();
    const channel = new EventEmitter();
    const inbox = [];
    channel.connected = true;
    let clock = 1_000_000;
    let status = 'waiting_user';
    let reason = '【等队友】正在等 7 名成员回投 A/B';
    let paused = false, stopRequested = false, hasTask = null;
    let resumed = 0;
    const noted = [];
    const received = [];
    // The real conversation of run 64cd80a1: 7 solicitations, 5 A votes.
    const solicit = name => ({ role: 'assistant', to: name, content: '【征集投票#1】A：砂岩金字塔；B：石砖金字塔' });
    const vote = (from, choice) => ({ role: 'user', from, content: '[团队事件 message] {"text":"【投票#1】' + choice + '｜理由"}' });
    const voters = ['voter_1', 'voter_2', 'voter_3', 'voter_4', 'voter_5', 'voter_6', 'voter_7'];
    const messages = [...voters.map(solicit), vote('voter_1', 'A'), vote('voter_3', 'A'), vote('voter_4', 'A'), vote('voter_6', 'A'), vote('voter_7', 'A'),
        { role: 'assistant', to: 'jiang', content: '【投票#1进度】已收到 A 票 5 张' }];
    channel.send = (message, callback) => {
        const { method, args, id } = message;
        const result = method === 'inbox' ? [...inbox] : null;
        if (method === 'ack') {
            for (const ack of args.ids) inbox.splice(inbox.findIndex(event => event.id === ack), 1);
        }
        queueMicrotask(() => channel.emit('message', { type: 'team_response', id, result }));
        callback?.();
    };
    const errors = [];
    const client = createTeamClient({ name: 'lead', spec: config, channel, now: () => clock,
        coordinationWaitTimeoutMs: COORDINATION_WAIT_TIMEOUT_MS, pollMs: 10, onError: error => errors.push(error.message) });
    // The client checks the clock on every poll; poll fast so the test never waits a real second.
    const settle = () => new Promise(resolve => setTimeout(resolve, 60));
    async function until(condition) {
        const deadline = Date.now() + 3500;
        while (!condition()) {
            assert(Date.now() < deadline, 'timed out waiting for the coordination timeout');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    }
    assert.equal(COORDINATION_WAIT_TIMEOUT_MS, 180000, 'the shipped timeout is three minutes');
    try {
        client.attach({
            status: () => status,
            stop: async () => {},
            canAcceptTask: () => false,
            snapshot: () => ({ teamRunId: 'run', messages, teamTask: hasTask, teamPaused: paused,
                result: { reason, stopRequested } }),
            // As the real loop does: a teammate message joins the conversation.
            receiveTeamEvent: async event => {
                received.push(event.id);
                messages.push({ role: 'user', from: event.from, content: '[团队事件 message] ' + JSON.stringify(event.payload) });
                return true;
            },
            noteCoordinationTimeout: tally => { noted.push(tally); return { ok: true }; },
            resume: async () => { resumed++; status = 'thinking'; }
        });
        await settle();
        assert.equal(noted.length, 0, 'the clock starts when the wait is first seen');
        clock += 179999;
        await settle();
        assert.equal(resumed, 0, 'one ms before the deadline the lead is still waiting');
        clock += 1;
        await until(() => resumed === 1);
        assert.equal(noted.length, 1, 'the lead is woken exactly once per wait');
        assert.deepEqual(noted[0].counts, { A: 5, B: 0 });
        assert.deepEqual(noted[0].silent, ['voter_2', 'voter_5'], 'the two members who never answered');
        assert.equal(noted[0].winner, 'A');
        assert.deepEqual(noted[0].asked, voters, 'the player is not a voter');
        await settle();
        await settle();
        assert.equal(resumed, 1, 'no repeated wakeups while the entry agent is still in the same wait');

        // A real reply wakes the lead as before and restarts the clock for the next wait.
        status = 'waiting_user';
        clock += 10;
        inbox.push({ id: 'late-vote', from: 'voter_5', kind: 'message', runId: 'run', payload: { text: '【投票#1】A｜补投' } });
        await until(() => resumed === 2);
        await settle();
        status = 'waiting_user';
        // Let a poll see the new wait first: the clock starts when the wait is first seen.
        await settle();
        clock += COORDINATION_WAIT_TIMEOUT_MS - 1;
        await settle();
        assert.equal(resumed, 2, 'after a reply the next wait gets its full time again');
        clock += 1;
        await until(() => resumed === 3);
        // The lead did nothing new and waits again: the same wait was already
        // announced, so it is not woken again (no request burned every 3 minutes).
        status = 'waiting_user';
        await settle();
        clock += 10 * COORDINATION_WAIT_TIMEOUT_MS;
        await settle();
        await settle();
        assert.equal(resumed, 3, 'an unchanged wait is announced only once');
        // Anything new makes it a new wait. Here the lead reports progress to the
        // player, as it did in run 64cd80a1 between votes.
        messages.push({ role: 'assistant', to: 'jiang', content: '【投票#1进度】已收到 A 票 6 张' });
        status = 'waiting_user';
        clock += 10 * COORDINATION_WAIT_TIMEOUT_MS;
        await until(() => resumed === 4);
        assert.equal(noted.length, 3, 'each wait is announced once');
        assert.equal(noted[2].counts.A, 6, 'the late vote from voter_5 is counted');

        // It is not a coordination wait: no timeout wakeup at all.
        for (const [change, label] of [
            [() => { reason = '需要用户选择施工位置'; }, 'a genuine player question'],
            [() => { reason = '【等队友】x'; paused = true; }, 'a team pause'],
            [() => { paused = false; stopRequested = true; }, 'a user stop'],
            [() => { stopRequested = false; hasTask = { id: 't' }; }, 'a held task (use wait_for_team)'],
            [() => { hasTask = null; reason = '【等队友】等设计'; status = 'paused'; }, 'a paused agent']
        ]) {
            await settle();
            // Back to the coordination wait, then apply the change under test.
            status = 'waiting_user';
            reason = '【等队友】等回复';
            await settle();
            assert.equal(resumed, 4, 'sanity: the wait above is still the announced one');
            change();
            clock += 10 * COORDINATION_WAIT_TIMEOUT_MS;
            await settle();
            await settle();
            assert.equal(resumed, 4, label + ' is never woken by the coordination timeout');
        }
        await settle();
        status = 'waiting_user';
        reason = '【等队友】第二轮征集';
        await settle();
        clock += 10 * COORDINATION_WAIT_TIMEOUT_MS;
        await settle();
        await until(() => resumed === 5);
        assert.equal(noted.length, 4, 'a later wait is timed and woken again');
        await settle();
        await settle();
        assert.equal(resumed, 5);
        assert.deepEqual(errors, []);
        assert.equal(received.includes('late-vote'), true);
    } finally { client.close(); }
}

// The tally follows the preset's counting rules and the real message shapes.
{
    const voters = ['voter_1', 'voter_2', 'voter_3'];
    const solicit = (to, round = 1) => ({ role: 'assistant', to, content: '【征集投票#' + round + '】A：砂岩；B：石砖' });
    const reply = (from, text) => ({ role: 'user', from, content: '[团队事件 message] {"text":"' + text + '"}' });
    assert.equal(tallyVotes([], voters), null, 'nothing solicited');
    assert.equal(tallyVotes([{ role: 'assistant', to: 'jiang', content: '【征集投票#1】已发出' }], voters), null,
        'a progress note to the player is not a solicitation');
    const tally = tallyVotes([solicit('voter_1'), solicit('voter_2'), solicit('voter_3'),
        reply('voter_1', '【投票#1】A｜喜欢砂岩'), reply('voter_1', '【投票#1】B｜改主意'),
        reply('voter_2', '【投票#1】弃权｜都不合规'), reply('voter_2', '【投票#1】A｜弃权后改投'),
        reply('stranger', '【投票#1】B｜不是成员'), reply('jiang', '【投票#1】B｜玩家'),
        { role: 'assistant', to: 'voter_3', content: '【投票#1】A｜入口自己不投票' }], voters);
    assert.deepEqual(tally.votes, { voter_1: 'A' }, 'first reply per member decides; a changed vote, a vote after abstaining, non-members and the entry agent do not count');
    assert.deepEqual(tally.abstained, ['voter_2'], 'an abstention is recorded but never counted as a vote');
    assert.deepEqual(tally.silent, ['voter_3'], 'a member who answered only with junk is still silent');
    assert.deepEqual(tally.counts, { A: 1, B: 0 });
    assert.equal(tally.winner, 'A');
    const junkFirst = tallyVotes([solicit('voter_1'), reply('voter_1', '两案都差不多'), reply('voter_1', '【投票#1】B｜想好了')], voters);
    assert.deepEqual(junkFirst.votes, { voter_1: 'B' }, 'an unrecognisable reply is not a stance, so the next valid one counts');
    assert.equal(tallyVotes([solicit('voter_1'), solicit('voter_2'), reply('voter_1', '【投票#1】A｜x'), reply('voter_2', '【投票#1】B｜y')], voters).winner,
        null, 'a tie has no winner');
    assert.equal(tallyVotes([solicit('voter_1')], voters).winner, null, 'nobody voting is not a win for A');
    const second = tallyVotes([solicit('voter_1'), solicit('voter_2'), reply('voter_1', '【投票#1】A｜x'), reply('voter_2', '【投票#1】A｜x'),
        solicit('voter_1', 2), solicit('voter_2', 2), reply('voter_2', '【投票#1】B｜上一轮的票'), reply('voter_2', '【投票#2】B｜新票')], voters);
    assert.equal(second.round, '2', 'the latest round counts');
    assert.deepEqual(second.counts, { A: 0, B: 1 }, 'votes of an earlier round are not carried over');
    assert.deepEqual(second.silent, ['voter_1']);
    const resent = tallyVotes([solicit('voter_1'), reply('voter_1', '【投票#1】A｜x'), solicit('voter_2'), reply('voter_2', '【投票#1】B｜y')], voters);
    assert.deepEqual(resent.votes, { voter_1: 'A', voter_2: 'B' }, 'a solicitation sent to more members keeps the earlier votes of the same round');
}

// Execute the actual canvas serialization/migration handlers with a small DOM shim.
{
    const html = await readFile(new URL('../console/index.html', import.meta.url), 'utf8');
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
    new vm.Script(script);
    const nodes = new Map();
    const element = selector => {
        if (!nodes.has(selector)) nodes.set(selector, { value: '', style: {}, classList: { toggle() {} },
            replaceChildren() {}, querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 460 }) });
        return nodes.get(selector);
    };
    const context = vm.createContext({ console, structuredClone, $: element,
        document: { createElement: () => ({}) }, render() {}, select() {}, markDirty() {}, toast() {},
        svg: element('svg'), graph: { coordination: 'relationships', agents: {}, edges: [] },
        agentNames: () => Object.keys(context.graph.agents),
        api: async (path, options) => ({ spec: migrateTeamSpec(JSON.parse(options.body).spec) }) });
    vm.runInContext(script.slice(script.indexOf('function permissionsFor('), script.indexOf('function fillPermPanel(')), context);
    vm.runInContext(script.slice(script.indexOf("$('#convertRelationships').onclick"), script.indexOf("document.addEventListener('keydown'")), context);
    vm.runInContext(script.slice(script.indexOf('function graphToSpec('), script.indexOf("$('#teamEditor').onblur")), context);
    context.spec = structuredClone(spec);
    vm.runInContext('specToGraph(spec); result = graphToSpec()', context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result.edges)), spec.edges);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result.agents.manager.permissions)), spec.agents.manager.permissions);
    assert(context.result.coordination === 'relationships');
    // 平等协商的派工闸门由 spec.consensus 标记开启：画布来回一趟必须原样带回，
    // 否则"应用预设→保存"就把闸门丢了（2026-12-10 实测：保存出的 team.json 没有标记）。
    context.spec = TEAM_PRESETS.peers();
    vm.runInContext('specToGraph(spec); result = graphToSpec()', context);
    assert.equal(context.result.consensus, 'unanimous', '画布保存保留全员同意标记');
    // 没有标记的团队保存后也不会凭空多出标记。
    context.spec = { ...TEAM_PRESETS.peers(), consensus: undefined };
    vm.runInContext('specToGraph(spec); result = graphToSpec()', context);
    assert.equal(context.result.consensus, undefined, '未标记的团队不会凭空获得闸门');
    context.spec = { agents: { lead: { role: 'lead' }, worker: { role: 'builder' } }, edges: [
        { from: 'lead', to: 'worker', type: 'delegate' }, { from: 'worker', to: 'lead', type: 'message' }
    ] };
    assert.throws(() => vm.runInContext('specToGraph(spec)', context), /旧版团队配置/);
    assert.equal(element('#migrationBanner').hidden, false);
    await element('#convertRelationships').onclick();
    const migrated = JSON.parse(vm.runInContext('JSON.stringify(graphToSpec())', context));
    assert.equal(migrated.edges.length, 1);
    assert(migrated.edges[0].description.includes('分配工作') && migrated.edges[0].description.includes('沟通协作'));
    assert.equal(migrated.agents.worker.permissions, undefined, 'conversion does not silently grant permissions');
    assert(validateTeamSpec(migrated).ok);
}

// A discussion can end after publication and yield to an already queued build task.
{
    const peers = TEAM_PRESETS.peers();
    const f = fixture(peers);
    const channel = new EventEmitter();
    channel.connected = true;
    const errors = [];
    channel.send = ({ method, args, id }, callback) => {
        let response;
        try { response = { result: f.call('arch_2', method, args) }; }
        catch (error) { response = { error: error.message }; }
        queueMicrotask(() => channel.emit('message', { type: 'team_response', id, ...response }));
        callback?.();
    };
    const client = createTeamClient({ name: 'arch_2', spec: peers, channel, onError: error => errors.push(error.message) });
    const states = [];
    try {
        f.call('arch_1', 'message', { runId: 'run', recipient: 'arch_2', text: '【协商定稿】接受你提出的分工。' });
        // 平等协商：入口向全组提案并取得全员同意后才能派工（点名私聊不算新一轮提案）。
        f.call('arch_1', 'message', { runId: 'run', text: '提案：arch_2 施工已议定的一段，arch_3 本轮待命' });
        f.call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】按定稿执行' });
        f.call('arch_3', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】本轮待命' });
        const { taskId } = f.call('arch_1', 'delegate', delegate('agreed-section', 'arch_2', [[0,0,0], [1,0,0]]));
        const controller = createBuildingLoop({
            team: client, peers: client.peers, agentName: 'arch_2',
            world: {
                snapshot: () => ({ dimension: 'overworld', gameMode: 'creative', position: [0,0,4] }),
                read: ([x,y,z]) => y < 0 || (y === 0 && z === 0 && (x === 0 || x === 1)) ? 'stone' : 'air'
            },
            async save(id, type, state) {
                if (type === 'state' && state.status === 'completed') {
                    states.push({ coordination: state.teamCoordination === true, outcome: state.result?.outcome });
                }
            },
            model: { async sendRequest(turns) {
                const context = JSON.parse(turns[0].content);
                if (context.coordinationOnly) return JSON.stringify({ action: 'end_turn' });
                if (!context.plan.steps.length) return JSON.stringify({ action: 'update_plan', steps: [
                    { id: 'verify', title: '核验范围', success: '两格均为石头', status: 'done', evidence: '实测两格均为石头' }
                ] });
                return JSON.stringify({ action: 'complete_task', summary: '两格现场验收通过' });
            } }
        });
        client.attach(controller);
        const deadline = Date.now() + 5000;
        while (f.runtime.snapshot().tasks[0].status !== 'completed' && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        const [task] = f.runtime.snapshot().tasks;
        assert.equal(task.id, taskId);
        assert.equal(task.status, 'completed');
        assert.equal(task.attempt, 1);
        assert(states.some(state => state.coordination && state.outcome === 'conversation'));
        assert.equal(controller.snapshot().assignmentVersion, 1);
        assert.deepEqual(errors, []);
    } finally { client.close(); f.runtime.close(); }
}



// Peers 模式：设计者由协商推选。任何有 design_blueprint 权限的成员（含非 entry）都能
// publish；entry 拿到别人发布的蓝图后立即可派单（context 同步共享蓝图）。
{
    const peers = TEAM_PRESETS.peers(['arch_1', 'arch_2', 'arch_3']);
    assert(actionAllowed(peers, 'arch_2', 'design_blueprint').allowed, 'peer members can all design');
    assert.deepEqual(Object.keys(peers.agents).filter(name => capabilities(peers, name).finishGate), ['arch_1'],
        '验收权默认只在入口；用户可以在前端把它配置给其他成员');
    const f = fixture(peers, ':memory:', false);
    try {
        // entry 先广播协商，推选 arch_2 设计
        f.call('arch_1', 'message', { runId: 'run', recipient: 'arch_2', text: '场地平坦，请你设计蓝图。' });
        const [talk] = f.call('arch_2', 'inbox');
        assert.equal(talk.kind, 'message');
        f.call('arch_2', 'ack', { ids: [talk.id] });
        // 非权威成员（voting 的 voter 角色）仍被拒；arch_2 被推选后可以发布
        assert.deepEqual(f.call('arch_2', 'publish', { runId: 'run', previousVersion: 0, assignment }), { assignmentVersion: 1 });
        // entry 未自己发布，但 context 已同步共享蓝图，可立即派单
        const entryContext = f.call('arch_1', 'context', { runId: 'run' });
        assert.equal(entryContext.blueprintVersion, 1);
        assert(entryContext.sharedAssignment, 'context materializes the peer-published blueprint');
        // 平等协商：蓝图发布后仍要全组同意才能派工。
        f.call('arch_1', 'message', { runId: 'run', text: '提案：arch_2 按刚发布的中段蓝图施工，arch_3 待命' });
        f.call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】' });
        f.call('arch_3', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】' });
        const dispatch = f.call('arch_1', 'delegate', delegate('north', 'arch_2', [[0,0,0], [1,0,0]]));
        assert(dispatch.taskId, 'entry dispatches against a blueprint another member published');
        const worker = f.call('arch_2', 'take_task').task;
        f.finish('arch_2', worker, 2);
        // 验收权默认只在入口：其他成员不能提交 finish，入口 finish 即结束工程。
        assert.throws(() => f.call('arch_2', 'finish_run', { runId: 'run' }), /全局验收权限/);
        assert.equal(f.call('arch_1', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { f.runtime.close(); }
    // 用户在前端把验收权也给 arch_3：两位持有者都提交才结束。
    const sharedGate = structuredClone(peers);
    sharedGate.agents.arch_3.permissions = { deny: [], finishGate: true };
    assert(validateTeamSpec(sharedGate).ok);
    const g = fixture(sharedGate, ':memory:', false);
    try {
        const vote = g.call('arch_1', 'finish_run', { runId: 'run' });
        assert.equal(vote.status, 'finish_pending');
        assert.deepEqual(vote.waiting, ['arch_3']);
        assert.throws(() => g.call('arch_2', 'finish_run', { runId: 'run' }), /全局验收权限/);
        assert.equal(g.call('arch_3', 'finish_run', { runId: 'run' }).status, 'completed');
    } finally { g.runtime.close(); }
}
// 没有设计权限的成员发布仍被拒：权限层不变，范式只是通过 permissions 放行局部蓝图。
{
    const denied = { ...spec, agents: { ...spec.agents, worker: { ...spec.agents.worker, permissions: { deny: ['design_blueprint'] } } } };
    assert(validateTeamSpec(denied).ok);
    const f = fixture(denied, ':memory:', false);
    try {
        assert.throws(() => f.call('worker', 'publish', { runId: 'run', previousVersion: 0, assignment }), /design_blueprint/);
    } finally { f.runtime.close(); }
}

console.log('Relationship teams passed: natural-language graph, explicit permissions, recursive delegation, scope fencing, dependencies, IPC/checkpoints, recovery, persistence, model context and canvas round trips.');
