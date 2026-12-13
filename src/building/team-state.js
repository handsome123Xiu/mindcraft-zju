// Editable team definitions. Legacy standalone lease helpers use SQLite too;
// managed teams keep scoped tasks and leases in team-runtime.sqlite.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openTeamStore } from './team-store.js';
import { TOOL_SCHEMAS } from './action-protocol.js';
import { BLACKBOARD_TOOLS, blackboardPermission } from './blackboard.js';

export const ROLE_PERMISSIONS = Object.freeze({
    lead: {
        // 设计、派单、全局验收；也可以下场施工。
        allow: ['*'],
        deny: [],
        finishGate: true
    },
    builder: {
        allow: ['*'],
        deny: ['design_blueprint'],
        finishGate: false
    },
    inspector: {
        allow: ['get_tool_help', 'send_message', 'broadcast', 'list_peers', 'list_tasks', 'observe_environment', 'observe_cells',
            'inspect_block', 'look_at', 'inspect_build', 'get_build_checklist', 'inspect_part',
            'inspect_blueprint', 'list_materials', 'claim_part', 'release_part', 'query_claims',
            'move_to', 'fly_to', 'land_at'],
        deny: [],
        whitelistOnly: true,
        finishGate: false
    }
});

export function roleOf(spec, agentName) {
    const entry = spec?.agents?.[agentName];
    // 自定义角色：内联 permissions 优先于内置角色表。名字自由，权限锚定能力。
    if (entry?.permissions) {
        const permissions = { ...entry.permissions };
        delete permissions.blueprintAuthority; // 旧配置遗留位：蓝图能力以 design_blueprint 工具权限为准
        return { name: entry.role ?? 'custom', ...ROLE_PERMISSIONS.builder, ...permissions };
    }
    const role = entry?.role;
    return { name: role ?? 'builder', ...(ROLE_PERMISSIONS[role] ?? ROLE_PERMISSIONS.builder) };
}

export function actionAllowed(spec, agentName, toolName) {
    if (toolName === 'delegate_site' && spec?.agents?.[agentName]?.role === 'router') return { allowed: false, role: 'router' };
    if (BLACKBOARD_TOOLS.has(toolName)) return {allowed:!!blackboardPermission(spec,agentName,toolName),role:spec?.agents?.[agentName]?.role??'custom'};
    const role = roleOf(spec, agentName);
    const allowed = role.whitelistOnly
        ? role.allow.includes(toolName)
        : (role.allow.includes('*') || role.allow.includes(toolName)) && !role.deny.includes(toolName);
    return { allowed, role: role.name };
}

// 能力摘要：运行时与校验锚定的是能力位，不是角色头衔。
export function capabilities(spec, agentName) {
    const role = roleOf(spec, agentName);
    return { name: role.name, canBuild: actionAllowed(spec, agentName, 'place_block').allowed,
        canDelegate: actionAllowed(spec, agentName,
            spec?.blueprintMode === 'independent' && role.name !== 'router' ? 'delegate_site' : 'delegate_task').allowed,
        finishGate: role.finishGate === true };
}

// A final inspection handoff grants observation and finish, never construction.
export function isReadOnlyFinisher(spec, name) {
    return !!spec?.agents?.[name] && capabilities(spec, name).finishGate &&
        !['design_blueprint', 'blueprint_blackboard', ...Object.keys(TOOL_SCHEMAS).filter(tool => /^(place|dig)_/.test(tool))]
            .some(tool => actionAllowed(spec, name, tool).allowed);
}

// Relationship descriptions guide the model; they never grant permissions.
export function edgeAllows(spec, from, to) {
    if (!spec?.agents?.[from] || !spec.agents[to] || from === to) return false;
    return (spec.edges ?? []).some(edge =>
        (edge.from === from && edge.to === to) || (edge.from === to && edge.to === from));
}

// 平等协商（全员同意）范式的标记与判定。入口和成员都是 builder 角色，从角色上无法与
// 自定义全连接队伍区分，所以存进 spec（控制台整体落盘 team.json）。运行时与工具层据此
// 启用两项约束：全组提案走广播（tools.js send_message）、全员同意后才能派工
// （team-runtime.js delegate）。其他范式不受影响。
export const UNANIMOUS_CONSENSUS = 'unanimous';
export const requiresUnanimousConsensus = spec => spec?.consensus === UNANIMOUS_CONSENSUS;
// 只有入口的提案才代表"全组方案"：成员省略 recipient 时保持原有默认（发给玩家）。
export const isConsensusEntry = (spec, name) => requiresUnanimousConsensus(spec) && name != null &&
    name === (spec.entryAgent ?? Object.keys(spec.agents ?? {})[0]);

// 协调等待的时限：没人回信时，入口成员不能再无限期等下去。
export const COORDINATION_WAIT_TIMEOUT_MS = 180000;

// 【征集投票#N】/【投票#N】后的表态：A、B、弃权，或无法识别（null）。
const SOLICITATION = /^【征集投票#(\d+)】/;
const ballotOf = (text, round) => {
    const match = String(text ?? '').match(new RegExp('【投票#' + round + '】\\s*(A|B|弃权)'));
    return match ? match[1] : null;
};

// 确定性计票，规则与投票预设一致。以最后一轮征集为准：征集对象是入口在该轮
// 实际发过征集的全部成员（不含入口自己和玩家），票从该轮第一条征集之后开始统计，
// 所以分几批发出征集也不会丢掉先回复的票。每位成员以第一次表态为准：之后的
// 不论是改票、弃权后改投还是别的，都不再计。A/B 计入票数，弃权不计票；
// 无法识别的回复不算表态。
// 返回 null 表示这轮对话里没有向成员征集过投票，调用方不必提示。
export function tallyVotes(messages = [], members = []) {
    const isMember = name => name != null && name !== '' && members.includes(name);
    // 只认入口发给团队成员的征集；发给玩家的进度说明以同样的文字开头，不算。
    const solicitationOf = message => {
        if (message.role !== 'assistant' || !isMember(message.to)) return null;
        return String(message.content ?? '').match(SOLICITATION);
    };
    const rounds = messages.map(solicitationOf).filter(Boolean);
    // 没有向成员征集过投票：不是投票等待，调用方不必提示。
    if (!rounds.length) return null;
    const round = rounds.at(-1)[1];
    const inRound = message => solicitationOf(message)?.[1] === round;
    const asked = [...new Set(messages.filter(inRound).map(message => message.to))];
    const votes = {};
    const abstained = [];
    const counts = { A: 0, B: 0 };
    for (const message of messages.slice(messages.findIndex(inRound) + 1)) {
        if (message.role !== 'user' || !asked.includes(message.from)) continue;
        const choice = ballotOf(message.content, round);
        // 已表态过的成员（含已弃权）此后不再计。
        if (!choice || Object.hasOwn(votes, message.from) || abstained.includes(message.from)) continue;
        if (choice === '弃权') abstained.push(message.from);
        else { votes[message.from] = choice; counts[choice]++; }
    }
    // 未回复：既没投票也没弃权的征集对象。
    const silent = asked.filter(name => !Object.hasOwn(votes, name) && !abstained.includes(name));
    return { round, asked, votes, counts, abstained, silent,
        // 并列（含无人投票）时不出胜负，由入口按预设处理平票（说明原因或重新征集）。
        winner: counts.A === counts.B ? null : counts.A > counts.B ? 'A' : 'B' };
}

