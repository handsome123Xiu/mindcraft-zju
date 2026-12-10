// 平等协商（2026-12-10 run 9aafab0d）暴露的四类问题，及各自的回归：
//   1. 提案没有发给全组：send_message 不带 recipient 默认发给玩家，第三名成员从未收到提案。
//   2. 协议错误多花请求：update_plan 的进度更新没写 patch:true；design_blueprint 被写成 tool
//      或被塞进 batch，都被整条拒绝。
//   3. 未协商就派工：只收到一位成员的同意，入口就给两位成员派了工。
//   4. 成员把自己范围的角点当设计原点传入，被"用户指定的施工原点不能移动"拒绝。
// 样本原文逐字节取自 bots/*/builds/*.response-NNNN.json（见 fixtures/peers-consensus.json）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAction } from '../src/building/action-protocol.js';
import { TEAM_PRESETS, requiresUnanimousConsensus, consentOf, consentProgress, UNANIMOUS_CONSENSUS, validateTeamSpec } from '../src/building/team-state.js';
import { createTeamRuntime } from '../src/building/team-runtime.js';
import { createBuildingLoop } from '../src/building/loop-agent.js';
import { createBuildingTools } from '../src/building/tools.js';
import { compileBlueprint } from '../src/building/blueprint.js';

const here = dirname(fileURLToPath(import.meta.url));
const samples = JSON.parse(readFileSync(join(here, 'fixtures', 'peers-consensus.json'), 'utf8'));
const sample = source => samples.find(item => item.source === source)?.text;
const parse = text => { const notes = {}; return { action: parseAction(text, notes), notes }; };

// ---------- 1. 平等协商预设带标记；提案发给全组 ----------

{
    const spec = TEAM_PRESETS.peers();
    assert.equal(spec.consensus, UNANIMOUS_CONSENSUS, '平等协商预设在 spec 里带全员同意标记');
    assert.equal(requiresUnanimousConsensus(spec), true);
    assert.deepEqual(validateTeamSpec(spec).errors, [], '带标记的预设仍通过校验');
    // 其他范式没有标记：它们由入口直接派工，不受协商闸门影响。
    for (const key of ['centralized', 'router', 'competitive', 'parallel', 'voting', 'handoff', 'pipeline']) {
        const other = TEAM_PRESETS[key]();
        assert.equal(requiresUnanimousConsensus(other), false, key + ' 不带全员同意标记');
        assert.equal(other.consensus, undefined, key + ' 的 spec 不含 consensus 字段');
    }
    assert.match(spec.agents.arch_1.instructions, /不带 recipient 的 send_message 发给全组.*回复【同意】后再 delegate_task/,
        '入口文案写明提案发全组、全员同意后才派工');
    assert.doesNotMatch(spec.agents.arch_1.instructions, /每次发言不必等待所有人再确认/, '与全员同意矛盾的旧句子已移除');
    assert.match(spec.agents.arch_2.instructions, /text 以【同意】开头.*以【反对】开头/, '成员文案写明表态格式');
    assert.match(spec.agents.arch_1.instructions, /要自己补剩余部分，先 claim_part 认领共享部件/,
        '入口文案写明自己施工的路径是 claim_part');
}

