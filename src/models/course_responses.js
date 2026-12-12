import { appendFileSync, mkdirSync } from 'node:fs';
import { getKey } from '../utils/keys.js';
import { extractNativeActions } from '../building/native-actions.js';
import { setTimeout as sleep } from 'node:timers/promises';

// Transient gateway failures worth more attempts. Configuration, auth and
// quota rejections (other 4xx) need a different remedy and are never retried
// here. These are client-side delays; the startup check owns its own loop.
const RETRYABLE_STATUS = Object.freeze(new Set([429, 500, 502, 503, 504]));
const RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000]);
const MAX_RETRY_AFTER_MS = 30000;
const NATIVE_TRUNCATION_RETRY_TOKENS = 8192;

export function extractFinalText(response, stop = '***') {
    if (response.status && response.status !== 'completed') throw new Error('Incomplete model response');
    let text = response.output_text ?? (response.output ?? [])
        .filter(item => item.type === 'message' && item.role === 'assistant')
        .flatMap(item => item.content ?? [])
        .filter(part => part.type === 'output_text')
        .map(part => part.text ?? '').join('\n');
    text = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
    if (/<\/?think\b/i.test(text)) throw new Error('Unfinished reasoning section');
    if (stop && text.includes(stop)) text = text.slice(0, text.indexOf(stop));
    text = text.trim();
    if (!text) throw new Error('Model returned no final answer');
    return text;
}

// Mindcraft memory/decision prompts put the whole task in instructions.
// The course gateway nevertheless requires at least one input message.
export function buildCourseInput(turns) {
    if (turns.length === 0) return [{role: 'user', content: 'Complete the task described in the instructions.'}];
    return turns.map(turn => ({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        content: (turn.role === 'system' ? 'Game feedback: ' : '') + String(turn.content)
    }));
}

export class CourseApiError extends Error {
    constructor(reason, code, details = {}, provider = 'Course') {
        super(provider + ' API: ' + reason);
        this.name = 'CourseApiError';
        this.code = code;
        Object.assign(this, details);
    }
}

export class CourseResponses {
    static prefix = 'course_responses';
    constructor(modelName, url, params, { keyName = 'COURSE_API_KEY', provider = 'Course' } = {}) {
        if (!modelName || !url) throw new Error('Configure model and API base URL in andy.json');
        this.modelName = modelName;
        this.url = url.replace(/\/+$/, '') + '/responses';
        this.params = params || {};
        this.key = getKey(keyName);
        this.provider = provider;
        this.decisionProtocol = provider === 'DeepSeek' ? 'native_functions' : 'json_action';
    }
    async sendRequest(turns, systemMessage, stop = '***', options = {}) {
        const { signal, retry = true, retryNetwork = false } = options;
        const provider = this.provider ?? 'Course';
        let attempt = 0, requestOptions = options;
        for (;;) {
            try {
                return await this.requestOnce(turns, systemMessage, stop, requestOptions, attempt);
            } catch (error) {
                if (retry !== false && !signal?.aborted && provider === 'DeepSeek' && options.purpose === 'decision' &&
                    options.nativeFunctions?.length && requestOptions === options && error.code === 'API_INCOMPLETE' &&
                    error.outputBudget > 0 && error.outputBudget < NATIVE_TRUNCATION_RETRY_TOKENS &&
                    (error.incompleteReason === 'max_output_tokens' || error.outputTokens >= error.outputBudget)) {
                    requestOptions = { ...options, nativeOutputBudget: NATIVE_TRUNCATION_RETRY_TOKENS };
                    continue;
                }
                const status = error?.httpStatus;
                const retryableHttp = error?.code === 'API_HTTP_ERROR' && RETRYABLE_STATUS.has(status);
                const retryableNetwork = retryNetwork && error?.code === 'API_NETWORK_ERROR';
                if (retry === false || signal?.aborted || !(retryableHttp || retryableNetwork)) throw error;
                if (attempt >= RETRY_DELAYS_MS.length) throw Object.assign(error, { retries: attempt });
                const waitMs = retryDelay(status, error.retryAfterMs, attempt);
                attempt++;
                const failure = retryableNetwork ? '网络连接中断' : 'HTTP ' + status;
                console.warn(`[${provider} API] ${this.modelName}: ${failure}，${waitMs / 1000} 秒后自动重试（${attempt}/${RETRY_DELAYS_MS.length}）`);
                await this.pauseBeforeRetry(waitMs, signal);
            }
        }
    }

