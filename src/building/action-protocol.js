// One schema source for prompts and validation. Normalization only translates
// unambiguous envelopes; it never invents coordinates, materials or operations.
const string = { type: 'string', minLength: 1, maxLength: 1000 };
export const DESIGN_BRIEF_LIMIT = 4000;
export const CHAT_TEXT_LIMIT = 4000;
const chatText = { ...string, maxLength: CHAT_TEXT_LIMIT };
const integer = { type: 'integer' };
const vector = { type: 'array', items: integer, minItems: 3, maxItems: 3 };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, maxItems = 128) => ({ type: 'array', items, maxItems });
const region = object({ min: vector, max: vector }, ['min', 'max']);
const paging = { offset: { ...integer, minimum: 0 }, limit: { ...integer, minimum: 1, maximum: 128 } };
const coordinateSpace = { enum: ['world', 'blueprint'] };
const placement = { failurePolicy: { enum: ['stop', 'continue'] }, block: string, coordinateSpace, preview: { type: 'boolean' }, partId: string,
    assignmentVersion: { ...integer, minimum: 1 } };
const removal = { expectedBlock: string, coordinateSpace, partId: string, assignmentVersion: { ...integer, minimum: 1 } };
const row = { start: vector, end: vector };
const rectangle = { min: vector, max: vector };
const cube = { origin: vector, size: { ...integer, minimum: 1, maximum: 32 } };
const taskScope = object({ region, positions: { ...array(vector, 4096), minItems: 1 } });

export const TOOL_SCHEMAS = Object.freeze({
    read_blackboard: object({ sinceRevision: { ...integer, minimum: 0 }, prefix: { type:'string', maxLength:100 }, draftId:string, ...paging }),
    write_blackboard: object({ key: { ...string, maxLength:100 }, content:{type:'string',minLength:1,maxLength:12000}, expectedRevision:{...integer,minimum:0} }, ['key','content']),
    wait_for_blackboard: object({ sinceRevision:{...integer,minimum:0} }),
    blueprint_blackboard: object({ operation:{enum:['draft','revise','publish','request_revision']}, brief:string, baseDraftId:string, draftId:string }, ['operation']),
    get_tool_help: object({ name: string }, ['name']),
    delegate_site: object({ recipient: string, origin: vector, region }, ['recipient', 'origin', 'region']),
    parallel_drafts: object({ operation: { enum: ['read', 'select'] }, draftId: string, reason: string, ...paging }, ['operation']),
    prepare_parallel_build: object({ axis: { enum: ['auto', 'x', 'z'] } }),
    delegate_task: object({ key: string, recipient: string, partIds: array(string, 512),
        description: string, success: string, dependsOn: array(string, 200), scope: taskScope, coordinateSpace,
        handoffPlan: object({ projectRegion: region, stages: array(string, 20) }, ['projectRegion', 'stages']) }, ['key', 'recipient', 'description', 'success']),
    propose_task_share: object({ key: string, recipient: string, partIds: { ...array(string, 512), minItems: 1 },
        scope: taskScope, coordinateSpace, description: string, success: string }, ['key', 'recipient', 'partIds', 'scope', 'description', 'success']),
    respond_task_share: object({ proposalId: string, accept: { type: 'boolean' } }, ['proposalId', 'accept']),
    commit_task_share: object({ proposalId: string }, ['proposalId']),
    list_tasks: object({}),
    reassign_task: object({ taskId: string, recipient: string, dependsOn: array(string, 200), scope: object({ region }, ['region']) }, ['taskId', 'recipient']),
    send_message: object({ text: chatText, recipient: string }, ['text']),
    broadcast: object({ text: chatText }, ['text']),
    list_peers: object({}),
    claim_part: object({ partId: string }, ['partId']),
    release_part: object({ partId: string }, ['partId']),
    query_claims: object({}),
    observe_environment: object({ region, blocks: array(string, 32), excludeBlocks: array(string, 32), ...paging }, ['region']),
    observe_cells: object({ positions: array(vector, 256), coordinateSpace }, ['positions']),
    inspect_block: object({ position: vector, coordinateSpace }, ['position']),
    look_at: object({ position: vector, coordinateSpace }, ['position']),
    move_to: object({ position: vector, coordinateSpace }, ['position']),
    fly_to: object({ position: vector, coordinateSpace }, ['position']),
    land_at: object({ position: vector, coordinateSpace }, ['position']),
    inspect_build: object({}),
    inspect_part: object({ partId: string, assignmentVersion: { ...integer, minimum: 1 }, ...paging }, ['partId']),
    get_build_checklist: object({}),
    list_materials: object({ query: { type: 'string', maxLength: 100 }, ...paging }),
    inspect_blueprint: object({ block: string, layer: integer, ...paging }),
    set_demolition_target: object({ region, blocks: array(string, 32) }, ['region']),
    place_block: object({ position: vector, ...placement }, ['position', 'block']),
    place_row: object({ ...row, ...placement }, ['start', 'end', 'block']),
    place_rectangle: object({ ...rectangle, ...placement }, ['min', 'max', 'block']),
    place_cube: object({ ...cube, ...placement }, ['origin', 'size', 'block']),
    dig_block: object({ position: vector, ...removal }, ['position', 'expectedBlock']),
    dig_row: object({ ...row, ...removal }, ['start', 'end', 'expectedBlock']),
    dig_rectangle: object({ ...rectangle, ...removal }, ['min', 'max', 'expectedBlock']),
    dig_cube: object({ ...cube, ...removal }, ['origin', 'size', 'expectedBlock'])
});

