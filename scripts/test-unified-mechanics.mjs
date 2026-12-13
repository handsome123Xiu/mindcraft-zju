// 统一机制端到端：十种范式共用「局部蓝图 + 覆盖 + 判断式验收 + finishGate 表态」
// （验收权按角色给默认值、用户可配置：所有持有者都提交 finish 才结束）。
// 这里跑的是真实链路——SQLite 内存运行时、真实 team client（轮询收件箱）、真实建筑循环
// （update_plan / design_blueprint / inspect_part / place / dig / delegate_task / complete_task /
// finish），只把模型和 Minecraft 世界换成脚本。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTeamRuntime } from '../src/building/team-runtime.js';
import { TEAM_PRESETS, capabilities } from '../src/building/team-state.js';
import { createTeamClient } from '../src/building/team-client.js';
import { createBuildingLoop } from '../src/building/loop-agent.js';
import { compileBlueprint } from '../src/building/blueprint.js';

const row = (block, x0, x1, evidence = '按委托范围铺一段台面') => ({ summary: '一段台面',
    coverage: [{ requirementId: 'goal', evidence }],
    shapes: [{ kind: 'box', part: 'row', min: [x0, 0, 0], max: [x1, 0, 0], block }] });
const region = (x0, x1) => ({ min: [x0, 0, 0], max: [x1, 0, 0] });
const key = pos => pos.join(',');
const finished = task => ['completed', 'cancelled', 'superseded'].includes(task.status);
const review = evidence => [{ requirementId: 'goal', satisfied: true, evidence }];
const deferred = new Promise(() => {});   // 永不 resolve：让成员停在指定阶段

// 假世界：y<0 视为地面，其余为空气；记录每格的最后写入者。
function makeWorld() {
    const blocks = new Map(), authors = new Map();
    const read = pos => blocks.get(key(pos)) ?? (pos[1] < 0 ? 'stone' : 'air');
    const base = { read, snapshot: () => ({ dimension: 'overworld', position: [0, 2, 6], gameMode: 'creative' }),
        async prepare() {}, setWorksite() {} };
    const forAgent = name => ({ ...base,
        async place({ pos, block }) { blocks.set(key(pos), block); authors.set(key(pos), name); return 'placed'; },
        async digBlock(pos) { blocks.set(key(pos), 'air'); authors.set(key(pos), name); return 'removed'; } });
    return { blocks, authors, read, forAgent };
}

// 可控单调时钟：每次读取递增，蓝图发布时间与覆盖时间不会撞在同一毫秒；
// finish 超时由测试显式拨快时钟触发。租约时限设得极大，只保留验收超时这一种时间语义。
const clock = () => {
    let tick = 1000000;
    return { now: () => ++tick, advance: ms => { tick += ms; } };
};

// 全员通过真实 client + 真实建筑循环接入同一个运行时。
function harness(spec, scripts, { finishTimeoutMs = 180000, onResult = () => {} } = {}) {
    const time = clock();
    const runtime = createTeamRuntime({ spec, now: time.now, leaseMs: 1e9, taskClaimTimeoutMs: 1e9, finishTimeoutMs });
    const world = makeWorld();
    const sessions = new Map(), clients = [], loops = new Map(), errors = [], results = [], taken = {};
    const seen = Object.fromEntries(Object.keys(spec.agents).map(name => [name, []]));
    const call = (name, method, args = {}) => runtime.request(name, sessions.get(name), method, args);
    const h = { runtime, world, call, errors, results, seen, taken, loops, advance: time.advance, now: time.now };
    for (const name of Object.keys(spec.agents)) {
        sessions.set(name, runtime.connect(name));
        call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
        const channel = new EventEmitter();
        channel.connected = true;
        channel.send = (message, callback) => {
            let response;
            try {
                const result = call(name, message.method, message.args);
                if (message.method === 'take_task' && result) taken[name] = result.task;
                response = { result };
            } catch (error) { response = { error: error.message }; }
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, ...response }));
            callback?.();
        };
        const client = createTeamClient({ name, spec, channel, onError: error => errors.push(name + ': ' + error.message) });
        clients.push(client);
        const script = scripts[name];
        const model = { modelName: 'offline-unified-mechanics', async sendRequest(turns, instructions, stop, options) {
                try {
                    if (options?.purpose === 'blueprint') return JSON.stringify(script.design());
                    const context = JSON.parse(turns[0].content);
                    seen[name].push(context);
                    return JSON.stringify(await script.decide(context));
                } catch (error) { errors.push(name + ' script: ' + error.stack); return JSON.stringify({ action: 'blocked', reason: 'script failed' }); }
            } };
        const loop = createBuildingLoop({ world: world.forAgent(name), model, team: client, agentName: name, peers: client.peers,
            save: async () => {}, sendMessage: async () => ({ status: 'sent' }), maxModelRequests: 150, timeLimitMs: 60000,
            report: (event, data) => {
                if (event === 'result') { results.push({ name, ...data }); onResult({ name, ...data }, h); }
            } });
        loops.set(name, loop);
        client.attach(loop);
    }
    h.until = async (predicate, label, ms = 25000) => {
        const deadline = Date.now() + ms;
        while (!predicate()) {
            if (errors.length) throw errors[0];
            assert(Date.now() < deadline, 'timed out: ' + label + '\n' + JSON.stringify(h.status()));
            await new Promise(resolve => setTimeout(resolve, 15));
        }
    };
    h.run = () => runtime.snapshot().runs[0];
    h.tasks = () => runtime.snapshot().tasks;
    h.taskTo = name => h.tasks().find(task => task.to === name);
    h.start = (request = '铺一条台面') => h.loops.get(spec.entryAgent)
        .start({ request, origin: [0, 0, 0], dimension: 'overworld', owner: 'tester' })
        .catch(error => errors.push('entry loop: ' + error.stack));
    h.status = () => Object.fromEntries([...loops].map(([name, loop]) => [name, loop.status()]));
    h.close = () => { for (const client of clients) client.close(); runtime.close(); };
    return h;
}