    // One gateway round trip. Each attempt is logged on its own line so
    // api-usage.jsonl keeps showing how many requests were really sent.
    async requestOnce(turns, systemMessage, stop, options, attempt) {
        const { signal, runId, onUsage, purpose, nativeFunctions, contextMetrics, blueprintRepair = false, blueprintRecovery = false, notes = null } = options;
        const provider = this.provider ?? 'Course';
        const started = Date.now();
        const fail = (reason, code) => new CourseApiError(reason, code, {}, provider);
        const record = { timestamp: new Date().toISOString(), model: this.modelName, run_id: runId,
            ...(attempt ? { attempt } : {}) };
        // This is a local transport option, never a parameter sent to the gateway.
        const { request_timeout_ms: timeoutMs = 120000, ...params } = this.params;
        const nativeAction = provider === 'DeepSeek' && purpose === 'decision' && nativeFunctions?.length;
        // 共享黑板的草稿生成同样是一轮"设计"：它走 blueprint_blackboard 这个独立工具，
        // 但输出预算与 JSON 模式的处理必须和 design_blueprint 一致。否则 reasoning 会把
        // 4096 的输出预算吃光（run 75840a17：out=4096/reasoning=4096 → API_INCOMPLETE，
        // 黑板 revision 永远是 0，全体设计者只能等）。
        if (provider === 'DeepSeek' && (purpose === 'blueprint' || purpose === 'blueprint_blackboard')) {
            // The official Responses API supports JSON mode for blueprint text.
            if (this.url === 'https://api.deepseek.com/responses') {
                params.text ??= { format: { type: 'json_object' } };
                if (blueprintRepair && (!params.reasoning?.effort || params.reasoning.effort === 'none')) params.reasoning = { effort: 'low' };
            }
            // Reasoning shares the output budget. Reserve enough room for geometry;
            // a single classified retry disables reasoning if it consumed the budget.
            params.max_output_tokens = Math.max(params.max_output_tokens ?? 4096, 8192);
            if (blueprintRecovery) params.reasoning = { effort: 'none' };
        }
        if (nativeAction) {
            params.tools = nativeFunctions;
            params.tool_choice = 'required';
            if (options.nativeOutputBudget) {
                params.max_output_tokens = options.nativeOutputBudget;
                record.retry_reason = 'native_output_truncated';
            }
            // DeepSeek rejects forced tool_choice in thinking mode. Keep deep
            // reasoning for the separate blueprint skill, not routine actions.
            params.reasoning = { effort: 'none' };
            // JSON text mode and tool calls are different response channels.
            delete params.text;
        }
        let timeout;
        record.timeout_ms = timeoutMs;
        record.phase = 'preparing_request';
        if (['decision', 'blueprint', 'blueprint_blackboard', 'startup', 'diagnostic'].includes(purpose)) record.purpose = purpose;
        if (contextMetrics) record.context = contextMetrics;
        if (nativeAction) record.response_protocol = 'native_functions';
        try {
            if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) {
                throw fail('request_timeout_ms must be an integer in 1..600000', 'API_CONFIG');
            }
            timeout = AbortSignal.timeout(timeoutMs);
            const input = buildCourseInput(turns);
            const body = JSON.stringify({ ...params, model: this.modelName,
                instructions: systemMessage, input, store: false, stream: false });
            record.request_bytes = Buffer.byteLength(body, 'utf8');
            record.instructions_chars = systemMessage?.length ?? 0;
            record.input_chars = input.reduce((sum, turn) => sum + turn.content.length, 0);
            record.max_output_tokens = params.max_output_tokens ?? null;
            record.reasoning_effort = params.reasoning?.effort ?? null;
            record.phase = 'awaiting_headers';
            console.log(`[${provider} API] requesting ${this.modelName}: bytes=${record.request_bytes} timeout=${timeoutMs / 1000}s reasoning=${record.reasoning_effort ?? 'default'}`);
            const response = await fetch(this.url, {
                method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${this.key}`,
                    ...(provider === 'Course' ? { 'x-openai-actor-authorization': 'local-image-extension' } : {})
                },
                body
            });
            record.http_status = response.status;
            record.response_headers_ms = Date.now() - started;
            if (!response.ok) throw Object.assign(fail('HTTP ' + response.status, 'API_HTTP_ERROR'),
                { retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')) });
            record.phase = 'reading_body';
            let data;
            try { data = await response.json(); }
            catch (error) {
                if (timeout?.aborted || signal?.aborted) throw error;
                if (error instanceof SyntaxError) throw fail('invalid JSON response', 'API_INVALID_RESPONSE');
                throw error;
            }
            record.phase = 'validating_response';
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('invalid JSON response', 'API_INVALID_RESPONSE');
            record.usage = data.usage ?? null;
            record.response_status = data.status ?? null;
            // Account for billed responses even when their answer is incomplete or invalid.
            onUsage?.(record.usage);
            if (data.status && data.status !== 'completed') {
                throw new CourseApiError('incomplete model response', 'API_INCOMPLETE', {
                    incompleteReason: data.incomplete_details?.reason ?? null,
                    outputTokens: data.usage?.output_tokens ?? 0,
                    outputBudget: params.max_output_tokens ?? null
                }, provider);
            }
            let answer;
            try { answer = nativeAction ? extractNativeActions(data, nativeFunctions, notes) : extractFinalText(data, stop); }
            catch (error) {
                if (nativeAction && ['INVALID_DECISION', 'INVALID_ARGUMENT'].includes(error.code)) {
                    throw new CourseApiError(error.message, error.code,
                        { field: error.field, expected: error.expected, rawResponse: error.rawResponse }, provider);
                }
                throw fail(data.status && data.status !== 'completed' ? 'incomplete model response' : 'invalid or empty final answer',
                    data.status && data.status !== 'completed' ? 'API_INCOMPLETE' : 'API_INVALID_RESPONSE');
            }
            record.ok = true;
            record.phase = 'completed';
            console.log(`[${provider} API] ${this.modelName}: input=${data.usage?.input_tokens ?? '?'} output=${data.usage?.output_tokens ?? '?'}`);
            return answer;
        } catch (error) {
            record.ok = false;
            if (signal?.aborted) {
                record.error_code = 'ABORTED';
                signal.throwIfAborted();
            }
            const failure = timeout?.aborted || error?.name === 'TimeoutError' ?
                fail('request timed out', 'API_TIMEOUT') :
                error instanceof CourseApiError ? error : fail('network error', 'API_NETWORK_ERROR');
            record.error_code = failure.code;
            const causeCode = error?.cause?.code;
            if (typeof causeCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(causeCode)) record.cause_code = causeCode;
            console.error(`[${provider} API] ${failure.message} (${record.phase}, ${(Date.now() - started) / 1000}s). See ./logs/api-usage.jsonl.`);
            throw Object.assign(failure, { phase: record.phase, timeoutMs, elapsedMs: Date.now() - started, httpStatus: record.http_status });
        } finally {
            record.elapsed_ms = Date.now() - started;
            try {
                mkdirSync('./logs', { recursive: true });
                appendFileSync('./logs/api-usage.jsonl', JSON.stringify(record) + '\n');
            } catch { console.warn(`[${provider} API] Could not write usage log.`); }
        }
    }
    // The backoff wait. Cancelling the agent (stop request, disconnect) ends it
    // at once and surfaces that reason, the same as a request cancelled in flight.
    async pauseBeforeRetry(ms, signal) {
        try {
            await sleep(ms, undefined, { signal });
        } catch (error) {
            signal?.throwIfAborted();
            throw error;
        }
    }
    async sendVisionRequest() { throw new Error('Vision is disabled for this profile.'); }
    async embed() { throw new Error('Use embedding: false for the course profile.'); }
}

// Retry-After may be seconds or an HTTP date. Absent or malformed means backoff.
function retryAfterMs(value) {
    if (value == null) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

// Backoff with jitter: teammates rejected together must not knock on the
// gateway in lockstep again. Each wait is base scaled by a random 0.5..1.5.
function retryDelay(status, retryAfterMs, attempt) {
    const base = status === 429 ? Math.max(RETRY_DELAYS_MS[attempt], retryAfterMs ?? 0) : RETRY_DELAYS_MS[attempt];
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(base * (0.5 + Math.random())));
}