const step = object({ id: string, title: { ...string, maxLength: 200 }, success: { ...string, maxLength: 500 },
    depends_on: array(string, 200), status: { enum: ['pending', 'running', 'done', 'blocked'] }, evidence: string }, ['id']);
// Empty evidence is valid for unfinished steps; updatePlan checks done evidence.
// title/success stay schema-optional because patch=true merges them from the
// stored step; validatePlanSubmission enforces them for full submissions.
// Empty evidence is valid for unfinished steps; updatePlan checks done evidence.
step.properties.evidence = { type: 'string', maxLength: 1000 };
export const ACTION_SCHEMAS = Object.freeze({
    complete_task: object({ action: { const: 'complete_task' }, summary: string }, ['action', 'summary']),
    // reason 可选：glm-low 曾三次原样重发 {"action":"wait_for_team"} 缺 reason
    // 触发熔断，把 454 格的施工任务连带取消。等待意图本身无歧义，无需仪式性字段。
    wait_for_team: object({ action: { const: 'wait_for_team' }, reason: { ...string, maxLength: 500 } }, ['action']),
    update_plan: object({ action: { const: 'update_plan' }, requirements: array(object({ id: string, description: string }, ['id', 'description']), 200),
        steps: { ...array(step, 200), minItems: 1 }, patch: { type: 'boolean' } }, ['action', 'steps']),
    tool: object({ action: { const: 'tool' }, name: { enum: Object.keys(TOOL_SCHEMAS) }, args: { type: 'object' } }, ['action', 'name', 'args']),
    batch: object({ action: { const: 'batch' }, description: { ...string, maxLength: 200 },
        steps: array(object({ name: { enum: [...Object.keys(TOOL_SCHEMAS), 'update_plan'] }, args: { type: 'object' } }, ['name']), 32) },
        ['action', 'steps']),
    skill: object({ action: { const: 'skill' }, name: { const: 'design_blueprint' },
        args: object({ brief: {...string,maxLength:DESIGN_BRIEF_LIMIT}, origin: vector }) }, ['action', 'name', 'args']),
    finish: object({ action: { const: 'finish' }, summary: string,
        requirementReview: array(object({ requirementId: string, satisfied: { type: 'boolean' }, evidence: string },
            ['requirementId', 'satisfied', 'evidence']), 200) }, ['action', 'summary', 'requirementReview']),
    blocked: object({ action: { const: 'blocked' }, reason: string }, ['action', 'reason']),
    end_turn: object({ action: { const: 'end_turn' } }, ['action']),
    wait_for_user: object({ action: { const: 'wait_for_user' }, reason: string }, ['action', 'reason'])
});

// Compact, schema-derived prompt signatures avoid repeating large JSON Schemas
// on every decision. The complete schemas above still validate every action.
export function describeSchema(schema) {
    if (schema.const !== undefined) return JSON.stringify(schema.const);
    if (schema.enum) return schema.enum.join('|');
    if (schema.type === 'object' && schema.properties) return Object.fromEntries(Object.entries(schema.properties)
        .map(([key, value]) => [key + ((schema.required ?? []).includes(key) ? '' : '?'), describeSchema(value)]));
    if (schema.type === 'array') {
        if (schema.minItems === 3 && schema.maxItems === 3 && schema.items.type === 'integer') return '[integer,integer,integer]';
        return { arrayOf: describeSchema(schema.items), maxItems: schema.maxItems };
    }
    return schema.type + (schema.minimum != null || schema.maximum != null ? `(${schema.minimum ?? ''}..${schema.maximum ?? ''})` : '');
}