// send_message 不带 recipient：平等协商入口在协商阶段改道为广播。
{
    const spec = TEAM_PRESETS.peers();
    const sent = [];
    const broadcast = [];
    const peers = { isPeer: name => Object.hasOwn(spec.agents, name) && name !== 'arch_1',
        async sendToAgent(recipient, text) { sent.push([recipient, text]); return { status: 'delivered', recipient }; },
        async broadcast(text) { broadcast.push(text); return [{ delivered: true }, { delivered: true }]; } };
    const team = { self: 'arch_1', runtime: true, spec: () => spec };
    const base = { origin: [0, 0, 0], dimension: 'overworld', owner: 'jiang', placed: {}, removed: {}, placementAttempts: 0,
        plan: { requirements: [{ id: 'goal', description: '建金字塔' }], steps: [] }, events: [], messages: [],
        teamRunId: 'run' };
    const world = { read: () => 'air', snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {} };
    const playerMessages = [];
    const toolsFor = job => createBuildingTools({ world, job, peers, team,
        sendMessage: async (recipient, text) => { playerMessages.push([recipient, text]); return { status: 'sent', recipient }; } });

    // run 9aafab0d 第 5 轮的原文：batch 里有一条不带 recipient 的 send_message。
    {
        const { action } = parse(sample('arch_1/9aafab0d r5'));
        const step = action.steps.find(item => item.name === 'send_message');
        const result = await toolsFor({ ...base }).call('send_message', step.args);
        assert.equal(broadcast.length, 1, '不带 recipient 的提案改为发全组');
        assert.equal(playerMessages.length, 0, '不再发给玩家');
        assert.equal(result.status, 'delivered');
        assert.equal(result.delivered, 2, '两名队友都收到');
        assert.match(broadcast[0], /找一块空地，搭建一个4层金字塔/);
    }
    // 写了 recipient：照址投递，不改道（入口点名找某位队友讨论是正常用法）。
    {
        await toolsFor({ ...base }).call('send_message', { text: '你看西段这样划可以吗', recipient: 'arch_2' });
        assert.deepEqual(sent, [['arch_2', '你看西段这样划可以吗']]);
        assert.equal(broadcast.length, 1, '点名消息没有变成广播');
    }
    // 入口已持有施工任务：不改道，保持原来的默认（发给玩家）。
    {
        await toolsFor({ ...base, teamTask: { id: 't', partIds: [] } }).call('send_message', { text: '进度汇报' });
        assert.equal(playerMessages.length, 1, '持有任务时不带 recipient 仍发给玩家');
        assert.equal(playerMessages[0][0], 'jiang');
    }
    // 其他范式：不带 recipient 仍发给玩家。
    {
        const central = TEAM_PRESETS.centralized(['lead', 'alpha', 'beta']);
        const tools = createBuildingTools({ world, job: { ...base }, peers,
            team: { self: 'lead', runtime: true, spec: () => central },
            sendMessage: async (recipient, text) => { playerMessages.push([recipient, text]); return { status: 'sent', recipient }; } });
        await tools.call('send_message', { text: '开始施工' });
        assert.equal(broadcast.length, 1, '其他范式的默认收件人不变');
        assert.equal(playerMessages.at(-1)[0], 'jiang');
    }
    // 用户在前端撤掉了入口的 broadcast 权限：改道后被拒，而不是悄悄发给玩家。
    {
        const denied = TEAM_PRESETS.peers();
        denied.agents.arch_1.permissions.deny.push('broadcast');
        const tools = createBuildingTools({ world, job: { ...base }, peers,
            team: { self: 'arch_1', runtime: true, spec: () => denied },
            sendMessage: async (recipient, text) => { playerMessages.push([recipient, text]); return { status: 'sent', recipient }; } });
        await assert.rejects(tools.call('send_message', { text: '提案' }), error => error.code === 'TEAM_ROLE_DENIED' && /broadcast/.test(error.message),
            '没有 broadcast 权限时明确报错');
        assert.equal(broadcast.length, 1);
        assert.equal(playerMessages.length, 2, '没有退化成发给玩家');
    }
    // 成员（非入口）不带 recipient：保持原有默认（发给玩家），不被改道——改道只针对入口的提案。
    {
        const before = { broadcast: broadcast.length, player: playerMessages.length };
        const tools = createBuildingTools({ world, job: { ...base }, peers,
            team: { self: 'arch_2', runtime: true, spec: () => spec },
            sendMessage: async (recipient, text) => { playerMessages.push([recipient, text]); return { status: 'sent', recipient }; } });
        await tools.call('send_message', { text: '进度：西段已完成' });
        assert.equal(broadcast.length, before.broadcast, '成员的消息没有变成广播');
        assert.equal(playerMessages.length, before.player + 1);
        assert.equal(playerMessages.at(-1)[0], 'jiang');
    }
}

// ---------- 2. 协议：进度更新没写 patch、design_blueprint 的错误写法 ----------

