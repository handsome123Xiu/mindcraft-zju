// 协议容错回归：复现 bots/ 日志里真实出现过的三类高频决策失败。
//   A. 模型在一个合法动作后面多写了内容（末尾多一个 } / "，或另起一个完整对象）。
//      以前整条作废、再花一次模型请求；现在只取第一个动作并回传 warning。
//   A2. 模型写完 batch 里某一步的参数后多敲了一个闭合符，把 steps 数组提前关掉，
//      然后继续写剩下的步骤（日志里 12 次，其中 3 个 entry 第一次派工就因此熔断）。
//      现在删掉那个闭合符、把后面的步骤并回数组；只在删一个字符就让整条变合法、
//      且每一步都合法时才修，其余（"patch":true} 写到数组层级、坐标数组里多一个 }）仍拒绝。
//   B. 模型把只能单独提交的顶层动作写进了 batch.steps（wait_for_team / complete_task /
//      end_turn / finish）。以前被 enum 校验整条拒绝，builder_2 曾原样重发三次触发熔断；
//      现在把它挪到 batch 之后，等 batch 全部成功再作为独立动作执行。
// 容错不得放宽协议：首个动作自身写错、或后面的内容是被提前闭合的载荷时仍然拒绝。
// 样本原文逐字节取自 bots/*/builds/*.response-NNNN.json（见 fixtures/action-tolerance.json）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAction, splitConcatenatedJson, repairEarlyClosedSteps, decisionContract, validateSchema, TOOL_SCHEMAS } from '../src/building/action-protocol.js';
import { createBuildingLoop } from '../src/building/loop-agent.js';
import { compileBlueprint } from '../src/building/blueprint.js';

const here = dirname(fileURLToPath(import.meta.url));
const samples = JSON.parse(readFileSync(join(here, 'fixtures', 'action-tolerance.json'), 'utf8'));
const sample = source => samples.find(item => item.source === source)?.text;
const batch = steps => JSON.stringify({ action: 'batch', steps });
// batch 的步骤：{name, args}，没有 action 字段——它只在 steps 数组里合法。
const inspectStep = { name: 'inspect_build', args: {} };
const inspect = inspectStep;
const checklist = { name: 'get_build_checklist', args: {} };
const parse = text => { const notes = {}; const action = parseAction(text, notes); return { action, notes }; };
const rejects = (text, label = text.slice(0, 40)) => assert.throws(() => parseAction(text),
    error => error.code === 'INVALID_DECISION' || /^需要单个动作对象/.test(error.message), label);

// ---------- A. 合法动作 + 多余内容：取第一个并回传 warning ----------

// 日志里这类失败的真实形态是"合法动作 + 末尾多一个闭合符"，从来不是手拼的样本。
{
    const { action, notes } = parse(sample('arch_1/0bdd4b93 r1'));
    assert.equal(action.action, 'tool');
    assert.equal(action.name, 'broadcast', '多余的两个字符 "} 不影响动作本身');
    assert.deepEqual(Object.keys(action), ['action', 'name', 'args'], '动作不带任何内部字段');
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /多余的闭合括号/);
    assert.doesNotMatch(notes.warnings[0], /追加了 0 个/, '不产生没有信息量的提示');
    assert.equal(notes.followUp, undefined);
}
{
    const { action, notes } = parse(sample('arch_3/dd1e6a5f r2'));
    assert.equal(action.name, 'send_message');
    assert.equal(notes.warnings.length, 1);
}
// 需求原话的形态：合法对象之后另起了一个完整对象。
{
    const { action, notes } = parse(batch([inspect]) + '\n' + JSON.stringify({ name: 'observe_environment', args: { region: { min: [0, 0, 0], max: [4, 0, 4] } } }));
    assert.deepEqual(action, { action: 'batch', steps: [inspect] }, '只保留第一个动作');
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /追加了 1 个 JSON 对象/);
    assert.match(notes.warnings[0], /tool:observe_environment/, 'warning 说出被忽略的是什么');
    assert.match(notes.warnings[0], /batch 的 steps 数组/, 'warning 指导正确写法');
    assert.equal(notes.followUp, undefined);
}
for (const [label, text] of [
    ['无分隔符', '{"action":"end_turn"}{"action":"end_turn"}'],
    ['换行分隔', '{"action":"end_turn"}\n{"action":"blocked","reason":"x"}'],
    ['逗号分隔', '{"action":"end_turn"},{"action":"end_turn"}']
]) {
    const { action, notes } = parse(text);
    assert.equal(action.action, 'end_turn', label);
    assert.deepEqual(Object.keys(action), ['action'], label);
    assert.equal(notes.warnings?.length, 1, label);
    assert.match(notes.warnings[0], /追加了 1 个 JSON 对象/, label);
}
// 代码围栏只包住首个动作：中间的 ``` 不妨碍切分。
{
    const first = { action: 'tool', name: 'inspect_build', args: {} };
    const { action, notes } = parse('```json\n' + JSON.stringify(first) + '\n```\n{"action":"end_turn"}');
    assert.deepEqual(action, first);
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /追加了 1 个 JSON 对象，已忽略：end_turn/);
}
{
    const { action, notes } = parse('{"action":"end_turn"} {"action":"end_turn"} {"action":"blocked","reason":"x"}');
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /追加了 2 个 JSON 对象/);
    assert.match(notes.warnings[0], /end_turn、blocked/);
}
// 字符串值里的括号、转义引号、围栏都不参与切分。
{
    const text = '包含 } { 和 " 的 ``` 文本';
    const { action, notes } = parse(JSON.stringify({ action: 'tool', name: 'send_message', args: { text, recipient: 'lead' } }));
    assert.deepEqual(action, { action: 'tool', name: 'send_message', args: { text, recipient: 'lead' } });
    assert.deepEqual(notes, {}, '合法响应不产生任何容错信息');
}
// 合法响应零变化：不经过容错分支，也不多出字段。
const inspectAction = { action: 'tool', name: 'inspect_build', args: {} };
for (const text of [JSON.stringify(inspectAction), batch([inspect]), '```json\n' + JSON.stringify(inspectAction) + '\n```']) {
    const { action, notes } = parse(text);
    assert.deepEqual(notes, {});
    assert.equal(Object.hasOwn(action, 'warnings'), false);
    assert.equal(Object.hasOwn(action, 'followUp'), false);
}
// 返回的动作必须能原样通过 decisionContract 的校验（replay-decision.mjs 就是这么用的）：
// 容错信息只走 notes，动作上不会出现 warnings / followUp 这类"未知字段"。
{
    const contract = decisionContract(['tool', 'batch', 'update_plan', 'wait_for_team', 'complete_task'], Object.keys(TOOL_SCHEMAS));
    for (const source of ['arch_1/0bdd4b93 r1', 'arch_3/dd1e6a5f r2', 'builder_2/9091fdaf r12', 'lead/ffb6ccd6 r11', 'lead/ffb6ccd6 r12']) {
        const { action, notes } = parse(sample(source));
        assert.ok(notes.warnings?.length, source + ' 应带有容错说明');
        const schema = contract.anyOf.find(item => item.properties.action.const === action.action);
        validateSchema(action, schema, '$', 'INVALID_DECISION');
    }
}