export function protocolError(field, message, expected, code = 'INVALID_DECISION') {
    const error = new Error(`${field}: ${message}`);
    Object.assign(error, { code, field, expected });
    return error;
}

export function validateSchema(value, schema, path = '$', code = 'INVALID_DECISION') {
    const fail = message => { throw protocolError(path, message, schema, code); };
    if (schema.const !== undefined && value !== schema.const) fail('必须为 ' + JSON.stringify(schema.const));
    if (schema.enum && !schema.enum.includes(value)) fail('请选择 ' + schema.enum.join(' / '));
    if (schema.type === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) fail('必须是对象');
        for (const key of schema.required ?? []) if (value[key] === undefined) {
            throw protocolError(path + '.' + key, '缺少必填字段', schema.properties[key], code);
        }
        for (const [key, entry] of Object.entries(value)) {
            if (schema.properties && Object.hasOwn(schema.properties, key)) validateSchema(entry, schema.properties[key], path + '.' + key, code);
            else if (schema.additionalProperties === false) throw protocolError(path + '.' + key, '未知字段', Object.keys(schema.properties), code);
        }
    }
    if (schema.type === 'array') {
        if (!Array.isArray(value)) fail('必须是数组');
        if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail('数组长度超出范围');
        value.forEach((entry, i) => validateSchema(entry, schema.items, `${path}[${i}]`, code));
    }
    if (schema.type === 'string' && (typeof value !== 'string' || value.trim().length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity))) fail('文本不能为空或超出长度限制');
    if (schema.type === 'integer' && (!Number.isSafeInteger(value) || value < (schema.minimum ?? -30000000) || value > (schema.maximum ?? 30000000))) fail('需要范围内的整数');
    if (schema.type === 'boolean' && typeof value !== 'boolean') fail('需要 true 或 false');
}

export function validateToolArgs(name, args) {
    if (!Object.hasOwn(TOOL_SCHEMAS, name)) throw protocolError('name',
        '未知 tool：' + name + '。可用 tool 只有：' + Object.keys(TOOL_SCHEMAS).join(', '), Object.keys(TOOL_SCHEMAS));
    validateSchema(args, TOOL_SCHEMAS[name], 'args', 'INVALID_ARGUMENT');
}

export function validateBatchStep(name, args) {
    if (name !== 'update_plan') return validateToolArgs(name, args);
    const schema = structuredClone(ACTION_SCHEMAS.update_plan);
    delete schema.properties.action;
    schema.required = schema.required.filter(field => field !== 'action');
    validateSchema(args, schema, 'args', 'INVALID_ARGUMENT');
    validatePlanSubmission(args);
}

// Full plan submissions must be complete at parse time. A missing title/success
// used to surface only at execution as INVALID_PLAN, which the protocol-failure
// counter ignored — logs show the same broken plan retried up to 9 times.
// patch=true steps merge their stored counterparts, so only id is required here;
// appended new IDs are checked against the stored plan inside updatePlan.
export function validatePlanSubmission(args) {
    if (args?.patch === true) return;
    // 只改已有步骤的状态/证据却没写 patch:true，是这条报错在日志里的全部成因
    // （run 9aafab0d：入口第 2 轮每步写了 id/title/status，arch_3 写了 id/status/evidence）。
    // 这种提交不需要"补全新步骤"，需要的是改成补丁写法——照通用示例去补 title/success
    // 只会再错一次。判定：步骤带了 status 或 evidence（完整的新步骤不会只写状态）。
    const progressOnly = (args?.steps ?? []).some(step => ['status', 'evidence'].some(name => step?.[name] !== undefined));
    (args?.steps ?? []).forEach((step, index) => {
        for (const field of ['title', 'success']) {
            const value = step?.[field];
            if (typeof value !== 'string' || !value.trim() || value.length > (field === 'title' ? 200 : 500)) {
                throw protocolError(`steps[${index}].${field}`,
                    progressOnly
                        ? '只更新已有步骤的 status/evidence 必须写 patch:true（不带 patch 的提交被视为完整的新计划，每个步骤都要有 id、title、success）。'
                            + '正确写法：{"action":"update_plan","patch":true,"steps":[{"id":"步骤ID","status":"done","evidence":"现场证据"}]}'
                        : '新步骤必须包含 ' + field + '；success 是可观察的完成标准，evidence 不能替代它',
                    progressOnly ? { patch: true, steps: [{ id: step?.id, status: step?.status ?? 'running', evidence: step?.evidence ?? '' }] }
                        : { id: step?.id, title: '拆除并验收目标区域', success: '登记目标全部为空气', status: 'running' },
                    'INVALID_ARGUMENT');
            }
        }
    });
}