// 入口脚本：建计划 → 依次登记委托 → 等待 → 取证 → 标 done → finish。
// staggered：上一批委托全部结束后才登记下一批（用于"完工汇总后再追加委托"）。
function entry(delegations, summary = '整体建筑可接受', { staggered = false } = {}) {
    return context => {
        const tasks = context.team.tasks;
        if (!context.plan.steps.length) return { action: 'update_plan', steps: [
            { id: 'dispatch', title: '按范围分工', success: '每位成员交付自己的范围' },
            { id: 'accept', title: '现场验收', success: '对照现场证据判断整体可接受' }] };
        if (tasks.length < delegations.length && !(staggered && tasks.some(task => !finished(task))))
            return { action: 'tool', name: 'delegate_task', args: delegations[tasks.length] };
        if (!tasks.every(finished)) return { action: 'wait_for_team', reason: '等待成员交付' };
        if (!context.lastInspection?.project) return { action: 'tool', name: 'inspect_build', args: {} };
        if (context.plan.steps.some(step => step.status !== 'done')) return { action: 'update_plan', patch: true, steps: [
            { id: 'dispatch', status: 'done', evidence: '全部委托已终结' },
            { id: 'accept', status: 'done', evidence: '现场证据已核对，整体可接受' }] };
        return { action: 'finish', summary, requirementReview: review('inspect_build 现场证据与覆盖留痕已核对') };
    };
}

// 持有验收权的成员被队友的 finish 通知唤醒：取证一次，再单独 finish 表态。
const acceptWhenAsked = context => {
    if (!context.team?.finishWaiting?.length) return { action: 'end_turn' };
    if (!context.lastInspection?.project) return { action: 'tool', name: 'inspect_build', args: {} };
    return { action: 'finish', summary: '整体建筑可接受', requirementReview: review('inspect_build 现场实测与覆盖留痕已核对') };
};

// 持任务成员的施工脚本：建计划 → 发布自己的局部蓝图 → 按 inspect_part 建议施工 → 交付。
// hooks.step(context, state) 在每次决策前调用，返回动作则替代默认流程；协调回合默认按 acceptWhenAsked 表态。
function builder(design, hooks = {}) {
    const state = {};
    return { design, decide: async context => {
        if (context.coordinationOnly) return acceptWhenAsked(context);
        const injected = hooks.step && await hooks.step(context, state);
        if (injected) return injected;
        if (!context.plan.steps.length) return { action: 'update_plan', steps: [
            { id: 'design', title: '发布本范围的局部蓝图', success: '局部蓝图已发布' },
            { id: 'build', title: '施工并现场核验', success: '范围内的方块全部核验通过' }] };
        if (!context.blueprint) return { action: 'skill', name: 'design_blueprint', args: {} };
        const checklist = context.constructionChecklist;
        if (checklist.remainingCells === 0) {
            if (context.plan.steps.some(step => step.status !== 'done')) return { action: 'update_plan', patch: true, steps: [
                { id: 'design', status: 'done', evidence: '局部蓝图已发布并生效' },
                { id: 'build', status: 'done', evidence: '本范围现场核验无差异' }] };
            return { action: 'complete_task', summary: '本范围施工完成并现场核验' };
        }
        if (context.nextPlacement) return { action: 'tool', name: context.nextPlacement.name, args: context.nextPlacement.arguments };
        return { action: 'tool', name: 'inspect_part', args: { partId: checklist.nextPartId } };
    } };
}
const builtUp = context => context.constructionChecklist?.remainingCells === 0;
// 交棒：只说明总目标、当前进度、下一步，并登记下一棒负责的范围。
const pass = (key, recipient, x0, x1, progress) => ({ action: 'tool', name: 'delegate_task', args: { key, recipient,
    scope: { region: region(x0, x1) },
    description: '总目标：x=0..5 铺一条台面。' + progress + '下一步：把 x=' + x0 + '..' + x1 + ' 铺完。',
    success: 'x=' + x0 + '..' + x1 + ' 全部有台面' } });
const material = (h, x) => h.world.blocks.get(key([x, 0, 0])) ?? 'air';

