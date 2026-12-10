import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTeamRuntime } from '../src/building/team-runtime.js';
import { createTeamClient } from '../src/building/team-client.js';
import { createBuildingLoop } from '../src/building/loop-agent.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { TEAM_PRESETS } from '../src/building/team-state.js';
import { CourseResponses } from '../src/models/course_responses.js';

const spec = TEAM_PRESETS.centralized(['lead', 'a', 'b']);
const assignment = { version: 1, dimension: 'overworld', blueprint: compileBlueprint({ shapes: [
    { kind: 'point', at: [0,0,0], block: 'stone' },
    { kind: 'point', at: [2,0,0], block: 'stone' }
] }, [0,0,0]) };
function setup(options = {}) {
    const runtime = createTeamRuntime({ spec, ...options });
    const sessions = Object.fromEntries(Object.keys(spec.agents).map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    call('lead', 'open_run', { id: 'recovery', request: 'two cakes', owner: 'tester', origin: [0,0,0], dimension: 'overworld' });
    call('lead', 'publish', { runId: 'recovery', previousVersion: 0, assignment, design: { origin: [0,0,0] } });
    const delegate = (key, recipient, partIds, dependsOn = []) => ({ runId: 'recovery', blueprintVersion: 1,
        key, recipient, partIds, dependsOn, description: 'build cake', success: 'verified' });
    return { runtime, sessions, call, delegate };
}
async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert(predicate(), 'timed out waiting for recovery');
}

// Reproduce: task fails -> advice starts a chat-only round -> idle budget ends
// the round -> leader reassigns the original ID -> production client claims it.
for (const manualPause of [false, true]) {
    const { runtime, call, delegate } = setup();
    const errors = [];
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = (message, callback) => {
        try {
            const result = call('a', message.method, message.args);
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, result })); callback?.();
        } catch (error) {
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, error: error.message })); callback?.();
        }
    };
    const client = createTeamClient({ name: 'a', spec, channel, onError: error => errors.push(error.message) });
    let failed = false, inCoordination = false;
    const controller = createBuildingLoop({ team: client, peers: client.peers, agentName: 'a', maxModelRequests: 2,
        save: async () => {},
        world: { snapshot: () => ({ dimension: 'overworld', position: [0,0,4], gameMode: 'creative' }),
            read: pos => pos.join() === '0,0,0' || pos[1] < 0 ? 'stone' : 'air' },
        model: { async sendRequest(turns, instructions, stop, { signal }) {
            const context = JSON.parse(turns[0].content);
            if (context.coordinationOnly) {
                inCoordination = true;
                assert.equal(context.team.assignment, null, 'chat must not revive expired work rights');
                if (manualPause) await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
                return JSON.stringify({ action: 'tool', name: 'list_peers', args: {} });
            }
            if (!failed) { failed = true; return JSON.stringify({ action: 'blocked', reason: 'inspection loop made no progress' }); }
            assert(context.team.agents.every(peer => typeof peer.canAcceptTask === 'boolean'));
            if (!context.plan.steps.length) return JSON.stringify({ action: 'update_plan', steps: [
                { id: 'check', title: 'verify existing stone', success: 'matches', status: 'done', evidence: 'world stone observed' }
            ] });
            return JSON.stringify({ action: 'complete_task', summary: 'existing target verified' });
        } }
    });
    try {
        const delegated = call('lead', 'delegate', delegate('cake-a', 'a', ['part-1']));
        const original = call('a', 'take_task');
        assert.equal((await controller.acceptTask(original)).status, 'blocked');
        assert.equal(runtime.snapshot().tasks[0].status, 'blocked');
        call('lead', 'message', { runId: 'recovery', recipient: 'a', text: 'inspect suggestions then build' });
        const event = call('a', 'inbox').find(item => item.kind === 'message');
        await controller.receiveTeamEvent(event);
        await until(() => inCoordination);
        if (manualPause) await controller.stop('paused');
        await until(() => controller.snapshot()?.result?.status === (manualPause ? 'paused' : 'blocked'));
        assert.equal(controller.canAcceptTask(), !manualPause);
        assert.equal(controller.snapshot().result.stopRequested, manualPause);
        call('a', 'ack', { ids: [event.id] });
        assert.throws(() => call('lead', 'delegate', delegate('cake-a', 'b', ['part-1'])), error =>
            error.message.includes(delegated.taskId) && error.message.includes('reassign_task'));
        // 覆盖语义：重叠委托不再被拒绝，只在 warning 里点名在途任务（此处指派给 b，避免干扰 a 的恢复链）。
        const overlap = call('lead', 'delegate', delegate('overlap', 'b', ['part-1']));
        assert.match(overlap.warning ?? '', new RegExp(delegated.taskId), 'overlap warning names the in-flight task');
        call('lead', 'reassign', { runId: 'recovery', taskId: delegated.taskId, recipient: 'a' });
        client.attach(controller);
        if (manualPause) {
            await new Promise(resolve => setTimeout(resolve, 1200));
            assert.equal(runtime.snapshot().tasks[0].attempt, 1);
            assert.equal(runtime.snapshot().tasks[0].status, 'queued');
            assert.equal(runtime.snapshot().agents.find(peer => peer.name === 'a').canAcceptTask, false);
            assert.equal(controller.status(), 'paused');
        } else {
            await until(() => runtime.snapshot().tasks[0].status === 'completed' && controller.canAcceptTask());
            assert.equal(runtime.snapshot().tasks[0].attempt, 2);
            assert.equal(runtime.snapshot().tasks[0].id, original.task.id);
            assert.notEqual(controller.snapshot().teamTask.token, original.task.token);
        }
        assert.deepEqual(errors, []);
        assert.equal(runtime.snapshot().runs[0].status, 'active');
    } finally { client.close(); runtime.close(); }
}