{
    // 入口第 2 轮：batch 里的 update_plan 每步写了 id/title/status，没有 patch，也没有 success。
    // 仍然拒绝（不带 patch 的提交是完整计划），但错误说清楚该改成补丁写法。
    const notes = {};
    assert.throws(() => parseAction(sample('arch_1/9aafab0d r2'), notes), error => {
        assert.equal(error.code, 'INVALID_ARGUMENT');
        assert.match(error.message, /必须写 patch:true/);
        assert.match(error.message, /"patch":true.*"status":"done"/, '错误里给出可直接照抄的写法');
        assert.equal(error.expected.patch, true);
        return true;
    }, 'batch 里的 update_plan 同样给出 patch 写法');
    // arch_3：每步写了 status/evidence，其中一步还缺 title。
    assert.throws(() => parseAction(sample('arch_3/c3934159 r2')), error => /必须写 patch:true/.test(error.message) && error.code === 'INVALID_ARGUMENT');
    // 真正的新步骤（没有 status/evidence）仍用原文案和通用示例，不被误判成进度更新。
    assert.throws(() => parseAction(JSON.stringify({ action: 'update_plan', steps: [{ id: 'n1', title: '新步骤' }] })),
        error => /新步骤必须包含 success/.test(error.message) && !/patch:true/.test(error.message), '缺 success 的新步骤不算进度更新');
    assert.throws(() => parseAction(JSON.stringify({ action: 'update_plan', steps: [{ id: 'n1', status: 'done' }] })),
        error => /必须写 patch:true/.test(error.message), '只写 status 的步骤指向补丁写法');
    // 合法的补丁与完整计划照常接受。
    assert.equal(parseAction(JSON.stringify({ action: 'update_plan', patch: true, steps: [{ id: 'p1', status: 'done', evidence: 'v' }] })).patch, true);
    assert.equal(parseAction(JSON.stringify({ action: 'update_plan', steps: [{ id: 'n1', title: 't', success: 's' }] })).steps.length, 1);

    // {"action":"tool","name":"design_blueprint"} → 直接按 skill 处理，不再报"未知 tool"。
    {
        const { action, notes } = parse(sample('arch_1/9aafab0d r18'));
        assert.equal(action.action, 'skill');
        assert.equal(action.name, 'design_blueprint');
        assert.match(action.args.brief, /4层沙岩.*金字塔/, '设计要求原样保留');
        assert.deepEqual(action.args.origin, [12, -60, -28], '参数原样保留');
        assert.deepEqual(notes, {}, '改写是确定性的归一，不产生容错告警');
    }
    // 真正未知的 tool 名仍被拒绝。
    assert.throws(() => parseAction('{"action":"tool","name":"not_a_tool","args":{}}'), error => error.code === 'INVALID_DECISION' && /未知 tool/.test(error.message));

    // design_blueprint 被写进 batch：{"name":"design_blueprint"} 的写法（arch_3 第 3 轮）。
    {
        const { action, notes } = parse(sample('arch_3/c3934159 r3'));
        assert.equal(action.action, 'batch');
        assert.deepEqual(action.steps.map(step => step.name), ['update_plan'], '其余步骤留在 batch');
        assert.equal(notes.followUp.action, 'skill', '设计挪到 batch 之后执行');
        assert.equal(notes.followUp.name, 'design_blueprint');
        assert.match(notes.followUp.args.brief, /东段沙岩金字塔局部蓝图/, '设计参数原样保留');
        assert.match(notes.warnings[0], /design_blueprint 已移出 batch\.steps/);
    }
    {
        // {"skill":"design_blueprint","args":{}}：没有 brief。原样本的 update_plan 另有错误，这里只验证归一。
        const raw = JSON.stringify({ action: 'batch', steps: [{ name: 'inspect_build', args: {} }, { skill: 'design_blueprint', args: { brief: '西段', origin: [0, 0, 0] } }] });
        const { action, notes } = parse(raw);
        assert.deepEqual(action.steps.map(step => step.name), ['inspect_build']);
        assert.equal(notes.followUp.action, 'skill');
        assert.equal(notes.followUp.args.brief, '西段');
    }
    // 并入 batch 的设计步骤里参数不合法：整个 batch 仍在执行前被拒。
    assert.throws(() => parseAction(JSON.stringify({ action: 'batch', steps: [{ name: 'inspect_build', args: {} }, { name: 'design_blueprint', args: { invented: true } }] })),
        error => error.code === 'INVALID_DECISION', '设计步骤的参数按 skill 的 schema 校验');
}

// ---------- 3. 协商闸门：全员同意后才能派工 ----------