// P. 流水线（真实 client + 真实建筑循环）：设计者发布共享蓝图并按 partIds 派工；施工成员没有设计权限，
//    只按这份蓝图建造；末段交付后运行时创建只读验收任务，验收成员取证并 finish，独自结束工程。
//    没有验收权的设计者在 wait_for_team 中收到"工程已完成"通知后以 completed 收尾，不再请求模型。
{
    const spec = TEAM_PRESETS.pipeline(['designer', 'builder', 'acceptor']);
    assert.deepEqual(Object.keys(spec.agents).filter(name => capabilities(spec, name).finishGate), ['acceptor'], '流水线：验收权默认只在验收成员');
    const h = harness(spec, {
        designer: {
            design: () => row('stone', 0, 3, '设计者发布的共享蓝图'),
            decide: async context => {
                if (!context.plan.steps.length) return { action: 'update_plan', steps: [
                    { id: 'design', title: '发布共享蓝图', success: '共享蓝图已发布' },
                    { id: 'dispatch', title: '登记施工段', success: '施工段已登记' },
                    { id: 'wait', title: '等待验收', success: '验收成员结束工程' }] };
                // 施工成员没有设计权限：设计者是唯一的蓝图发布者，提示直接要求先发布共享蓝图。
                assert.equal(context.team.design.onlyPublisher, true, '设计者是唯一的蓝图发布者');
                if (!context.blueprint) {
                    assert.match(context.nextStep, /先用 design_blueprint 发布共享蓝图，再按 partIds 派工/);
                    return { action: 'skill', name: 'design_blueprint', args: {} };
                }
                if (!context.team.tasks.length) return { action: 'tool', name: 'delegate_task', args: { key: 'stage-1', recipient: 'builder',
                    partIds: ['part-1'], description: '按共享蓝图铺 x=0..3 台面', success: 'x=0..3 全部为石头' } };
                return { action: 'wait_for_team', reason: '等待施工段交付与验收' };
            } },
        // 施工段拿到的是共享蓝图：脚本只有在没有蓝图时才会去设计，这里让它一设计就报错。
        builder: builder(() => { throw new Error('施工成员没有设计权限，不能自己设计'); }),
        acceptor: {
            design: () => { throw new Error('验收成员不设计'); },
            decide: async context => {
                if (!context.team?.assignment) return { action: 'end_turn' };
                assert.equal(context.team.assignment.kind, 'acceptance', '验收成员领取的是覆盖全场的只读验收任务');
                if (!context.plan.steps.length) return { action: 'update_plan', steps: [
                    { id: 'accept', title: '全场验收', success: '现场证据已核对，整体可接受' }] };
                if (!context.lastInspection?.project) return { action: 'tool', name: 'inspect_build', args: {} };
                if (context.plan.steps.some(step => step.status !== 'done')) return { action: 'update_plan', patch: true, steps: [
                    { id: 'accept', status: 'done', evidence: 'inspect_build 现场证据已核对' }] };
                return { action: 'finish', summary: '全场核验通过', requirementReview: review('inspect_build 现场证据已核对') };
            } }
    });
    try {
        h.start('x=0..3 铺一条石头台面');
        await h.until(() => h.run().status === 'completed', '验收成员取证并 finish，独自结束工程');
        await h.until(() => h.status().designer === 'completed', '等待中的设计者按工程完成收尾');
        // 设计者每次 wait_for_team 都会留下一份 waiting_team 结果，这里取最后一份。
        const designer = h.results.findLast(result => result.name === 'designer');
        assert.equal(designer.status, 'completed', '没有验收权的设计者以完成收尾，而不是停在 waiting_team 或报"工程已结束"');
        assert.match(designer.reason, /工程已由验收成员结束：全场核验通过/);
        assert.equal(designer.requirementReview, undefined, '设计者没有提交 finish');
        assert.deepEqual(Object.keys(h.run().finishVotes), ['acceptor'], '只有验收成员提交了 finish');
        assert.deepEqual([0, 1, 2, 3].map(x => material(h, x)), ['stone', 'stone', 'stone', 'stone'], '施工段按设计者发布的蓝图建造');
        assert.deepEqual([...new Set([0, 1, 2, 3].map(x => h.world.authors.get(key([x, 0, 0]))))], ['builder']);
        const acceptance = h.tasks().find(task => task.kind === 'acceptance');
        assert.deepEqual([acceptance.from, acceptance.status], ['builder', 'completed'], '末段交付后创建只读验收任务，finish 即结算');
        assert.deepEqual([h.status().builder, h.status().acceptor], ['completed', 'completed']);
        // 只读的工程最终状态：成员据此决定按完成还是取消收尾。
        assert.deepEqual(h.call('designer', 'run_status', { runId: h.run().id }), { status: 'completed', reason: '全场核验通过' });
        assert.deepEqual(h.errors, []);
    } finally { h.close(); }
}