// ---------- 仍然必须拒绝：容错不放宽协议 ----------

// 首个动作后面挂着没包进去的内容：steps 数组被提前闭合，后面是 9 个真正的施工步骤。
// 只取第一个会把它们静默丢掉，所以拒绝，但如实说明原因。
{
    const text = sample('builder_2/9091fdaf r1');
    assert.throws(() => parseAction(text), error => error.code === 'INVALID_DECISION' && /括号不匹配/.test(error.message) && /提前闭合/.test(error.message));
    // 其中确实含有被丢在外的施工步骤，而不是空壳。
    assert.match(text, /place_row/);
    assert.match(text, /inspect_part/);
}
// 首个动作自身写错：引号/括号错位，不做猜测。
for (const source of ['router/5b49707a r6', 'router/5b49707a r15', 'lead/b5319517 r1']) rejects(sample(source), source);
for (const [label, text] of [
    ['数组体', '[{"action":"end_turn"}]'],
    ['前置散文', '好的。{"action":"end_turn"}'],
    ['后置散文', '{"action":"end_turn"} 以上完成'],
    ['追加段残缺', '{"action":"end_turn"}{"action":"end_t'],
    ['空对象', '{}'],
    ['纯文本', 'hello'],
    ['以闭合符开头', '}{"action":"end_turn"}'],
    ['首段后被 ] 截断', '{"action":"end_turn"}]{"action":"end_turn"}']
]) rejects(text, label);
assert.throws(() => parseAction('{"action":"tool","name":"place_block","args":{"position":[1,2],"block":"stone"}}{"action":"end_turn"}'),
    error => error.code === 'INVALID_ARGUMENT' && error.field === 'args.position', '参数错误不被容错掩盖成协议错误');
// 没有任何完整动作时保持原文案，不说"提前闭合"。
assert.throws(() => parseAction('hello'), /只接受一个完整 JSON 对象/);
assert.throws(() => parseAction('}{"action":"end_turn"}'), /只接受一个完整 JSON 对象/);
// 拆分函数的三种结论。
assert.deepEqual(splitConcatenatedJson('{"a":1}{"b":2}'), { kind: 'ignored', values: [{ a: 1 }, { b: 2 }] });
assert.deepEqual(splitConcatenatedJson('{"a":1}}'), { kind: 'ignored', values: [{ a: 1 }] });
// 首对象之后是被提前闭合的载荷：有东西会丢，所以是 truncated。
assert.equal(splitConcatenatedJson('{"a":1},{"b":2}]').kind, 'truncated');
assert.equal(splitConcatenatedJson('{"a":').kind, 'truncated', '容器没闭合');
// 不是 JSON 容器：散文、残片。没有可恢复的动作，也不是"截断"。
assert.equal(splitConcatenatedJson('{"a":1} broken').kind, 'invalid');
assert.equal(splitConcatenatedJson('hello').kind, 'invalid');
assert.equal(splitConcatenatedJson('}{"a":1}').kind, 'invalid');
assert.equal(splitConcatenatedJson('').kind, 'invalid');
// 动作后面的散文仍然拒绝：日志里 635 条响应从未出现过这种形态，而"散文在前"的
// 处理方式此前已定为只靠指令约束、不加解析器兜底，这里不扩大容错范围。
rejects('{"action":"end_turn"} 以上完成', '后置散文');

// ---------- A2. steps 数组被提前闭合：删掉多余的闭合符，把后面的步骤并回数组 ----------