{
    // 纯函数：表态只认开头的固定标记。
    assert.equal(consentOf('【同意】我负责西段'), '同意');
    assert.equal(consentOf('  【反对】东段太大'), '反对');
    assert.equal(consentOf('【同意#1】可按投稿格式带编号'), '同意', '沿用投票格式多带编号也认');
    assert.equal(consentOf('同意你的方案'), null, '没有标记的"同意"不算表态');
    assert.equal(consentOf('我不同意这个划分'), null, '"不同意"不会被当成同意');
    assert.equal(consentOf('关于【同意】的说明'), null, '标记不在开头不算');
    assert.equal(consentOf(''), null); assert.equal(consentOf(undefined), null);
    // 纯函数：进度。
    const members = ['arch_1', 'arch_2', 'arch_3'];
    assert.deepEqual(consentProgress(undefined, members, 'arch_1'), { round: 0, agreed: [], objected: [], pending: ['arch_2', 'arch_3'], passed: false }, '还没提案：不通过');
    let consensus = { round: 1, entry: 'arch_1', responses: { arch_2: { stance: '同意' } } };
    assert.deepEqual(consentProgress(consensus, members), { round: 1, agreed: ['arch_2'], objected: [], pending: ['arch_3'], passed: false }, '只有一位同意：不通过');
    consensus.responses.arch_3 = { stance: '反对' };
    assert.deepEqual(consentProgress(consensus, members), { round: 1, agreed: ['arch_2'], objected: ['arch_3'], pending: [], passed: false }, '反对要如实报告');
    consensus.responses.arch_3 = { stance: '同意' };
    assert.equal(consentProgress(consensus, members).passed, true, '全员同意：通过');
    assert.equal(consentProgress({ round: 0, entry: 'solo', responses: {} }, ['solo']).passed, true, '单成员团队没有需要征询的人');

    // 真实运行时：run 9aafab0d 的情形——只有 arch_2 同意就给 arch_2、arch_3 派工。
    const spec = TEAM_PRESETS.peers();
    const open = preset => {
        const runtime = createTeamRuntime({ spec: preset });
        const sessions = Object.fromEntries(Object.keys(preset.agents).map(name => [name, runtime.connect(name)]));
        const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
        for (const name of Object.keys(sessions)) call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
        call(preset.entryAgent, 'open_run', { id: 'run', request: '找一块空地，搭建一个4层金字塔', owner: 'jiang', origin: [-3, -60, -23], dimension: 'overworld' });
        return { runtime, call };
    };
    const region = (min, max) => ({ region: { min, max } });
    const west = { runId: 'run', key: 'pyramid-west', recipient: 'arch_2', description: '西段', success: '核验通过', scope: region([12, -60, -28], [14, -57, -20]) };
    const east = { runId: 'run', key: 'pyramid-east', recipient: 'arch_3', description: '东段', success: '核验通过', scope: region([18, -60, -28], [20, -57, -20]) };

    const { call } = open(spec);
    const progress = () => call('arch_1', 'context', { runId: 'run' }).consensus;
    assert.throws(() => call('arch_1', 'delegate', west), error => /还不能派工.*还没有向全组发过提案/.test(error.message) && /不带 recipient/.test(error.message),
        '没发过提案不能派工，错误写明下一步');
    // 入口点名发给一位队友：是讨论，不算新一轮提案。
    call('arch_1', 'message', { runId: 'run', recipient: 'arch_2', text: '你看西段这样划可以吗' });
    assert.equal(progress().round, 0, '点名消息不开启新轮');
    // 入口向全组发提案。
    const sent = call('arch_1', 'message', { runId: 'run', text: '提议：arch_2 西段，arch_3 东段，我中段' });
    assert.equal(sent.delivered, 2, '两名队友都收到');
    assert.equal(sent.consensus.round, 1);
    assert.deepEqual(sent.consensus.pending, ['arch_2', 'arch_3']);
    assert.deepEqual(progress(), { round: 1, agreed: [], objected: [], pending: ['arch_2', 'arch_3'], passed: false, timedOut: false, required: true });
    // 只有 arch_2 同意——真实事故就发生在这里。
    call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '同意选址、尺寸和分工方案。确认由你发布共享蓝图，我负责西段' });
    assert.equal(progress().agreed.length, 0, '没有【同意】标记的自由文本不算表态');
    call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】我负责西段' });
    assert.deepEqual(progress().agreed, ['arch_2']);
    assert.throws(() => call('arch_1', 'delegate', west), error => /第 1 轮提案尚未取得全体同意（尚未同意：arch_3）.*已同意：arch_2/.test(error.message) && /wait_for_user/.test(error.message),
        '只有一位同意时派工被拒，并点名还缺谁');
    assert.equal(call('arch_2', 'take_task'), null, '没有任务可领');
    // arch_3 反对：如实报告，并指向"改方案后重新发全组"。
    call('arch_3', 'message', { runId: 'run', recipient: 'arch_1', text: '【反对】东段太大，希望缩小' });
    assert.deepEqual(progress().objected, ['arch_3']);
    assert.throws(() => call('arch_1', 'delegate', east), error => /反对：arch_3/.test(error.message) && /修改方案后重新向全组发提案/.test(error.message));
    // 同一轮里改口不计（与计票规则一致）。
    call('arch_3', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】刚才的反对作废' });
    assert.deepEqual(progress().objected, ['arch_3'], '同一轮的第二次表态不覆盖第一次');
    // 入口重新向全组发修订方案：新一轮，之前的表态作废。
    call('arch_1', 'message', { runId: 'run', text: '修订：东段缩小' });
    assert.deepEqual(progress(), { round: 2, agreed: [], objected: [], pending: ['arch_2', 'arch_3'], passed: false, timedOut: false, required: true });
    assert.throws(() => call('arch_1', 'delegate', west), /第 2 轮提案尚未取得全体同意/);
    // 全员同意：放行。
    call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】' });
    call('arch_3', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】缩小后可以' });
    assert.equal(progress().passed, true);
    const dispatched = call('arch_1', 'delegate', west);
    assert.equal(dispatched.status, 'queued');
    assert.equal(call('arch_1', 'delegate', east).status, 'queued');
    // 已进入执行阶段：补派、重派不再要求重新协商。
    assert.equal(progress().required, false, '派出第一个任务后不再是讨论阶段');
    call('arch_1', 'message', { runId: 'run', text: '中段稍后补派' });
    const mid = call('arch_1', 'delegate', { runId: 'run', key: 'pyramid-middle', recipient: 'arch_3', description: '中段', success: '核验通过',
        scope: region([15, -60, -28], [17, -57, -20]), dependsOn: [dispatched.taskId] });
    assert.equal(mid.status, 'queued', '执行阶段的新一轮广播不会把工程拉回讨论阶段');
    // 成员把自己范围内的活转交下一棒：不受闸门限制（闸门只拦入口的第一次派工）。
    const taken = call('arch_2', 'take_task');
    assert.equal(taken.task.key, 'pyramid-west');
    const relay = call('arch_2', 'delegate', { runId: 'run', taskId: taken.task.id, token: taken.task.token,
        key: 'west-part', recipient: 'arch_3', description: '西段的一角', success: '核验通过',
        scope: region([12, -60, -28], [12, -60, -24]) });
    assert.equal(relay.status, 'queued', '成员转交自己范围内的活不需要重新协商');

    // 委托给自己：给出专门指路（claim_part），而不是笼统的"画布没有允许此委托的连线"
    // （run 73e75f7a 入口为此连试两次后放弃，把活全给了同一个成员）。
    assert.throws(() => call('arch_1', 'delegate', { runId: 'run', key: 'self-task', recipient: 'arch_1',
        description: '自己建一段', success: '核验通过', scope: region([12, -60, -28], [12, -60, -24]) }),
        error => /不能委托给自己/.test(error.message) && /claim_part/.test(error.message), '入口委托给自己时指路 claim_part');
    assert.throws(() => call('arch_2', 'delegate', { runId: 'run', taskId: taken.task.id, token: taken.task.token,
        key: 'self-part', recipient: 'arch_2', description: '自己的范围', success: '核验通过',
        scope: region([12, -60, -28], [12, -60, -24]) }), /不能委托给自己/, '成员委托给自己同样被拒');
    assert.throws(() => call('arch_1', 'reassign', { runId: 'run', taskId: mid.taskId, recipient: 'arch_1' }),
        /不能把任务重派给自己/, '重派给自己同样被拒');

    // 超时放行：一位成员掉线不能让工程永久卡在讨论阶段。
    {
        const timed = open(spec);
        timed.call('arch_1', 'message', { runId: 'run', text: '提案' });
        timed.call('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】' });
        assert.throws(() => timed.call('arch_2', 'consensus_timeout', { runId: 'run' }), /只有工程入口/, '只有入口能标记超时');
        assert.throws(() => timed.call('arch_1', 'delegate', west), /尚未同意：arch_3/);
        const marked = timed.call('arch_1', 'consensus_timeout', { runId: 'run' });
        assert.equal(marked.status, 'timed_out');
        assert.deepEqual(marked.pending, ['arch_3'], '超时结果里带着还没同意的名单');
        assert.equal(timed.call('arch_1', 'delegate', west).status, 'queued', '超时后闸门放行');
        assert.equal(timed.call('arch_1', 'consensus_timeout', { runId: 'run' }).status, 'already_timed_out', '重复标记是幂等的');
        assert.equal(timed.call('arch_1', 'context', { runId: 'run' }).consensus.timedOut, true);
    }
    // 自定义画布删掉入口与某位成员的连线：够不到的成员不在征询范围内，闸门不会因此永远打不开。
    {
        const partial = TEAM_PRESETS.peers();
        partial.edges = partial.edges.filter(edge => !(edge.from === 'arch_1' && edge.to === 'arch_3'));
        const { call: partialCall } = open(partial);
        const proposed = partialCall('arch_1', 'message', { runId: 'run', text: '提案' });
        assert.equal(proposed.delivered, 1, '只有相连的 arch_2 收到');
        partialCall('arch_2', 'message', { runId: 'run', recipient: 'arch_1', text: '【同意】' });
        assert.deepEqual(partialCall('arch_1', 'context', { runId: 'run' }).consensus.pending, [], '够不到的成员不算未表态');
        assert.equal(partialCall('arch_1', 'delegate', west).status, 'queued', '能联系到的成员都同意即可派工');
        // 未连线的其他成员仍报原错误：专门化只针对"委托给自己"。
        assert.throws(() => partialCall('arch_1', 'delegate', { ...east, key: 'east-disconnected' }),
            /画布没有允许此委托的连线/, '未连线的成员仍报连线错误');
    }
    // 其他范式不受影响：中心化的入口不做任何协商就能派工，上下文里也没有 consensus 字段。
    {
        const central = TEAM_PRESETS.centralized(['lead', 'alpha', 'beta']);
        const plain = open(central);
        assert.equal(plain.call('lead', 'delegate', { ...west, recipient: 'alpha' }).status, 'queued', '中心化：入口直接派工');
        assert.equal(plain.call('lead', 'context', { runId: 'run' }).consensus, undefined);
        assert.equal(plain.call('lead', 'consensus_timeout', { runId: 'run' }).status, 'ignored', '非平等协商范式的超时标记被忽略');
    }
}