// ---- 平等协商：全员同意后才进入派工 ----
// 表态用固定标记，不猜自然语言（"同意/可以/没问题/行"写法太多）：成员回复以
// 【同意】或【反对】开头才算表态，其余消息（提问、补充事实、反提案）不算。
// 标记必须出现在回复的开头，避免把"我不同意"里的"同意"误判成赞成。
// 【同意】或【反对】，容许模型沿用投票格式多带一个轮次编号（【同意#1】）。
export const CONSENT_MARK = /^【(同意|反对)(?:#\d+)?】/;
export function consentOf(messageText) {
    const match = String(messageText ?? '').trim().match(CONSENT_MARK);
    return match ? match[1] : null;
}

// 协商进度。consensus 是运行时记在工程上的协商记录：
//   { round, at, responses: { 成员名: { stance: '同意'|'反对', at } } }
// 以最新一轮提案为准；每轮只认每位成员的第一次表态（改口不计，与计票规则一致）。
// passed：除入口外没有其他成员，或本轮已全员同意。
// entry 是提案人（运行时传 run.root）；consensus.entry 是同一事实的持久副本。
export function consentProgress(consensus, members = [], entry = consensus?.entry) {
    const round = consensus?.round ?? 0;
    const responses = consensus?.responses ?? {};
    const others = members.filter(name => name !== entry);
    const agreed = others.filter(name => responses[name]?.stance === '同意');
    const objected = others.filter(name => responses[name]?.stance === '反对');
    // 回复了但既不是同意也不是反对（例如只说"我再看看现场"）：按未表态处理。
    const pending = others.filter(name => responses[name]?.stance !== '同意' && responses[name]?.stance !== '反对');
    const passed = !others.length || (agreed.length === others.length && round > 0);
    return { round, agreed, objected, pending, passed };
}

// ---- team spec 校验：随手画的图必须先过这些硬规则 ----
export function validateTeamSpec(spec) {
    const errors = [];
    if (spec?.coordination !== 'relationships') errors.push('仅支持自然语言关系配置，请先转换旧配置（coordination: relationships）');
    if (spec?.rules != null) errors.push('旧 rules 已移除，请将协作约定写入关系说明并独立配置权限');
    const names = Object.keys(spec?.agents ?? {});
    if (!names.length) errors.push('团队至少需要一个 agent');
    for (const [name, entry] of Object.entries(spec?.agents ?? {})) {
        if (!/^[a-zA-Z0-9_]{1,16}$/.test(name)) errors.push('agent 名无效：' + name);
        // 角色名自由：内置表内的名字直接用；表外必须带内联 permissions。
        if (entry?.role != null) {
            if (typeof entry.role !== 'string' || !/^[a-z0-9_-]{1,20}$/.test(entry.role)) errors.push(name + ' 的角色名无效（小写字母/数字/-/_，≤20 字符）');
            else if (!Object.hasOwn(ROLE_PERMISSIONS, entry.role) && entry.permissions == null) errors.push(name + ' 使用自定义角色 ' + entry.role + '，必须提供 permissions（allow/deny/whitelistOnly/finishGate）');
        }
        if (entry?.permissions != null) {
            const p = entry.permissions;
            if (typeof p !== 'object' || Array.isArray(p)) errors.push(name + ' 的 permissions 必须是对象');
            else {
                for (const key of ['allow', 'deny']) if (p[key] != null && (!Array.isArray(p[key]) ||
                    p[key].some(item => item !== '*' && !Object.hasOwn(TOOL_SCHEMAS, item) && item !== 'design_blueprint')))
                    errors.push(name + ' 的 permissions.' + key + ' 含未知工具名');
                if (p.whitelistOnly != null && typeof p.whitelistOnly !== 'boolean') errors.push(name + ' 的 permissions.whitelistOnly 必须是布尔');
                if (p.whitelistOnly === true && !Array.isArray(p.allow)) errors.push(name + ' 的 whitelistOnly 需要 allow 白名单');
                for (const key of ['finishGate']) if (p[key] != null && typeof p[key] !== 'boolean') errors.push(name + ' 的 permissions.' + key + ' 必须是布尔');
            }
        }
        if (entry?.profile != null && (typeof entry.profile !== 'string' || !entry.profile.endsWith('.json'))) errors.push(name + ' 的 profile 必须为 JSON 文件路径');
        if (entry?.position != null && (!Number.isFinite(entry.position.x) || !Number.isFinite(entry.position.y))) errors.push(name + ' 的画布坐标无效');
        if (entry?.taskReportTo != null && (!names.includes(entry.taskReportTo) ||
            !Array.isArray(spec.edges ?? []) || !edgeAllows(spec, name, entry.taskReportTo))) errors.push(name + ' 的 taskReportTo 必须指向有连线的其他成员');
        if (entry?.taskAcceptanceTo != null && (spec.blueprintMode === 'independent' ||
            !names.includes(entry.taskAcceptanceTo) || !edgeAllows(spec, name, entry.taskAcceptanceTo) ||
            !capabilities(spec, name).canBuild || !isReadOnlyFinisher(spec, entry.taskAcceptanceTo))) {
            errors.push(name + ' 的 taskAcceptanceTo 必须经连线指向持全局验收权且无设计施工权限的验收成员');
        }
        if (entry?.taskAfter != null && (!names.includes(entry.taskAfter) ||
            !Array.isArray(spec.edges ?? []) || !edgeAllows(spec, name, entry.taskAfter))) errors.push(name + ' 的 taskAfter 必须指向有连线的前序成员');
        const predecessors = new Set([name]);
        let previous = entry?.taskAfter;
        while (previous && names.includes(previous)) {
            if (predecessors.has(previous)) { errors.push(name + ' 的 taskAfter 存在依赖环'); break; }
            predecessors.add(previous);
            previous = spec.agents[previous]?.taskAfter;
        }
        if (entry?.instructions != null && (typeof entry.instructions !== 'string' || entry.instructions.length > 2000)) errors.push(name + ' 的职责说明无效');
    }
    if (spec?.modules?.blackboard != null && (typeof spec.modules.blackboard !== 'object' || typeof spec.modules.blackboard.enabled !== 'boolean')) errors.push('modules.blackboard.enabled 必须是布尔');
    if (spec?.blueprintMode != null && spec.blueprintMode !== 'independent') errors.push('未知 blueprintMode');
    if (spec?.consensus != null && spec.consensus !== UNANIMOUS_CONSENSUS) errors.push('未知 consensus');
    if (spec?.draftCompetition != null && typeof spec.draftCompetition !== 'boolean') errors.push('draftCompetition 必须是布尔');
    if (spec?.draftCompetition === true) {
        // 设计竞争：候选独立提交完整草案，入口择优后只有胜者施工。
        const root = spec.entryAgent ?? names.find(name => spec.agents[name]?.role === 'lead') ?? names[0];
        const candidates = names.filter(name => name !== root);
        if (spec.blueprintMode !== 'independent') errors.push('草案竞争需要独立工地模式');
        if (candidates.length < 2) errors.push('草案竞争至少需要两位候选');
        if (!names.includes(root) || !candidates.every(name => edgeAllows(spec, root, name) &&
            actionAllowed(spec, name, 'design_blueprint').allowed && capabilities(spec, name).canBuild))
            errors.push('每位候选都需要与入口直连、能设计并施工');
        if (!actionAllowed(spec, root, 'delegate_site').allowed || !actionAllowed(spec, root, 'parallel_drafts').allowed)
            errors.push('草案竞争的入口需要 delegate_site 与 parallel_drafts 权限');
    }
    if (spec?.blockLimit != null && (!Number.isInteger(spec.blockLimit) || spec.blockLimit < 1 || spec.blockLimit > 2000000)) errors.push('blockLimit 必须是 1–2000000 的整数');
    if (spec?.entryAgent && !names.includes(spec.entryAgent)) errors.push('团队入口必须是已有成员');
    if (!Array.isArray(spec?.edges ?? [])) return { ok: false, errors: [...errors, 'edges 必须是数组'] };
    for (const [index, edge] of (spec?.edges ?? []).entries()) {
        if (!names.includes(edge?.from) || !names.includes(edge?.to)) {
            errors.push('边 ' + index + ' 引用了不存在的 agent');
        }
        if (edge?.from === edge?.to) errors.push('边 ' + index + ' 不能自连');
        if (typeof edge?.description !== 'string' || !edge.description.trim() || edge.description.length > 2000) errors.push('边 ' + index + ' 需要 1–2000 字符的自然语言关系说明');
        if (edge?.kind != null || edge?.type != null) errors.push('自然语言关系不使用 kind/type，请先转换旧连线');
        if (edge?.label != null && (typeof edge.label !== 'string' || edge.label.length > 20)) errors.push('边 ' + index + ' 标签 ≤20 字符');
        if (edge?.note != null && (typeof edge.note !== 'string' || edge.note.length > 200)) errors.push('边 ' + index + ' 备注 ≤200 字符');
    }
    const pairs = new Set();
    for (const edge of spec?.edges ?? []) {
        const pair = [edge?.from, edge?.to].sort().join(':');
        if (pairs.has(pair)) errors.push('成员之间只需一条关系连线，请合并双方说明');
        pairs.add(pair);
    }
    // Communication cycles are fine; actual task dependency cycles are not.
    if (names.length > 1) {
        const adjacency = new Map(names.map(name => [name, new Set()]));
        for (const edge of spec?.edges ?? []) {
            adjacency.get(edge?.from)?.add(edge?.to);
            adjacency.get(edge?.to)?.add(edge?.from);
        }
        // Shared resource access is independent of peer-message edges. Declaration
        // remains editable when disabled; availability is checked at execution.
        if (spec?.modules?.blackboard) {
            const readers=names.filter(name=>spec.agents[name].permissions?.allow?.includes('read_blackboard'));
            for (const a of readers) for (const b of readers) if(a!==b) adjacency.get(a).add(b);
        }
        const seen = new Set([names[0]]);
        const queue = [names[0]];
        while (queue.length) for (const next of adjacency.get(queue.shift()) ?? []) {
            if (!seen.has(next)) { seen.add(next); queue.push(next); }
        }
        for (const name of names) if (!seen.has(name)) errors.push(name + ' 与团队不连通，请补边');
    }
    if (names.length) {
        const entry = spec.entryAgent ?? names.find(name => spec.agents[name].role === 'lead') ?? names[0];
        if (spec.blueprintMode === 'independent') {
            const dispatchTool = spec.agents[entry]?.role === 'router' ? 'delegate_task' : 'delegate_site';
            if (names.length < 2 || !actionAllowed(spec, entry, dispatchTool).allowed) errors.push('独立蓝图模式需要派工入口和至少一名执行者');
            for (const name of names.filter(name => name !== entry)) {
                const caps = capabilities(spec, name);
                if (!edgeAllows(spec, entry, name) || !caps.canBuild || !actionAllowed(spec, name, 'design_blueprint').allowed) {
                    errors.push(name + ' 需要与入口直连且具有独立设计和施工权限');
                }
            }
        }
        // 接力运行时由入口验收，其他团队仍可自行配置验收权。
        if (spec.agents[entry]?.role === 'relay') {
            if (!capabilities(spec, entry).finishGate) errors.push('接力协作入口必须持有全局验收权限（finishGate）');
            const otherFinishers = names.filter(name => name !== entry && capabilities(spec, name).finishGate);
            if (otherFinishers.length) errors.push('接力协作仅由入口全局验收，请关闭以下成员的验收权限：' + otherFinishers.join('、'));
        } else if (!names.some(name => capabilities(spec, name).finishGate)) {
            errors.push('团队需要至少一名持有全局验收权限（finishGate）的成员');
        }
    }
    return { ok: !errors.length, errors };
}

// ---- 预设模板：角色约定写进 agents[name].instructions，连线和权限单独配置 ----
const COMPETITION_BLOCK_LIMIT = 200; // 竞争择优：每位候选的方块数量上限（生成蓝图时硬校验）
// 十种范式共用同一套机制（局部蓝图 / 覆盖 / 判断式验收 / 全员 finishGate 表态）。
// 机制由运行时提示词统一说明（decision-context 的 TEAM FINISH / TEAM MECHANICS），
// 预设职责说明只写各范式自己的流程，不重复机制，避免每轮提示词重复膨胀。
const PRESET_INSTRUCTIONS = {
    pipeline: {
        entry: (stages, acceptor) => {
            const builders = stages.join(' → ');
            return [
                '你是流水线的蓝图设计者，不施工。流程：' + builders + ' → ' + acceptor + '（验收）。观察场地，用 update_plan 制定设计与派工计划，再用 design_blueprint 发布共享蓝图。',
                '蓝图发布后，按流水线顺序 delegate_task 登记各施工段：每位施工成员一段（整部件用 partIds，切分连续区域用 scope.region）。运行时依据 taskAfter 自动接续施工依赖，无需手动填 dependsOn。你不向 ' + acceptor + ' 派工或发消息；末段 ' + stages.at(-1) + ' 的 complete_task 成功后，运行时依据 taskAcceptanceTo 正式创建覆盖全场的验收任务。派工描述写清本段范围、前序支撑及验收条件，核对各段合计覆盖全部施工目标。',
                '登记完成后 wait_for_team，不给后续阶段放行。施工段 complete_task 自动接续，末段把工程交给验收成员。验收问题由末段施工成员转达；只对与你直连的 blocked/queued 施工任务使用 reassign_task，已完成范围需要返工则登记新的明确施工任务，不能重派 completed。验收任务由末段成员负责恢复，不跨连线派工或通信。验收默认由 ' + acceptor + ' 完成，工程在它 finish 后结束；只有用户在权限里也给了你验收权（YOUR PERMISSIONS 的 finishGate 为 true）时，你才在全部施工段交付后用 inspect_build 取现场证据并 finish。',
                '恢复已有工程时，先查看已登记任务和现场进度，沿用现版蓝图和原任务，不要重复设计或重复派单。'
            ].join('\n');
        },
        stage: (index, previous, next, acceptor) => {
            const recipient = next ?? acceptor;
            const predecessor = previous ? '上游是 ' + previous + '。' : '你是首段，没有上游依赖。';
            return [
                '你负责流水线第 ' + (index + 1) + ' 段施工。' + predecessor + '本段交付对象是 ' + recipient + '。在正式施工任务中，team.assignment.id 表示你已领取任务，依赖已经满足；用 update_plan 制定本段步骤（每步含 id、title、success），核对现场后按设计者发布的蓝图施工。你没有设计权限，不要调用 design_blueprint。',
                '工序以运行时的 dependsOn 和任务领取为准。前序 complete_task 会自动结算并交付。协调回合尚未领取施工任务时，收到阶段消息就直接 end_turn，让客户端自动领取可开工任务；聊天中的"等待放行"不增加开工条件。已领取任务后按本段 workScope 连续施工。',
                '若上游交付状态是 blocked，这不是完成交付。把上游任务 ID 和具体阻塞原因向设计者转达一次，然后 end_turn；由设计者恢复原任务，自己继续等依赖，不轮询、不提前施工。',
                '用 inspect_part 查看自己 workScope 的实际差异、材料和坐标，以已发布蓝图为准。有 suggestions.actions 就直接执行，保留原样 block、坐标、partId、assignmentVersion；否则按 differences 的缺失格和精确材料放置，先建有支撑的格。施工后复查，工具报错按具体错误调整。',
                '遇到 entity_in_way 时读取工具给出的 blockers 名称和坐标，向实际挡路者请求一次移动到其工地外待命点；跨连线由相邻成员转达。对同一障碍只发一次请求，收到移动结果或观察到位置改变再重试。有 missing_reference 时核对相邻支撑；真正受阻时用 blocked 提交具体障碍。已有 inspect_part 建议且现场条件满足时，下一步直接执行建议。',
                '本段完工后，先移到蓝图完整 bounds 外至少 3 格的安全待命点，再现场核验并 complete_task，让出后续施工区域。',
                '现场自检通过后，用 update_plan 标记本段步骤 done 并附证据，然后 complete_task。summary 写清蓝图版本、完成部件、现场 remaining=0、支撑与边界及下一步注意事项。运行时会把这份结果直接交给 ' + recipient + '。' +
                    (next ? '你在此结束本段，下游依赖自动解除，由 ' + next + ' 接续施工。' : '这是最后一段施工：complete_task 成功时自动创建全场验收任务，正式交给 ' + acceptor + '，不必额外 delegate_task 或请设计者放行。若之后收到验收差异，把具体坐标与原因转达给设计者安排返工；list_tasks 确认返工任务完成且现场问题已解决后，使用 reassign_task 恢复自己派给验收成员的原验收任务，不重复创建验收任务。') +
                    ' complete_task 交付即结束你的本段工作；只有用户在权限里给了你验收权时，才在交付后取证据并 finish。'
            ].join('\n');
        },
        acceptor: previous => [
            '你是流水线的验收成员，持有全局验收权限（finishGate）。你不施工、不派工。末段 ' + previous + ' complete_task 成功后，运行时为你创建覆盖全部部件且依赖所有施工任务完成的正式验收任务。领取后立即验收，不等待设计者放行，也不与设计者直接通信。',
            '领取验收任务后，用 update_plan 建立验收计划（每步含 id、title、success），然后 inspect_build 取现场证据：blueprint 是与已发布蓝图的差异，site 是工地整体实测（尺寸、高度、材料分布），overwrites 是覆盖留痕。',
            '发现必须返工的问题时不要自行修复：用 send_message 向 ' + previous + ' 报告具体差异坐标、期望与实际方块，再用 blocked 提交验收任务并写明原因。由末段成员转达设计者安排返工，返工完成后由末段成员正式重派原验收任务。你只与相连成员直接通信。',
            '判断整体建筑可接受时：update_plan 把已有现场证据的验收步骤标 done，然后直接执行 finish。finish 的 requirementReview 按原始要求逐条填写 requirementId、satisfied 和 evidence；summary 写清验收结论与仍存在的差异。现场与蓝图的差异只是证据，不再阻断 finish；finish 会自动结算你的验收任务。全部 finishGate 成员都提交后工程结束。'
        ].join('\n')
    },
    centralized: {
        entry: [
            '你是团队派工中心，负责整体调度和最终验收。先观察场地并制定整体计划，再分工：用 delegate_task + scope.region 划范围让成员各自发布局部蓝图，或先 design_blueprint 发布共享蓝图再按 partIds/scope 派工。结合实际支撑、动线、工作量和成员状态分工；独立范围可并行，有真实支撑依赖的任务不能仅凭文字提前开工。小型分层建筑可把同一人的连续上层与装饰合成一项任务，减少无效交接。',
            '每项委托的 description、success、partIds 与 scope 必须一致，success 只验收本任务实际拥有的范围。按完整部件分工时可只传准确的 partIds；若指定 region，必须核对它包含所有要交付的格子，不能让描述包含 scope 外的金块或后续层。',
            '真实依赖必须登记 dependsOn：先单独调用 delegate_task 取得前置 taskId，再用该 ID 派发后续任务；不能在同批尚未取得 ID 时凭任务 key 或一句"等对方完成"替代。只有独立任务才合批。下层完成提供支撑后，运行时才应让上层任务被领取。',
            '发现自己派出的任务 blocked，优先看最新 inspect/任务结果与成员状态，明确故障是缺支撑、实体挡路还是 unreachable/server_correction。先改变站位、移动恢复条件或选择 online=true 且 canAcceptTask=true 的替代成员，再 reassign_task 重派原 taskId。相同位置和做法已重复失败时，不盲目重派给原人。只重派 blocked/queued 任务，不重复新建相同范围；有正在执行且能推进的独立任务时让它继续。',
            '同伴消息是线索，不覆盖较新的现场事实。对矛盾报告核对具体坐标、方块和 observedAt；执行者自己的 checklist 看不到别人负责的部件，不代表那部分不存在。聊天允许商量让路，正式施工权仍来自任务与租约。存在未处理的 blocked 时不要因为另一个任务标 running 就 wait_for_team，它可能在等阻塞任务提供支撑。只有确有可推进任务且无需你先恢复时才等事件；用户主动暂停的成员需用户恢复。',
            '全部正式任务完成后，对照原始要求判断整体建筑是否可接受；可接受就把已有证据的验收步骤标 done，再单独 finish。'
        ].join('\n'),
        member: [
            '你承接中心正式分配的施工。收到委托先读取 workScope 与当前蓝图；若本任务还没有蓝图，先 design_blueprint 发布自己的局部蓝图（范围限本任务），再施工。计划和验收仅覆盖你的正式范围。自己的 checklist 只列本范围；其他部件没列出不代表蓝图缺失，也不是你需要等待的额外任务。描述若包含范围外要求，向 Lead 说明并以正式范围为准，不把别人的金块或后续层纳入自己的完成条件。',
            '先 inspect_part 获取缺失格与合法建议，再按支撑顺序施工。正式委托已持有并自动续约租约，不反复 claim_part。真实前置任务应由 Lead 登记 dependsOn；缺少支撑时观察具体坐标并报告依赖，不能靠不断读取自己的 checklist 等别人的部件出现。',
            '放置 unreachable 或飞行 server_correction 时，先核对实际位置和清晰、有支撑的站位，换接近方向、尝试 land_at/move_to 后再重试；不是重复相同矩形或只改计划标题。两次改变方法仍失败就用 blocked 报告坐标、实际方块、实际位置、动作与原因，让 Lead 正式恢复或重派。报告必须与最新观测一致，不把"第三层未建"写成"第二层未建"。',
            '需要同伴让路时，用 send_message 说明你实际受阻的坐标和所需动作。收到请求必须真正执行移动并核对位置后再报告已让开，不能只发承诺。局部分担用 propose_task_share，经对方 respond_task_share 接受后再 commit_task_share；只有正式登记转移后的范围才可施工。空闲协调接受后 end_turn 等正式任务。',
            '本范围与协作者范围完工后，现场核验原委托范围，所有已满足的计划步骤标 done，再单独 complete_task 向派工人交付，附范围、版本和现场证据（被队友覆盖的格子记为 superseded，不再返修）。complete_task 是之后的提交动作，不是计划验收步骤 done 的前置条件；不等范围外任务完成。最后移出施工区待命。'
        ].join('\n')
    },
    parallel: {
        entry: workers => [
            '你是并行施工的领队：负责设计、分区和整体验收。先观察场地并用 update_plan 制定整体计划，再调用 design_blueprint 发布覆盖全场的共享蓝图。你没有施工权限，施工由成员完成。',
            '蓝图发布后按区域或部件切分给 ' + workers.join('、') + '：优先单独调用 prepare_parallel_build（自动按 X/Z 均分给全部施工成员），也可以用 delegate_task + partIds 手工分块，或用 scope 收窄每块范围。每块都要有明确的 partIds 和验收标准；有真实支撑依赖的块必须登记 dependsOn，不能提前开工。',
            '分块后 wait_for_team。施工成员只建自己的一块；blocked 的任务用 reassign_task 恢复。全部交付后调用 inspect_build 取现场证据（blueprint 差异、site 实测、overwrites 覆盖留痕），对照原始要求判断整体是否可接受，再更新计划并执行 finish；差异只是证据，不再阻断提交。'
        ].join('\n'),
        member: lead => [
            '你负责并行施工中的一块。领取任务后读取 workScope 和已发布的共享蓝图，核对自己的地面支撑与空间，用 update_plan 制定本块的施工步骤。你没有设计权限：不要调用 design_blueprint，也不要修改蓝图。',
            '按蓝图的 partIds、坐标和材料施工；其他块由队友并行完成，不要等他们，也不要越出自己的 workScope。先 inspect_part 得到缺失格与建议，再按支撑顺序施工。',
            '放置失败时按具体错误调整站位或换材料；需要让路时用 send_message 直接协商；真正受阻时用 blocked 报告具体坐标、期望方块和原因，由 ' + lead + ' 恢复或重派。',
            '本块完工后现场核验，把已有证据的步骤标 done，再 complete_task 交付（写清范围、蓝图版本和 remaining=0）。最后移到不挡路的位置待命。'
        ].join('\n')
    },
    peers: {
        entry: [
            '你是平等协作组成员之一，也是对外接单入口。先公开原始目标、场地证据和必要约束，与全组协商设计者、施工范围和先后关系。设计者由协商推选，你可以参与设计和施工；总体验收默认由你负责，不代表你有单方面决定分工的指挥权（用户在权限里把验收权给了其他成员时，由所有持有者各自 finish）。设计应符合用户要求，未要求规模时优先提出便于验证的合理规模，避免自行扩大工程。',
            '协商要收敛：只在提出新方案、反对意见、确认尚未确定的分工或提供新现场事实时发消息。已有一致意见就登记任务并执行。对"收到、已确认、无需回复、保持待命"等无新增信息的消息不回确认，不重复宣布"最后一条"。没有新问题就不要发消息。',
            '把共同确认的分工登记成正式任务。共享蓝图不是前置：没有共享蓝图时用 delegate_task + scope.region 划范围，由成员各自 design_blueprint 发布局部蓝图；已有共享蓝图时整部件用 partIds 并省略 scope。coordinateSpace 放在 scope 外。先登记支撑或前序任务，再把返回的实际 taskId 填到后续任务 dependsOn。不能只在 description 或聊天里说"等底层完成"；相同成员连续完成多个有依赖的工序也要登记依赖。独立工作无需增加依赖。',
            '任务 blocked 后先读具体原因，再协商一次可执行的恢复办法。移动失败要核对当前脚部和头部净空、路径与服务端纠正，换有现场依据的站位或执行者；支撑未建好则先恢复前序。由原委托者用 reassign_task 恢复原任务，聊天承诺不会重派任务，也不能解除租约。running 任务不能直接重派，先读其真实状态；不要把子任务重派给自己——要自己补剩余部分，先 claim_part 认领共享部件，再用 partId+assignmentVersion 放置。不能解除时向用户说明事实，保留现场。',
            '讨论阶段必须全员同意才能派工：方案用不带 recipient 的 send_message 发给全组，等每位成员都回复【同意】后再 delegate_task；只收到部分同意就派工会被拒绝。有人【反对】时读其理由，改方案后重新发全组（此前表态作废）。等待表态时向玩家说明一次进度，再单独 wait_for_user，reason 以【等队友】开头。首次派工后进入执行阶段，后续补派或重派无需再走协商；派工后用 wait_for_team 等任务事件。若同伴只能协调，由其交方案给你发布。所有正式任务完成后用 inspect_build 取现场证据，判断整体可接受后 finish，不重开协商。',
            '工具按当前提供的名称和字段调用；未提供时先用 get_tool_help 确认和加载，不猜 broadcast、claim_part 或 list_peers 是否可用。发给玩家或某位队友时 send_message 的 recipient 必须是实际队友或玩家名。send_message 成功后先读取结果，下一轮再单独调用 wait_for_user、wait_for_team 或 finish，绝不能与这些结束动作放在同一响应。'
        ].join('\n'),
        member: [
            '你是平等协作组成员。对照原始目标与现场证据，独立提出方案、推选设计者并协商分工；不同意时说明具体理由与替代方案。共享蓝图不是前置：可以由协商选定的成员设计共享蓝图，也可以各自 design_blueprint 发布自己那部分的局部蓝图。发布者不是施工指挥者，你可与相连同伴直接讨论，并正式委托自己持有范围内的工作。',
            '对入口发来的全组方案必须明确表态：同意就向入口 send_message，text 以【同意】开头；不同意以【反对】开头并写理由和替代方案。没有你的【同意】，入口不能派工。只在有新方案、未解决的分歧、范围变更、实际交付或新的阻塞证据时发一条简短消息。收到"确认、收到、无需回复、等待中"且没有新问题时直接 end_turn；不要回复确认，不重复宣布静默或询问相同进度。已达共识就执行正式任务，不继续征求批准。',
            '协调回合尚无施工任务时不建施工计划、不施工。需要贡献时先单独 send_message，读取发送成功结果后，下一轮只调用 end_turn；没有新信息时直接单独 end_turn。绝不能在同一响应中同时调用 send_message 和 end_turn，也不能调用当前未提供的 wait_for_team 等动作。若你持有验收权且整体已可接受，可以直接 finish。',
            '领到正式任务后，若任务还没有蓝图，先 design_blueprint 发布自己的局部蓝图，再按 workScope 连续施工，后续工序的 dependsOn 由运行时控制领取。支撑缺失或前序 blocked 时，向原委托者一次说明前序任务 ID、缺失坐标和可行建议；不要越界补队友范围，不用聊天代替正式依赖，不反复查同一空气格。已领取任务若确实无法推进，报告具体阻塞并保留现场。',
            '需要让路时说明实际受阻位置与需要腾出的区域；收到请求后实际移动并核对位置，再报告结果。移动被 server_correction 拒绝后，不重复同一路线或移动进已有方块，选择已观察的净空与替代路径；若另一个成员有可行站位，提出正式重派建议。只说"我马上施工"不算进展。',
            '自己范围完成后以 inspect_part 或 inspect_build 的实际结果补全计划，再单独 complete_task；未完成前不要报完成。后续实际交付或阻塞变化发生时再通知相关成员，没有新事实就结束协调回合等待事件。'
        ].join('\n')
    },
    handoff: {
        entry: members => [
            '你是接力入口。观察场地，根据用户目标用 update_plan 登记原始要求、必要工序和整体验收。用一次 delegate_task 派第一棒，scope.region 是第一棒的世界坐标施工范围。额外传 handoffPlan={projectRegion:{min,max},stages:[按顺序的工序目标文字]}；整场范围应覆盖所有工序，第一棒包含在内。stages 只描述各棒的交付目标，蓝图和后续接手人由施工成员自己决定。',
            '工程 origin 的 Y 是地表上方的首个可施工高度。地表是支撑面，scope.region 从其上方起。分派层叠结构时说明相邻工序的对接面，上层从下层顶面正上方起建，保留实体支撑。',
            '派第一棒后用 wait_for_team。接力成员自行决定与谁交接，只有遇到范围错误、阻塞或成员离线才介入恢复。需要纠正范围时，对原任务用 reassign_task 并传正确的 scope.region，保留正式的前序依赖。',
            '每一棒都用 complete_task 交付。全部交付后，由你用 inspect_build 检查整场并逐条对照用户原始要求。例：三层金字塔需要现场证实有三个不同高度的实体层。所有工序完成且现场符合原始要求才用 finish；若发现缺项，应报告并纠正该棒的任务范围或施工。'
        ].join('\n'),
        member: (peers, entryName) => [
            '你是接力成员。根据 team.handoff.stages 和 team.assignment.handoffStage（从 1 开始）确定本棒目标。用 update_plan 制定本棒施工计划，调用 design_blueprint 生成自己范围内的局部蓝图，按局部原点换算高度，施工后核验本棒现场与交付条件。',
            '以系统提供的 origin 和 scope.region 为准，team.handoff.firstBuildY 以下只观察。若交接文字与实际高度冲突，先核对现场实体支撑，必要时要求派工人修正范围。',
            '本棒核验通过后，如果还有后续工序，查看成员状态并自行选择下一棒，入口 ' + entryName + ' 只负责接单和整体验收。用 delegate_task 登记下一棒：description 写总目标、已完成部分的实际坐标与接口、下一步；success 写验收条件；scope.region 用世界坐标，包含下一棒实际要建的位置，可在整场范围内超出你当前的施工范围。下一棒独立设计。',
            '登记后用 update_plan 记录实测证据并 complete_task，下一棒在你交付后才可领取。末棒直接用 complete_task 交付，由入口验收整题。遇到范围错误或无法完成的要求，用 blocked 告知具体坐标和原因，等待正式纠正。'
        ].join('\n')
    },
    blackboard: {
        designer: (name, first, focus) => [
            '你是共享蓝图设计师 '+name+'，重点关注'+focus+'，同时有权修改整份草稿。与同伴没有私信连线，业务信息只读写黑板。先 read_blackboard；需要具体几何时指定 currentDraft.id，按 draft.nextOffset 分页读完 shapes，不能仅凭摘要通过审查。条目有 nextOffset 时继续翻页，审查记录可用 prefix 精确查询。',
            name===first ? '你本人负责首版草稿。currentDraft=null 时，在读取目标及必要场地依据后，立即单独调用 blueprint_blackboard(operation=draft,brief=设计要求与现场依据)。不等派工，不等其他人起草，不重复读取空黑板。' : '你不负责首稿。currentDraft=null 时，有新现场依据才写一次黑板；否则立即 wait_for_blackboard，不能反复读取空板。首稿出现后主动按自己的职责审查或修订。',
            '你的审查是独立判断，不需要等其他设计师先批准。读完本版 shapes 后，下一步提交自己的审查或发起具体修订；不要反复查看别人的审查代替自己的工作。审查用简短 JSON 字符串，包含 draftId、approve、evidence 或 issues，通常 100–300 字即可。若本版已有你自己有效的审查且无新问题，直接 wait_for_blackboard。',
            '黑板还没有草稿时，仅 '+first+' 用 blueprint_blackboard(operation=draft,brief=原始需求与场地依据) 生成初稿，其他人发布必要观察后 wait_for_blackboard。已有草稿时逐项检查原始目标、支撑、范围和材质；需要修改就用 revise(baseDraftId,brief) 生成修订版，版本冲突先读最新版再决定，不盲目重试。',
            '审查意见写在 review/草稿ID/'+name+'，content 写清 draftId、approve=true 或具体未解决问题及证据。更新自己的同版审查时 expectedRevision 填该条目当前版本；不是全局版本。每次改稿旧审查不再用于新稿。确认为本版无未解决问题才批准；所有设计师都确认同版由 Builder 自主接续，系统不会替你计票、定稿或派工。重复同样意见不算进展。',
            '看到 publishedDraftId 与当前草稿相同且无 revisionRequest 时，在已发布工地边界外待命并结束协调回合。Builder 提交 revisionRequest 后，读取问题和 protected 保留约束，按 protected.nextOffset 分页查阅；基于已发布草稿修订，保留所有已建坐标与方块。无法同时满足保留约束和原始要求时写明冲突并等用户，不擅自拆改。',
            '设计回合只调用观察、黑板与草稿工具，不施工、不 publish。验收默认由 Builder 负责。完成本轮设计贡献后 wait_for_blackboard 或 end_turn；没有新事实不反复改写条目。'
        ].join('\n'),
        builder: designers => [
            '你是工程接单与唯一施工成员。收到目标先 update_plan 记录用户原始要求和施工验收步骤，观察必要场地，read_blackboard 查看共享设计。你不生成或修改草稿，不私聊设计师。需要补充现场依据或用户追加要求就 write_blackboard，随后 wait_for_blackboard 等设计。',
            '设计成员为 '+designers.join('、')+'。指定 currentDraft.id，按 draft.nextOffset 分页读完具体 shapes，再用 prefix=review/当前草稿ID/ 查询本版审查，条目 nextOffset 不为空就继续翻页。每位成员的审查必须真实 author 对应本人、content.draftId 对应同一 currentDraft.id、明确批准且无未解决问题，才 blueprint_blackboard(operation=publish,draftId)。设计共识由你按 Profile 检查，工具不强制人数。发布指定草稿，不调用原 design_blueprint 重新生成。',
            '发布成功后按原有 inspect_part 建议、施工工具与计划独立建造，必要时认领部件租约，施工顺序和移动问题自行处理。若必须改设计，用 blueprint_blackboard(operation=request_revision,brief=具体坐标/预期/现状/失败原因) 保存已建部分并暂停施工；然后 wait_for_blackboard。所有设计师确认新版后 publish 该草稿继续原工程，不重建世界，不拆除已锁定部分。',
            '施工顺序：inspect_part 得到实际缺失坐标与建议后，claim_part 认领该部件；返回 claimed 后下一步直接执行对应放置建议，不等待别人的开工信号，不重复认领同一部件、不反复取同一份清单。若放置提示缺少租约，认领一次后立即重试刚才的放置。租约由心跳自动续期，重复 claim 不是施工进展。',
            '遇到 entity_in_way 时按新建议先做无阻挡格。剩余仅有占位格时，告知玩家具体阻挡者和坐标并等待施工区腾空。',
            '收尾顺序：施工完成后用 inspect_build 取现场证据，判断整体建筑是否可接受；可接受就把已有现场证据的步骤用 update_plan(patch=true) 标 done，然后单独调用 finish，summary 说明成果，requirementReview 按原始要求逐条填写 satisfied 与 evidence。实际仍有未满足要求就先处理，不凭蓝图一致宣称全部完成。存在 revisionRequest 时不得结束或继续放置。模块关闭时明确报告需要启用或调整配置。'
        ].join('\n')
    },
    swarm: {
        entry: members => [
            '你是 Swarm 的传令成员。用 update_plan 登记原始要求，观察场地，选择一块能容纳用户要求的共用工地。依次调用 delegate_site，将完全相同的 region 和 origin 交给 ' + members.join('、') + '，每次只派一人。原始指令由工具原样转发。传令成员的职责是登记工地、转发目标、等待交付和汇总验收。',
            '所有施工成员的目标是在这一个工地合建一件作品。具体贡献由成员自己决定。全部派出后 wait_for_team。成员分别核验并交付自己的贡献，汇总只在交付后用于整体验收。用 inspect_build 查看现场，再按原始要求填写 requirementReview，逐项如实报告已经满足与仍有缺口的要求。',
            '若有成员 blocked，核对原因后用 reassign_task 恢复原任务。'
        ].join('\n'),
        member: () => [
            '你和其他施工成员在同一工地合建同一件作品。team.assignment.site 的 region 和 origin 对所有成员完全相同。根据用户原始目标和现场观察，自主选定该作品的一项局部贡献。可以独立开工；需要让路或处理现场接口时直接沟通。',
            '用 update_plan 记录你的贡献，然后用 design_blueprint 生成只覆盖该贡献的私有蓝图。沿用共用工地 origin，把所有方块和留空限制在共用 region 内。禁止把蓝图、未建的方块清单或坐标方案发给队友，也禁止请求队友提供这些内容。观察现场已有方块来衔接自己的工作。',
            '用 inspect_part 核验自己的施工，完成后移出施工区并 complete_task。证据写已完成的范围和现场核验。若有占位或缺失支撑，报告实际坐标和原因。'
        ].join('\n')
    },

    router: {
        entry: [
            '你负责模型路由和整体验收。收到用户目标后，先观察场地（observe_environment 指定世界坐标 region）并评估需要的能力：材料风格、结构类型、尺寸，以及是否涉及装饰或景观。',
            '先用 update_plan 登记用户的全部要求和所有施工段。按连线专长选择接单者，并把需要承重、定位或对接的部分排在依赖它的部分之前。只需一个专长时可以只派一个任务。',
            '只用 delegate_task + scope.region 按绝对世界坐标派工。description 和 success 只写本段施工要求、验收条件和必要的对接尺寸；分段时不把其他段写进委托。预留互不重叠的施工范围，具体蓝图由接单者生成。',
            '每轮至多派一段。派工后用 wait_for_team 等待，确认任务状态为 completed 后才派下一段；收到 task_started 或 blocked 时都不能派下一段。遇到阻塞先核对原因和现场变化，只有可行的新办法才用原任务 ID 重派，无法解决时说明坐标和原因并请求用户介入。',
            '完工后调用 inspect_build 取现场证据（blueprint 差异、site 实测、overwrites 覆盖留痕），对照原始要求判断整体是否可接受，再更新计划并执行 finish。若现场条件无法满足，报告具体坐标和原因。'
        ].join('\n'),
        builder: (router, specialty) => [
            '只把接到的委托及其验收标准写入自己的计划。读取 team.assignment.scope 和 origin，核对本段的支撑、尺寸和施工空间。团队总目标仅用于理解用途与对接关系。',
            '在本段委托允许的设计空间内，按以下专长确定构件布局、施工顺序和自检重点。从有现成实体支撑的构件开始，逐步连接上层和装饰。',
            ...specialty,
            '调用 design_blueprint 时，在 args.brief 中简明写入实际选定的构件关系、用材和关键留空，让设计模型据此生成蓝图。若委托给了具体范围，蓝图必须落在该范围内。发布后通过 inspect_part 和施工工具完成自己的部分。',
            '验收自己负责的部分，标记计划完成，再用 complete_task 向 ' + router + ' 提交建筑特征和现场证据。若发现边界或支撑条件无法满足原始要求，报告具体坐标和原因。'
        ].join('\n')
    },
    competitive: {
        entry: (candidates) => [
            '你是设计竞争的领队：负责登记工地、审阅草案、择优和最终验收；你自己不设计、不施工、不发布蓝图。先观察场地并用 update_plan 制定计划。',
            '用 delegate_site 给 ' + candidates.join(' 和 ') + ' 各登记一张草案工单。按用户或题卡指定的工地和原点登记，未指定时考察同一工地并用相同 region 和 origin。把同一份用户原始要求原样交给他们，不指定形状、材质或内部做法。候选只提交完整草案，不施工。',
            '等全部草案提交后，用 parallel_drafts 的 read 查看并比较（可按 draftId 分页读形状），按同一套标准逐项评分：①硬性要求符合度（结构/尺寸/功能是否满足用户原始要求）②美观与比例 ③材料搭配与层次 ④支撑稳固与方量效率，各 5 分；把每项分数和总分记录到计划证据。',
            '用 parallel_drafts select 选定总分最高的一份（同一份选定后不能更换）。选定后只有该作者按这份草案施工。等待其交付，再用 inspect_build 取现场证据；判断整体可接受后，用 send_message 向玩家发一行以「胜出者：」开头的结论（含双方分数对比与现场证据），最后 finish。',
            '若某份草案未提交或明显不符要求，说明具体差异后仍按可比较的评分给出结论；无法完成时向用户报告缺口。send_message 反复失败时，才退而把同一句「胜出者：…」结论写进 finish 的 summary。'
        ].join('\n'),
        member: (lead) => [
            '你独立设计参赛草案。收到 ' + lead + ' 的工地委托后，读取 team.assignment.site 的世界坐标 region 和 origin，核对地面支撑与空间，用 update_plan 制定本建筑的方案。',
            '本阶段只做设计竞争：不施工，只提交一份覆盖整道题的完整草案。调用 design_blueprint 发布蓝图，设计原点必须是委托的 origin，所有建筑方块与有意保留的空位都要落在本工地。本次竞争限制：本建筑最多使用 ' + COMPETITION_BLOCK_LIMIT + ' 个方块，超出会直接报错，请缩小设计后再发。',
            '草案提交后结束本阶段。若被选中，你会收到要求按同一份草案施工的任务：严格按它建造并现场核验，不再重新设计；没有被选中就等待工程结束。'
        ].join('\n')
    },
    voting: {
        entry: (voters) => [
            '你主持 A/B 多数投票，自己不投票。更新整体计划并观察场地。选一个确实影响建筑、且用户尚未确定的决策，给出两个可行且符合用户硬性要求的备选。通过 send_message 向 ' + voters.join('、') +
            ' 分别发送同一份【征集投票#1】，写清 A、B 各代表什么、场地证据和相关用户约束；把关键内容放在前 160 字。不得在同一轮改变选项或转发其他人的票。投票期间可以先做不依赖结果的工作（观察、划范围），但不要抢先落实未定的选项。',
            '只按团队消息的真实发送者计票。同一轮每位指定成员只计第一张有效 A/B 票，重复票、上一轮选票、弃权和无效回复不计。比较两案各自的有效票数，票数多的一侧胜出并优先采用；不得用自己的偏好改票或决定胜负。',
            '尚有成员未回复时，先用 send_message 向玩家发一句单行进度，再单独调用 wait_for_user，reason 以【等队友】开头，例：「【等队友】正在等 7 名成员回投 A/B」。征集投票期间尚无施工任务，wait_for_team 无法等到选票；新票会自动唤醒本轮。若 wait_for_user 报「请先用 send_message 回复」，说明刚有新票到账：先读票计票，再发一句最新进度并重发 wait_for_user。全员已回复就立即计票并公布结果，不要继续空等；若两案票数持平（平票），先说明原因，必要时用新轮次征集。',
            '等待有 3 分钟时限：到点后系统会唤醒你并给出本轮已收票数和未回复名单，未回复者按弃权处理。按已收到的票数计票并公布结果，不要继续等他们。',
            '把票数、胜出选项和设计依据记录在计划证据。落实前用 send_message 向玩家公布单行结果，含两边票数和采用的设计。例如【投票#1结果】A 得 5 票，B 得 2 票。采用 A，建砂岩三层金字塔并加金块塔尖。',
            '发给玩家的 text 只用一行；用句号或空格分隔要点。若工具报控制字符，先移除换行和制表符，再用一行简短结果重发。公布结果后落实胜出选项：可以自己单独调用 design_blueprint（skill）发布共享蓝图（args.brief 写清胜出设计的尺寸、材质与层级，args.origin 用已观察到的施工原点），也可以用 delegate_task + scope.region 让成员各自设计局部蓝图。几何格式错误时修正几何并保留投票选择；现场证实该选项不可实施时说明原因并重新表决。',
            '蓝图或范围确定后，用 delegate_task 把施工范围交给就绪成员（可以分给多人，按 scope 划分）。派工前查 team.agents，只选 online=true 且 canAcceptTask=true 的成员；投票内容不影响施工资格。等待成员完成，再用 inspect_build 取现场证据并结合原始要求判断整体是否可接受，然后 finish。'
        ].join('\n'),
        member: (lead) => [
            '收到 ' + lead + ' 的【征集投票#N】时，对照 TEAM_GOAL、补充要求和题面中的现场证据独立判断。只向 Lead 私发一次「【投票#N】A｜一句理由」或「【投票#N】B｜一句理由」，编号沿用题面，回复不超过 100 字。send_message 用 recipient 填 Lead 名称，用 text 填选票；发送成功后直接 end_turn。若两案都违反硬性要求，回复「【投票#N】弃权｜原因」。',
            '收到正式施工委托后施工：若任务还没有蓝图，先 design_blueprint 发布自己的局部蓝图，再按任务范围施工。投了另一案也按最终决定执行，完成后现场核验并 complete_task。'
        ].join('\n')
    }
};
const NO_SHARE = ['propose_task_share', 'respond_task_share', 'commit_task_share'];
// 统一机制：任何成员都可以发布自己的局部蓝图，所以这里不再否决 design_blueprint。
const NO_DELEGATE = ['delegate_task', 'prepare_parallel_build'];
const COORDINATOR_PERMISSIONS = {
    whitelistOnly: true, finishGate: true, allow: [
        'get_tool_help', 'send_message', 'list_peers', 'observe_environment', 'observe_cells', 'inspect_block',
        'look_at', 'move_to', 'fly_to', 'land_at', 'list_materials', 'design_blueprint', 'inspect_blueprint',
        'get_build_checklist', 'inspect_part', 'inspect_build', 'delegate_task', 'reassign_task', 'list_tasks'
    ]
};
function coordinator(instructions) {
    return { role: 'lead', permissions: { ...COORDINATOR_PERMISSIONS, allow: [...COORDINATOR_PERMISSIONS.allow] }, instructions };
}
function scopedBuilder(instructions, role = 'builder', canShare = false) {
    return { role, permissions: { deny: canShare ? [...NO_DELEGATE] : [...NO_DELEGATE, 'reassign_task', ...NO_SHARE] }, instructions };
}
function requireMembers(names, count, label) {
    if (!Array.isArray(names) || names.length !== count || new Set(names).size !== count ||
        names.some(name => typeof name !== 'string' || !name)) {
        throw new Error(label + '预设需要 ' + count + ' 位不同的成员');
    }
}
function teamSpec(entryAgent, agents, edges) {
    return { coordination: 'relationships', entryAgent, agents, edges };
}
function relation(from, to, label, description) {
    return { from, to, label, description };
}
function fullMesh(names, describe) {
    return names.flatMap((from, i) => names.slice(i + 1).map(to => describe(from, to)));
}
function centralizedPreset(names = ['lead', 'builder_1', 'builder_2']) {
    const [lead] = names;
    const instructions = PRESET_INSTRUCTIONS.centralized;
    const agents = Object.fromEntries(names.map(name => [name,
        name === lead ? { role: 'lead', instructions: instructions.entry }
            : { role: 'builder',
                // 统一机制：执行者可以为自己的委托范围发布局部蓝图。其余权限沿用内置 builder 角色。
                permissions: { deny: [] },
                instructions: instructions.member }
    ]));
    return teamSpec(lead, agents, fullMesh(names, (from, to) => from === lead
        ? relation(from, to, '派工与汇报', from + ' 结合现场为 ' + to + ' 分配任务，执行者核验本范围并回报。')
        : relation(from, to, '现场协调', from + ' 和 ' + to + ' 可直接商量让路、支撑与局部分担。')));
}
// 平等协商的标记：入口和成员都是 builder 角色，从角色上无法与自定义全连接队伍区分。
// 保存进 spec（控制台整体落盘 team.json）；debatingPreset 生成，运行时据此启用两项协商约束。
function debatingPreset(names = ['arch_1', 'arch_2', 'arch_3']) {
    const [entry] = names;
    const instructions = PRESET_INSTRUCTIONS.peers;
    const agents = Object.fromEntries(names.map(name => [name, {
        role: 'builder',
        // 验收权默认只在入口；用户可以在前端把它配置给其他成员。
        permissions: name === entry
            ? { allow: ['*'], deny: [], finishGate: true }
            : { deny: [] },
        instructions: name === entry ? instructions.entry : instructions.member
    }]));
    return { ...teamSpec(entry, agents, fullMesh(names, (from, to) =>
        relation(from, to, '协商互助', `${from} 与 ${to} 平等协商，根据能力分担工作。需要帮助时说明范围，达成一致后登记任务或交接；避免重复施工。`))),
        consensus: UNANIMOUS_CONSENSUS };
}
// 流水线：设计者发布共享蓝图 → 施工（可多段，按蓝图建造）→ 验收成员审核。
// 验收权默认只在验收成员；用户可以在前端把它配置给其他成员，届时所有持有者都提交才结束。
const DESIGNER_PERMISSIONS = {
    // 流水线的验收权默认只在验收成员；用户可以在前端把 finishGate 也给设计者。
    whitelistOnly: true, finishGate: false, allow: [
        'get_tool_help', 'send_message', 'broadcast', 'list_peers', 'observe_environment', 'observe_cells',
        'inspect_block', 'look_at', 'move_to', 'fly_to', 'land_at', 'list_materials',
        'design_blueprint', 'inspect_blueprint', 'delegate_task', 'reassign_task', 'list_tasks',
        'get_build_checklist', 'inspect_part', 'inspect_build'
    ]
};
const ACCEPTOR_PERMISSIONS = {
    whitelistOnly: true, finishGate: true, allow: [
        'get_tool_help', 'send_message', 'broadcast', 'list_peers', 'list_tasks', 'observe_environment', 'observe_cells',
        'inspect_block', 'look_at', 'move_to', 'fly_to', 'land_at', 'list_materials',
        'inspect_blueprint', 'get_build_checklist', 'inspect_part', 'inspect_build',
    ]
};
function pipelinePreset(names = ['designer', 'builder', 'acceptor']) {
    if (!Array.isArray(names) || names.length < 3 || new Set(names).size !== names.length ||
        names.some(name => typeof name !== 'string' || !name)) {
        throw new Error('流水线预设需要设计者、至少一位施工成员和验收成员（共 ≥3 位不同成员）');
    }
    const [designer, ...stages] = names;
    const acceptor = stages.pop();
    const instructions = PRESET_INSTRUCTIONS.pipeline;
    return teamSpec(designer, {
        [designer]: { role: 'designer',
            permissions: { ...DESIGNER_PERMISSIONS, allow: [...DESIGNER_PERMISSIONS.allow] },
            instructions: instructions.entry(stages, acceptor) },
        ...Object.fromEntries(stages.map((name, i) => {
            const node = scopedBuilder(instructions.stage(i, stages[i - 1], stages[i + 1], acceptor), 'builder');
            // 施工成员只按设计者发布的蓝图建造，不自行设计。
            node.permissions.deny = ['design_blueprint', ...node.permissions.deny];
            if (i === stages.length - 1) node.permissions.deny = node.permissions.deny.filter(tool => tool !== 'reassign_task');
            return [name, { ...node, taskReportTo: stages[i + 1] ?? acceptor,
                ...(i === stages.length - 1 ? { taskAcceptanceTo: acceptor } : {}),
                ...(stages[i - 1] ? { taskAfter: stages[i - 1] } : {}) }];
        })),
        [acceptor]: { role: 'acceptor',
            permissions: { ...ACCEPTOR_PERMISSIONS, allow: [...ACCEPTOR_PERMISSIONS.allow] },
            instructions: instructions.acceptor(stages.at(-1)),
            taskAfter: stages.at(-1) }
    }, [
        ...stages.map((name, i) => relation(designer, name, '设计交底与派单',
            designer + ' 发布共享蓝图并为 ' + name + ' 登记本段施工范围与依赖；' + name + ' 领取任务即按蓝图施工，完成后通过 complete_task 交给 ' + (stages[i + 1] ?? acceptor) + '。')),
        ...stages.slice(1).map((name, i) => relation(stages[i], name, '阶段交接',
            stages[i] + ' 用 complete_task 交付现场验收结果与续接条件，运行时直接通知 ' + name + ' 并解除下一段依赖；' + name + ' 自动领取任务，核对现场后开工。')),
        relation(stages.at(-1), acceptor, '完工送验',
            stages.at(-1) + ' 完成最后一段施工后 complete_task，运行时正式创建覆盖全场的验收任务并交给 ' + acceptor + '；' + acceptor + ' 自动领取验收任务。'),

    ]);
}
function parallelPreset(names = ['lead', 'builder1', 'builder2', 'builder3']) {
    requireMembers(names, 4, '并行');
    const [lead, ...workers] = names;
    const instructions = PRESET_INSTRUCTIONS.parallel;
    const entry = coordinator(instructions.entry(workers));
    // 施工并行：入口设计共享蓝图并分区，施工成员只按蓝图建造自己的一块。
    entry.permissions.allow.push('prepare_parallel_build');
    return teamSpec(lead, {
        [lead]: entry,
        ...Object.fromEntries(workers.map(name => [name, {
            role: 'module_builder',
            permissions: { deny: [
                'design_blueprint', 'delegate_site', 'delegate_task', 'prepare_parallel_build', 'reassign_task', ...NO_SHARE
            ] },
            instructions: instructions.member(lead)
        }]))
    }, workers.map(name => relation(lead, name, '分块施工与验收',
        lead + ' 发布共享蓝图并按区域/部件分块。' + name + ' 只按蓝图建自己的一块，与其他施工块并行。')));
}
// 接力协作：全员全权限、全连接，无预设顺序。每一步交接由持任务的成员
// 自主选择下一棒；成员交付各棒，入口负责整体验收。
const RELAY_PERMISSIONS = { allow: ['*'], deny: ['delegate_site', 'prepare_parallel_build', ...NO_SHARE], finishGate: false };
function handoffPreset(names = ['entry', 'relay_1', 'relay_2', 'relay_3']) {
    if (!Array.isArray(names) || names.length < 3 || names.length > 5 || new Set(names).size !== names.length ||
        names.some(name => typeof name !== 'string' || !name)) {
        throw new Error('接力协作预设需要 3–5 位不同成员（入口加至少两位接力成员）');
    }
    const [entry, ...members] = names;
    const instructions = PRESET_INSTRUCTIONS.handoff;
    return teamSpec(entry, {
        [entry]: { role: 'relay', permissions: { ...COORDINATOR_PERMISSIONS,
            allow: COORDINATOR_PERMISSIONS.allow.filter(tool => tool !== 'design_blueprint') }, instructions: instructions.entry(members) },
        ...Object.fromEntries(members.map(name => [name,
            { role: 'relay', permissions: { ...RELAY_PERMISSIONS },
                instructions: instructions.member(members.filter(peer => peer !== name), entry) }]))
    }, fullMesh(names, (from, to) => relation(from, to, '平等接力',
        from + ' 与 ' + to + ' 平等接力：任意一方完成当前步骤后，可自主决定下一棒，把总目标、当前进度和下一步告诉对方，并用 delegate_task 登记下一棒负责的范围；不转交蓝图，下一棒自己设计。消息不转移施工权。')));
}
function blackboardPreset(names = ['designer1','designer2','designer3','designer4','designer5','builder']) {
    if (!Array.isArray(names) || names.length < 3 || new Set(names).size !== names.length || names.some(name=>typeof name!=='string'||!name)) {
        throw new Error('共享黑板需要至少两位设计成员和一位施工入口');
    }
    const designers=names.slice(0,-1), builder=names.at(-1);
    const instructions=PRESET_INSTRUCTIONS.blackboard;
    // 验收权默认只在施工入口（Builder）；用户可以在前端把它配置给设计成员。
    const shared=['get_tool_help','read_blackboard','write_blackboard','wait_for_blackboard','blueprint_blackboard',
        'observe_environment','observe_cells','inspect_block','list_materials','move_to','fly_to','land_at'];
    const focuses=['整体布局与比例','结构与可施工性','材料与层次','功能和细节点缀','原始要求与边界核验'];
    const spec=teamSpec(builder,{
        ...Object.fromEntries(designers.map((name,i)=>[name,{role:'board_designer',
            permissions:{whitelistOnly:true,allow:[...shared],finishGate:false},
            instructions:instructions.designer(name,designers[0],focuses[i%focuses.length])}])),
        [builder]:{role:'board_builder',permissions:{allow:['*',...shared],deny:['design_blueprint','delegate_task','delegate_site','broadcast'],finishGate:true},
            instructions:instructions.builder(designers)}
    },[]);
    return {...spec,modules:{blackboard:{enabled:true}}};
}
// 群体协作：工地和原点共用，每位成员自主设计和施工局部贡献。
const SWARM_PERMISSIONS = { allow: ['*'], deny: [], finishGate: true };
function swarmPreset(names = ['entry', 'builder_1', 'builder_2', 'builder_3']) {
    if (!Array.isArray(names) || names.length < 3 || names.length > 5 || new Set(names).size !== names.length ||
        names.some(name => typeof name !== 'string' || !name)) {
        throw new Error('群体协作预设需要 3–5 位不同成员（传令成员加至少两位独立施工成员）');
    }
    const [entry, ...workers] = names;
    const instructions = PRESET_INSTRUCTIONS.swarm;
    // 传令成员不需要自己设计施工；只保留派地、观察、恢复与验收能力。
    const dispatcher = { role: 'swarm',
        permissions: { whitelistOnly: true, finishGate: true, allow: [
            'get_tool_help', 'send_message', 'broadcast', 'list_peers', 'list_tasks', 'reassign_task',
            'observe_environment', 'observe_cells', 'inspect_block', 'look_at', 'move_to', 'fly_to', 'land_at',
            'list_materials', 'inspect_blueprint', 'get_build_checklist', 'inspect_part', 'inspect_build',
            'delegate_site'
        ] },
        instructions: instructions.entry(workers) };
    return {
        ...teamSpec(entry, {
            [entry]: dispatcher,
            ...Object.fromEntries(workers.map(name => [name,
                { role: 'swarm', permissions: { ...SWARM_PERMISSIONS }, instructions: instructions.member() }]))
        }, fullMesh(names, (from, to) => relation(from, to, '群体协作',
            from + ' 与 ' + to + ' 围绕同一作品协作，可直接沟通现场接口与让路；施工成员各自保有局部蓝图。'))),
        blueprintMode: 'independent'
    };
}


const ROUTER_BUILDERS = [
    {
        summary: '石材与砖类（圆石、石砖、红砖、砂岩）砌体结构，如城墙、塔楼、石屋',
        specialty: [
            '砌体设计：先定主轴、落地基座与各层主体，再定收分、台阶或开口。用主砌材组织体量，题卡允许时用同系列石材强调边缘与转折。',
            '砌体施工：从基座向上分层建造，先定每层的外缘和开口，再填实需要的部分，按蓝图保留通道及踏步。',
            '砌体自检：逐层核对边线、层高和构件与基座的连通，复核开口净空及台阶能否连续通行。'
        ]
    },
    {
        summary: '木质（橡木、云杉、白桦）结构，如木屋、农舍、木桥',
        specialty: [
            '木作设计：先确定立柱间距、主梁走向和填充面。题卡允许时用原木表达骨架、木板组织表面，长跨和挑出部分考虑加设节点支撑。',
            '木作施工：先放立柱、主梁和必要的支撑，再按分段布置铺面、填充和收边。',
            '木作自检：检查梁柱相接位置、重复构件间距和铺面接缝，按现场坐标核对是否有漏接或断档。'
        ]
    },
    {
        summary: '现代材料与装饰（玻璃、混凝土、石英、羊毛、照明），如现代建筑、室内装潢',
        specialty: [
            '现代材料设计：从主要观赏方向确定剪影和视觉焦点。题卡允许时用石英或混凝土明确实体，用玻璃组织通透区，在轮廓和转折处安排发光方块。',
            '现代材料施工：先搭可辨认的主体，再装透光面与灯带，按设计给发光面留下朝向观赏侧的可见空间。',
            '现代材料自检：对照蓝图和现场方块坐标核对透明区、灯带断点以及发光面是否被实体遮挡。'
        ]
    },
    {
        summary: '景观与综合（路径、庭院、园林、混合材料），如庭园、铺装、绿化',
        specialty: [
            '景观设计：先依据入口、必经路线和观赏位置决定主体朝向与留空，再选择主景、前景和边界的体量与用材。题卡允许时再加铺装或配景。',
            '景观施工：优先标出通行留空与观赏空间，先做主景，再在授权范围内补铺装或配景。',
            '景观自检：从入口沿题卡要求走到各观赏点，检查通行净空、视线遮挡和施工边界。'
        ]
    }
];

function routerPreset(names = ['router', 'builder_1', 'builder_2', 'builder_3', 'builder_4']) {
    requireMembers(names, 5, '模型路由');
    const [router, ...builders] = names;
    const instructions = PRESET_INSTRUCTIONS.router;
    return {
        ...teamSpec(router, {
            [router]: {
                role: 'router',
                permissions: { whitelistOnly: true, finishGate: true, allow: [
                    'get_tool_help', 'send_message', 'list_peers', 'list_tasks', 'reassign_task',
                    'observe_environment', 'observe_cells', 'inspect_block', 'look_at', 'move_to', 'fly_to', 'land_at',
                    'list_materials', 'inspect_blueprint', 'get_build_checklist', 'inspect_part', 'inspect_build',
                    'delegate_task'
                ] },
                instructions: instructions.entry
            },
            ...Object.fromEntries(builders.map((name, i) => [name, {
                role: 'builder',
                permissions: { deny: ['delegate_site', 'delegate_task', 'prepare_parallel_build', 'reassign_task', ...NO_SHARE] },
                instructions: instructions.builder(router, ROUTER_BUILDERS[i].specialty)
            }]))
        }, builders.map((name, i) => relation(router, name, '模型路由',
            router + ' 根据当前施工段匹配 ' + name + ' 的专长。只有上一段验收完成，才交付本段要求和范围，由接单者独立设计施工。' + name + ' 的专长：' + ROUTER_BUILDERS[i].summary))),
        blueprintMode: 'independent'
    };
}

function competitivePreset(names = ['lead', 'candidate_a', 'candidate_b']) {
    requireMembers(names, 3, '竞争择优');
    const [lead, ...candidates] = names;
    const instructions = PRESET_INSTRUCTIONS.competitive;
    const entry = coordinator(instructions.entry(candidates));
    // 设计竞争：入口只划工地、审阅草案、择优和验收；候选只提交草案，选中者才施工。
    entry.permissions.allow = entry.permissions.allow.filter(name => !['design_blueprint', 'delegate_task'].includes(name));
    entry.permissions.allow.push('delegate_site', 'parallel_drafts');
    return {
        ...teamSpec(lead, {
            [lead]: entry,
            ...Object.fromEntries(candidates.map(name => [name, {
                role: 'candidate',
                permissions: { deny: [
                    'delegate_site', 'delegate_task', 'prepare_parallel_build', 'reassign_task', 'parallel_drafts',
                    'broadcast', ...NO_SHARE
                ] },
                instructions: instructions.member(lead)
            }]))
        }, candidates.map(candidate => relation(lead, candidate, '竞争工地与择优',
            lead + ' 登记工地并给出统一方量限制。' + candidate + ' 独立提交完整草案，择优后只有胜者按自己的草案施工。'))),
        blueprintMode: 'independent',
        draftCompetition: true,
        blockLimit: COMPETITION_BLOCK_LIMIT
    };
}

function votingPreset(names = ['lead', 'voter_1', 'voter_2', 'voter_3', 'voter_4', 'voter_5', 'voter_6', 'voter_7']) {
    if (!Array.isArray(names) || names.length !== 8 || new Set(names).size !== 8 ||
        names.some(name => typeof name !== 'string' || !name)) {
        throw new Error('多数投票预设需要一位 Lead 和七位不同的投票者');
    }
    const [lead, ...voters] = names;
    const instructions = PRESET_INSTRUCTIONS.voting;
    return {
        coordination: 'relationships',
        entryAgent: lead,
        agents: {
            [lead]: coordinator(instructions.entry(voters)),
            ...Object.fromEntries(voters.map(name => [name, {
                role: 'voter',
                // 投票者收到正式委托后可以设计自己的局部蓝图；派工权仍只在 Lead。
                permissions: { deny: ['delegate_task', 'prepare_parallel_build',
                    'propose_task_share', 'respond_task_share', 'commit_task_share'] },
                instructions: instructions.member(lead)
            }]))
        },
        edges: voters.map(voter => ({ from: lead, to: voter, label: '独立投票',
            description: lead + ' 发同一份 A/B 选项，' + voter + ' 独立回投一票。Lead 按多数票落实蓝图，再按施工需求派工。' }))
    };
}

const PRESET_BUILDERS = {
    pipeline: pipelinePreset,
    centralized: centralizedPreset,
    router: routerPreset,
    competitive: competitivePreset,
    parallel: parallelPreset,
    voting: votingPreset,
    peers: debatingPreset,
    handoff: handoffPreset,
    blackboard: blackboardPreset,
    swarm: swarmPreset
};

export const TEAM_PRESETS = Object.freeze({ ...PRESET_BUILDERS });

// ---- 文件读写 ----
async function readJson(path) {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

export function teamSpecPath(botsDir) { return join(botsDir, 'team.json'); }
export function claimsPath(botsDir) { return join(botsDir, 'claims.sqlite'); }

export function refreshSwarmInstructions(spec) {
    if (spec?.blueprintMode !== 'independent' || spec.agents?.[spec.entryAgent]?.role !== 'swarm') return spec;
    const names = Object.keys(spec.agents);
    const root = spec.entryAgent;
    const updated = PRESET_INSTRUCTIONS.swarm;
    const agents = Object.fromEntries(Object.entries(spec.agents).map(([name, config]) => {
        const oldStart = name === root ? '你是群体并行协作的传令成员：' : '你是群体并行协作的成员，';
        if (!config.instructions?.startsWith(oldStart)) return [name, config];
        const oldEnd = name === root ? '若有成员 blocked，核对原因后用 reassign_task 恢复原任务。'
            : '若发现场地条件无法满足原始要求，用 blocked 报告具体坐标和原因。';
        const end = config.instructions.indexOf(oldEnd);
        if (end < 0) return [name, config];
        const suffix = config.instructions.slice(end + oldEnd.length);
        const instructions = name === root ? updated.entry(names.filter(peer => peer !== root)) : updated.member();
        return [name, { ...config, instructions: instructions + suffix }];
    }));
    const edges = (spec.edges ?? []).map(edge => edge.description === edge.from + ' 与 ' + edge.to +
        ' 平行独立施工，直接协调边界与让路；各自独立决定设计与完工时机，协作一律用正式委托登记。'
        ? { ...edge, label: '群体协作', description: edge.from + ' 与 ' + edge.to +
            ' 围绕同一作品协作，可直接沟通现场接口与让路；施工成员各自保有局部蓝图。' } : edge);
    return { ...spec, agents, edges };
}

export async function readTeamSpec(botsDir) { return refreshSwarmInstructions(await readJson(teamSpecPath(botsDir))); }
export async function readClaims(botsDir) {
    const store = openTeamStore(join(botsDir, 'claims.sqlite'));
    try { return store.read('claims', { version: 1, claims: {} }); }
    finally { store.close(); }
}

// 租约条目：{ partId, owner, since, expiresAt, assignmentVersion }。
// 过期条目在每次读写时惰性清理。
export function pruneExpired(claims) {
    const now = Date.now();
    const live = {};
    for (const [partId, entry] of Object.entries(claims)) if (entry.expiresAt > now) live[partId] = entry;
    return live;
}

export async function claimPart(botsDir, agentName, partId, { ttlMs = 5 * 60 * 1000, assignmentVersion = null } = {}) {
    const store = openTeamStore(join(botsDir, 'claims.sqlite'));
    try { return store.transaction('claims', { version: 1, claims: {} }, state => {
    const claims = pruneExpired(state.claims ?? {});
    const existing = claims[partId];
    if (existing && existing.owner !== agentName && existing.expiresAt > Date.now()) {
        return { status: 'conflict', partId, owner: existing.owner, expiresAt: existing.expiresAt };
    }
    claims[partId] = { partId, owner: agentName, since: Date.now(),
        expiresAt: Date.now() + ttlMs, ...(assignmentVersion != null ? { assignmentVersion } : {}) };
    state.claims = claims;
    return { status: 'claimed', partId, owner: agentName, expiresAt: claims[partId].expiresAt };
    }); } finally { store.close(); }
}

export async function releasePart(botsDir, agentName, partId) {
    const store = openTeamStore(join(botsDir, 'claims.sqlite'));
    try { return store.transaction('claims', { version: 1, claims: {} }, state => {
    const claims = pruneExpired(state.claims ?? {});
    const existing = claims[partId];
    if (!existing) return { status: 'not_claimed', partId };
    if (existing.owner !== agentName) return { status: 'conflict', partId, owner: existing.owner };
    delete claims[partId];
    state.claims = claims;
    return { status: 'released', partId };
    }); } finally { store.close(); }
}

export async function queryClaims(botsDir) {
    const state = await readClaims(botsDir);
    return { version: 1, claims: pruneExpired(state.claims ?? {}) };
}
