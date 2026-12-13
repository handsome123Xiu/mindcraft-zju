import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createTeamRuntime } from '../src/building/team-runtime.js';
import { TEAM_PRESETS, queryClaims } from '../src/building/team-state.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { inspectPart } from '../src/building/checklist.js';
import { createTeamSupervisor } from '../console/team-supervisor.js';
import { createBuildingTools } from '../src/building/tools.js';

const spec = TEAM_PRESETS.centralized(['lead', 'alpha', 'beta']);
// Only direct connections authorize cooperation; no transitive access.
spec.edges = spec.edges.filter(edge => edge.from === 'lead');
const assignment = { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
    { kind: 'point', part: 'a', at: [0, 0, 0], block: 'stone' },
    { kind: 'point', part: 'b', at: [2, 0, 0], block: 'stone' }
] }, [0, 0, 0]) };
const open = (runtime, blueprint = assignment) => {
    const sessions = Object.fromEntries(['lead', 'alpha', 'beta'].map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    for (const name of Object.keys(sessions)) call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
    call('lead', 'open_run', { id: 'run', request: 'Build', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
    call('lead', 'publish', { runId: 'run', previousVersion: 0, assignment: blueprint, design: { origin: [0, 0, 0] } });
    return { sessions, call };
};
const delegate = (key, recipient, partIds, dependsOn = []) => ({ runId: 'run', blueprintVersion: 1, key, recipient, partIds, dependsOn, description: 'Build ' + key, success: 'Matches blueprint' });
const scoped = task => ({ runId: task.runId, taskId: task.id, token: task.token, blueprintVersion: task.blueprintVersion });

{
    const router = TEAM_PRESETS.router();
    router.agents.router.permissions.allow.push('delegate_site'); // Existing canvas saved with the old permission.
    router.benchmarkSites = [{ origin: [0, 0, 0], region: { min: [0, 0, 0], max: [31, 5, 8] } }];
    const runtime = createTeamRuntime({ spec: router });
    try {
        const call = (name, method, args) => runtime.request(name, sessions[name], method, args);
        const sessions = Object.fromEntries(Object.keys(router.agents).map(name => [name, runtime.connect(name)]));
        for (const name of Object.keys(sessions)) call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
        const placementProgress = { total: 169, verified: 25, updatedAt: Date.now() };
        const builderState = () => runtime.snapshot().agents.find(agent => agent.name === 'builder_1');
        call('builder_1', 'heartbeat', { status: 'building', placementProgress });
        assert.deepEqual(builderState().placementProgress, placementProgress);
        call('builder_1', 'heartbeat', { status: 'thinking', placementProgress, canAcceptTask: true });
        assert.equal(builderState().placementProgress, undefined);
        call('router', 'open_run', { id: 'run', request: 'Build a gate and a path', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
        const dispatch = (key, recipient, min, max, description) => ({ runId: 'run', key, recipient, description,
            success: 'Inspect ' + description, scope: { region: { min, max } } });
        const gate = dispatch('gate', 'builder_1', [0, 0, 0], [4, 2, 4], 'Build the gate');
        const path = dispatch('path', 'builder_2', [25, 0, 0], [31, 2, 4], 'Build the path');
        assert.throws(() => call('router', 'delegate_site', { runId: 'run' }), /delegate_site/);
        const first = call('router', 'delegate', gate);
        assert.equal(call('router', 'delegate', gate).taskId, first.taskId, 'an identical request is safe to retry');
        assert.throws(() => call('router', 'delegate', path), /尚未验收完成/);
        const take = () => call('builder_1', 'take_task', {}).task;
        let task = take();
        assert.equal(task.description, gate.description);
        assert.throws(() => call('router', 'delegate', path), /尚未验收完成/);
        const block = () => call('builder_1', 'task_result', { ...scoped(task), status: 'blocked',
            summary: 'No placement reference', confirmedPlacements: 0, removalCount: 0 });
        block();
        block(); // A lost response must not count as a second failure.
        assert.throws(() => call('router', 'delegate', path), /尚未验收完成/);
        assert.throws(() => call('router', 'finish_run', { runId: 'run' }), /所有施工段完成验收/);
        const reassign = recipient => call('router', 'reassign', { runId: 'run', taskId: task.id, recipient });
        reassign('builder_1');
        task = take();
        block();
        assert.throws(() => reassign('builder_1'), /连续两次/);
        assert.throws(() => reassign('builder_2'), /连续两次/);
    } finally { runtime.close(); }
}

// Graph permissions, dependency order, idempotency, lease fencing, and evidence.
{
    const runtime = createTeamRuntime({ spec });
    try {
        const { call, sessions } = open(runtime);
        assert.throws(() => call('alpha', 'delegate', delegate('bad', 'beta', ['part-1'])), /连线/);
        assert.throws(() => call('alpha', 'message', { runId: 'run', recipient: 'beta', text: 'hello' }), /连线/);
        const first = call('lead', 'delegate', delegate('first', 'alpha', ['part-1']));
        assert.equal(call('lead', 'delegate', delegate('first', 'alpha', ['part-1'])).taskId, first.taskId);
        assert.throws(() => call('lead', 'delegate', delegate('first', 'beta', ['part-1'])), /不同委托/);
        // 描述提到范围外部件（pyramid 事故模式）：委托成功但返回 warning；
        // 一致描述的 first 委托（上面已建）无 warning。
        const mismatch = call('lead', 'delegate', { ...delegate('mismatch', 'beta', ['part-2']), dependsOn: [first.taskId],
            description: '先建二层，再依次完成 part-1 底层', success: '范围内全部验收' });
        assert(mismatch.warning?.includes('part-1'), 'warning names the out-of-scope part: ' + mismatch.warning);
        assert.equal(first.warning, undefined, '一致的描述不带 warning');
        // part-2 已由 mismatch 委托给 beta（带 dependsOn，扮演原 second 角色）
        assert.equal(call('beta', 'take_task'), null, 'dependency prevents premature work');
        const taken = call('alpha', 'take_task');
        const scope = scoped(taken.task);
        call('lead', 'pause_run', { runId: 'run' });
        assert.throws(() => call('alpha', 'assert_write', { ...scope, partId: 'part-1', positions: [[0, 0, 0]] }), /暂停/);
        assert.equal(call('beta', 'take_task'), null);
        call('lead', 'resume_run', { runId: 'run' });
        assert.equal(call('alpha', 'assert_write', { ...scope, partId: 'part-1', positions: [[0, 0, 0]] }).status, 'allowed');
        assert.equal(call('alpha', 'take_task'), null, 'a task is delivered only once per attempt');
        assert.throws(() => call('lead', 'publish', { runId: 'run', previousVersion: 1, assignment }), /现有子任务/);
        assert.throws(() => call('alpha', 'assert_write', { ...scope, partId: 'part-2', positions: [[2, 0, 0]] }), /范围/);
        assert.throws(() => call('alpha', 'assert_write', { ...scope, blueprintVersion: 0, partId: 'part-1', positions: [[0, 0, 0]] }), /旧蓝图/);
        assert.throws(() => call('alpha', 'task_result', { ...scope, status: 'completed', summary: 'done' }), /证据/);
        runtime.disconnect('alpha', sessions.alpha);
        const takeover = call('beta', 'take_task');
        assert.equal(takeover.task.id, taken.task.id);
        assert.equal(takeover.task.attempt, 2);
        sessions.alpha = runtime.connect('alpha');
        assert.throws(() => call('alpha', 'assert_write', { ...scope, partId: 'part-1', positions: [[0, 0, 0]] }), /失效/);
        const complete = { ...scoped(takeover.task), status: 'completed', summary: 'verified', evidence: [{ partId: 'part-1', total: 1, remaining: 0 }] };
        call('beta', 'task_result', complete);
        call('beta', 'task_result', complete); // lost response/retry is idempotent
        assert(call('lead', 'inbox').some(m => m.kind === 'task_result' && m.payload.taskId === first.taskId));
        const next = call('beta', 'take_task');
        assert.deepEqual(next.task.partIds, ['part-2']);
        // 判断式验收：finish 由持有 finishGate 的成员决定，不再被未完成的子任务阻断；
        // 验收权本身仍是硬限制——没有 finishGate 的施工成员不能结束工程。
        assert.throws(() => call('beta', 'finish_run', { runId: 'run' }), /全局验收权限/);
        call('beta', 'task_result', { ...scoped(next.task), status: 'completed', summary: 'verified', evidence: [{ partId: 'part-2', total: 1, remaining: 0 }] });
        call('lead', 'finish_run', { runId: 'run' });
    } finally { runtime.close(); }
}

// A dispatcher can fix a bad order without creating replacement scopes.
{
    const runtime = createTeamRuntime({ spec });
    try {
        const { call } = open(runtime);
        const upper = call('lead', 'delegate', delegate('upper', 'alpha', ['part-1']));
        const support = call('lead', 'delegate', delegate('support', 'beta', ['part-2'], [upper.taskId]));
        const reassign = (taskId, recipient, dependsOn) => call('lead', 'reassign', { runId: 'run', taskId, recipient, dependsOn });
        assert.equal(call('beta', 'take_task'), null);
        assert.throws(() => reassign(upper.taskId, 'alpha', [support.taskId]), /循环等待/);
        assert.throws(() => reassign(support.taskId, 'beta', ['unknown']), /任务依赖无效/);
        assert.deepEqual(reassign(support.taskId, 'beta', undefined).dependsOn, [upper.taskId]);
        reassign(support.taskId, 'beta', []);
        reassign(upper.taskId, 'alpha', [support.taskId]);
        assert.equal(call('alpha', 'take_task'), null);
        const { task } = call('beta', 'take_task');
        assert.equal(task.id, support.taskId);
        assert.deepEqual(task.partIds, ['part-2']);
        call('beta', 'task_result', { ...scoped(task), status: 'completed', summary: 'verified', evidence: [{ partId: 'part-2', total: 1, remaining: 0 }] });
        assert.equal(call('alpha', 'take_task').task.id, upper.taskId);
    } finally { runtime.close(); }
}

// T03: the upper assignment and its support were queued for the same builder.
{
    const upper = [0, 1, 0], lower = [0, 0, 0];
    const blueprint = { ...assignment, blueprint: compileBlueprint({ shapes: [
        { kind: 'point', part: 'upper', at: upper, block: 'stone' },
        { kind: 'point', part: 'lower', at: lower, block: 'stone' }
    ] }, [0, 0, 0]) };
    const field = new Set();
    const world = { read: pos => pos[1] < 0 || field.has(pos.join(',')) ? 'stone' : 'air' };
    for (const mode of ['resume', 'support-blocked', 'explicit-dependency', 'unrelated-position']) {
        const runtime = createTeamRuntime({ spec });
        try {
            field.clear();
            const { call } = open(runtime, blueprint);
            const first = call('lead', 'delegate', delegate('upper', 'alpha', ['part-1']));
            const second = call('lead', 'delegate', delegate('lower', 'alpha', ['part-2'],
                mode === 'explicit-dependency' ? [first.taskId] : []));
            const { task, run } = call('alpha', 'take_task');
            assert.equal(task.id, first.taskId);
            const job = { ...run, teamTask: task, assignmentVersion: 1, removed: {} };
            const observation = inspectPart(job, world, 'part-1');
            const positions = observation.outsideSupport.flatMap(part => part.sampleWorld);
            assert.deepEqual(positions, [lower]);
            const blocked = { ...scoped(task), status: 'blocked', summary: 'Support is missing',
                supportPositions: mode === 'unrelated-position' ? [[3, 0, 0]] : positions };
            const result = call('alpha', 'task_result', blocked);
            if (mode === 'explicit-dependency' || mode === 'unrelated-position') {
                assert.equal(result.status, 'blocked', mode);
                continue;
            }
            assert.equal(result.status, 'queued');
            assert.equal(call('alpha', 'task_result', blocked).status, 'queued', 'requeue is idempotent');
            const support = call('alpha', 'take_task').task;
            assert.equal(support.id, second.taskId);
            assert.throws(() => call('alpha', 'assert_write', { ...scoped(task), partId: 'part-1', positions: [upper] }), /失效/);
            if (mode === 'support-blocked') {
                call('alpha', 'task_result', { ...scoped(support), status: 'blocked', summary: 'No placement possible' });
                assert.equal(call('alpha', 'take_task'), null);
                assert(call('lead', 'inbox').some(m => m.payload.taskId === task.id && m.payload.status === 'blocked'));
                continue;
            }
            field.add(lower.join(','));
            call('alpha', 'task_result', { ...scoped(support), status: 'completed', summary: 'Lower verified',
                evidence: [{ partId: 'part-2', total: 1, remaining: 0 }] });
            const retried = call('alpha', 'take_task').task;
            assert.equal(retried.id, task.id);
            assert.notEqual(retried.token, task.token);
            assert.deepEqual(retried.dependsOn, task.dependsOn);
            assert.equal(inspectPart({ ...job, teamTask: retried }, world, 'part-1').suggestions.actions.length, 1);
            assert.equal(call('alpha', 'assert_write', { ...scoped(retried), partId: 'part-1', positions: [upper] }).status, 'allowed');
        } finally { runtime.close(); }
    }
}

// Tool layer cannot bypass a lease by omitting partId, or certify missing cells.
{
    const runtime = createTeamRuntime({ spec });
    try {
        const { call } = open(runtime);
        call('lead', 'delegate', delegate('part', 'alpha', ['part-1']));
        const { task, run } = call('alpha', 'take_task');
        const job = { origin: [0, 0, 0], dimension: 'overworld', owner: 'tester', assignment: run.assignment,
            assignmentVersion: 1, design: run.design, teamTask: task, teamRunId: run.id, placed: {}, removed: {} };
        const team = { runtime: true, self: 'alpha', spec: () => spec,
            queryClaims: () => call('alpha', 'claims', { runId: run.id }),
            assertWrite: (job, partId, positions) => call('alpha', 'assert_write', { ...scoped(task), partId, positions }) };
        let placed = 0;
        const tools = createBuildingTools({ job, team, world: { snapshot: () => ({ dimension: 'overworld' }), read: () => 'air', async place() { placed++; } } });
        await assert.rejects(tools.call('place_block', { position: [0, 0, 0], block: 'stone' }), /partId/);
        await assert.rejects(tools.call('dig_block', { position: [2, 0, 0], expectedBlock: 'stone', partId: 'part-1' }), /超出/);
        assert.throws(() => tools.inspectTask(), /验收/);
        assert.equal(placed, 0);
    } finally { runtime.close(); }
}

// Durable queue survives supervisor restart with a new execution token.
const directory = await mkdtemp(join(tmpdir(), 'mindcraft-team-test-'));
try {
{
    const resumeDir=join(directory,'resume-service-failure');
    const builds=join(resumeDir,'bots','lead','builds');
    await mkdir(builds,{recursive:true});
    await writeFile(join(resumeDir,'profile.json'),JSON.stringify({model:{api:'deepseek_responses',model:'offline'}}));
    const seed=createTeamRuntime({spec,path:join(resumeDir,'bots','team-runtime.sqlite')});
    const runId='service-pause';
    seed.request('lead',seed.connect('lead'),'open_run',{id:runId,request:'Continue this build',owner:'tester',
        dimension:'overworld',origin:[0,1,0]});
    seed.close();
    const saved=join(builds,runId+'.state.json');
    await writeFile(saved,JSON.stringify({status:'paused',result:{status:'paused',stopRequested:false,infrastructurePause:true}}));
    const launches=[];
    const supervisor=createTeamSupervisor({root:resumeDir,benchmark:true,launch(executable,args,options){
        launches.push(args);
        return spawn(executable,['-e','setInterval(()=>{},1000)'],options);
    }});
    try {
        await supervisor.start({spec,settings:{port:25565,profiles:['profile.json']}});
        assert.equal(supervisor.snapshot().runs[0].status,'active');
        assert(launches.some(args=>args.includes('--resume')&&args.includes(saved)));
    } finally {await supervisor.stop();supervisor.close();}
}
    const claimDir = join(directory, 'claims');
    await queryClaims(claimDir);
    const competitors = ['alpha', 'beta'].map(name => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/claim-worker.mjs', import.meta.url)), claimDir, name],
            { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
        const ready = new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); });
        const exited = new Promise(resolve => child.once('exit', resolve));
        return { child, ready, exited };
    });
    await Promise.all(competitors.map(c => c.ready));
    const claimed = await Promise.all(competitors.map(({ child }) => new Promise(resolve => { child.once('message', resolve); child.send('go'); })));
    await Promise.all(competitors.map(c => c.exited));
    assert.deepEqual(claimed.map(r => r.status).sort(), ['claimed', 'conflict'], 'cross-process claim must have exactly one winner');
    const path = join(directory, 'restart.sqlite');
    let runtime = createTeamRuntime({ spec, path });
    const { call } = open(runtime);
    call('lead', 'delegate', delegate('restart', 'alpha', ['part-1']));
    const before = call('alpha', 'take_task');
    runtime.close();
    runtime = createTeamRuntime({ spec, path, pauseOnRestore: true });
    const session = runtime.connect('alpha');
    assert.equal(runtime.request('alpha', session, 'take_task'), null, 'restored workers wait for explicit coordinator resume');
    const leadSession = runtime.connect('lead');
    runtime.request('lead', leadSession, 'resume_run', { runId: 'run' });
    const after = runtime.request('alpha', session, 'take_task');
    assert.equal(after.task.id, before.task.id);
    assert.notEqual(after.task.token, before.task.token);
    runtime.close();

    // Simulate a run saved by the previous console, when Router accepted a batch.
    const routerPath = join(directory, 'router-legacy-queue.sqlite');
    const router = TEAM_PRESETS.router();
    const legacy = structuredClone(router);
    legacy.agents.router.role = 'lead';
    legacy.agents.router.permissions.allow.push('delegate_site');
    runtime = createTeamRuntime({ spec: legacy, path: routerPath });
    const entrySession = runtime.connect('router');
    runtime.request('router', entrySession, 'open_run', { id: 'old-router', request: 'Build the gate and path',
        owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
    for (const [i, key] of ['gate', 'path'].entries()) {
        runtime.request('router', entrySession, 'delegate', { runId: 'old-router', key, recipient: 'builder_' + (i + 1),
            description: key, success: 'verified', scope: { region: { min: [i, 0, 0], max: [i, 0, 0] } } });
    }
    const legacyTokens = ['builder_1', 'builder_2'].map(name => runtime.request(name, runtime.connect(name), 'take_task').task.token);
    runtime.close();
    const legacyDb = new DatabaseSync(routerPath);
    const legacyState = JSON.parse(legacyDb.prepare("SELECT value FROM state WHERE id = 'runtime'").get().value);
    legacyState.runs['old-router'].spec = router;
    legacyDb.prepare("UPDATE state SET value = ? WHERE id = 'runtime'").run(JSON.stringify(legacyState));
    legacyDb.close();
    runtime = createTeamRuntime({ spec: router, path: routerPath, pauseOnRestore: true });
    try {
        const sessions = Object.fromEntries(['router', 'builder_2', 'builder_3'].map(name => [name, runtime.connect(name)]));
        const request = (name, method, args) => runtime.request(name, sessions[name], method, args);
        request('builder_3', 'heartbeat', { status: 'idle', canAcceptTask: true });
        request('router', 'resume_run', { runId: 'old-router' });
        assert.equal(request('builder_2', 'take_task'), null, 'the later segment cannot claim while the first Builder is offline');
        assert.deepEqual(runtime.snapshot().tasks.map(task => task.to), ['builder_1', 'builder_2'], 'no automatic specialty changes');
        sessions.builder_1 = runtime.connect('builder_1');
        let first = request('builder_1', 'take_task').task;
        assert.notEqual(first.token, legacyTokens[0], 'a prior lease does not survive restart');
        assert.equal(request('builder_2', 'take_task'), null, 'a running first segment fences all later claims');
        request('builder_1', 'task_result', { ...scoped(first), status: 'blocked', summary: 'Missing support' });
        assert.equal(request('builder_2', 'take_task'), null, 'a blocked segment has not been delivered');
        request('router', 'reassign', { runId: 'old-router', taskId: first.id, recipient: 'builder_1' });
        first = request('builder_1', 'take_task').task;
        request('builder_1', 'publish', { ...scoped(first), previousVersion: 0, design: { origin: [0, 0, 0] },
            assignment: { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
                { kind: 'point', part: 'gate', at: [0, 0, 0], block: 'stone' }
            ] }, [0, 0, 0]) } });
        assert.equal(request('builder_2', 'take_task'), null, 'publication alone does not unlock the next segment');
        request('builder_1', 'task_result', { ...scoped(first), blueprintVersion: 1, status: 'completed', summary: 'verified',
            evidence: [{ partId: 'part-1', total: 1, remaining: 0 }] });
        const second = request('builder_2', 'take_task').task;
        assert.equal(second.key, 'path');
        assert.notEqual(second.token, legacyTokens[1]);
    } finally { runtime.close(); }

    // Real child processes use the production supervisor, IPC client, task
    // runtime, model loop, blueprint skill and physical-operation tool layer.
    for (const scenario of ['normal', 'takeover', 'spatial', 'scoped', 'cooperative', 'polling']) {
    const crashAgent = scenario === 'takeover' ? 'alpha' : null;
    const spatial = scenario === 'spatial';
    const scopedWork = scenario === 'scoped' || scenario === 'polling', cooperative = scenario === 'cooperative';
    const scenarioDir = join(directory, scenario);
    await mkdir(scenarioDir);
    const worldPath = join(scenarioDir, 'world.sqlite');
    const worldDb = new DatabaseSync(worldPath);
    worldDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE blocks(position TEXT PRIMARY KEY, block TEXT); CREATE TABLE operations(agent TEXT, position TEXT); CREATE TABLE activity(agent TEXT PRIMARY KEY, started INTEGER, ended INTEGER)');
    await writeFile(join(scenarioDir, 'profile.json'), JSON.stringify({ model: { api: cooperative ? 'deepseek_responses' : 'course_responses', model: 'offline' } }));
    const logs = [];
    const supervisor = createTeamSupervisor({ root: scenarioDir, log: line => logs.push(line),
        launch(executable, args, options) {
            const name = args[args.indexOf('--name') + 1];
            return spawn(executable, [fileURLToPath(new URL('./fixtures/team-worker.mjs', import.meta.url))], {
                ...options, env: { ...options.env, TEST_AGENT_NAME: name, TEST_WORLD: worldPath, TEST_CRASH_AGENT: crashAgent ?? '',
                    TEST_SPATIAL: spatial ? '1' : '', TEST_SCOPED: scopedWork ? '1' : '', TEST_COOPERATIVE: cooperative ? '1' : '', TEST_POLLING_LEAD: scenario === 'polling' ? '1' : '' }
            });
        }
    });
    try {
        await supervisor.start({ spec: spatial || scopedWork || cooperative ? TEAM_PRESETS.centralized(['lead', 'alpha', 'beta']) : spec, settings: { port: 25565, profiles: ['./profile.json'], chat_ingame: scenario === 'normal' } });
        const deadline = Date.now() + 20000;
        let snapshot;
        do {
            await new Promise(resolve => setTimeout(resolve, 100));
            snapshot = supervisor.snapshot();
        } while (!snapshot.runs.some(run => run.status === 'completed') && Date.now() < deadline);
        assert(snapshot.runs.some(run => run.status === 'completed'), 'team did not finish:\n' + logs.join('\n') + '\n' + JSON.stringify(snapshot.tasks));
        assert.equal(snapshot.tasks.length, spatial || scopedWork || cooperative ? 2 : 3);
        assert(snapshot.tasks.every(task => task.status === 'completed'));
        const expected = spatial ? [...Array.from({ length: 4 }, (_, x) => Array.from({ length: 3 }, (_, z) => `${x},0,${z}`)).flat(), '1,1,1', '2,1,1', '1,2,1'].sort() : ['0,0,0', '0,1,0', '2,0,0'];
        assert.deepEqual(worldDb.prepare('SELECT position FROM blocks ORDER BY position').all().map(r => r.position), expected);
        if (spatial || scopedWork || cooperative) {
            assert(snapshot.tasks.every(task => task.dependsOn.length === 0));
            const activity = worldDb.prepare('SELECT * FROM activity').all();
            assert.equal(activity.length, 2);
            assert(Math.max(...activity.map(row => row.started)) < Math.min(...activity.map(row => row.ended)), 'both workers must enter construction before either finishes');
            if (scopedWork || cooperative) assert(snapshot.tasks.every(task => task.partIds.join() === 'part-1'), 'workers must share the same unchanged module');
            if (cooperative) assert(snapshot.proposals.some(p => p.status === 'committed'), 'work must be negotiated before sharing');
        }
        assert.deepEqual(worldDb.prepare('SELECT DISTINCT agent FROM operations ORDER BY agent').all().map(r => r.agent), crashAgent ? ['beta'] : ['alpha', 'beta']);
        if (crashAgent) assert(snapshot.tasks.some(task => task.attempt === 2 && task.to === 'beta'));
        if (scenario === 'normal') {
            assert(logs.some(line => line.includes('[团队] lead [-> alpha] [派工') && line.includes('Build part 1')));
            assert(logs.some(line => line.includes('[团队] alpha [-> lead] [领工')));
            assert(logs.some(line => line.includes('[团队] alpha [-> lead] [完工')));
            assert(logs.some(line => line.startsWith('[lead] {"transcript":') && line.includes('[-> alpha] [派工')));
            assert(logs.some(line => line.startsWith('[alpha] {"transcript":') && line.includes('[-> lead] [完工')));
            assert(!logs.some(line => line.startsWith('[lead] {"transcript":') && line.includes('[-> lead] [完工')),
                'worker reports render from the worker, preserving the original speaker');
        }
        if (cooperative) {
            for (const event of ['alpha [-> beta] [提议协作]', 'beta [-> alpha] [接受协作]', 'alpha [-> beta] [交接']) {
                assert(logs.some(line => line.includes('[团队] ' + event)), 'missing team transcript: ' + event);
            }
            assert(!logs.some(line => line.includes('{"transcript":')), 'chat_ingame=false suppresses game previews only');
        }
        const root = snapshot.runs[0];
        let saved;
        for (let attempt = 0; attempt < 50; attempt++) {
            try { saved = JSON.parse(await readFile(join(scenarioDir, 'bots', 'lead', 'builds', root.id + '.state.json'), 'utf8')); }
            catch { /* checkpoint may be in flight */ }
            if (saved?.status === 'completed') break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(saved.status, 'completed');
        // 团队工程是判断式验收：机器只提供现场证据（machine_reported），由验收者决定是否 finish。
        assert.equal(saved.result.structuralVerification, 'machine_reported');
        assert.equal(saved.result.semanticVerification, 'model_reported');
        if (scenario === 'polling') assert(saved.modelRequests < 30, 'polling coordinator must suspend and finish within budget');
        else assert(saved.events.some(event => event.name === 'wait_for_team'));
    } finally { await supervisor.stop(); supervisor.close(); worldDb.close(); }
    }
} finally { await rm(directory, { recursive: true, force: true }); }

console.log('Team runtime checks passed: cross-process claim exclusion, graph enforcement, durable delegation, dependencies, idempotency, fenced takeover, scoped construction, and real three-process building with worker-crash recovery.');