// ---------- 4. 成员传的 origin 被忽略 ----------

{
    const taskOrigin = [-3, -60, -23];
    const world = { read: () => 'air', snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {} };
    const base = { origin: taskOrigin, dimension: 'overworld', owner: 'jiang', placed: {}, removed: {}, placementAttempts: 0, originLocked: true, events: [], messages: [],
        plan: { requirements: [{ id: 'goal', description: '西段' }], steps: [{ id: 's1', title: '设计', success: '发布', status: 'pending', evidence: '' }] },
        teamRunId: 'run', teamTask: { id: 't1', from: 'arch_1', partIds: [], scope: { region: { min: [12, -60, -28], max: [14, -57, -20] } } } };
    const spec = TEAM_PRESETS.peers();
    const team = { self: 'arch_2', runtime: true, spec: () => spec, refresh: async () => {}, save: async () => {}, publish: async () => ({ assignmentVersion: 1 }) };
    const designer = seen => async input => {
        seen.push(input.origin);
        return { blueprint: compileBlueprint({ shapes: [{ kind: 'point', part: 'p', at: [15, 0, -5], block: 'sandstone' }] }, input.origin),
            summary: 's', shapes: [], coverage: [{ requirementId: 'goal', evidence: 'e' }] };
    };
    const toolsFor = (job, seen) => createBuildingTools({ world, job, team, checkpoint: async () => {}, design: designer(seen) });

    // run 9aafab0d 的两条原文：成员把自己范围的最小角当成设计原点。
    for (const source of ['arch_2/98c68dd2 r2', 'arch_3/0b28fc72 r2']) {
        const { action } = parse(sample(source));
        assert.notDeepEqual(action.args.origin, taskOrigin, source + '：样本确实传了别的原点');
        const seen = [];
        const result = await toolsFor({ ...base }, seen).useSkill('design_blueprint', action.args);
        assert.deepEqual(seen, [taskOrigin], source + '：设计器用的是任务原点');
        assert.equal(result.status, 'designed', source + '：不再被"用户指定的施工原点不能移动"拒绝');
        assert.deepEqual(result.bounds.min, [12, -60, -28], '形状坐标相对任务原点换算，落在委托范围内');
    }
    // 格式错误的 origin 同样被忽略，不再是参数错误。
    {
        const seen = [];
        assert.equal((await toolsFor({ ...base }, seen).useSkill('design_blueprint', { brief: 'x', origin: 'nope' })).status, 'designed');
        assert.deepEqual(seen, [taskOrigin]);
    }
    // 入口没有 teamTask：原规则不变——未锁定时可以自己选原点，用户锁定的原点不能动。
    const entryTeam = { ...team, self: 'arch_1' };
    const entryTools = (job, seen) => createBuildingTools({ world, job, team: entryTeam, checkpoint: async () => {}, design: designer(seen) });
    {
        const seen = [];
        const chosen = [-3 + 10, -60, -23];
        const result = await entryTools({ ...base, teamTask: undefined, originLocked: false }, seen).useSkill('design_blueprint', { brief: 'x', origin: chosen });
        assert.equal(result.status, 'designed');
        assert.deepEqual(seen, [chosen], '入口自选的设计原点照常生效');
    }
    {
        await assert.rejects(entryTools({ ...base, teamTask: undefined }, []).useSkill('design_blueprint', { brief: 'x', origin: [7, -60, -23] }), /用户指定的施工原点不能移动/,
            '入口在用户锁定原点时仍不能移动它');
    }
}