// 从 start 起按 JSON 配对规则找到第一个完整容器值的结束位置（不含）。
// 字符串内的括号与转义不参与配对；未闭合时返回 -1。
function balancedEnd(text, start) {
    let depth = 0, inString = false;
    for (let i = start; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (char === '\\') i++;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === '{' || char === '[') depth++;
        else if (char === '}' || char === ']') {
            depth--;
            if (depth === 0) return i + 1;
        }
    }
    return -1;
}

// 容错切分：逐段取出完整的 JSON 值，并判定它们之间多余的闭合符属于哪种情况。
// 模型在一个合法动作后面追加的内容分两类，后果完全不同：
//   ignored   追加的是另起的完整动作，或只是末尾多敲的 } 。没有丢失任何载荷。
//   truncated 首对象被提前闭合：值后面跟着 ]（数组被提前关掉后继续书写的步骤），
//             或 } 之后还有别的内容。只取第一个会静默丢掉这些步骤，必须拒绝。
//   invalid   根本不是 JSON 容器（散文、以 } 开头的残片），或容器自身写错了
//             （引号/冒号错位导致配不平）。没有任何可恢复的动作，不做猜测。
export function splitConcatenatedJson(text) {
    let rest = text.trim();
    const values = [];
    while (rest) {
        // 段与段之间允许出现的不带载荷的字符：空白、逗号、代码围栏。
        rest = rest.replace(/^[\s,`]*/, '');
        if (!rest) break;
        const end = balancedEnd(rest, 0);
        if (end < 0) return { kind: /^[{[]/.test(rest) ? 'truncated' : 'invalid', values };
        let value;
        try { value = JSON.parse(rest.slice(0, end)); }
        catch { return { kind: 'invalid', values }; }
        values.push(value);
        rest = rest.slice(end);
        // 闭合符不可能属于下一个独立的值，它只能说明前面的容器被提前关闭了。
        // 唯一安全的例外：整条响应到此只剩 } 和"（字符串后多敲的引号）。
        if (/^[\]}"]/.test(rest)) {
            if (/^[\s,`}"]*$/.test(rest)) { rest = ''; break; }
            return { kind: 'truncated', values };
        }
    }
    return { kind: values.length ? 'ignored' : 'invalid', values };
}

// 写在 batch.steps 里、但只能作为独立顶层动作执行的决策。它们在 batch 全部
// 成功之后按原相对顺序执行（见 parseAction 的 notes.followUp）。
// update_plan 本就是 batch 的合法步骤，不在此列。
const DEFERRED_STEP_ACTIONS = Object.freeze(['complete_task', 'wait_for_team', 'wait_for_user', 'blocked', 'end_turn', 'finish']);

// 去掉代码围栏：开头一个、以及结尾一个。首尾各自独立，所以"围栏只包住首个
// 动作、后面还追加了对象"同样能进入下方切分。
function stripFences(text) {
    return text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
}

