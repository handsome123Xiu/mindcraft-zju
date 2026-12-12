import { ACTION_SCHEMAS, TOOL_SCHEMAS, parseAction, protocolError, validateSchema } from './action-protocol.js';

const descriptions = {
    read_blackboard:'Read shared project facts and draft geometry. Inspect once, then draft/review or wait according to your profile; repeated reads of an unchanged revision add no information. draftId with offset/limit pages shapes; prefix pages review entries.',
    write_blackboard:'Write shared design facts or your review. key/content are required. expectedRevision is the current version of this ENTRY (0 creates), not global revision. This edits shared data, not world blocks; no delegated construction task is required.',
    wait_for_blackboard:'Call alone after read/contribution; wait for a newer shared-board revision without model polling.',
    blueprint_blackboard:'Designers may directly call operation=draft (no draft yet) or revise(baseDraftId,brief), without a construction task or plan. These operations only create shared draft data. Only publish(draftId) and request_revision(brief) are entry-only. publish uses that exact reviewed draft. request_revision preserves built cells and pauses writes until new publication. Follow profile review policy; this tool does not count approvals. Call alone.',
    observe_environment: 'Observe an explicit world-coordinate region chosen from the task footprint, height and current facts. region.min/max are required; no default scan. Expand or page when needed; unloaded/omitted cells are not air.',
    update_plan: 'Create/replace the complete step list with patch=false. patch=true updates existing IDs (title/success merge from the stored step) and appends submitted new IDs in order. New steps need id,title,success. Omit immutable requirements on progress updates.',
    design_blueprint: 'Design or revise after planning. Call with {} to use the original goal and plan; brief is an optional design hint, not a complete block recipe. Origin is the first buildable cell above ground and relative y=0 is the first layer. Publication checks the live site.',
    delegate_task: 'Queue a scoped construction task for a worker. Dispatch independent tasks before waiting. dependsOn uses returned task IDs.',
    inspect_part: 'Inspect your scoped part and get exact executable suggestions for missing cells.',
    get_tool_help: 'Retrieve exact usage for a tool and make it available in the next decision.',
    wait_for_team: 'Suspend requests until a team event. Call by itself, after dispatch results are known.',
    complete_task: 'Verify and complete your assigned task. All plan steps and helper tasks must be done. Call by itself.',
    finish: 'Verify the whole project and all requirements. Call by itself after all work and plan steps are done.',
    end_turn: 'End this coordination turn. Call ALONE in a NEW response after any message result. With no new contribution, call alone immediately; acknowledgements do not require a reply.',
    send_message: 'Send text to the user by default, or to an explicitly named permitted teammate. Send only new facts/questions/proposals, not acknowledgements of acknowledgements. Read the result BEFORE calling end_turn or any wait in a separate response; never combine them.'
};

// The API sees individual flat functions, not a function containing a second
// tool protocol or a large discriminated union. Local execution stays canonical.
export function nativeFunctions(actionNames, toolNames, toolSchemas = TOOL_SCHEMAS) {
    const functions = toolNames.map(name => ({ type: 'function', name, description: descriptions[name] ?? name.replaceAll('_', ' '),
        parameters: toolSchemas[name] }));
    for (const action of actionNames) {
        if (['tool', 'batch'].includes(action)) continue;
        const name = action === 'skill' ? 'design_blueprint' : action;
        const schema = structuredClone(action === 'skill' ? ACTION_SCHEMAS.skill.properties.args : ACTION_SCHEMAS[action]);
        delete schema.properties.action;
        schema.required = (schema.required ?? []).filter(field => field !== 'action');
        functions.push({ type: 'function', name, description: descriptions[name] ?? name.replaceAll('_', ' '), parameters: schema });
    }
    return functions;
}