// ---------- 5. 收尾检查：没有任何任务覆盖的格 ----------
// run 6a5facf7：入口把 276 格只派了 223 格，part-3 剩 28 格、part-4 剩 25 格留给自己
// "补做"，却既没派工也没 claim_part，在重复 inspect 里被无进展守卫熔断。收尾检查在
// 入口最常看的三个读取出口带出"没人负责"的事实，并给出两条可执行路径。
{
    const target = [-3, -60, -23];
    const blocks = new Map();
    const world = { read: pos => blocks.get(pos.join(',')) ?? 'air',
        snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {} };
    const spec = TEAM_PRESETS.peers();
    const assignment = { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
        { kind: 'box', part: 'L1', min: [0, 0, 0], max: [1, 0, 1], block: 'sandstone' },
        { kind: 'point', part: 'L2', at: [0, 1, 0], block: 'sandstone' }
    ] }, target) };
    const job = { origin: target, dimension: 'overworld', owner: 'jiang', placed: {}, removed: {}, placementAttempts: 0,
        plan: { requirements: [{ id: 'goal', description: '四层金字塔' }], steps: [] }, events: [], messages: [],
        assignment, assignmentVersion: 1, design: { origin: target }, teamRunId: 'run',
        teamContext: { tasks: [], proposals: [], allocation: [
            { partId: 'part-1', total: 4, unallocated: 2, sampleWorld: [[-3, -60, -23], [-2, -60, -23]], truncated: false },
            { partId: 'part-2', total: 1, unallocated: 0, sampleWorld: [], truncated: false }
        ] } };
    const team = { self: 'arch_1', runtime: true, spec: () => spec, refresh: async () => {}, save: async () => {},
        publish: async () => ({ assignmentVersion: 1 }) };
    const tools = createBuildingTools({ world, job, team, checkpoint: async () => {} });

    const checklist = await tools.call('get_build_checklist', {});
    assert.equal(checklist.coverage.unallocated, 2, '施工清单带出未分配格');
    assert.equal(checklist.coverage.total, 5);
    assert.equal(checklist.coverage.dispatched, 3);
    assert.deepEqual(checklist.coverage.parts.map(part => part.partId), ['part-1']);
    assert.match(checklist.coverage.note, /delegate_task/, '给出派工路径');
    assert.match(checklist.coverage.note, /claim_part/, '给出自己施工的路径');

    const part = await tools.call('inspect_part', { partId: 'part-1', assignmentVersion: 1 });
    assert.equal(part.coverage.unallocated, 2, '单部件检查也指出没人负责');
    assert.deepEqual(part.coverage.sampleWorld[0], [-3, -60, -23], '带样例坐标');
    const covered = await tools.call('inspect_part', { partId: 'part-2', assignmentVersion: 1 });
    assert.equal(covered.coverage, undefined, '已分配部件不提示');

    const build = await tools.call('inspect_build', {});
    assert.equal(build.coverage.unallocated, 2, '全场验收带出未分配格');
    assert.equal(job.lastInspection.coverage.unallocated, 2, '留到下一轮上下文（lastInspection）');

    // 全部派出去后不再提示。
    job.teamContext.allocation[0].unallocated = 0;
    assert.equal((await tools.call('get_build_checklist', {})).coverage, undefined, '没有未分配格时不打扰');
    // 分配记录滞后但格子已经建成：按现场缺失过滤，不提示。
    job.teamContext.allocation[0].unallocated = 2;
    for (const [x, y, z] of [[-3, -60, -23], [-2, -60, -23], [-3, -60, -22], [-2, -60, -22]]) blocks.set([x, y, z].join(','), 'sandstone');
    assert.equal((await tools.call('get_build_checklist', {})).coverage, undefined, '已建成的格不再提示');
}