// voter_5, 2026-12-10 (run 5510e5ae): the lead's vote request started a
// coordination turn, the gateway answered HTTP 429 once, and the turn ended
// "blocked" with no vote. With the real adapter a single rejection is retried;
// the turn survives and the vote reaches the lead's inbox.
{
    const { runtime, call, sessions } = setup();
    const directory = await mkdtemp(join(tmpdir(), 'mindcraft-vote-retry-'));
    const originalFetch = globalThis.fetch, originalCwd = process.cwd();
    const originalWarn = console.warn;
    const warnings = [];
    // The production backoff would sleep 2s; record it instead of waiting.
    const pause = CourseResponses.prototype.pauseBeforeRetry;
    CourseResponses.prototype.pauseBeforeRetry = async function (ms, signal) { signal?.throwIfAborted(); };
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = (message, callback) => {
        try {
            const result = call('a', message.method, message.args);
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, result })); callback?.();
        } catch (error) {
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, error: error.message })); callback?.();
        }
    };
    const client = createTeamClient({ name: 'a', spec, channel });
    let requests = 0;
    try {
        process.chdir(directory);
        console.warn = (...parts) => warnings.push(parts.join(' '));
        // Same two decisions as the real voters in that run: send the vote,
        // then end_turn. The first request is what the gateway refused.
        const replies = [
            { action: 'tool', name: 'send_message', args: { recipient: 'lead', text: '【投票#1】A｜砂岩契合金字塔经典沙漠风格' } },
            { action: 'end_turn' }
        ];
        let decisions = 0;
        globalThis.fetch = async () => {
            requests++;
            if (requests === 1) return { ok: false, status: 429, headers: { get: () => null } };
            return { ok: true, status: 200, json: async () => ({ status: 'completed', output_text: JSON.stringify(replies[Math.min(decisions++, replies.length - 1)]),
                usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } }) };
        };
        const model = Object.assign(Object.create(CourseResponses.prototype), {
            modelName: 'offline-test', url: 'https://example.invalid/responses', params: {}, key: 'test-only'
        });
        const controller = createBuildingLoop({ team: client, peers: client.peers, agentName: 'a', maxModelRequests: 4,
            save: async () => {}, sendMessage: async () => ({ status: 'sent' }),
            world: { snapshot: () => ({ dimension: 'overworld', position: [0,0,4], gameMode: 'creative' }),
                read: pos => pos[1] < 0 ? 'stone' : 'air' },
            model
        });
        call('lead', 'message', { runId: 'recovery', recipient: 'a', text: '【征集投票#1】A：砂岩金字塔；B：石砖金字塔。请回投一票：A 或 B。' });
        const event = call('a', 'inbox').find(item => item.kind === 'message');
        assert.equal(await controller.receiveTeamEvent(event), true);
        // The turn runs on its own; receiveTeamEvent only acknowledges the event.
        await until(() => controller.snapshot()?.result);
        const result = controller.snapshot().result;
        assert.equal(result?.status, 'completed', 'a single HTTP 429 must not end the coordination turn: ' + result?.reason);
        // 1 refused request + the 2 decisions the turn really needed. The
        // refusal did not consume a decision: the retry answered the same one.
        assert.equal(requests, 3, 'the refused request was retried once');
        assert.equal(result.modelRequests, 2, 'the retry is not charged as an extra decision');
        assert.match(warnings[0], /HTTP 429.*自动重试（1\/3）/);
        const votes = call('lead', 'inbox').filter(item => item.kind === 'message' && /【投票#1】/.test(item.payload.text));
        assert.equal(votes.length, 1, 'the vote reaches the lead after the retry');
        assert.equal(controller.canAcceptTask(), true);
        const records = (await readFile(join(directory, 'logs/api-usage.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        assert.deepEqual(records.map(record => [record.http_status, record.attempt ?? 0]), [[429, 0], [200, 1], [200, 0]]);
    } finally {
        globalThis.fetch = originalFetch; console.warn = originalWarn; process.chdir(originalCwd);
        CourseResponses.prototype.pauseBeforeRetry = pause;
        client.close(); runtime.close();
        await rm(directory, { recursive: true, force: true });
    }
}

// lead/64cd80a1, 2026-12-10: the lead asked 7 voters, got 5 A votes, then
// waited on wait_for_user for voter_2 (kicked: server_full) and voter_5
// (HTTP 429). Nothing would ever wake it. With a bounded wait the client wakes
// the lead after the timeout and the decision it reads carries the tally.
{
    const voting = TEAM_PRESETS.voting();
    const voters = Object.keys(voting.agents).filter(name => name !== 'lead');
    const runtime = createTeamRuntime({ spec: voting });
    const sessions = Object.fromEntries(Object.keys(voting.agents).map(name => [name, runtime.connect(name)]));
    const call = (name, method, args = {}) => runtime.request(name, sessions[name], method, args);
    let clock = 1_700_000_000_000;
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = (message, callback) => {
        try {
            const result = call('lead', message.method, message.args);
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, result })); callback?.();
        } catch (error) {
            queueMicrotask(() => channel.emit('message', { type: 'team_response', id: message.id, error: error.message })); callback?.();
        }
    };
    const client = createTeamClient({ name: 'lead', spec: voting, channel, now: () => clock,
        coordinationWaitTimeoutMs: 60000, pollMs: 10 });
    const solicitation = '【征集投票#1】目标是在(22,-56,-12)附近空地建三层实心金字塔。A：砂岩金字塔；B：石砖金字塔。请回投一票：A 或 B。';
    // A lead that follows the preset instead of a fixed script: ask once; while
    // votes are outstanding, report progress to the player and wait (a wait
    // right after a teammate spoke is refused: "请先用 send_message 回复");
    // once the decision input carries the timeout note, announce the result.
    const seen = [];
    let announced = false;
    const model = { modelName: 'scripted-lead', async sendRequest(turns, instructions, stop, { signal }) {
        signal?.throwIfAborted();
        const context = JSON.parse(turns[0].content);
        seen.push(context);
        const input = turns[0].content;
        const messages = context.messages ?? [];
        const votes = messages.filter(message => message.role === 'user' && message.content.includes('【投票#1】')).length;
        if (messages.filter(message => message.role === 'assistant' && message.to?.startsWith('voter_')).length < voters.length)
            return JSON.stringify({ action: 'batch', steps: voters.map(name => ({ name: 'send_message', args: { recipient: name, text: solicitation } })) });
        // The note stays in the input; only the first decision that sees it announces.
        if (!announced && input.includes('【等队友超时】')) {
            announced = true;
            return JSON.stringify({ action: 'tool', name: 'send_message',
                args: { recipient: 'jiang', text: '【投票#1结果】A 得 5 票，B 得 0 票。采用 A，建砂岩三层金字塔。' } });
        }
        if (announced) return JSON.stringify({ action: 'wait_for_user', reason: '金字塔已按投票结果安排，等待玩家指示' });
        if (messages.at(-1)?.role === 'user')
            return JSON.stringify({ action: 'tool', name: 'send_message', args: { recipient: 'jiang', text: '【投票#1进度】已收到 ' + votes + ' 张票，继续等待。' } });
        return JSON.stringify({ action: 'wait_for_user', reason: '【等队友】正在等 7 名成员回投 A/B' });
    } };
    const controller = createBuildingLoop({ team: client, peers: client.peers, agentName: 'lead', maxModelRequests: 30,
        save: async () => {}, sendMessage: async () => ({ status: 'sent' }), model,
        world: { snapshot: () => ({ dimension: 'overworld', position: [22, -56, -12], gameMode: 'creative' }),
            read: pos => pos[1] < -56 ? 'stone' : 'air' } });
    client.attach(controller);
    const started = controller.start({ request: '找块空地，搭建一个三层金字塔', origin: [22, -56, -12], dimension: 'overworld', owner: 'jiang' });
    started.catch(() => {});
    const step = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
        await until(() => controller.snapshot()?.messages?.filter(message => message.role === 'assistant' && message.to?.startsWith('voter_')).length === voters.length);
        await step(30);
        // The 5 votes that really arrived, sent by the voters themselves through
        // the real inbox path (the sender is whoever calls the runtime).
        const runId = controller.snapshot().teamRunId;
        for (const name of voters.filter(name => !['voter_2', 'voter_5'].includes(name)))
            call(name, 'message', { runId, recipient: 'lead', text: '【投票#1】A｜砂岩契合金字塔经典沙漠风格。' });
        await until(() => controller.snapshot().messages.filter(message => message.role === 'user' && String(message.content).includes('【投票#1】A')).length === 5);
        // Let every arriving vote wake the lead (existing behaviour), then wait
        // until it has settled back into the coordination wait.
        let quiet = -1;
        for (let i = 0; i < 20 && quiet !== seen.length; i++) {
            quiet = seen.length;
            await step(150);
        }
        assert.equal(controller.status(), 'waiting_user', 'lead ended as ' + controller.status() + ': ' +
            JSON.stringify({ result: controller.snapshot()?.result?.reason, events: (controller.snapshot()?.events ?? []).slice(-8).map(e => e.kind + '/' + e.name + ':' + JSON.stringify(e.output?.message ?? e.output).slice(0, 160)) }));
        assert.match(controller.snapshot().result.reason, /^【等队友】/, 'the lead is waiting for the two missing votes');
        assert.equal(announced, false, 'while votes are still outstanding the lead does not settle');
        const before = seen.length;
        clock += 59999;
        await step(150);
        assert.equal(seen.length, before, 'one ms before the deadline nothing happens');
        assert.equal(announced, false);
        clock += 1;
        await until(() => announced);
        const woke = seen[before];
        assert(seen.length >= before + 1);
        assert.match(JSON.stringify(woke), /【等队友超时】/, 'the first decision after the deadline reads the timeout note');
        const note = JSON.stringify(woke);
        assert.match(note, /【等队友超时】/, 'the model reads that the wait timed out');
        assert.match(note, /A 5 票，B 0 票/, 'the tally is in the decision input');
        assert.match(note, /未回复：voter_2、voter_5/, 'it names who never answered');
        assert.match(note, /A 胜出/, 'and the outcome of the votes already cast');
        await step(400);
        assert.equal(controller.status(), 'waiting_user', 'after announcing, the lead waits for the player. events: ' +
            JSON.stringify((controller.snapshot()?.events ?? []).slice(-6).map(e => e.kind + '/' + e.name + ':' + String(e.output?.status ?? '') + ' ' + String(e.output?.message ?? e.output?.reason ?? '').slice(0, 80))));
        const result = controller.snapshot().messages.find(message => message.role === 'assistant' && message.to === 'jiang' &&
            String(message.content).startsWith('【投票#1结果】'));
        assert(result, 'the lead announced the result instead of waiting forever');
        assert.equal(controller.snapshot().messages.filter(message => message.role === 'user' && String(message.content).includes('【投票#1】A')).length, 5,
            'exactly the five votes that arrived were counted');
        // The timeout was announced once: the lead is not woken again for the same wait.
        const settled = seen.length;
        clock += 10 * 60000;
        await step(150);
        assert.equal(seen.length, settled, 'no further wakeup for an unchanged wait');
    } finally { client.close(); runtime.close(); }
}