// R. 覆盖留痕与被覆盖格（运行时直连，精确到每一条记录）：后写者胜出；
//    "先 dig 再 place"记为一次覆盖且以最终材料为准；被覆盖方拿到 superseded 列表，
//    写回被 CELL_SUPERSEDED 拒绝；全部完工后汇总出参考蓝图（冲突格取后发布者）。
{
    const spec = TEAM_PRESETS.centralized();
    const time = clock();
    const runtime = createTeamRuntime({ spec, now: time.now, leaseMs: 1e9, taskClaimTimeoutMs: 1e9 });
    const sessions = {}, call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    try {
        for (const name of Object.keys(spec.agents)) { sessions[name] = runtime.connect(name); call(name, 'heartbeat', { status: 'idle', canAcceptTask: true }); }
        call('lead', 'open_run', { id: 'run', request: '铺一段台面', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
        assert.throws(() => call('lead', 'delegate', { runId: 'run', key: 'no-region', recipient: 'builder_1', description: '西侧', success: '有台面' }),
            /scope\.region/, '没有共享蓝图时必须按范围委托');
        call('lead', 'delegate', { runId: 'run', key: 'west', recipient: 'builder_1', description: '西侧', success: 'x=0..2 石头', scope: { region: region(0, 2) } });
        call('lead', 'delegate', { runId: 'run', key: 'east', recipient: 'builder_2', description: '东侧', success: 'x=2..4 橡木木板', scope: { region: region(2, 4) } });
        const west = call('builder_1', 'take_task').task, east = call('builder_2', 'take_task').task;
        assert(west.localBlueprint && west.blueprintVersion === 0 && !west.partIds.length, '按范围委托的任务不带蓝图，由执行者自己设计');
        // 写入授权带蓝图版本：发布后用任务当前的版本（1）。
        const scopeOf = (task, name) => ({ runId: 'run', taskId: task.id, token: task.token,
            ...(name ? { blueprintVersion: runtime.snapshot().tasks.find(item => item.id === task.id).blueprintVersion } : {}) });
        const design = (block, x0, x1) => ({ assignment: { version: 1, dimension: 'overworld',
            blueprint: compileBlueprint({ shapes: [{ kind: 'box', part: 'row', min: [x0, 0, 0], max: [x1, 0, 0], block }] }, [0, 0, 0]) },
            design: { summary: '台面', coverage: [], shapes: [], origin: [0, 0, 0] } });
        assert.equal(call('builder_1', 'publish', { ...scopeOf(west), previousVersion: 0, ...design('stone', 0, 2) }).assignmentVersion, 1);
        assert.throws(() => call('builder_2', 'publish', { ...scopeOf(east), previousVersion: 0, ...design('oak_planks', 1, 4) }), /被委托的范围内/,
            '局部蓝图不能越出自己被委托的范围');
        call('builder_2', 'publish', { ...scopeOf(east), previousVersion: 0, ...design('oak_planks', 2, 4) });
        const cells = (x0, x1) => Array.from({ length: x1 - x0 + 1 }, (_, i) => [x0 + i, 0, 0]);
        const write = (name, task, positions, block) => {
            assert.equal(call(name, 'assert_write', { ...scopeOf(task, name), partId: 'part-1', positions }).status, 'allowed');
            call(name, 'note_write', { ...scopeOf(task), writes: positions.map(pos => ({ pos, block })) });
        };
        write('builder_1', west, cells(0, 2), 'stone');
        assert.deepEqual(call('builder_2', 'superseded', scopeOf(east)).cells, [], '队友先写的格子不算"自己被覆盖"');
        // 东侧先拆掉西侧的石头，再放上橡木木板：一次覆盖，材料以最终结果为准。
        write('builder_2', east, cells(2, 2), 'air');
        assert.equal(call('lead', 'overwrites', { runId: 'run' }).events.length, 1);
        write('builder_2', east, cells(2, 4), 'oak_planks');
        const [event] = call('lead', 'overwrites', { runId: 'run' }).events;
        assert.deepEqual([event.pos, event.by, event.previousBy, event.before, event.after], [[2, 0, 0], 'builder_2', 'builder_1', 'stone', 'oak_planks'],
            '先 dig 再 place 只留一条覆盖记录，after 是最终材料');
        const superseded = call('builder_1', 'superseded', scopeOf(west)).cells;
        assert.deepEqual(superseded.map(cell => [cell.pos, cell.by, cell.block]), [[[2, 0, 0], 'builder_2', 'oak_planks']]);
        assert.throws(() => call('builder_1', 'assert_write', { ...scopeOf(west, 'builder_1'), partId: 'part-1', positions: [[2, 0, 0]] }),
            error => error.code === 'CELL_SUPERSEDED' && /不要拆回/.test(error.message), '被队友覆盖的格子不能再写回');
        assert.equal(call('builder_1', 'assert_write', { ...scopeOf(west, 'builder_1'), partId: 'part-1', positions: [[1, 0, 0]] }).status, 'allowed', '其余格子照常施工');
        const done = (name, task, supersededCount = 0) => call(name, 'task_result', { ...scopeOf(task, name), status: 'completed', summary: '现场核验通过',
            evidence: [{ partId: 'part-1', total: 3 - supersededCount, remaining: 0, ...(supersededCount ? { superseded: supersededCount } : {}) }] });
        done('builder_1', west, 1);
        assert.equal(runtime.snapshot().runs[0].blueprintVersion, 0, '还有施工任务在途时不汇总');
        done('builder_2', east);
        const context = call('lead', 'context', { runId: 'run' });
        assert.deepEqual(context.sharedAssignment.blueprint.blocks.map(cell => cell.block), ['stone', 'stone', 'oak_planks', 'oak_planks', 'oak_planks'],
            '汇总参考蓝图的冲突格取后发布者');
        // 汇总只是参考：之后仍可按范围追加委托（成员自己设计），也仍可按参考蓝图的部件派返修。
        call('lead', 'delegate', { runId: 'run', key: 'north', recipient: 'builder_1', description: '追加一格', success: 'x=9 有台面', scope: { region: region(9, 9) } });
        const extra = runtime.snapshot().tasks.find(task => task.key === 'north');
        assert(extra.localBlueprint && extra.blueprintVersion === 0 && extra.partIds.length === 0, '完工汇总后仍可按范围追加委托');
        const rework = call('lead', 'delegate', { runId: 'run', key: 'rework', recipient: 'builder_2', description: '返修东侧', success: '与参考蓝图一致',
            partIds: ['part-2'], blueprintVersion: runtime.snapshot().runs[0].blueprintVersion });
        assert.deepEqual(rework.partIds, ['part-2'], '参考蓝图的部件仍可按 partIds 派返修');
        assert.deepEqual(call('lead', 'overwrites', { runId: 'run' }).events.map(event => [event.before, event.after]), [['stone', 'oak_planks']],
            '交付与汇总都没有新增覆盖记录');
        assert.equal(call('lead', 'finish_run', { runId: 'run', summary: '可接受' }).status, 'completed');
        assert.deepEqual(runtime.snapshot().tasks.filter(task => ['north', 'rework'].includes(task.key)).map(task => task.status), ['cancelled', 'cancelled'],
            '工程结束时未开始的委托被取消');
    } finally { runtime.close(); }
}

// R2. 真正发布过的共享蓝图仍按 partIds 派单：漏填 partIds 会报错，
//     不会被悄悄当成"接收者自己设计局部蓝图"。
{
    const spec = TEAM_PRESETS.pipeline(['designer', 'builder', 'acceptor']);
    const runtime = createTeamRuntime({ spec });
    const sessions = {}, call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    try {
        for (const name of Object.keys(spec.agents)) { sessions[name] = runtime.connect(name); call(name, 'heartbeat', { status: 'idle', canAcceptTask: true }); }
        call('designer', 'open_run', { id: 'run', request: '铺一段台面', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld' });
        call('designer', 'publish', { runId: 'run', previousVersion: 0, assignment: { version: 1, dimension: 'overworld',
            blueprint: compileBlueprint({ shapes: [{ kind: 'box', part: 'row', min: [0, 0, 0], max: [3, 0, 0], block: 'stone' }] }, [0, 0, 0]) },
            design: { summary: '台面', coverage: [], shapes: [], origin: [0, 0, 0] } });
        assert.throws(() => call('designer', 'delegate', { runId: 'run', key: 'typo', recipient: 'builder', description: '铺台面', success: '四格石头',
            scope: { region: region(0, 3) }, blueprintVersion: 1 }), /委托包含未知部件/, '共享蓝图已发布时必须带 partIds');
        const task = call('designer', 'delegate', { runId: 'run', key: 'row', recipient: 'builder', description: '铺台面', success: '四格石头',
            partIds: ['part-1'], blueprintVersion: 1 });
        assert.deepEqual(task.partIds, ['part-1']);
        assert.equal(runtime.snapshot().tasks[0].localBlueprint, undefined, '按共享蓝图派单的任务不是局部蓝图任务');
    } finally { runtime.close(); }
}

// A. 集中式范式、没有共享蓝图：入口按 region 委托两块重叠范围，执行者各自发布局部蓝图；
//    后写者覆盖先写者的重叠格（留痕记录最终材料），被覆盖方不返修也不能拆回；
//    完工后现场仍有差异，入口对照证据做判断式 finish。
{
    const spec = TEAM_PRESETS.centralized();
    assert(capabilities(spec, 'lead').finishGate && !capabilities(spec, 'builder_1').finishGate && !capabilities(spec, 'builder_2').finishGate,
        '集中式：验收权只在入口');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = harness(spec, {
        lead: { design: () => { throw new Error('入口不设计'); }, decide: entry([
            { key: 'west', recipient: 'builder_1', description: '铺西侧台面', success: 'x=0..5 全部为石头', scope: { region: region(0, 5) } },
            { key: 'east', recipient: 'builder_2', description: '铺东侧台面', success: 'x=3..8 全部为橡木木板', scope: { region: region(3, 8) } }
        ], '两段台面都可接受；东侧覆盖西侧属于让路，东侧末端缺的一格不影响使用') },
        builder_1: builder(() => row('stone', 0, 5), { step: async (context, state) => {
            if (!builtUp(context)) return null;
            // 西侧先建完但迟迟不交付（人还在现场），东侧此时开工并覆盖重叠格。
            if (!state.held) { state.held = true; await gate; }
            // 恢复后想把自己的石头拆回来：被"后写者胜出"的守卫拒绝。
            if (!state.digBack) { state.digBack = true; return { action: 'tool', name: 'dig_block',
                args: { position: [3, 0, 0], expectedBlock: 'oak_planks', partId: 'part-1', assignmentVersion: 1 } }; }
            return null;
        } }),
        builder_2: builder(() => row('oak_planks', 3, 8))
    }, { onResult: (result, h) => {
        // builder_1 交付后现场被外力改动一格（东侧末端被拆）：差异只是证据，不再阻断入口 finish。
        if (result.name === 'builder_1' && result.status === 'completed') h.world.blocks.delete('8,0,0');
    } });
    try {
        h.start('x=0..8 铺一条台面');
        await h.until(() => h.taskTo('builder_1')?.status === 'running', 'builder_1 领取西侧任务');
        assert.equal(h.run().blueprintVersion, 0, '没有共享蓝图也能开工');
        await h.until(() => h.taskTo('builder_2')?.status === 'completed', 'builder_2 覆盖重叠格并交付');
        const [westTask, eastTask] = [h.taskTo('builder_1'), h.taskTo('builder_2')];
        assert.equal(eastTask.blueprintVersion, 1, '东侧自己发布了局部蓝图');
        assert.equal(westTask.status, 'running', '西侧仍未交付');
        assert.deepEqual(callEvents(h), [[3, 'builder_1', 'builder_2', 'stone', 'oak_planks'], [4, 'builder_1', 'builder_2', 'stone', 'oak_planks'],
            [5, 'builder_1', 'builder_2', 'stone', 'oak_planks']], '覆盖留痕：坐标 / 原写入者 / 新写入者 / 原材料 / 最终材料');
        assert.deepEqual(h.call('builder_1', 'superseded', { runId: h.run().id, taskId: h.taken.builder_1.id, token: h.taken.builder_1.token }).cells
            .map(cell => cell.pos[0]).sort(), [3, 4, 5], '西侧的三格被覆盖');
        release();
        await h.until(() => h.run().status === 'completed', '入口对照证据做判断式 finish');
        // 运行时错误经 IPC 只带消息文本，模型看到的是这条说明。
        const digBack = h.seen.builder_1.flatMap(context => context.recentEvents ?? []).find(event => event.name === 'dig_block');
        assert(digBack?.output.status === 'error' && /已被队友覆盖.*不要拆回/.test(digBack.output.message), '被覆盖方拆回被拒，并被告知不要拆回');
        assert.equal(h.world.authors.get('3,0,0'), 'builder_2', '拆回没有生效');
        const west = h.results.find(result => result.name === 'builder_1');
        assert.deepEqual(west.teamEvidence, [{ partId: 'part-1', total: 3, remaining: 0, superseded: 3 }], '被覆盖的格子不计入西侧交付');
        assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(x => material(h, x)),
            ['stone', 'stone', 'stone', 'oak_planks', 'oak_planks', 'oak_planks', 'oak_planks', 'oak_planks', 'air']);
        const evidence = h.seen.lead.find(context => context.lastInspection?.project);
        assert.equal(evidence.lastInspection.blueprint.differenceCount, 1, '入口看到了现场差异');
        assert.equal(evidence.team.overwrites.length, 3, '入口看到了覆盖留痕');
        assert.match(evidence.nextStep, /finish/);
        const finish = h.results.find(result => result.name === 'lead' && result.status === 'completed');
        assert.equal(finish.structuralVerification, 'machine_reported', '机器差异只是报告');
        assert.equal(finish.semanticVerification, 'model_reported');
        assert.equal(finish.requirementReview.length, 1);
        assert.deepEqual(finish.blueprint.sampleDifferences.map(cell => cell.pos), [[8, 0, 0]]);
        assert.equal(h.run().reason, '两段台面都可接受；东侧覆盖西侧属于让路，东侧末端缺的一格不影响使用');
        assert.deepEqual(h.errors, []);
    } finally { release(); h.close(); }
}
function callEvents(h) {
    return h.call('lead', 'overwrites', { runId: h.run().id }).events.map(event => [event.pos[0], event.previousBy, event.by, event.before, event.after]);
}

// B. 接力：三段分别设计各自高度，后续范围可以超出前一棒，但须在整场边界内。
{
    const spec = TEAM_PRESETS.handoff();
    const floor = y => ({ min: [-1, y, 0], max: [1, y, 0] });
    const opening = { key: 'leg-1', recipient: 'relay_1', description: '建底层', success: '底层 y=0 通过验收',
        scope: { region: { min: floor(-1).min, max: floor(0).max } },
        handoffPlan: { projectRegion: { min: floor(-1).min, max: floor(2).max }, stages: ['底层', '中层', '顶层'] } };
    const next = (key, recipient, height, evidence) => ({
        action: 'tool', name: 'delegate_task', args: { key, recipient, scope: { region: floor(height) },
            description: '总目标：建三层台面。已验收：' + evidence + '。下一步建 y=' + height, success: '该层通过验收' }
    });
    let release;
    const waitForDelivery = new Promise(resolve => { release = resolve; });
    const h = harness(spec, {
        entry: { decide: entry([opening], '三层台面现场核验通过') },
        relay_1: builder(() => row('stone', -1, 1), { step: async (context, state) => {
            if (!builtUp(context)) return null;
            if (!state.passed) {
                state.passed = true;
                const planned = next('leg-2', 'relay_2', 1, '底层世界 y=0 已铺石头');
                planned.args.scope = { region: floor(0) }; // Reproduce a formal scope copied from the prior layer.
                return planned;
            }
            await waitForDelivery;
            return null;
        } }),
        relay_2: builder(() => row('oak_planks', -1, 1), { step: (context, state) => {
            if (!builtUp(context) || state.passed) return null;
            state.passed = true;
            return next('leg-3', 'relay_3', 2, '中层世界 y=1 已铺木板');
        } }),
        relay_3: builder(() => row('stone_bricks', -1, 1))
    });
    try {
        h.start('建三层台面');
        await h.until(() => h.taskTo('relay_2')?.status === 'queued', '第二棒已登记，第一棒仍在现场');
        const runId = h.run().id;
        assert.equal(h.taskTo('relay_1').status, 'running');
        assert.deepEqual(h.taskTo('relay_1').scope.bounds, floor(0), '施工范围自动排除地表');
        assert.deepEqual(h.seen.relay_1[0].origin, [0, 0, 0], '局部 y=0 使用地表上方的首个可施工高度');
        const task1 = h.taken.relay_1;
        const version = h.taskTo('relay_1').blueprintVersion;
        const active = { runId, taskId: task1.id, token: task1.token, blueprintVersion: version };
        assert.throws(() => h.call('relay_1', 'assert_write', { ...active, partId: 'part-1', positions: [[0, -1, 0]] }), /地表受保护/);
        assert.throws(() => h.call('relay_1', 'publish', { ...active, previousVersion: version, design: { origin: [0, 0, 0] },
            assignment: { version: 1, dimension: 'overworld', blueprint: compileBlueprint(row('oak_planks', -1, 1), [0, -1, 0]) } }),
        /不得占用现有地表/, '拒绝覆盖现有地表的蓝图');
        assert.equal(h.call('relay_2', 'take_task'), null, '只能在第一棒交付后领取');
        assert.throws(() => h.call('entry', 'finish_run', { runId }), /工序尚未全部完成/);
        assert.throws(() => h.call('entry', 'reassign', { runId, taskId: h.taskTo('relay_2').id,
            recipient: 'relay_2', scope: { region: floor(3) } }), /超出整场工程边界/);
        const corrected = h.call('entry', 'reassign', { runId, taskId: h.taskTo('relay_2').id,
            recipient: 'relay_2', scope: { region: floor(1) } });
        assert.deepEqual(corrected.scope.bounds, floor(1));
        assert.equal(h.call('relay_2', 'take_task'), null, '修正范围仍保留第一棒的交付依赖');
        release();
        await h.until(() => h.run().status === 'completed', '三棒交付后由入口验收');
        const [leg1, leg2, leg3] = [h.taskTo('relay_1'), h.taskTo('relay_2'), h.taskTo('relay_3')];
        assert.equal(leg2.parentId, leg1.id);
        assert.equal(leg3.parentId, leg2.id);
        assert.deepEqual(leg2.dependsOn, [leg1.id]);
        assert.deepEqual(leg3.dependsOn, [leg2.id]);
        assert.deepEqual(leg1.workScope, leg1.scope, '交棒不改变本棒施工范围');
        assert.deepEqual(leg3.scope.bounds, floor(2), '最高层落在自己的施工高度');
        const first = h.seen.relay_2[0];
        assert.match(first.ORIGINAL_GOAL, /总目标.*底层世界 y=0.*下一步/s);
        assert.equal(first.blueprint, null, '没有蓝图被交到下一棒手上');
        assert.equal(first.teamBlueprint, undefined, '此时也没有团队共享蓝图可参照');
        assert.deepEqual(first.origin, [0, 1, 0]);
        assert.deepEqual(h.seen.relay_3[0].origin, [0, 2, 0]);
        assert.deepEqual([0, 1, 2].map(y => h.world.read([0, y, 0])), ['stone', 'oak_planks', 'stone_bricks']);
        assert.deepEqual(Object.keys(h.run().finishVotes), ['entry']);
        assert.equal(h.run().blueprintVersion, 1, '全部完工后汇总出参考蓝图');
        assert.equal(h.seen.entry.find(context => context.lastInspection?.project).lastInspection.blueprint.total, 9);
        assert.deepEqual(h.results.find(result => result.name === 'entry' && result.status === 'completed').site.solidLayers,
            [-1, 0, 1, 2].map(y => ({ y, blocks: 3 })), '验收包含了保持完整的原地表和三层建筑');
        assert([-1, 0, 1].every(x => h.world.read([x, -1, 0]) === 'stone' && !h.world.authors.has(key([x, -1, 0]))));
        assert.deepEqual(h.errors, []);
    } finally { release(); h.close(); }
}

// Legacy shared acceptance is still available to custom multi-finisher teams.
function multiFinisherTeam() {
    const spec = TEAM_PRESETS.handoff(['entry', 'relay_1', 'relay_2']);
    spec.agents.entry.role = 'custom';
    for (const agent of Object.values(spec.agents)) agent.permissions = { allow: ['*'], deny: [], finishGate: true };
    return spec;
}

// D. 末棒直接 finish，且此时还有成员没交付：finish 自动结算末棒自己的任务并先投一票；
//    之后才交付的成员不必等新的通知，交付当场转入验收表态，入口最后收票。
{
    const spec = multiFinisherTeam();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = harness(spec, {
        entry: { design: () => { throw new Error('入口不设计'); }, decide: entry([
            { key: 'leg-1', recipient: 'relay_1', description: '总目标：x=0..3 铺一条台面。', success: 'x=0..3 全部有台面', scope: { region: region(0, 3) } }
        ]) },
        relay_1: builder(() => row('stone', 0, 1), { step: async (context, state) => {
            if (!builtUp(context)) return null;
            if (!state.passed) { state.passed = true; return pass('leg-2', 'relay_2', 2, 3, '我已把 x=0..1 铺成石头。'); }
            // 交棒后自己迟迟没有交付（还在现场整理），下一棒此时已经完工。
            if (!state.held) { state.held = true; await gate; }
            return null;
        } }),
        relay_2: builder(() => row('oak_planks', 2, 3), { step: async context => {
            if (!builtUp(context)) return null;
            if (!context.lastInspection?.project) return { action: 'tool', name: 'inspect_build', args: {} };
            return { action: 'finish', summary: '末棒验收：台面已铺完', requirementReview: review('现场实测 x=0..3 均有台面') };
        } })
    });
    try {
        h.start();
        await h.until(() => h.run().finishVotes?.relay_2, '末棒直接 finish 投出第一票');
        assert.equal(h.taskTo('relay_2').status, 'completed', 'finish 自动结算了末棒自己的任务');
        assert.equal(h.taskTo('relay_1').status, 'running', '第一棒还没交付');
        assert.equal(h.run().status, 'active', '全员 finish 之前工程不结束');
        release();
        await h.until(() => h.run().status === 'completed', '第一棒交付后当场表态，入口收票');
        assert.deepEqual(h.results.filter(result => result.name === 'relay_1').map(result => result.teamFinish?.waiting), [['entry']],
            '第一棒交付后直接转入验收，不需要新的唤醒');
        const turn = h.seen.relay_1.at(-1);
        assert.equal(turn.coordinationOnly, true);
        assert.equal(turn.team.finishWaiting.includes('relay_1'), true);
        assert.deepEqual(Object.keys(h.run().finishVotes).sort(), ['entry', 'relay_1', 'relay_2']);
        assert.equal(h.run().reason, '整体建筑可接受', '最后一票的验收结论成为工程结论');
        assert.deepEqual(h.seen.entry.find(context => context.lastInspection?.project).team.finishWaiting, ['entry']);
        assert.deepEqual(h.errors, []);
    } finally { release(); h.close(); }
}

// E. 第一波全部完工、参考蓝图已汇总之后，入口仍可按范围追加委托：
//    新成员拿到的是不带蓝图的范围任务（不会把汇总蓝图当成自己的施工目标），自己设计并施工，
//    完工后参考蓝图重新汇总，入口再对照证据 finish。
{
    const spec = TEAM_PRESETS.centralized();
    let settledVersion = null;
    const h = harness(spec, {
        lead: { design: () => { throw new Error('入口不设计'); }, decide: entry([
            { key: 'west', recipient: 'builder_1', description: '铺西侧', success: 'x=0..1 石头', scope: { region: region(0, 1) } },
            { key: 'east', recipient: 'builder_2', description: '再铺东侧', success: 'x=2..3 橡木木板', scope: { region: region(2, 3) } }
        ], '整体建筑可接受', { staggered: true }) },
        builder_1: builder(() => row('stone', 0, 1)),
        builder_2: builder(() => row('oak_planks', 2, 3))
    }, { onResult: (result, h) => {
        if (result.name === 'builder_1' && result.status === 'completed') settledVersion = h.run().blueprintVersion;
    } });
    try {
        h.start('x=0..3 铺一条台面');
        await h.until(() => h.run().status === 'completed', '第二波按范围追加并验收');
        assert.equal(settledVersion, 1, '第一波完工时参考蓝图已经汇总');
        assert.equal(h.taken.builder_2.blueprintVersion, 0, '追加的委托不带蓝图，新任务从版本 0 开始');
        assert.equal(h.taken.builder_2.localBlueprint, true);
        assert.equal(h.seen.builder_2[0].blueprint, null, '汇总蓝图没有被当成 builder_2 的施工目标');
        assert.match(h.seen.lead.find(context => context.blueprint && context.team.tasks.length === 1).nextStep, /finish|inspect_build|update_plan/,
            '第一波完工后入口已被引导去验收，但选择继续登记委托也照常生效');
        assert.deepEqual([0, 1, 2, 3].map(x => material(h, x)), ['stone', 'stone', 'oak_planks', 'oak_planks']);
        assert.equal(h.run().blueprintVersion, 2, '第二波完工后参考蓝图重新汇总');
        const evidence = h.seen.lead.find(context => context.lastInspection?.project && context.team.tasks.length === 2);
        assert.equal(evidence.lastInspection.blueprint.differenceCount, 0);
        assert.equal(evidence.lastInspection.blueprint.total, 4, '验收对照的是两段合并后的参考蓝图');
        assert.equal(h.results.find(result => result.name === 'lead' && result.status === 'completed').structuralVerification, 'machine_reported');
        assert.deepEqual(h.errors, []);
    } finally { h.close(); }
}

{
    const spec = TEAM_PRESETS.router();
    spec.benchmarkSites = [{ origin: [0, 0, 0], region: { min: [0, 0, 0], max: [50, 5, 2] } }];
    const gate = { key: 'gate', recipient: 'builder_1', description: '只建石砖门楼', success: '检查石砖门楼',
        scope: { region: { min: [0, 0, 0], max: [2, 3, 0] } } };
    const path = { key: 'path', recipient: 'builder_2', description: '只铺东侧步道', success: '检查步道路面',
        scope: { region: region(40, 42) } };
    const overall = '建造包含门楼和东侧步道的庭院';
    let designCalls = 0;
    const h = harness(spec, {
        router: { decide: entry([gate, path], '庭院验收通过', { staggered: true }) },
        builder_1: builder(() => ++designCalls === 1 ? {
            ...row('stone_bricks', -1, 1),
            shapes: [{ kind: 'point', part: 'unsupported', at: [0, 2, 0], block: 'stone_bricks' }]
        } : designCalls === 2 ? row('stone', -1, 1) : designCalls === 3 ? row('stone_bricks', -1, 1) : {
            ...row('stone_bricks', 0, 1),
            shapes: [
                { kind: 'point', part: 'base', at: [-1, 0, 0], block: 'stone' },
                ...row('stone_bricks', 0, 1).shapes
            ]
        }, {
            step(context, state) {
                if (!context.blueprint) return;
                state.revisionStep = (state.revisionStep ?? 0) + 1;
                if (state.revisionStep === 1) return { action: 'skill', name: 'design_blueprint',
                    args: { brief: '主动修改悬空草稿' } };
                if (state.revisionStep === 2) return { action: 'tool', name: 'place_block',
                    args: { position: [0, 0, 0], block: 'stone', partId: 'part-1', assignmentVersion: 2 } };
                if (state.revisionStep <= 4) return { action: 'skill', name: 'design_blueprint',
                    args: { brief: '修订门楼，保留已建方块和工位范围' } };
            }
        }),
        builder_2: builder(() => row('oak_planks', -1, 1)),
        builder_3: builder(() => { throw new Error('unused Builder must not design'); }),
        builder_4: builder(() => { throw new Error('unused Builder must not design'); })
    }, { onResult: (result, h) => {
        if (result.name === 'builder_1' && result.status === 'completed') {
            assert.equal(h.tasks().length, 1, 'first Builder completes before the second task is registered');
            const at = [43, 0, 0];
            const outside = { ...path, key: 'outside', runId: h.run().id, scope: { region: { min: at, max: [51, 0, 0] } } };
            assert.throws(() => h.call('router', 'delegate', outside), /园内工位/);
            const overlap = { ...path, key: 'overlap', runId: h.run().id, scope: gate.scope };
            assert.throws(() => h.call('router', 'delegate', overlap), /施工段重叠/);
        }
    } });
    try {
        h.start(overall);
        await h.until(() => h.run()?.status === 'completed', 'Router serial dispatch and project acceptance');
        assert.equal(designCalls, 4, 'repair the floating draft, reject changing a built block, then publish the valid revision');
        assert.equal(h.taskTo('builder_1').blueprintVersion, 3, 'floating draft published before agent revision');
        assert.equal(h.world.read([1, 2, 0]), 'air');
        assert(h.seen.builder_1.every(context => context.ORIGINAL_GOAL === gate.description && context.TEAM_GOAL === overall));
        assert(h.seen.builder_2.every(context => context.ORIGINAL_GOAL === path.description && context.TEAM_GOAL === overall));
        assert.deepEqual(h.seen.builder_2[0].origin, [41, 0, 0], 'remote segments start at their own local origin');
        assert.deepEqual(h.tasks().map(task => task.status), ['completed', 'completed']);
        assert.deepEqual([0, 1, 2].map(x => material(h, x)), ['stone', 'stone_bricks', 'stone_bricks']);
        assert.deepEqual([40, 41, 42].map(x => material(h, x)), Array(3).fill('oak_planks'));
        assert.equal(h.run().blueprintVersion, 2, 'both components are available for project acceptance');
        assert.deepEqual(h.errors, []);
    } finally { h.close(); }
}

// C. 超时兜底：有人被通知后不表态。其余 finishGate 成员都提交后工程仍在等待，
//    超过期限后未表态者视为弃权，工程以兜底结论结束。
{
    const spec = multiFinisherTeam();
    const h = harness(spec, {
        entry: { design: () => { throw new Error('入口不设计'); }, decide: entry([
            { key: 'solo', recipient: 'relay_1', description: '铺 x=0..3', success: 'x=0..3 全部为石头', scope: { region: region(0, 3) } }
        ]) },
        relay_1: builder(() => row('stone', 0, 3)),
        relay_2: { design: () => { throw new Error('没有任务的成员不应设计'); }, decide: () => ({ action: 'end_turn' }) }
    }, { finishTimeoutMs: 60000 });
    try {
        h.start();
        await h.until(() => Object.keys(h.run().finishVotes ?? {}).length === 2 && h.seen.relay_2.some(context => context.coordinationOnly), '入口与 relay_1 已表态，relay_2 被通知后不表态');
        assert.equal(h.run().status, 'active', '全员表态之前工程不结束');
        // 期限以第一票的时刻起算。兜底检查随写请求触发（成员的定时心跳就是写请求）；
        // 拨到期限之前，工程仍在等待。
        const beat = () => h.call('relay_2', 'heartbeat', { status: 'completed', canAcceptTask: true });
        h.advance(h.run().finishDeadline - h.now() - 1000);
        beat();
        assert.equal(h.run().status, 'active', '未到期限仍在等待');
        h.advance(1001);
        beat();
        assert.equal(h.run().status, 'completed');
        assert.match(h.run().reason, /验收超时兜底：relay_2 未在期限内表态，视为弃权/);
        assert.deepEqual(Object.keys(h.run().finishVotes).sort(), ['entry', 'relay_1']);
        assert.deepEqual(h.errors, []);
    } finally { h.close(); }
}

console.log('test-unified-mechanics: ok');
