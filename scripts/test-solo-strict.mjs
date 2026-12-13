// 单 agent 严格模式回归：没有团队时，finish 的三道硬闸（现场差异 / 部件验收 / 计划完成）
// 原样保留，提示词里也不出现任何团队规则。团队工程的判断式验收见 test-unified-mechanics。
import assert from 'node:assert/strict';
import { createBuildingLoop } from '../src/building/loop-agent.js';

const task = { request: '建造三格石头平台', origin: [0, 0, 0], dimension: 'overworld', owner: 'tester' };
const plan = (done = false) => ({ action: 'update_plan', steps: [{ id: 's1', title: '建造并验收石头平台', success: '三格石头均在指定位置',
    status: done ? 'done' : 'running', evidence: done ? '独立验收读取三个坐标均为 stone' : '' }] });
const skill = { action: 'skill', name: 'design_blueprint', args: {} };
const geometry = (min = 0, max = 2) => ({ shapes: [{ kind: 'box', min: [min, 0, 0], max: [max, 0, 0], block: 'stone' }], summary: '三格石头平台',
    coverage: [{ requirementId: 'goal', evidence: 'x=0..2 放置 stone' }] });
const placeRow = (start, end) => ({ action: 'tool', name: 'place_row', args: { start: [start, 0, 0], end: [end, 0, 0], block: 'stone' } });
const inspect = { action: 'tool', name: 'inspect_build', args: {} };
const finish = { action: 'finish', summary: '平台已完成', requirementReview: [{ requirementId: 'goal', satisfied: true, evidence: '三个坐标均为 stone' }] };

function harness(script, { blocks = new Map(), read, benchmarkFinishRequirements } = {}) {
    const reports = [], calls = [];
    const world = { snapshot: () => ({ dimension: 'overworld', position: [0, 0, 2], gameMode: 'creative' }),
        benchmarkFinishRequirements,
        read: read ?? (pos => blocks.get(pos.join(',')) ?? (pos[1] < 0 ? 'stone' : 'air')),
        async prepare() {}, async digBlock(pos) { blocks.set(pos.join(','), 'air'); return 'removed'; },
        async place(cell) { blocks.set(cell.pos.join(','), cell.block); return 'placed'; } };
    const model = { modelName: 'scripted-offline-model', async sendRequest(turns, instructions) {
        const isSkill = instructions.includes('You are the blueprint design skill');
        const item = script.shift();
        calls.push({ isSkill, instructions, context: isSkill ? null : JSON.parse(turns[0].content) });
        if (!item) return JSON.stringify({ action: 'blocked', reason: '测试脚本已结束' });
        return JSON.stringify(typeof item === 'function' ? item() : item);
    } };
    const agent = createBuildingLoop({ world, model, save: async () => {},
        report: (event, data) => reports.push({ event, data }) });
    return { agent, blocks, reports, calls, rejected: name => reports.filter(item => item.event === 'step' && item.data.kind === 'feedback' &&
        item.data.name === name).map(item => item.data.output).filter(output => output.status === 'error') };
}

// Benchmark submissions retain the model's negative review and observed differences.
{
    const partial = { ...finish, summary: '缺最后一格', requirementReview: [
        { requirementId: 'goal', satisfied: false, evidence: '缺最后一格' }
    ] };
    const h = harness([plan(), skill, geometry(), placeRow(0, 1), partial],
        { benchmarkFinishRequirements: [{ id: 'goal', text: '三格平台' }] });
    const result = await h.agent.start(task);
    assert.equal(result.status, 'completed');
    assert.equal(result.structuralVerification, 'machine_reported');
    assert.equal(result.requirementReview[0].satisfied, false);
    assert.equal(result.differences.length, 1);
}

// Ordinary Solo retains strict site verification.
{
    const h = harness([plan(), skill, geometry(), placeRow(0, 1), finish,
        { action: 'tool', name: 'place_block', args: { position: [2, 0, 0], block: 'stone' } }, inspect, plan(true), finish]);
    const result = await h.agent.start(task);
    assert.equal(result.status, 'completed');
    const [rejected] = h.rejected('finish');
    assert.equal(rejected.code, 'SITE_DIFFERENCES');
    assert.match(rejected.message, /现场验收尚未通过/);
    assert.match(rejected.message, /现场验收尚未通过.*"pos":\[2,0,0\]/s, '差异逐格告知');
    assert.equal(result.structuralVerification, 'machine_verified', '单人 finish 仍是机器核验通过才算完成');
    assert.equal(result.semanticVerification, 'model_reported');
}