// 修复"steps 数组被提前闭合"：模型写完 batch 里某个 update_plan 步骤的参数后多敲了
// 一个闭合符，把整个 steps 数组也关掉了，然后继续往里写剩下的步骤。
// 日志里 41 次 "不能追加第二个动作" 中有 15 次属于这种，其中 5 个 run 因此连续三次
// 被拒而暂停。只取第一个动作会丢掉数组外的步骤，所以这里把多余的闭合符删掉、
// 让后面的步骤回到数组里。
//
// 只在结果完全确定时修复，缺一条都返回 null（由调用方按原样拒绝）：
//   1. 存在一个"类型不匹配"的闭合符：它提前关掉了栈顶到同类型外层之间的所有容器，
//      其中必须包含最外层动作的 steps 数组，且该数组之内只有步骤对象；
//   2. 只删这一个字符，整条文本就成了合法 JSON，形状是 {action:"batch", steps:[…]}；
//   3. steps 的每一项都是带已知 name 的步骤对象，并通过既有的逐步校验。
// 不满足的例子（日志里各有出现）：闭合符类型对不上之外还有别的错、"patch":true}
// 被写到了数组层级、坐标数组里多了一个 }。这些删一个字符之后依然不合法，不猜。
export function repairEarlyClosedSteps(text) {
    const raw = stripFences(text);
    if (raw[0] !== '{') return null;
    // 按括号/字符串配对扫描，定位第一个用错类型关闭容器的闭合符。
    const stack = [];
    let target = -1;
    for (let i = 0; i < raw.length; i++) {
        const char = raw[i];
        if (char === '"') {
            // 跳过字符串字面量；字符串没闭合就无法确定结构，不修。
            let end = i + 1;
            while (end < raw.length && raw[end] !== '"') { if (raw[end] === '\\') end++; end++; }
            if (end >= raw.length) return null;
            i = end;
            continue;
        }
        if (char === '{' || char === '[') { stack.push({ char, key: keyBefore(raw, i) }); continue; }
        if (char !== '}' && char !== ']') continue;
        const top = stack.at(-1);
        // 孤儿闭合符：结构已经乱了，无法确定该删哪一个。
        if (!top) return null;
        // 类型匹配：正常闭合。
        if ((top.char === '{') === (char === '}')) { stack.pop(); continue; }
        // 类型不匹配。这个闭合符按类型真正关闭的是栈里更靠外、类型相同的最近一层，
        // 所以栈里比它更内层的容器都被它提前关掉了。
        let outer = stack.length - 2;
        while (outer >= 0 && ((stack[outer].char === '{') !== (char === '}'))) outer--;
        if (outer >= 0) {
            const closed = stack.slice(outer + 1);
            const stepsAt = closed.findIndex(frame => frame.char === '[' && frame.key === 'steps');
            // 被提前关掉的必须包含 steps 数组；数组之后（更内层）只能是步骤对象。
            if (stepsAt >= 0 && closed.slice(stepsAt + 1).every(frame => frame.char === '{')) target = i;
        }
        break;
    }
    if (target < 0) return null;
    const fixed = raw.slice(0, target) + raw.slice(target + 1);
    let value;
    try { value = JSON.parse(fixed); } catch { return null; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (Object.keys(value).some(key => !['action', 'steps', 'description'].includes(key))) return null;
    if (value.action !== 'batch' || !Array.isArray(value.steps) || !value.steps.length) return null;
    // 每一步都要是合法步骤，整个步骤对象都要查：孤儿内容可能是残片（日志里出现过
    // "patch":false} 被并进前一个步骤），只校验 name 和 args 会漏掉这种多余字段。
    const stepSchema = ACTION_SCHEMAS.batch.properties.steps.items;
    for (const step of value.steps) {
        if (!step || typeof step !== 'object' || Array.isArray(step) || typeof step.name !== 'string') return null;
        try {
            if (DEFERRED_STEP_ACTIONS.includes(step.name)) {
                // 只能单独提交的顶层动作不在 batch 的步骤枚举里；并回数组后由
                // parseAction 把它们拆出去顺延执行。这里按各自的顶层 schema 校验。
                if (Object.keys(step).some(key => !['name', 'args'].includes(key))) return null;
                validateTopLevelStep(step, 'steps');
            } else {
                validateSchema(step, stepSchema, 'steps');
                validateBatchStep(step.name, step.args ?? {});
            }
        } catch { return null; }
    }
    return fixed;
}

// 容器左括号前一个 token 若是 "key": 形式的属性名，返回该键名。
function keyBefore(text, index) {
    const match = /"([A-Za-z_][\w]*)"\s*:\s*$/.exec(text.slice(0, index));
    return match ? match[1] : null;
}

// notes（可选）：容错信息带出通道。返回的动作本身始终是合法 action，不混入
// 内部字段——调用方会把它原样交给 decisionContract 的 validateSchema。
//   warnings  string[]  丢弃或改写了模型的什么输出，回传给模型
//   followUp  object    从 batch.steps 拆出的顶层动作，batch 全部成功后执行
export function parseAction(text, notes = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 24000) throw protocolError('$', '决策响应为空或超出长度限制', 'ONE JSON action object');
    let action;
    // 容错只在原文无法直接解析时介入；合法响应不经过任何额外处理。
    const raw = stripFences(text);
    let appended = null;
    let strayTail = false;
    let repaired = false;
    try { action = JSON.parse(raw); }
    catch {
        // steps 数组被提前闭合、其余都是合法步骤：删掉多余的闭合符，把后面的步骤并回
        // 数组。修复后的文本重新走完整的解析与校验（含顶层动作的顺延拆分）。
        const fixed = repairEarlyClosedSteps(raw);
        // bots/ 下 41 次 "不能追加第二个动作" 的原始响应里，有一类是可以无损恢复的：
        // 合法动作后面跟着多余内容——末尾多敲一个 } / "，或另起了一个完整动作。
        // 这类只取第一个并以 warning 告知丢弃了什么，不再整条作废、再花一次模型请求。
        const split = fixed === null ? splitConcatenatedJson(raw) : null;
        if (fixed !== null) {
            action = JSON.parse(fixed);
            repaired = true;
        } else if (split.kind === 'ignored' && split.values.length) {
            action = split.values[0];
            appended = split.values.length > 1 ? split.values.slice(1) : null;
            // 残余有两种：另起的完整动作，或末尾多敲的闭合符。后者没有可报告的
            // 动作名，单独措辞，避免出现"追加了 0 个对象"这种无信息量的提示。
            strayTail = !appended;
        } else if (split.kind === 'truncated' && split.values.length) {
            // 已经取出完整的第一个动作，但后面还挂着没包进去的内容（如 steps 数组
            // 提前闭合后继续书写的步骤）。只取第一个会静默丢掉它们，所以仍然拒绝，
            // 但如实说明原因——原文案"不能追加第二个动作"对这种形态是误导。
            throw protocolError('$', 'JSON 括号不匹配：第一个动作提前闭合，其后还有未包含进去的内容。请检查 steps 数组的 ] 与 } 数量后重发',
                { action: 'tool', name: 'inspect_build', args: {} });
        } else throw protocolError('$', '只接受一个完整 JSON 对象，不能追加第二个动作', { action: 'tool', name: 'inspect_build', args: {} });
    }
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw protocolError('$', '需要单个动作对象', Object.keys(ACTION_SCHEMAS));
    action = { ...action };
    // Ignore only known explanatory metadata, never executable arguments such
    // as hollow, region, material, or an extra action. Keep the raw audit answer.
    const stripMetadata = value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const copy = { ...value };
        for (const key of ['note', 'notes', 'comment', 'explanation', 'reasoning']) {
            if (typeof copy[key] === 'string' || (Array.isArray(copy[key]) && copy[key].every(item => typeof item === 'string'))) delete copy[key];
        }
        return copy;
    };
    const alias = (target, canonical, alternatives) => {
        for (const key of alternatives) {
            if (!Object.hasOwn(target, key)) continue;
            if (Object.hasOwn(target, canonical)) throw protocolError(canonical, canonical + ' 与 ' + key + ' 不能同时出现', canonical);
            target[canonical] = target[key];
            delete target[key];
        }
    };
    action = stripMetadata(action);
    alias(action, 'action', ['type']);
    // 单键信封兜底：模型偶尔输出 {"update_plan":{...}}（函数名作顶层键、缺
    // action 字段，形似 native function calling）。仅当顶层恰好一个键且键名为
    // 已知 action 名时解包——语义完全确定；多键/未知键/数组体仍按原样报错。
    if (action.action === undefined) {
        const keys = Object.keys(action);
        if (keys.length === 1 && Object.hasOwn(ACTION_SCHEMAS, keys[0]) &&
            action[keys[0]] && typeof action[keys[0]] === 'object' && !Array.isArray(action[keys[0]])) {
            const { [keys[0]]: body } = action;
            action = { action: keys[0], ...body };
        }
    }
    alias(action, 'args', ['arguments', 'parameters']);
    if (Object.hasOwn(TOOL_SCHEMAS, action.action) || action.action === 'design_blueprint') {
        const { action: name, args, ...inline } = action;
        if (args !== undefined && Object.keys(inline).length) throw protocolError('args', '动作参数不能同时出现在 args 和顶层', 'args');
        action = { action: name === 'design_blueprint' ? 'skill' : 'tool', name, args: args === undefined ? inline : args };
    } else if (action.action === 'tool_call') {
        action.action = 'tool';
    }
    if (['tool', 'skill'].includes(action.action)) {
        alias(action, 'name', [action.action]);
        if (action.args === undefined) action.args = {};
        action.args = stripMetadata(action.args);
        // {"action":"tool","name":"design_blueprint"}：意图没有歧义（设计蓝图只有一个
        // 调用方式），按 skill 处理，不再报"未知 tool"。run 9aafab0d 入口为此多花一次请求。
        if (action.action === 'tool' && action.name === 'design_blueprint') action.action = 'skill';
        if (action.action === 'tool' && !Object.hasOwn(TOOL_SCHEMAS, action.name)) throw protocolError('name',
            '未知 tool：' + action.name + '。可用 tool 只有：' + Object.keys(TOOL_SCHEMAS).join(', '), Object.keys(TOOL_SCHEMAS));
    }
    if (action.action === 'update_plan' && Array.isArray(action.steps)) action.steps = action.steps.map(stripMetadata);
    const warnings = [];
    if (repaired) {
        // 改动了模型的输出，必须让它知道：否则它会以为多写的闭合符没问题，继续照写。
        warnings.push('响应中 steps 数组被提前闭合（某一步的参数后多了一个闭合符），' +
            '已删除该闭合符并把其后的步骤并回 steps 数组；每个步骤的 args 写完只闭合它自己');
    }
    // 追加段只被忽略、不执行：告知模型丢弃了什么，让它下一轮决定
    // 是否要把遗漏的工具并入同一个 batch.steps。
    if (appended) {
        const dropped = appended.map(value => typeof value?.action === 'string' ? value.action :
            typeof value?.name === 'string' ? 'tool:' + value.name : 'invalid');
        warnings.push('响应在第一个动作之后追加了 ' + appended.length +
            ' 个 JSON 对象，已忽略：' + dropped.join('、') + '。要执行多个工具请写进同一个 batch 的 steps 数组');
    } else if (strayTail) {
        // 首个动作之后的 } " 等闭合符已被忽略。动作本身完整有效，照常执行。
        warnings.push('响应末尾有多余的闭合括号，已忽略；只提交一个完整的 JSON 对象');
    }
    // batch.steps 里混入的顶层动作。日志里 wait_for_team 15 次、complete_task 9 次、
    // end_turn 4 次、finish 1 次因此被 enum 校验整条拒绝，其中 builder_2 连续三次
    // 原样重发触发熔断。模型的意图没有歧义：先做完工具步骤，再执行该顶层动作。
    // 它们不一定是最后一步（lead 曾在 wait_for_team 之后又写了 7 个 claim_part），
    // 所以按原相对顺序全部抽出，等 batch 全部成功后再执行。
    // 必须在整体 schema 校验之前拆出，否则 enum 校验会拒绝整个 batch。
    let followUp = null;
    if (action.action === 'batch' && Array.isArray(action.steps)) {
        // design_blueprint 是必须单独调用的 skill，模型却把它写成了 batch 步骤
        // （run 9aafab0d：arch_3 先后写成 {"skill":"design_blueprint"} 和
        // {"name":"design_blueprint"}，两次被拒后才单独调用成功）。意图没有歧义：
        // 先做完其余步骤，再设计。两种写法都归一成步骤形态，走同一条顺延路径。
        const designStep = step => {
            if (step?.name === 'design_blueprint') {
                const { name, args, ...inline } = step;
                // 参数同时写在 args 和步骤顶层：不在这里猜，留给既有的校验去拒绝。
                if (args !== undefined && Object.keys(inline).length) return null;
                return { name, args: args === undefined ? inline : args };
            }
            if (step?.skill === 'design_blueprint' && Object.keys(step).every(key => ['skill', 'args'].includes(key)))
                return { name: 'design_blueprint', args: step.args ?? {} };
            return null;
        };
        action.steps = action.steps.map(step => designStep(step) ?? step);
        const isDesign = step => step?.name === 'design_blueprint';
        const deferred = [];
        action.steps = action.steps.filter(step => {
            if (!DEFERRED_STEP_ACTIONS.includes(step?.name) && !isDesign(step)) return true;
            deferred.push(step);
            return false;
        });
        if (deferred.length) {
            // 它们都会结束本轮，所以只有第一个会被执行；其余如实告知未执行。
            const [first, ...rest] = deferred;
            const skipped = rest.map(step => step.name);
            // 没有可执行的 tool 步骤时，batch 只是个多余的包装：它就是那个顶层动作。
            // 此时仍先校验其余顶层步骤，保证同一份输出在不同位置得到相同的结果。
            const built = deferred.map((step, index) => validateTopLevelStep(step, `steps[${action.steps.length + index}]`));
            if (!action.steps.length) action = built[0];
            else followUp = built[0];
            if (skipped.length) warnings.push(skipped.join('、') + ' 不能与 ' + first.name +
                ' 同轮执行，已忽略；下一轮单独提交');
            if (followUp) warnings.push(first.name + ' 已移出 batch.steps：仅当 batch 全部成功时才作为独立动作执行，' +
                'batch 中途失败则不执行；' + (followUp.action === 'skill'
                    ? 'design_blueprint 请单独提交，不要写进 steps'
                    : 'wait/complete/finish/end_turn 请单独提交，不要写进 steps'));
        }
    }
    const schema = Object.hasOwn(ACTION_SCHEMAS, action.action) && ACTION_SCHEMAS[action.action];
    if (!schema) throw protocolError('action', '未知决策 action：' + String(action.action), Object.keys(ACTION_SCHEMAS));
    validateSchema(action, schema);
    if (action.action === 'update_plan') validatePlanSubmission(action);
    if (action.action === 'tool') validateToolArgs(action.name, action.args);
    // Validate the WHOLE batch before executing its first step. A malformed
    // later step must not leave earlier side effects behind.
    if (action.action === 'batch') action.steps.forEach((step, index) => {
        try { validateBatchStep(step.name, step.args ?? {}); }
        catch (error) { error.field = `steps[${index}].${error.field}`; throw error; }
    });
    if (warnings.length) notes.warnings = warnings;
    if (followUp) notes.followUp = followUp;
    return action;
}