// 原生函数调用的 arguments 也是模型生成的，同样会多写或少写一个闭合符：
// run 50d8f16e 里 update_plan 出现过"步骤对象提前闭合把 status 挤到数组层"和
// "末尾多一个 }"两种形态，9 条决策里 2 条因此整轮作废。文本协议有括号容错，
// 原生路径此前没有。这里只在能确定修复时修：
//   • 候选 = 删掉任意一个 }，或末尾补一个 }（都是单字符改动）；
//   • 候选必须同时通过 JSON.parse 和该函数的 schema；
//   • 只有唯一一个候选成立才采用——多种修法都能通过时无法判断模型本意，保持拒绝。
export function repairNativeArguments(raw, schema, validate = validateSchema) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const candidates = [];
    for (let index = 0; index < raw.length; index++) {
        if (raw[index] === '}') candidates.push(raw.slice(0, index) + raw.slice(index + 1));
    }
    candidates.push(raw + '}');
    const accepted = [];
    for (const candidate of candidates) {
        if (accepted.includes(candidate)) continue;
        let value;
        try { value = JSON.parse(candidate); } catch { continue; }
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        try { validate(value, schema, 'args', 'INVALID_ARGUMENT'); } catch { continue; }
        accepted.push(candidate);
    }
    return accepted.length === 1 ? accepted[0] : null;
}

export function extractNativeActions(response, functions, notes = null) {
    const calls = (response.output ?? []).filter(item => item.type === 'function_call');
    const rawResponse = JSON.stringify(calls.map(({ name, arguments: args }) => ({ name, arguments: args })));
    try {
        if (response.status && response.status !== 'completed') throw protocolError('$', '原生函数响应尚未完成', 'completed response');
        if (!calls.length || calls.length > 32 || (response.output ?? []).some(item => item.type === 'custom_tool_call')) {
            throw protocolError('$', '需要 1–32 个已提供的原生函数调用；文本不是函数调用', functions.map(fn => fn.name));
        }
        const repaired = [];
        const actions = calls.map((call, index) => {
            const fn = functions.find(fn => fn.name === call.name);
            if (!fn) throw protocolError(`calls[${index}].name`, '当前角色或阶段没有此函数', functions.map(fn => fn.name));
            if (call.status && call.status !== 'completed') throw protocolError(`calls[${index}]`, '函数调用尚未完成', 'completed');
            let args;
            try { args = JSON.parse(call.arguments); }
            catch {
                const fixed = repairNativeArguments(call.arguments, fn.parameters);
                if (fixed == null) throw protocolError(`calls[${index}].arguments`, '函数参数必须是一个完整 JSON 对象', fn.parameters);
                args = JSON.parse(fixed);
                repaired.push(call.name);
            }
            validateSchema(args, fn.parameters, `calls[${index}].arguments`, 'INVALID_ARGUMENT');
            if (Object.hasOwn(TOOL_SCHEMAS, call.name)) return { action: 'tool', name: call.name, args };
            if (call.name === 'design_blueprint') return { action: 'skill', name: call.name, args };
            return { ...args, action: call.name };
        });
        if (repaired.length && notes) {
            notes.warnings ??= [];
            notes.warnings.push('原生函数调用参数多/少一个闭合符，已修正后执行：' + repaired.join('、') +
                '。下一次请提交完整的 JSON 参数（每个对象只闭合自己）。');
        }
        let decision = actions[0];
        if (actions.length > 1) {
            if (actions.some(action => !['tool', 'update_plan'].includes(action.action))) {
                throw protocolError('$', '设计、等待、结束及验收函数必须单独调用；先读取本轮操作结果', 'One terminal/skill call OR ordered tool/update_plan calls');
            }
            decision = { action: 'batch', steps: actions.map(action => {
                if (action.action === 'tool') return { name: action.name, args: action.args };
                const { action: name, ...args } = action;
                return { name, args };
            }) };
        }
        // Validate the complete response before any member action can execute.
        return JSON.stringify(parseAction(JSON.stringify(decision)));
    } catch (error) { error.rawResponse = rawResponse; throw error; }
}