// 2. 部件验收：整体验收读数与清单读数之间现场被改动（这里用读取计数模拟），
//    清单里出现未验收部件时 finish 被第二道闸拒绝；再次提交时轮到第一道闸。
{
    let reads = 0, flipAt = null;
    const blocks = new Map([['0,0,0', 'stone'], ['1,0,0', 'stone'], ['2,0,0', 'stone']]);
    const read = pos => {
        reads++;
        return flipAt != null && reads > flipAt + 3 && pos.join(',') === '2,0,0' ? 'cobblestone'
            : blocks.get(pos.join(',')) ?? (pos[1] < 0 ? 'stone' : 'air');
    };
    const h = harness([plan(true), skill, geometry(), () => { flipAt = reads; return finish; }, finish], { blocks, read });
    const result = await h.agent.start(task);
    assert.notEqual(result.status, 'completed');
    const [first, second] = h.rejected('finish');
    assert.equal(first.code, 'PARTS_UNVERIFIED', '部件验收未全部通过');
    assert.match(first.message, /部件验收尚未全部通过/);
    assert.equal(second.code, 'SITE_DIFFERENCES', '现场确有差异后由第一道闸拒绝');
}

// 3. 计划完成：现场与蓝图完全一致，但计划步骤没有收尾，finish 被第三道闸拒绝。
{
    const h = harness([plan(false), skill, geometry(), finish], { blocks: new Map([['0,0,0', 'stone'], ['1,0,0', 'stone'], ['2,0,0', 'stone']]) });
    const result = await h.agent.start(task);
    assert.notEqual(result.status, 'completed');
    const [rejected] = h.rejected('finish');
    assert.equal(rejected.code, 'PLAN_INCOMPLETE');
    assert.match(rejected.message, /整体计划仍有未完成步骤：s1/);
}

// 4. 单人重新设计必须保留已完成坐标；团队工程才按覆盖语义处理。
{
    const h = harness([plan(), skill, geometry(), placeRow(0, 1), skill, geometry(2, 2)]);
    await h.agent.start(task);
    const [rejected] = h.rejected('design_blueprint');
    assert.match(rejected.message, /新设计必须保留已完成坐标 0,0,0 的 stone/);
}

// 5. 单人蓝图不能压在已有方块上发布（SITE_CONFLICT 原样保留，不自动变成拆除）。
{
    const h = harness([plan(), skill, geometry()], { blocks: new Map([['1,0,0', 'dirt']]) });
    await h.agent.start(task);
    const [rejected] = h.rejected('design_blueprint');
    assert.equal(rejected.code, 'SITE_CONFLICT');
    assert.match(rejected.message, /1 格已有方块冲突/);
    assert.equal(h.calls.at(-1).context.blueprint, null, '蓝图没有发布');
}

// 6. 单人提示词：保留单人的完成与保留规则，不含任何团队机制。
{
    const h = harness([plan(), skill, geometry()]);
    await h.agent.start(task);
    const { instructions, context } = h.calls[0];
    assert.match(instructions, /Finish: all plan steps done, each requirement has satisfied review with evidence; fresh full world verification is mandatory\./);
    assert.match(instructions, /Keep completed coordinates; never relocate partially built work\./);
    // CORE 里本来就有 Coordinator / Team lifecycle 两句通用说明（与改动前逐字相同），
    // 这里断言的是本次新增的团队机制都没有漏进单人提示词。
    for (const teamOnly of ['TEAM MECHANICS', 'TEAM FINISH', 'Team acceptance is judged', 'finishGate', 'delegate_task', 'complete_task',
        'task holders may', 'finish votes', 'overwrites', 'superseded'])
        assert(!instructions.includes(teamOnly), '单人提示词不应出现：' + teamOnly);
    assert.equal(context.team, null);
    assert.equal(context.coordinationOnly, false);
    assert.equal(context.canFinishProject, undefined);
    assert.match(context.nextStep, /^For construction, assess available evidence and update_plan/);
    // 动作清单里没有团队动作：单人动作照旧。
    const actions = instructions.split('\n').find(line => line.startsWith('ACTIONS'));
    assert.deepEqual(Object.keys(JSON.parse(actions.slice(actions.indexOf('{')))),
        ['tool', 'batch', 'update_plan', 'blocked', 'wait_for_user', 'end_turn', 'skill', 'finish']);
}

console.log('test-solo-strict: ok');