// ---------- 6. 等待超时反馈：说清"没有取得全组同意"，并解除派工限制 ----------

{
    const spec = TEAM_PRESETS.peers();
    const controller = createBuildingLoop({
        world: { read: () => 'air', snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {} },
        model: { async sendRequest() { return JSON.stringify({ action: 'end_turn' }); } },
        save: async () => {},
        team: { self: 'arch_1', runtime: true, spec: () => spec, refresh: async () => {}, save: async () => {}, publish: async () => ({ assignmentVersion: 1 }) }
    });
    controller.restore({ version: 1, kind: 'building-loop', id: 'consensus-wait', teamRunId: 'run',
        request: '找一块空地，搭建一个4层金字塔', owner: 'jiang', origin: [-3, -60, -23], dimension: 'overworld',
        status: 'waiting_user', messages: [{ role: 'user', from: 'jiang', content: '找一块空地，搭建一个4层金字塔' }],
        clarifications: [], teamEvents: [], teamFeed: [],
        plan: { requirements: [{ id: 'goal', description: '找一块空地，搭建一个4层金字塔' }], steps: [] },
        teamContext: { tasks: [], proposals: [], consensus: { round: 1, agreed: ['arch_2'], objected: [], pending: ['arch_3'], passed: false, timedOut: false, required: true } },
        result: { status: 'waiting_user', reason: '【等队友】等待 arch_3 对提案表态' },
        placed: {}, removed: {}, events: [], modelRequests: 0, decisions: 0, elapsedMs: 0, placementAttempts: 0, demolitionAttempts: 0, removalCount: 0,
        assignmentVersion: 0, inputRevision: 0, assignment: null, design: null });
    const noted = controller.noteCoordinationTimeout(null);
    assert.equal(noted.ok, true);
    const event = controller.snapshot().events.find(item => item.kind === 'feedback' && item.name === 'coordination_wait_timeout');
    assert.match(event.output.message, /没有取得全体同意/, '超时反馈说明全组同意没有达成');
    assert.match(event.output.message, /arch_3/, '点名还没表态的成员');
    assert.match(event.output.message, /解除派工限制/, '说明闸门已放行，可以继续');
    assert.doesNotMatch(event.output.message, /视为弃权|按已收到的票数/, '不沿用投票范式的弃权措辞');
}