// 拆出的顶层步骤按其顶层 schema 完整校验（含 summary 必填）。
// 步骤参数写在 args 里或直接平铺在步骤上都接受。
function validateTopLevelStep(step, path) {
    // design_blueprint 的顶层形态是 skill：步骤名即 skill 名，参数就是 args。
    const isDesign = step?.name === 'design_blueprint';
    const schema = isDesign ? ACTION_SCHEMAS.skill : Object.hasOwn(ACTION_SCHEMAS, step?.name) && ACTION_SCHEMAS[step.name];
    if (!schema) throw protocolError(path + '.name', '未知顶层动作：' + String(step?.name), Object.keys(ACTION_SCHEMAS));
    const { name, args, ...inline } = step;
    if (args !== undefined && Object.keys(inline).length) throw protocolError(path, '动作参数不能同时出现在 args 和步骤顶层', 'args');
    const built = isDesign ? { action: 'skill', name: 'design_blueprint', args: args ?? inline }
        : { action: name, ...(args ?? inline) };
    validateSchema(built, schema, path);
    return built;
}

export function canRegisterHandoffPlan(spec, name, job) {
    const entry = spec?.entryAgent;
    return Boolean(entry && spec.agents?.[entry]?.role === 'relay' && !spec.handoffDistricts && name === entry &&
        !job.teamTask && !job.teamContext?.handoff?.projectRegion);
}

