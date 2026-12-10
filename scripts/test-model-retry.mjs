import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { CourseResponses } from '../src/models/course_responses.js';

// Exercise the real adapter without sending requests or recording test usage in
// the project. The backoff wait is replaced on the instance, so no test here
// ever sleeps and the suite cannot slow down.
const originalFetch = globalThis.fetch;
const originalDirectory = process.cwd();
const originalRandom = Math.random;
const originalWarn = console.warn;
const directory = await mkdtemp(join(tmpdir(), 'mindcraft-api-retry-'));
const waits = [];
const model = Object.assign(Object.create(CourseResponses.prototype), {
    modelName: 'offline-test', url: 'https://example.invalid/responses', params: {}, key: 'test-only',
    async pauseBeforeRetry(ms, signal) {
        waits.push(ms);
        signal?.throwIfAborted();
    }
});
const usage = { input_tokens: 200, output_tokens: 50, total_tokens: 250 };
const ok = (text = '{"action":"end_turn"}') => ({ ok: true, status: 200, json: async () => ({ status: 'completed', output_text: text, usage }) });
const refused = (status, retryAfter) => ({ ok: false, status, headers: { get: name => name === 'retry-after' ? retryAfter ?? null : null } });
const options = { runId: 'retry-test' };
const logs = [];
let release;
const read = async () => (await readFile(join(directory, 'logs/api-usage.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);

// Each call returns the next scripted answer; the last one repeats.
const answers = list => {
    let calls = 0;
    globalThis.fetch = async () => list[Math.min(calls++, list.length - 1)];
    return () => calls;
};

try {
    process.chdir(directory);
    console.warn = (...parts) => logs.push(parts.join(' '));
    Math.random = () => 0.5;

    // voter_5, 2026-12-10: seven voters asked the gateway in the same second
    // and one answer was HTTP 429. A lone rejection must not end the turn.
    for (const status of [429, 500, 502, 503, 504]) {
        waits.length = 0;
        const calls = answers([refused(status), ok()]);
        assert.equal(await model.sendRequest([], 'test', null, { ...options, runId: 'recover-' + status }), '{"action":"end_turn"}');
        assert.equal(calls(), 2, 'HTTP ' + status + ' is retried once and then succeeds');
        assert.deepEqual(waits, [2000], 'one backoff: random=0.5 gives exactly the base delay');
    }

    // Backoff grows. At random=0.5 the jitter adds 50%.
    waits.length = 0;
    const calls = answers([refused(500), refused(500), refused(500), ok()]);
    assert.equal((await model.sendRequest([], 'test', null, options)), '{"action":"end_turn"}');
    assert.equal(calls(), 4);
    assert.deepEqual(waits, [2000, 4000, 8000], 'base doubles: 2s, 4s, 8s');

    // Jitter is symmetric: each wait lands between half and 1.5x the base.
    for (const [random, expected] of [[0, 1000], [0.999, 2998]]) {
        waits.length = 0;
        Math.random = () => random;
        answers([refused(500), ok()]);
        await model.sendRequest([], 'test', null, options);
        assert.equal(waits[0], expected, 'random=' + random);
    }
    Math.random = () => 0.5;

    // Retry-After is honoured for 429, but never makes the agent wait forever.
    waits.length = 0;
    answers([refused(429, '7'), ok()]);
    await model.sendRequest([], 'test', null, options);
    assert.equal(waits.length, 1);
    assert.equal(waits[0], 7000, 'server asked for 7s');
    waits.length = 0;
    answers([refused(429, '120'), ok()]);
    await model.sendRequest([], 'test', null, options);
    assert.equal(waits[0], 30000, 'a long Retry-After is capped at 30s');
    waits.length = 0;
    answers([refused(500, '7'), ok()]);
    await model.sendRequest([], 'test', null, options);
    assert.equal(waits[0], 2000, 'Retry-After does not lengthen a 5xx backoff');
    // A malformed Retry-After falls back to the backoff schedule.
    waits.length = 0;
    answers([refused(429, 'soon'), ok()]);
    await model.sendRequest([], 'test', null, options);
    assert.equal(waits[0], 2000);

    // Rejections that need a different remedy are reported on the first answer.
    for (const status of [400, 401, 402, 403, 404, 408, 409, 422, 501, 505]) {
        waits.length = 0;
        const calls = answers([refused(status)]);
        await assert.rejects(model.sendRequest([], 'test', null, { ...options, runId: 'fatal-' + status }),
            error => error.code === 'API_HTTP_ERROR' && error.httpStatus === status && error.retries === undefined);
        assert.equal(calls(), 1, 'HTTP ' + status + ' must not be retried');
        assert.equal(waits.length, 0);
    }

    // Timeouts and disconnects are not gateway rejections. A short local
    // deadline stands in for a gateway that never answers.
    waits.length = 0;
    let sent = 0;
    model.params = { request_timeout_ms: 25 };
    globalThis.fetch = async (_, { signal }) => new Promise((_, reject) => {
        sent++;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const keepAlive = setTimeout(() => {}, 1000);
    try {
        await assert.rejects(model.sendRequest([], 'test', null, { ...options, runId: 'timeout' }),
            error => error.code === 'API_TIMEOUT' && error.phase === 'awaiting_headers');
    } finally { clearTimeout(keepAlive); model.params = {}; }
    assert.equal(sent, 1, 'a timed-out request is not retried');
    sent = 0;
    globalThis.fetch = async () => { sent++; throw new Error('simulated network failure'); };
    await assert.rejects(model.sendRequest([], 'test', null, { ...options, runId: 'network' }), error => error.code === 'API_NETWORK_ERROR');
    assert.equal(sent, 1, 'a network failure is not retried');
    assert.equal(waits.length, 0);

    // A persistent outage stops after the last backoff and says how many
    // attempts were made, so the pause reason can tell the user.
    waits.length = 0; logs.length = 0;
    const outageCalls = answers([refused(503)]);
    await assert.rejects(model.sendRequest([], 'test', null, { ...options, runId: 'outage' }),
        error => error.code === 'API_HTTP_ERROR' && error.httpStatus === 503 && error.retries === 3 && error.phase === 'awaiting_headers');
    assert.equal(outageCalls(), 4, 'first request plus three retries');
    assert.deepEqual(waits, [2000, 4000, 8000]);
    assert.equal(logs.length, 3);
    assert.match(logs[0], /HTTP 503.*自动重试（1\/3）/);
    const outage = (await read()).filter(record => record.run_id === 'outage');
    assert.deepEqual(outage.map(record => record.attempt ?? 0), [0, 1, 2, 3], 'every attempt is logged on its own line');
    assert(outage.every(record => record.ok === false && record.error_code === 'API_HTTP_ERROR' && record.http_status === 503));

    // Usage and the answer come from the attempt that worked, exactly once.
    const reports = [];
    const recoveredCalls = answers([refused(429), ok()]);
    assert.equal(await model.sendRequest([], 'test', null, { ...options, onUsage: value => reports.push(value) }), '{"action":"end_turn"}');
    assert.equal(recoveredCalls(), 2);
    assert.deepEqual(reports, [usage]);

    // Callers that own their own retry loop opt out.
    waits.length = 0;
    const startupCalls = answers([refused(503), ok()]);
    await assert.rejects(model.sendRequest([], 'test', null, { ...options, runId: 'startup-opt-out', retry: false }),
        error => error.code === 'API_HTTP_ERROR' && error.httpStatus === 503 && error.retries === undefined);
    assert.equal(startupCalls(), 1, 'retry:false sends exactly one request');
    assert.equal(waits.length, 0);

    // Stopping the agent (stop button, disconnect, time limit) must never be
    // swallowed by a retry. All three moments surface the caller's own reason.
    // (a) cancelled while the first request is in flight.
    {
        const controller = new AbortController();
        // Resolves once the stubbed gateway has the request. Created before the
        // call: the adapter reaches fetch synchronously, before any assignment
        // made after sendRequest() would run.
        const inflight = new Promise(resolve => { release = resolve; });
        globalThis.fetch = (_, { signal }) => new Promise((_, reject) => {
            sent++;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            release();
        });
        sent = 0; waits.length = 0;
        const pending = model.sendRequest([], 'test', null, { ...options, runId: 'cancel-inflight', signal: controller.signal });
        // Attach the expectation first so a rejection can never go unhandled.
        const observed = assert.rejects(pending, error => error.message === 'Minecraft disconnected');
        await inflight;
        controller.abort(new Error('Minecraft disconnected'));
        await observed;
        assert.equal(sent, 1);
        assert.equal(waits.length, 0, 'no backoff after a cancellation');
    }
    // (b) cancelled during the backoff, after the gateway has already refused:
    // the wait ends at once with the caller's reason and the retry is never
    // sent. The cancellation is raised from inside the wait, so the case
    // reaches the pause itself rather than the earlier aborted-signal check.
    {
        const entered = new Promise(resolve => { release = resolve; });
        const waiting = Object.assign(Object.create(CourseResponses.prototype), {
            modelName: 'offline-test', url: 'https://example.invalid/responses', params: {}, key: 'test-only'
        });
        const controller = new AbortController();
        sent = 0;
        globalThis.fetch = async () => { sent++; return refused(429); };
        const pending = waiting.sendRequest([], 'test', null, { ...options, runId: 'cancel-backoff', signal: controller.signal });
        const observed = assert.rejects(pending, error => error.message === 'stopped during backoff' && error.code === undefined);
        // One macro task: by now the refusal has been handled and the real
        // pause is waiting on its timer.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sent, 1, 'the first request was sent');
        controller.abort(new Error('stopped during backoff'));
        await observed;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sent, 1, 'the aborted retry is never sent');
    }
    // (c) already cancelled before the call: the caller's reason wins over the
    // gateway's answer, and nothing is retried.
    {
        sent = 0; waits.length = 0;
        globalThis.fetch = async () => { sent++; return refused(429); };
        await assert.rejects(model.sendRequest([], 'test', null, { ...options, signal: AbortSignal.abort(new Error('already stopped')) }),
            error => error.message === 'already stopped' && error.code === undefined);
        assert.equal(waits.length, 0, 'a cancelled agent does not back off and retry');
        assert.equal(sent, 1);
    }

    // Responses without a headers object (older stubs, minimal mocks) still classify.
    waits.length = 0;
    answers([{ ok: false, status: 502 }, ok()]);
    assert.equal(await model.sendRequest([], 'test', null, { ...options, runId: 'no-headers' }), '{"action":"end_turn"}');
    assert.deepEqual(waits, [2000]);

    // No credentials in logs or usage records.
    assert(!logs.join('\n').includes('test-only'));
    const all = await read();
    assert(!JSON.stringify(all).includes('test-only'));
    // 5 recoveries + 3 (backoff growth) + 2 (jitter) + 3 (Retry-After 7s/120s/5xx) + 1 (malformed)
    // + 3 (outage) + 1 (usage once) + 1 (no headers) = 19 retried requests, each on its own line.
    assert.equal(all.filter(record => record.attempt).length, 19, 'every retried request is logged: ' + all.filter(record => record.attempt).length);
} finally {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
    console.warn = originalWarn;
    process.chdir(originalDirectory);
    const temporaryPath = relative(resolve(tmpdir()), resolve(directory));
    assert(!isAbsolute(temporaryPath) && !temporaryPath.startsWith('..') && temporaryPath.startsWith('mindcraft-api-retry-'),
        'cleanup must stay within the test temporary directory');
    await rm(directory, { recursive: true, force: true });
}
console.log('Model request retry checks passed: transient HTTP statuses recover with jittered backoff, Retry-After, opt-out, cancellation and per-attempt usage records.');