// ---------- 7. blocked 任务唤醒原委托者（handoff 链上的上一棒） ----------
// run 862c309a：relay_3 的第二棒被阻塞后只发了 task_result 事件，已完工的 relay_1
// 不会被这种事件叫醒（只有 message 才会开协调回合），入口又只收到普通等待 → 整条链停住。
{
    const spec = TEAM_PRESETS.peers();
    const runtime = createTeamRuntime({ spec });
    const sessions = Object.fromEntries(Object.keys(spec.agents).map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    for (const name of Object.keys(sessions)) call(name, 'heartbeat', { status: 'idle', canAcceptTask: true });
    call('arch_1', 'open_run', { id: 'wake', request: '接力测试', owner: 'jiang', origin: [-3, -60, -23], dimension: 'overworld' });
    // 平等协商的派工闸门：先发提案收齐全员同意（本用例只验证 blocked 唤醒）。
    call('arch_1', 'message', { runId: 'wake', text: '提案：接力分工' });
    call('arch_2', 'message', { runId: 'wake', recipient: 'arch_1', text: '【同意】' });
    call('arch_3', 'message', { runId: 'wake', recipient: 'arch_1', text: '【同意】' });
    const scope = { region: { min: [12, -60, -28], max: [12, -60, -24] } };
    // 入口派 A 给 arch_2；arch_2 领到后把 B 转给 arch_3（成员之间的委托）。
    const a = call('arch_1', 'delegate', { runId: 'wake', key: 'a', recipient: 'arch_2', description: '入口派的活', success: '核验', scope });
    const takenA = call('arch_2', 'take_task');
    assert.equal(takenA.task.id, a.taskId);
    const b = call('arch_2', 'delegate', { runId: 'wake', taskId: takenA.task.id, token: takenA.task.token,
        key: 'b', recipient: 'arch_3', description: '成员派的活', success: '核验', scope });
    const takenB = call('arch_3', 'take_task');
    assert.equal(takenB.task.id, b.taskId);
    // B 被阻塞：arch_2（原委托者）收到一条可唤醒它的消息。
    call('arch_3', 'task_result', { runId: 'wake', taskId: takenB.task.id, token: takenB.task.token,
        status: 'blocked', summary: '支撑缺失，无法推进' });
    const wake = call('arch_2', 'inbox').find(message => message.kind === 'message' &&
        String(message.payload?.text ?? '').includes('阻塞'));
    assert(wake, '原委托者收到 blocked 唤醒消息');
    assert.equal(wake.from, 'arch_3', '消息来自被阻塞的执行者');
    assert.match(wake.payload.text, /reassign_task/, '消息指路重派');
    assert.match(wake.payload.text, /支撑缺失/, '消息带阻塞原因');
    assert.deepEqual(wake.payload.context?.origin, [-3, -60, -23], '带上下文：可据此开协调回合');
    // 入口派的 A 被阻塞：不再额外给入口发消息（入口已有 task_result 与恢复提示）。
    call('arch_2', 'task_result', { runId: 'wake', taskId: takenA.task.id, token: takenA.task.token,
        status: 'blocked', summary: '入口任务受阻' });
    assert.equal(call('arch_1', 'inbox').filter(message => message.kind === 'message' &&
        String(message.payload?.text ?? '').includes('阻塞')).length, 0, '入口自己派的任务不额外发消息');
    runtime.close();
}

// ---------- 8. 协调回合里原委托者可以重派自己派出且 blocked 的任务 ----------
{
    const spec = TEAM_PRESETS.peers();
    const world = { read: () => 'air', snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {} };
    const reassigned = [];
    const team = { self: 'arch_2', runtime: true, spec: () => spec, refresh: async () => {}, save: async () => {},
        reassign: async (job, args) => { reassigned.push(args); return { taskId: args.taskId, status: 'queued', recipient: args.recipient }; } };
    const job = { origin: [-3, -60, -23], dimension: 'overworld', owner: 'jiang', placed: {}, removed: {}, events: [], messages: [],
        teamRunId: 'wake', teamCoordination: true, plan: { requirements: [{ id: 'goal', description: 'x' }], steps: [] },
        teamContext: { proposals: [], tasks: [{ id: 't1', status: 'blocked', from: 'arch_2', to: 'arch_3' }] } };
    const tools = createBuildingTools({ world, job, team, checkpoint: async () => {} });
    assert.equal((await tools.call('reassign_task', { taskId: 't1', recipient: 'arch_3' })).status, 'queued',
        '协调回合里原委托者可以重派自己派出且 blocked 的任务');
    job.teamContext.tasks = [{ id: 't1', status: 'blocked', from: 'arch_1', to: 'arch_3' }];
    await assert.rejects(tools.call('reassign_task', { taskId: 't1', recipient: 'arch_3' }),
        /队友协调回合只允许观察、移动和回复/, '不是自己派出的 blocked 任务仍不允许重派');
}

console.log('Peers consensus checks passed: proposals reach the whole team, plan-progress errors name the patch form, ' +
    'design_blueprint is accepted as a skill from any envelope, dispatch waits for every member to consent (with a bounded timeout), ' +
    "members' design origin is ignored, wrap-up inspection reports cells no task covers, self-delegation points at claim_part, " +
    'and other paradigms are unchanged.');