// 真实原文逐条回放。router 这条是它连续被拒三次的那一轮：update_plan 的参数写完后
// 多了一个 }，把 steps 数组关掉，后面的 delegate_task 落在了数组外。
{
    const { action, notes } = parse(sample('router/5b49707a r16'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan', 'delegate_task'], '数组外的步骤并回来了');
    assert.equal(action.steps[1].args.recipient, 'builder_4', '并回的步骤参数原样保留');
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /steps 数组被提前闭合/);
    assert.match(notes.warnings[0], /已删除该闭合符并把其后的步骤并回 steps 数组/);
    assert.equal(notes.followUp, undefined);
}
{
    // 数组外是 5 个施工步骤：以前整条作废，只取第一个动作则会把这 5 步静默丢掉。
    const { action } = parse(sample('arch_1/774e2e3c r14'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan', 'place_rectangle', 'place_rectangle', 'place_rectangle', 'place_rectangle', 'inspect_part']);
    assert.deepEqual(action.steps[1].args.min, [-4, 4, -4]);
}
{
    // 多余的闭合符不一定在 update_plan 之后：这条是 observe_environment（tool 步骤）的参数后多了一个 }。
    const { action, notes } = parse(sample('arch_1/7ce6f3a7 r1'));
    assert.deepEqual(action.steps.map(step => step.name), ['observe_environment', 'broadcast']);
    assert.equal(notes.followUp, undefined);
    assert.equal(notes.warnings.length, 1);
}
// 日志里全部 12 条可修复响应的形态，fixture 收录了其中 9 条：[原文, 并回后的步骤, 顺延的顶层动作, warning 条数]。
const REPAIRED = [
    ['router/5b49707a r16', ['update_plan', 'delegate_task'], null],
    ['arch_1/774e2e3c r14', ['update_plan', 'place_rectangle', 'place_rectangle', 'place_rectangle', 'place_rectangle', 'inspect_part'], null],
    ['entry/46759228 r1', ['update_plan', 'delegate_site', 'delegate_site', 'delegate_site'], 'wait_for_team'],
    ['arch_3/dd1e6a5f r4', ['send_message'], 'end_turn'],
    ['builder_2/9091fdaf r9', ['update_plan', 'move_to'], 'wait_for_team'],
    ['arch_1/7ce6f3a7 r1', ['observe_environment', 'broadcast'], null],
    ['relay_1/6c2e2f2a r1', ['update_plan', 'inspect_build'], null],
    ['entry/74bc77d7 r1', ['update_plan', 'delegate_site', 'delegate_site', 'delegate_site', 'update_plan'], 'wait_for_team'],
    ['designer/ee81e2e9 r5', ['update_plan', 'delegate_task'], null]
];
for (const [source, steps, followUp] of REPAIRED) {
    const { action, notes } = parse(sample(source));
    assert.deepEqual(action.steps.map(step => step.name), steps, source + '：数组外的步骤按原顺序并回');
    assert.equal(notes.followUp?.action ?? null, followUp, source);
    // 有顶层动作时是两条说明：修复说明 + 顺延说明。
    assert.equal(notes.warnings.length, followUp ? 2 : 1, source);
    assert.match(notes.warnings[0], /steps 数组被提前闭合/, source);
    // 确定性：修复函数返回文本；修复后的文本本身就是合法 batch，再解析不经过括号修复。
    const fixed = repairEarlyClosedSteps(sample(source));
    assert.equal(typeof fixed, 'string', source + ' 应可修复');
    const plain = parse(fixed);
    assert.equal(plain.action.action, 'batch');
    assert.equal((plain.notes.warnings ?? []).some(warning => /提前闭合/.test(warning)), false, source + ' 修复后不再有括号错误');
    assert.equal(plain.notes.followUp?.action ?? null, followUp, source + ' 顺延结果与直接解析一致');
    // 并回的步骤要真正进入执行：修复后的动作与直接解析的动作完全相同。
    assert.deepEqual(plain.action, action, source);
}
// 删一个闭合符不够的，不修。修复函数返回 null，parseAction 按原样拒绝，
// 两者对同一份输入的结论必须一致——不能"声称修好了"随后又被拒。
for (const source of [
    'entry/74bc77d7 r3',       // "patch":false} 被写到了数组层级，孤儿是残片而不是步骤
    'builder_2/edac6865 r8',   // "patch":true} 同上
    'designer/a29dd254 r2',    // 坐标数组里多了一个 }
    'arch_1/8cb3e954 r4',      // design_blueprint 的调用：该写 } 的地方写了 ]
    'builder_1/08687baf r9',   // {"batch":{"steps":[…]}} 单键信封，不是括号错误
    'builder_2/9091fdaf r1'    // steps 数组提前闭合后，数组外是 9 个步骤加一个多余的 ]
]) {
    assert.equal(repairEarlyClosedSteps(sample(source)), null, source + ' 不应被修复');
    assert.throws(() => parseAction(sample(source)), error => error.code === 'INVALID_DECISION', source + ' 仍应被拒绝');
}
// 构造边界：只在"被提前关掉的确实是 steps 数组"时才修。
{
    const update = { name: 'update_plan', args: { patch: true, steps: [{ id: 'p1', status: 'done', evidence: 'v' }] } };
    const inspect = { name: 'inspect_build', args: {} };
    const early = steps => '{"action":"batch","steps":[' + steps.map(step => JSON.stringify(step)).join(',') + ']}';
    // 1) update_plan 的 args 之后多一个 }（与真实样本一致）
    const broken = early([update, inspect]).replace('"evidence":"v"}]}', '"evidence":"v"}]}}');
    assert.notEqual(broken, early([update, inspect]), '构造的输入确实带有多余的闭合符');
    assert.throws(() => JSON.parse(broken), SyntaxError, '输入本身确实是坏 JSON：不靠容错就解析不了');
    const { action, notes } = parse(broken);
    assert.deepEqual(action, { action: 'batch', steps: [update, inspect] });
    assert.match(notes.warnings[0], /steps 数组被提前闭合/);
    // 2) 多余的闭合符出现在别处（不是关掉 steps 数组）→ 不修
    const elsewhere = '{"action":"batch","steps":[' + JSON.stringify(inspect) + '],"description":"a"}b"}';
    assert.equal(repairEarlyClosedSteps(elsewhere), null);
    // 3) 并回去的步骤里有非法参数 → 不修：不能因为修复而放过一个坏步骤
    const badStep = early([update, { name: 'place_block', args: { position: [0, 0], block: 'stone' } }])
        .replace('"evidence":"v"}]}', '"evidence":"v"}]}}');
    assert.equal(repairEarlyClosedSteps(badStep), null);
    assert.throws(() => parseAction(badStep), error => error.code === 'INVALID_DECISION');
    // 对照：同样的括号错误，只把参数改成合法，就会被修复——说明上面被拒是因为参数。
    const goodStep = early([update, { name: 'place_block', args: { position: [0, 0, 0], block: 'stone' } }])
        .replace('"evidence":"v"}]}', '"evidence":"v"}]}}');
    assert.deepEqual(parse(goodStep).action, { action: 'batch', steps: [update, { name: 'place_block', args: { position: [0, 0, 0], block: 'stone' } }] });
    // 4) 合法输入不受影响：修复函数对合法 batch 返回 null
    assert.equal(repairEarlyClosedSteps(early([update, inspect])), null);
    assert.equal(repairEarlyClosedSteps(''), null);
    assert.equal(repairEarlyClosedSteps('[1,2]'), null);
}
// 合法响应仍然不产生修复说明。
for (const text of [JSON.stringify(inspectAction), batch([inspect]), '```json\n' + JSON.stringify(inspectAction) + '\n```']) {
    assert.deepEqual(parse(text).notes, {});
}

// ---------- B. batch.steps 里的顶层动作：挪到 batch 之后 ----------

// 真实样本逐条回放。
{
    // wait_for_team 是日志里最高频的一个（17 次），而且不一定在末尾：
    // 这条样本里它后面还有 7 个 claim_part，必须全部保留且顺序不变。
    const { action, notes } = parse(sample('lead/ffb6ccd6 r12'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan', ...Array(7).fill('claim_part')]);
    assert.equal(notes.followUp.action, 'wait_for_team');
    assert.match(notes.followUp.reason, /等待第14层完成/);
    assert.equal(notes.warnings.length, 1);
    assert.match(notes.warnings[0], /wait_for_team 已移出 batch\.steps/);
    // 解析时还不知道 batch 会不会成功，所以这条说明陈述条件，不预言结果。
    assert.match(notes.warnings[0], /仅当 batch 全部成功时/);
    assert.match(notes.warnings[0], /中途失败则不执行/);
    assert.doesNotMatch(notes.warnings[0], /将在 batch 全部成功后/, '不能承诺一个可能不会发生的执行');
}
{
    const { action, notes } = parse(sample('lead/ffb6ccd6 r11'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan']);
    assert.equal(notes.followUp.action, 'wait_for_team');
}
{
    // reason 是可选字段：没有它也能拆出。
    const { action, notes } = parse(sample('arch_1/774e2e3c r10'));
    assert.deepEqual(action.steps.map(step => step.name), ['claim_part']);
    assert.deepEqual(notes.followUp, { action: 'wait_for_team' });
}
{
    // builder_2 把这条原样重发了三次并触发熔断：update_plan 标记全部完成后交付。
    const { action, notes } = parse(sample('builder_2/682f99d8 r3'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan']);
    assert.equal(notes.followUp.action, 'complete_task');
    assert.match(notes.followUp.summary, /pyr-north 全部完成/);
}
{
    // 交付在 move_to 之后：模型想先移出施工区再交付，顺延执行正好保序。
    const { action, notes } = parse(sample('builder_1/314c1e71 r6'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan', 'move_to']);
    assert.equal(notes.followUp.action, 'complete_task');
}
{
    const { action, notes } = parse(sample('arch_3/38c4a6f3 r1'));
    assert.deepEqual(action.steps.map(step => step.name), ['send_message']);
    assert.deepEqual(notes.followUp, { action: 'end_turn' });
}
{
    const { action, notes } = parse(sample('lead/65381792 r18'));
    assert.equal(action.action, 'batch');
    assert.equal(notes.followUp.action, 'finish');
    assert.ok(Array.isArray(notes.followUp.requirementReview), 'finish 的参数原样保留');
}
// 同一条响应同时有两种毛病：多余闭合符 + 顶层动作。
{
    const { action, notes } = parse(sample('builder_2/77c219b8 r9'));
    assert.deepEqual(action.steps.map(step => step.name), ['update_plan']);
    assert.equal(notes.followUp.action, 'complete_task');
    assert.equal(notes.warnings.length, 2);
    assert.match(notes.warnings[0], /多余的闭合括号/);
    assert.match(notes.warnings[1], /complete_task 已移出 batch\.steps/);
}
// update_plan 本就是 batch 的合法步骤（日志里出现了 120 次，全部正常执行）：不拆、不告警。
{
    const patch = { name: 'update_plan', args: { patch: true, steps: [{ id: 's1', status: 'done', evidence: 'observed' }] } };
    const { action, notes } = parse(batch([inspect, patch]));
    assert.deepEqual(action.steps, [inspect, patch]);
    assert.deepEqual(notes, {});
}
// 拆出的动作按它自己的顶层 schema 完整校验：缺必填字段时整条 batch 仍在执行前被拒。
assert.throws(() => parseAction(batch([inspect, { name: 'complete_task', args: {} }])),
    error => error.code === 'INVALID_DECISION' && error.field === 'steps[1].summary');
assert.throws(() => parseAction(batch([inspect, { name: 'finish', args: { summary: 'x' } }])),
    error => error.code === 'INVALID_DECISION' && error.field === 'steps[1].requirementReview');
assert.throws(() => parseAction(batch([inspect, { name: 'wait_for_user', args: { reason: 'a' }, summary: 'b' }])),
    error => error.code === 'INVALID_DECISION' && error.field === 'steps[1]', '参数不能同时出现在 args 和步骤顶层');
// 拆出之后，batch 里其余步骤仍然整体校验：后面有非法步骤时前面也不执行。
assert.throws(() => parseAction(batch([{ name: 'send_message', args: { text: 'must not be sent yet' } },
    { name: 'inspect_build', args: { invented: true } }, { name: 'complete_task', args: { summary: 'x' } }])),
    error => error.code === 'INVALID_ARGUMENT' && error.field === 'steps[1].args.invented');
// 多个顶层动作：只执行第一个，其余如实告知未执行。
{
    const { action, notes } = parse(batch([inspect, { name: 'wait_for_team', args: { reason: 'a' } }, { name: 'complete_task', args: { summary: 'b' } }]));
    assert.deepEqual(action.steps, [inspect]);
    assert.equal(notes.followUp.action, 'wait_for_team');
    assert.ok(notes.warnings.some(warning => /complete_task 不能与 wait_for_team 同轮执行/.test(warning)));
}
// 只有顶层动作、没有 tool 步骤：batch 只是个多余的包装，它就是那个动作。
{
    const { action, notes } = parse(batch([{ name: 'complete_task', args: { summary: 'x' } }]));
    assert.deepEqual(action, { action: 'complete_task', summary: 'x' });
    assert.deepEqual(notes, {});
    const bare = parse(batch([{ name: 'wait_for_team' }]));
    assert.deepEqual(bare.action, { action: 'wait_for_team' });
    // 包装里其余的顶层动作同样要校验，不能因为被提升而漏掉。
    assert.throws(() => parseAction(batch([{ name: 'end_turn' }, { name: 'complete_task' }])),
        error => error.code === 'INVALID_DECISION' && error.field === 'steps[1].summary');
}
// 不在名单里的名字保持原有行为：wait_for_blackboard 是 tool，仍由 loop 拒绝单独调用之外的情况。
{
    const { action, notes } = parse(batch([inspect, { name: 'wait_for_blackboard', args: {} }]));
    assert.deepEqual(action.steps.map(step => step.name), ['inspect_build', 'wait_for_blackboard']);
    assert.deepEqual(notes, {});
}
assert.throws(() => parseAction(batch([{ name: 'not_a_tool', args: {} }])), error => error.code === 'INVALID_DECISION' && error.field === '$.steps[0].name');
assert.throws(() => parseAction(batch([{ summary: 'x', requirementReview: [] }])), error => error.code === 'INVALID_DECISION' && error.field === '$.steps[0].name',
    '没有 name 的裸步骤不会被当成 finish');

// ---------- C. 执行层：followUp 走该动作自己的执行体，闸门原样生效 ----------

// 与 test-team-actions 的 pyramid 死锁用例相同的最小 worker 夹具。
// 计划步骤按脚本自动预置：真实样本用 update_plan {patch:true} 引用的是当时 run 里
// 已存在的步骤（p9、pv、l1-build…）。夹具把它们都恢复成 pending，由样本自己标成 done，
// 再交付——和当时的起始状态一致。planIds 可显式覆盖。
function worker(script, { coordination = false, withTask = true, placed = true, planIds } = {}) {
    // 脚本里没有任何 patch 时预置一个通用步骤 s1。
    const patched = new Set();
    for (const text of script) {
        let parsed; try { parsed = JSON.parse(text); } catch { continue; }
        const steps = parsed.action === 'batch' ? parsed.steps : [{ name: parsed.action, args: parsed }];
        for (const step of steps) if (step.name === 'update_plan' && step.args?.patch === true) {
            for (const item of step.args.steps ?? []) patched.add(item.id);
        }
    }
    const ids = planIds ?? (patched.size ? [...patched] : ['s1']);
    const assignment = { version: 1, dimension: 'overworld',
        blueprint: compileBlueprint({ shapes: [{ kind: 'point', at: [0, 0, 0], part: 'base', block: 'stone' }] }, [0, 0, 0]) };
    const blocks = new Map(placed ? [['0,0,0', 'stone']] : []);
    const calls = [];
    const controller = createBuildingLoop({ world: {
        read: pos => blocks.get(pos.join(',')) ?? 'air',
        snapshot: () => ({ dimension: 'overworld', position: [0, 0, 4], gameMode: 'creative' }), async prepare() {},
        // 真实样本里有 move_to / fly_to：夹具里视为可达，这样 batch 能走到全部成功。
        async moveTo() { return true; }, async flyTo() { return true; }
    }, model: { async sendRequest(turns) { calls.push(turns); return script.shift() ?? JSON.stringify({ action: 'blocked', reason: '脚本结束' }); } },
        async save() {},
        team: { self: 'builder_1', runtime: true, spec: () => ({ coordination: 'relationships', agents: {}, edges: [] }),
            async refresh(job) { job.teamContext = { tasks: [] }; }, async save() {} } });
    controller.restore({ version: 1, kind: 'building-loop', id: 'tolerance-run', teamRunId: 'tolerance-run',
        request: '底层交付', owner: 'tester', origin: [0, 0, 0], dimension: 'overworld', status: 'waiting_user',
        messages: [{ role: 'user', from: 'tester', content: '底层交付' }], clarifications: [],
        teamEvents: [], teamFeed: [], assignment, assignmentVersion: 1, design: { origin: [0, 0, 0] },
        ...(withTask ? { teamTask: { id: 'pyr-b1', partIds: ['part-1'], from: 'lead', success: '1 格',
            scope: { positions: [[0, 0, 0]] }, workScope: { positions: [[0, 0, 0]] } } } : {}),
        ...(coordination ? { teamCoordination: true } : {}),
        plan: { requirements: [{ id: 'goal', description: '底层交付' }],
            steps: ids.map(id => ({ id, title: '步骤 ' + id, success: '已现场核验', depends_on: [], status: 'pending', evidence: '' })) },
        placed: placed ? { '0,0,0': 'stone' } : {}, removed: {}, events: [], modelRequests: 0, decisions: 0, elapsedMs: 0,
        placementAttempts: 1, demolitionAttempts: 0, removalCount: 0 });
    return { controller, calls, planIds: ids };
}
const planDone = JSON.stringify({ action: 'update_plan', steps: [{ id: 's1', title: '施工', success: '1 格验收', status: 'done', evidence: 'inspect verified' }] });
const trail = events => events.filter(event => event.kind !== 'user').map(event => [event.kind, event.name, event.output?.status]);
const decisionErrors = events => events.filter(event => event.kind === 'feedback' && event.name === 'decision_error');

// 真实原文直接进执行层：builder_2 的 [update_plan(patch p9/pv → done), complete_task]
// 一次请求完成交付。日志里它为同一个意图原样重发了三次并熔断。
{
    const { controller, planIds } = worker([sample('builder_2/682f99d8 r3')]);
    assert.deepEqual(planIds, ['p9', 'pv'], '夹具按样本里的 patch 自动预置计划步骤，不多不少');
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'completed');
    assert.match(result.summary, /pyr-north 全部完成/);
    assert.deepEqual(trail(events), [
        ['decision', 'batch', 'selected'], ['tool', 'update_plan', 'planned'], ['feedback', 'batch', 'completed'],
        ['decision', 'complete_task', 'selected'], ['feedback', 'complete_task', 'completed']
    ], '事件序列与模型分两步提交时完全一致');
    assert.equal(decisionErrors(events).length, 0, '不再产生 decision_error');
    assert.equal(events.filter(event => event.kind === 'decision').length, 2, 'batch 与交付合计只占一次模型请求');
    assert.equal(controller.snapshot().plan.steps.every(step => step.status === 'done'), true, '样本里的 patch 确实生效后才交付');
}
// builder_1 的形态：先 move_to 移出施工区，再交付。顺延执行保持了它写的顺序。
{
    const { controller } = worker([sample('builder_1/314c1e71 r6')]);
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'completed');
    assert.deepEqual(events.filter(event => event.kind === 'tool').map(event => event.name), ['update_plan', 'move_to'], 'batch 的步骤先于交付执行');
    assert.equal(events.at(-1).name, 'complete_task');
}
// 多余闭合符 + 顶层动作同时出现（真实原文）：两种容错一起生效。
{
    const { controller } = worker([sample('builder_2/77c219b8 r9')], { planIds: ['s3', 's4'] });
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'completed');
    assert.deepEqual(events.find(event => event.kind === 'feedback' && event.name === 'batch').output.warnings, [
        '响应末尾有多余的闭合括号，已忽略；只提交一个完整的 JSON 对象',
        'complete_task 已移出 batch.steps：仅当 batch 全部成功时才作为独立动作执行，batch 中途失败则不执行；wait/complete/finish/end_turn 请单独提交，不要写进 steps'
    ]);
}
// batch 中途失败：不交付，并明确告知 followUp 没执行；模型下一轮重新决策。
{
    const { controller } = worker([planDone, batch([{ name: 'inspect_part', args: { partId: 'missing-part' } }, { name: 'complete_task', args: { summary: 'x' } }]),
        JSON.stringify({ action: 'complete_task', summary: '重试后交付' })]);
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'completed');
    assert.equal(result.summary, '重试后交付', '失败的 batch 没有交付，由后续的独立动作完成');
    const failed = events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.equal(failed.output.status, 'blocked');
    assert.deepEqual(failed.output.deferred, { action: 'complete_task', executed: false, reason: 'batch 未全部成功，未执行 complete_task' });
    assert(Array.isArray(failed.output.warnings), 'batch 失败时也回传容错说明');
    // failed 这条 batch 反馈之后，下一个 decision 是模型重试的独立 complete_task，而不是被自动执行的 followUp。
    const after = events.slice(events.indexOf(failed) + 1);
    assert.deepEqual(after.filter(event => event.kind === 'decision').map(event => event.name), ['complete_task']);
    assert.deepEqual(after.find(event => event.kind === 'decision').input, { action: 'complete_task', summary: '重试后交付' });
}
// followUp 走 complete_task 自己的执行体：计划未完成时被它自己的闸门拒绝，batch 的结果不丢。
{
    const { controller } = worker([batch([checklist, { name: 'complete_task', args: { summary: 'x' } }])]);
    await controller.resume();
    const events = controller.snapshot().events;
    const [batchFeedback, delivery] = events.filter(event => event.kind === 'feedback' && ['batch', 'complete_task'].includes(event.name));
    assert.equal(batchFeedback.output.status, 'completed', 'batch 的步骤都成功了，结果照常落盘');
    assert.equal(delivery.output.status, 'error');
    assert.match(delivery.output.message, /子任务计划仍有未完成步骤/);
    assert.deepEqual(delivery.output.rejectedAction, { action: 'complete_task' }, '错误归属于被拒的那个动作');
}
// 协调回合：在任何步骤执行之前就拒绝，不留下副作用。
{
    const { controller } = worker([batch([{ name: 'inspect_build', args: {} }, { name: 'complete_task', args: { summary: 'x' } }])], { coordination: true });
    await controller.resume();
    const events = controller.snapshot().events.filter(event => event.kind !== 'user');
    // 没有 decision(selected) 事件：闸门在动作落盘之前就拦下了，更没有任何 tool 事件。
    // 其后的 decision/feedback 是夹具脚本的下一条响应（blocked），不是被自动执行的 followUp。
    assert.deepEqual(events.map(event => event.kind), ['feedback', 'decision', 'feedback'], '没有任何步骤被执行');
    assert.deepEqual(events.filter(event => event.kind === 'decision').map(event => event.name), ['blocked']);
    const rejected = events[0];
    assert.equal(rejected.output.status, 'error');
    assert.match(rejected.output.message, /协调回合.*complete_task/);
    assert.equal(rejected.output.deferred, undefined, '没有被"顺延执行"这回事');
}
// wait_for_team：范围还没完工时正常进入等待。
{
    const { controller } = worker([sample('lead/ffb6ccd6 r11')], { placed: false });
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'waiting_team');
    const wait = events.find(event => event.kind === 'feedback' && event.name === 'wait_for_team');
    assert.equal(wait.output.status, 'waiting_team');
    assert.match(wait.output.reason, /等待任务事件/, '模型写的 reason 原样生效');
    assert.equal(decisionErrors(events).length, 0);
}
// wait_for_team 自己的守卫照常生效：同一份原文，在范围已全部验收时拒绝等待并指路 complete_task。
// followUp 没有绕过任何一道闸门。
{
    const { controller } = worker([sample('lead/ffb6ccd6 r11')]);
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.equal(result.status, 'blocked');
    assert.deepEqual(events.find(event => event.kind === 'feedback' && event.name === 'batch').output.status, 'completed', 'batch 本身成功了');
    const wait = events.find(event => event.kind === 'feedback' && event.name === 'wait_for_team');
    assert.equal(wait.output.status, 'error');
    assert.match(wait.output.message, /请直接 complete_task 结束本任务/);
    assert.deepEqual(wait.output.rejectedAction, { action: 'wait_for_team' }, '错误归属于 wait_for_team，而不是 batch');
}
// 协调回合的 [send_message, end_turn]：消息没发出去就不会结束回合。
{
    const { controller } = worker([batch([{ name: 'send_message', args: { text: '同意你的提议', recipient: 'lead' } }, { name: 'end_turn', args: {} }])],
        { coordination: true, withTask: false });
    await controller.resume();
    const events = controller.snapshot().events;
    const feedback = events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.equal(feedback.output.status, 'blocked');
    assert.equal(feedback.output.deferred.executed, false);
    assert.equal(feedback.output.deferred.action, 'end_turn');
    assert(!events.some(event => event.kind === 'decision' && event.name === 'end_turn'), 'end_turn 没有被执行');
    // 协调回合的 batch 允许 end_turn 作为 followUp；拒绝它的是 send_message 的失败，不是协议闸门。
    assert.deepEqual(events.find(event => event.kind === 'decision' && event.name === 'batch').input.steps.map(step => step.name), ['send_message']);
}
// 容错说明到达模型：落在反馈上，并出现在下一轮请求的上下文里；每条只回传一次。
{
    const { controller, calls } = worker([batch([checklist]) + '}']);
    await controller.resume();
    const feedback = controller.snapshot().events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.match(feedback.output.warnings[0], /多余的闭合括号/);
    assert.equal(calls.length, 2, '被容错的这一轮照常执行，之后才轮到下一条脚本');
    assert.match(JSON.stringify(calls[1]), /多余的闭合括号/, '下一轮模型请求能看到这条说明');
}
{
    const appended = JSON.stringify({ name: 'observe_environment', args: { region: { min: [0, 0, 0], max: [4, 0, 4] } } });
    const { controller, calls } = worker([batch([checklist]) + '\n' + appended]);
    await controller.resume();
    const feedback = controller.snapshot().events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.match(feedback.output.warnings[0], /追加了 1 个 JSON 对象.*tool:observe_environment/);
    assert.match(JSON.stringify(calls[1]), /追加了 1 个 JSON 对象/);
}
{
    const { controller } = worker([sample('builder_2/682f99d8 r3')]);
    await controller.resume();
    const [batchFeedback, delivery] = controller.snapshot().events.filter(event => event.kind === 'feedback' && ['batch', 'complete_task'].includes(event.name));
    assert.match(batchFeedback.output.warnings[0], /complete_task 已移出 batch\.steps/);
    assert.equal(delivery.output.warnings, undefined, 'followUp 的反馈不重复带 batch 的说明');
}
// 容错解析出的动作执行失败时，说明同样回传（它是关于响应写法的事实，与执行结果无关）。
{
    const { controller } = worker([JSON.stringify({ action: 'tool', name: 'inspect_part', args: { partId: 'missing-part' } }) + '}']);
    await controller.resume();
    const feedback = controller.snapshot().events.find(event => event.kind === 'feedback' && event.name === 'inspect_part');
    assert.notEqual(feedback.output.status, 'completed');
    assert.match(feedback.output.warnings[0], /多余的闭合括号/);
}
// 协议错误不走容错：不产生 warning，且计入连续协议错误。
{
    const { controller } = worker([batch([inspect, { name: 'complete_task', args: {} }])]);
    const result = await controller.resume();
    const events = controller.snapshot().events;
    const errors = decisionErrors(events);
    assert(errors.length >= 1, '缺 summary 的 complete_task 仍然是协议错误');
    assert.equal(errors[0].output.warnings, undefined);
    assert.match(errors[0].output.message, /缺少必填字段/);
}

// ---------- C2. 执行层：修复后的原文直接进 loop，数组外的步骤真正被执行 ----------

// relay_1 这条原文的 steps 数组在 update_plan 之后被提前闭合，inspect_build 落在数组外。
// 以前整条作废；现在两个步骤都执行，整轮只占一次模型请求。
{
    const { controller, calls, planIds } = worker([sample('relay_1/6c2e2f2a r1')]);
    assert.deepEqual(planIds, ['s1'], '这条是完整的 update_plan（不是 patch），夹具不需要预置它引用的步骤');
    await controller.resume();
    const events = controller.snapshot().events;
    assert.deepEqual(trail(events), [
        ['decision', 'batch', 'selected'], ['tool', 'update_plan', 'planned'], ['tool', 'inspect_build', 'completed'],
        ['feedback', 'batch', 'completed'], ['decision', 'blocked', 'selected'], ['feedback', 'blocked', 'blocked']
    ], '数组外的 inspect_build 真的执行了；其后是夹具脚本的下一条响应');
    assert.deepEqual(events.find(event => event.kind === 'decision' && event.name === 'batch').input.steps.map(step => step.name),
        ['update_plan', 'inspect_build'], '落盘的决策记录了并回后的完整步骤');
    const feedback = events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.equal(feedback.output.executed, 2);
    assert.equal(feedback.output.warnings.length, 1);
    assert.match(feedback.output.warnings[0], /steps 数组被提前闭合/);
    assert.match(JSON.stringify(calls[1]), /steps 数组被提前闭合/, '下一轮模型请求能看到修复说明');
    assert.equal(decisionErrors(events).length, 0, '不再产生 decision_error');
}
// 修复不绕过既有校验：并回的步骤里有不合法的内容时，仍然被原来的规则拒绝，且修复说明照常回传。
{
    // 这条原文并回 5 个施工步骤，但它的 update_plan 用 patch 追加了没带 title 的新步骤。
    const { controller } = worker([sample('arch_1/774e2e3c r14')]);
    const result = await controller.resume();
    const events = controller.snapshot().events;
    assert.notEqual(result.status, 'completed');
    const decision = events.find(event => event.kind === 'decision' && event.name === 'batch');
    assert.equal(decision.input.steps.length, 6, '括号错误已修复：6 个步骤都在数组里');
    const rejected = events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.equal(rejected.output.status, 'error');
    assert.match(rejected.output.message, /新步骤必须包含 title/, '拦下它的是既有的计划规则，不是括号');
    assert.match(rejected.output.warnings[0], /steps 数组被提前闭合/);
    assert(!events.some(event => event.kind === 'tool' && event.name === 'place_rectangle'), '没有任何施工步骤被执行');
}
// 修复后的 batch 中途失败：既有的"遇到第一个失败就停"照常生效。
{
    const { controller } = worker([sample('arch_1/7ce6f3a7 r1')]);
    await controller.resume();
    const feedback = controller.snapshot().events.find(event => event.kind === 'feedback' && event.name === 'batch');
    assert.deepEqual(feedback.output.steps.map(step => [step.name, step.status]), [
        ['observe_environment', 'ok'], ['broadcast', 'error']], '并回的 broadcast 执行了，因夹具没有消息通道而失败');
    assert.equal(feedback.output.status, 'blocked');
}

// ---------- D. 可选：本机有 bots/ 日志时，对全部历史响应做零回归断言 ----------
// bots/ 不入库；没有日志时这部分跳过，上面的固定样本仍然覆盖真实形态。
// 路径是 <repo>/bots：here 是 scripts/，只上一层。
const bots = join(here, '..', 'bots');
if (existsSync(bots)) {
    let replayed = 0, deferred = 0, repaired = 0;
    const forbidden = new Set(['warnings', 'followUp']);
    for (const agent of readdirSync(bots)) {
        const dir = join(bots, agent, 'builds');
        if (!existsSync(dir)) continue;
        for (const file of readdirSync(dir)) {
            if (!file.includes('.response-')) continue;
            let data;
            try { data = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { continue; }
            if (data.purpose !== 'decision' || typeof data.text !== 'string') continue;
            replayed++;
            let parsed;
            try { parsed = parse(data.text); } catch {
                // 被拒绝的响应，修复函数也必须认为不可修——两者结论不能相反。
                assert.equal(repairEarlyClosedSteps(data.text), null, file + ': 被拒绝的响应不应被修复函数接受');
                continue;
            }
            for (const key of forbidden) assert.equal(Object.hasOwn(parsed.action, key), false, file + ': 动作上不得出现内部字段 ' + key);
            if (parsed.notes.warnings?.some(warning => /steps 数组被提前闭合/.test(warning))) {
                repaired++;
                assert.equal(typeof repairEarlyClosedSteps(data.text), 'string', file + ': 应可修复');
            }
            if (parsed.notes.followUp) {
                deferred++;
                assert.ok(parsed.notes.warnings?.some(warning => /已移出 batch\.steps/.test(warning)), file);
            }
        }
    }
    // 2026-12-10 的日志：635 条响应里有 12 条属于"steps 数组被提前闭合"、31 条"顶层动作写进
    // batch.steps"，全部应被容错。下限只增不减：以后日志更多时这些数字只会更大。
    assert.ok(replayed >= 600, '本机日志应可回放，实际 ' + replayed + ' 条');
    assert.ok(repaired >= 12, '历史日志中 steps 数组被提前闭合的响应应全部被修复，实际 ' + repaired + ' / 回放 ' + replayed);
    assert.ok(deferred >= 31, '历史日志中 batch 内顶层动作应全部被容错，实际 ' + deferred + ' / 回放 ' + replayed);
    console.log('Whole-log replay: ' + replayed + ' responses, ' + repaired + ' bracket repairs, ' + deferred + ' deferred top-level actions.');
}

console.log('Action tolerance checks passed: ' + samples.length + ' verbatim log samples; appended objects and stray closing ' +
    'braces keep the first action with a warning, a prematurely closed steps array is repaired only when every step is valid, ' +
    'top-level actions inside batch steps run after the batch succeeds, malformed output is still rejected, ' +
    'and every gate still applies to the deferred action.');