export function delegateTaskSchema(spec, name, job) {
    const schema = TOOL_SCHEMAS.delegate_task;
    if (canRegisterHandoffPlan(spec, name, job)) return schema;
    const { handoffPlan, ...properties } = schema.properties;
    return { ...schema, properties };
}

export function decisionContract(actionNames, toolNames, toolSchemas = TOOL_SCHEMAS) {
    // Reuse identical leaf schemas instead of paying for the same coordinate
    // and text constraints in every tool. Validation still uses full schemas.
    const common = { Text: string, Position: vector, Region: region };
    const shared = new Map(Object.entries(common).map(([name, schema]) => [JSON.stringify(schema), name]));
    function compact(value, root = false) {
        if (!value || typeof value !== 'object') return value;
        const ref = !root && shared.get(JSON.stringify(value));
        if (ref) return { $ref: '#/$defs/' + ref };
        return Array.isArray(value) ? value.map(item => compact(item)) :
            Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compact(item)]));
    }
    const variants = toolNames.map(name => ({ properties: { name: { const: name }, args: { $ref: '#/$defs/' + name } } }));
    const schemas = actionNames.map(name => {
        const schema = structuredClone(ACTION_SCHEMAS[name]);
        if (name === 'tool') { schema.properties.name.enum = toolNames; schema.oneOf = variants; }
        if (name === 'batch') {
            const plan = structuredClone(ACTION_SCHEMAS.update_plan);
            delete plan.properties.action;
            plan.required = plan.required.filter(field => field !== 'action');
            const canPlan = actionNames.includes('update_plan');
            schema.properties.steps.items.properties.name.enum = [...toolNames, ...(canPlan ? ['update_plan'] : [])];
            schema.properties.steps.items.oneOf = [...variants, ...(canPlan ? [{ properties: { name: { const: 'update_plan' }, args: plan } }] : [])];
        }
        return schema;
    });
    return { type: 'object', anyOf: schemas.map(schema => compact(schema)), $defs: {
        ...Object.fromEntries(Object.entries(common).map(([name, schema]) => [name, compact(schema, true)])),
        ...Object.fromEntries(toolNames.map(name => [name, compact(toolSchemas[name], true)]))
    } };
}
