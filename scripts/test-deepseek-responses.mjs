import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekResponses } from '../src/models/deepseek_responses.js';
import { checkApiConnection } from '../src/building/api-check.js';
import { parseAction } from '../src/building/action-protocol.js';
import { nativeFunctions, extractNativeActions } from '../src/building/native-actions.js';

const previousFetch = globalThis.fetch, previousCwd = process.cwd();
const directory = await mkdtemp(join(tmpdir(), 'mindcraft-deepseek-'));
const model = Object.assign(Object.create(DeepSeekResponses.prototype), {
    modelName: 'deepseek-flash', provider: 'DeepSeek', key: 'fake-deepseek-credential',
    url: 'https://api.deepseek.com/responses', params: { reasoning: { effort: 'high' }, text: { format: { type: 'json_object' } }, max_output_tokens: 4096 }
});
const usage = { input_tokens: 90, output_tokens: 20, total_tokens: 110 };
try {
    process.chdir(directory);
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://api.deepseek.com/responses');
        assert.equal(options.headers.Authorization, 'Bearer fake-deepseek-credential');
        assert.equal(options.headers['x-openai-actor-authorization'], undefined);
        assert.equal(options.redirect, 'error');
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'deepseek-flash');
        assert.equal(body.max_output_tokens, 4096);
        assert.equal(body.text.format.type, 'json_object');
        assert.equal(body.reasoning.effort, 'high');
        assert.equal(body.stream, false);
        return { ok: true, status: 200, json: async () => ({ status: 'completed', output: [
            { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'private reasoning' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"status":"ok"}' }] }
        ], usage }) };
    };
    const reports = [];
    const passed = await checkApiConnection({ model, report: message => reports.push(message) });
    assert.equal(passed.ok, true);
    assert.equal(passed.tokenUsage.totalTokens, 110);
    const functions = nativeFunctions(['tool', 'batch', 'update_plan', 'wait_for_team'], ['delegate_task', 'send_message']);
    const action = { action: 'tool', name: 'send_message', args: { text: 'hello' } };
    const call = { type: 'function_call', name: 'send_message', arguments: JSON.stringify(action.args) };
    globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        assert.equal(body.reasoning.effort, 'none', 'forced tool_choice is rejected in DeepSeek thinking mode');
        assert.equal(body.text, undefined, 'do not combine text JSON mode and native calls');
        assert.equal(body.tool_choice, 'required');
        assert.deepEqual(body.tools, functions);
        assert(!body.tools.some(tool => ['submit_action', 'batch', 'tool'].includes(tool.name)));
        return { ok: true, status: 200, json: async () => ({ status: 'completed', output: [call], usage }) };
    };
    assert.deepEqual(parseAction(await model.sendRequest([{ role: 'user', content: 'test' }], 'JSON action', null,
        { purpose: 'decision', nativeFunctions: functions })), action);
    assert.equal(model.params.reasoning.effort, 'high', 'blueprint/startup parameters remain independent');
    assert.equal(model.params.text.format.type, 'json_object');
    {
        const healthyFetch = globalThis.fetch;
        const bodies = [], billed = [];
        globalThis.fetch = async (_url, options) => {
            const body = JSON.parse(options.body);
            bodies.push(body);
            const response = bodies.length === 1 ? {
                status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
                output: [call], usage: { output_tokens: 4096 }
            } : { status: 'completed', output: [call], usage };
            return { ok: true, status: 200, json: async () => response };
        };
        const decision = await model.sendRequest([], 'same decision', null, {
            purpose:'decision',nativeFunctions:functions,onUsage:value=>billed.push(value),
        });
        assert.deepEqual(parseAction(decision),action);
        assert.deepEqual(bodies.map(body=>body.max_output_tokens),[4096,8192]);
        assert.deepEqual(bodies[1],{...bodies[0],max_output_tokens:8192});
        assert.equal(billed.length,2,'truncated and complete responses are both accounted for');
        assert.equal(model.params.max_output_tokens,4096);
        globalThis.fetch = healthyFetch;
    }
    {
        const healthyFetch = globalThis.fetch;
        const calls = [];
        const retryingModel = Object.assign(Object.create(model), {
            async pauseBeforeRetry(ms) { assert(ms > 0); },
        });
        globalThis.fetch = async (...args) => {
            calls.push(args[1].body);
            if (calls.length === 1) throw new TypeError('connection reset');
            return healthyFetch(...args);
        };
        assert.deepEqual(parseAction(await retryingModel.sendRequest([], 'retry benchmark decision', null,
            { purpose:'decision',nativeFunctions:functions,retryNetwork:true })),action);
        assert.equal(calls.length,2);
        assert.equal(calls[0],calls[1],'retry the same read-only decision before executing tools');
        globalThis.fetch = healthyFetch;
    }
    // 共享黑板草稿与 design_blueprint 同样处理：预留推理+几何的输出预算、走 JSON 模式；
    // 截断恢复请求把 reasoning 关掉（run 75840a17 的根因就是这里只有 4096）。
    {
        let body;
        globalThis.fetch = async (url, options) => { body = JSON.parse(options.body);
            return { ok: true, status: 200, json: async () => ({ status: 'completed', output: [
                { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] }], usage }) }; };
        await model.sendRequest([{ role: 'user', content: 'x' }], 'JSON only', null, { purpose: 'blueprint_blackboard', retry: false });
        assert(body.max_output_tokens >= 8192, '黑板草稿预留输出预算，实际 ' + body.max_output_tokens);
        assert.equal(body.text.format.type, 'json_object', '黑板草稿走 JSON 模式');
        await model.sendRequest([{ role: 'user', content: 'x' }], 'JSON only', null,
            { purpose: 'blueprint_blackboard', blueprintRecovery: true, retry: false });
        assert.equal(body.reasoning.effort, 'none', '截断恢复关闭 reasoning');
        assert(body.max_output_tokens >= 8192);
    }
    assert.equal(JSON.parse(extractNativeActions({ output: [call, call] }, functions)).steps.length, 2);
    assert.throws(() => extractNativeActions({ status: 'incomplete', output: [call] }, functions));
    assert.throws(() => extractNativeActions({ output: [{ ...call, name: 'invented_tool' }] }, functions));
    const update = { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ steps: [{ id: 's1', title: 'Build', success: 'verified' }] }) };
    const dispatch = { type: 'function_call', name: 'delegate_task', arguments: JSON.stringify({ key: 'a', recipient: 'builder_1', partIds: ['part-1'], description: 'build', success: 'verified' }) };
    const mixed = JSON.parse(extractNativeActions({ output: [update, dispatch] }, functions));
    assert.deepEqual(mixed.steps.map(step => step.name), ['update_plan', 'delegate_task']);
    assert.deepEqual(JSON.parse(extractNativeActions({ output: [dispatch, update] }, functions)).steps.map(step => step.name), ['delegate_task', 'update_plan'], 'preserve returned order');
    assert.throws(() => extractNativeActions({ output: [dispatch, { ...update, arguments: '{' }] }, functions), error => !!error.rawResponse && error.field === 'calls[1].arguments');
    assert.throws(() => extractNativeActions({ output: [dispatch, { type: 'function_call', name: 'wait_for_team', arguments: '{"reason":"wait"}' }] }, functions), /单独调用/);
    assert.throws(() => extractNativeActions({ output: [{ ...call, arguments: '{"text":"hello","invented":true}' }] }, functions), error => error.code === 'INVALID_ARGUMENT');
    assert.throws(() => extractNativeActions({ output: [{ ...call, name: 'submit_action' }] }, functions));
    // 原生调用参数的括号容错：run 50d8f16e 的 update_plan 出现过"步骤对象提前闭合"
    // 和"末尾多一个 }"两种形态，9 条决策里 2 条整轮作废。单字符修复后必须通过 schema。
    const nativeSamples = JSON.parse(readFileSync(new URL('./fixtures/native-arguments.json', import.meta.url), 'utf8'));
    for (const sample of nativeSamples) {
        const notes = {};
        const repaired = JSON.parse(extractNativeActions({ status: 'completed', output: [
            { type: 'function_call', name: sample.name, arguments: sample.arguments }] }, functions, notes));
        assert.equal(repaired.action, 'update_plan', sample.source);
        assert.ok(Array.isArray(repaired.steps) && repaired.steps.length, sample.source + '：修复后是完整计划');
        assert.equal(notes.warnings.length, 1, sample.source + '：告诉模型参数被修正');
        assert.match(notes.warnings[0], /多\/少一个闭合符/);
    }
    {
        // 末尾多一个 }：补丁与 patch 标记原样保留。
        const plan = JSON.parse(extractNativeActions({ output: [{ type: 'function_call', name: 'update_plan',
            arguments: nativeSamples[1].arguments }] }, functions));
        assert.equal(plan.patch, true);
        assert.equal(plan.steps[0].status, 'done');
        // 步骤对象提前闭合：status/depends_on 归回该步骤，而不是漂在数组层。
        const early = JSON.parse(extractNativeActions({ output: [{ type: 'function_call', name: 'update_plan',
            arguments: nativeSamples[0].arguments }] }, functions));
        assert.deepEqual(early.steps.map(step => step.id + ':' + step.status),
            ['s1:running', 's2:pending', 's3:pending', 's4:pending', 's5:pending']);
    }
    // 修不好就不修：单个 } 的删补都通不过 schema 时仍然拒绝。
    assert.throws(() => extractNativeActions({ output: [{ type: 'function_call', name: 'update_plan',
        arguments: '{"steps":[{"id":"s1","title":"t","success":"s"}],"patch":"yes"}}' }] }, functions),
        error => error.code === 'INVALID_DECISION' && error.field === 'calls[0].arguments', '修完 schema 不合法仍然拒绝');
    // 多个修法都能成立时无法判断本意：保持拒绝（此处两个 } 都能删出一个合法对象）。
    assert.throws(() => extractNativeActions({ output: [{ type: 'function_call', name: 'wait_for_team',
        arguments: '{"reason":"a"}}{"reason":"b"}' }] }, functions), error => error.code === 'INVALID_DECISION');
    // 经真实适配器再走一遍：修复后的动作能解析，警告随 notes 返回（loop 会把它放进
    // 下一轮上下文）；日志里不出现密钥。
    {
        const fixedNotes = {};
        globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: 'completed',
            output: [{ type: 'function_call', name: 'update_plan', arguments: nativeSamples[1].arguments }], usage }) });
        const text = await model.sendRequest([{ role: 'user', content: 'test' }], 'JSON action', null,
            { purpose: 'decision', nativeFunctions: functions, notes: fixedNotes });
        const plan = parseAction(text);
        assert.equal(plan.action, 'update_plan');
        assert.equal(plan.patch, true);
        assert.equal(fixedNotes.warnings.length, 1);
        assert.match(fixedNotes.warnings[0], /多\/少一个闭合符/);
        assert(!JSON.stringify(fixedNotes).includes(model.key));
    }
    // Real failure pattern: native-looking DSML in the text channel is not an
    // actual function call, and argument-only text never grants an operation.
    const dsml = '[{"name":"delegate_task","args":{}}]</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
    assert.throws(() => extractNativeActions({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: dsml }] }] }, functions));
    assert.throws(() => parseAction(dsml));
    assert.throws(() => parseAction('{"recipient":"builder_1","partIds":["part-1"]}'));
    for (const [status, expected] of [[401, /鉴权失败/], [402, /余额不足/], [404, /模型不存在/], [429, /限流/]]) {
        globalThis.fetch = async () => ({ ok: false, status });
        const failed = await checkApiConnection({ model, report: message => reports.push(message) });
        assert.equal(failed.ok, false); assert.match(failed.reason, expected);
    }
    const logs = await readFile(join(directory, 'logs/api-usage.jsonl'), 'utf8');
    assert(!logs.includes(model.key));
    assert(!logs.includes('private reasoning'));
    assert(!reports.join().includes(model.key));
    console.log('DeepSeek Responses checks passed: request protocol, final JSON, usage, safe errors and credential-free logs.');
} finally {
    globalThis.fetch = previousFetch; process.chdir(previousCwd); await rm(directory, { recursive: true, force: true });
}