// A queued task gets one actionable notice per assignment, not a model polling
// loop. Paused runs and genuine dependency waits do not consume the deadline.
{
    let clock = 0;
    const { runtime, call, delegate, sessions } = setup({ now: () => clock, leaseMs: 60000, taskClaimTimeoutMs: 1000 });
    try {
        assert.equal(call('lead', 'context', { runId: 'recovery' }).peers.find(p => p.name === 'a').canAcceptTask, false,
            'connected with unknown readiness is not ready');
        call('a', 'heartbeat', { status: 'paused', canAcceptTask: false });
        call('b', 'heartbeat', { status: 'completed', canAcceptTask: true });
        const a = call('lead', 'delegate', delegate('a', 'a', ['part-1']));
        call('lead', 'delegate', delegate('b', 'b', ['part-2'], [a.taskId]));
        const notices = () => call('lead', 'inbox').filter(e => e.kind === 'task_unclaimed');
        call('lead', 'pause_run', { runId: 'recovery' });
        clock += 5000; runtime.sweep(); assert.equal(notices().length, 0);
        call('lead', 'resume_run', { runId: 'recovery' }); runtime.sweep();
        clock += 999; runtime.sweep(); assert.equal(notices().length, 0);
        clock += 2; runtime.sweep();
        assert.equal(notices().length, 1);
        assert.equal(notices()[0].payload.taskId, a.taskId);
        assert.equal(notices()[0].payload.peer.canAcceptTask, false);
        clock += 2000; runtime.sweep(); assert.equal(notices().length, 1, 'no repeated wakeups');
        assert.equal(runtime.snapshot().tasks[0].attempt, 0, 'notice does not execute work');
        const reassigned = call('lead', 'reassign', { runId: 'recovery', taskId: a.taskId, recipient: 'b' });
        assert.equal(reassigned.recipient.canAcceptTask, true);
        assert.equal(runtime.snapshot().tasks[0].claimStalled, undefined);
        runtime.sweep(); clock += 1001; runtime.sweep();
        assert.equal(notices().length, 2, 'a new assignment has a fresh deadline');
        call('b', 'take_task');
        assert.equal(runtime.snapshot().tasks[0].claimStalled, undefined);
        // Offline recovery must not commandeer an explicitly paused teammate.
        runtime.disconnect('b', sessions.b);
        assert.equal(runtime.snapshot().tasks[0].to, 'b');
        assert.equal(runtime.snapshot().agents.find(p => p.name === 'a').canAcceptTask, false);
    } finally { runtime.close(); }
}
console.log('Team recovery checks passed: blocked/chat/reassign/claim, manual pause, readiness, duplicate guidance, bounded unclaimed notices, a vote turn surviving HTTP 429 and a vote wait that times out into a tally.');
