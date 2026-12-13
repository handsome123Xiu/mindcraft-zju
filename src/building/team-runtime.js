import { randomUUID } from 'node:crypto';
import { blackboardEnabled, blackboardPermission, boardFor, boardDigest } from './blackboard.js';
import { handleBlackboardRequest } from './blackboard-runtime.js';
import { isDeepStrictEqual } from 'node:util';
import { openTeamStore } from './team-store.js';
import { validateTeamSpec, capabilities, actionAllowed, edgeAllows, isReadOnlyFinisher,
    requiresUnanimousConsensus, consentOf, consentProgress } from './team-state.js';
export { edgeAllows } from './team-state.js';
import { checklistParts } from './checklist.js';
import { bounds, coordinates } from './blueprint.js';
import { partitionBuilding, aggregateAssignments, containsPosition, enclosingBounds } from './parallel-building.js';
import { normalizeScope, scopedParts, taskScope, scopeSummary } from './task-scope.js';
import { CHAT_TEXT_LIMIT } from './action-protocol.js';

const initial = () => ({ runs: {}, tasks: {}, claims: {}, messages: [], proposals: {}, writes: {} });
const terminal = task => ['completed', 'cancelled', 'superseded'].includes(task.status);
const isRouterRun = run => run?.spec.agents[run.root]?.role === 'router';
const containsRegion = (outer, inner) => containsPosition(outer, inner.min) && containsPosition(outer, inner.max);
const handoffOrigin = region => region.min.map((n, i) => i === 1 ? n : Math.floor((n + region.max[i]) / 2));
const handoffWriteRegion = (run, region) => {
    const firstBuildY = run.origin[1];
    if (region.max[1] < firstBuildY) return null;
    return { min: [region.min[0], Math.max(region.min[1], firstBuildY), region.min[2]], max: region.max };
};
function clearHandoffDesign(task) {
    task.blueprintVersion++;
    task.partIds = [];
    delete task.assignment;
    delete task.design;
    delete task.evidence;
    delete task.summary;
    delete task.finishedToken;
    delete task.finishedStatus;
}
const dependencies = task => [...task.dependsOn, ...(task.supportTasks ?? [])];
const faces = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
const ROUTER_NO_PROGRESS_LIMIT = 2;
const text = (value, label, max = 1000) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(label + ' 无效');
    return value.trim();
};
export function entryAgent(spec) {
    return spec.entryAgent ?? Object.keys(spec.agents).find(name => spec.agents[name].role === 'lead') ?? Object.keys(spec.agents)[0];
}

// The console owns one runtime. Children never write shared JSON state. A run
// pins its topology; editing the canvas affects the next team launch/run.
export function createTeamRuntime({ spec, path = ':memory:', now = Date.now, leaseMs = 15000, taskClaimTimeoutMs = 15000, finishTimeoutMs = 180000, onEvent = () => {}, pauseOnRestore = false, archiveLegacyRuns = false }) {
    const validation = validateTeamSpec(spec);
    if (!validation.ok) throw new Error(validation.errors.join('；'));
    spec = structuredClone(spec);
    const store = openTeamStore(path);
    const oldRuns = Object.values(store.read('runtime', initial()).runs).filter(run => run.status === 'active' && !validateTeamSpec(run.spec).ok);
    if (oldRuns.length && !archiveLegacyRuns) {
        store.close();
        throw new Error('旧版工程不能按新版关系恢复。请转换配置并开始新工程；历史任务和现场建筑会保留');
    }
    const ownerToken = randomUUID();
    try {
        store.transaction('owner', {}, owner => {
            if (owner.pid) {
                let alive = true;
                try { process.kill(owner.pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
                if (alive) throw new Error('已有团队运行时使用这个工作目录');
            }
            owner.pid = process.pid; owner.token = ownerToken;
        });
    } catch (error) { store.close(); throw error; }
    const live = new Map();
    const peerState = name => ({ name, capabilities: capabilities(spec, name), online: live.has(name), status: live.get(name)?.status ?? 'offline',
        canAcceptTask: live.get(name)?.canAcceptTask === true });
    const canWork = (spec, name) => capabilities(spec, name).canBuild || capabilities(spec, name).canDelegate || isReadOnlyFinisher(spec, name);
    const dispatcher = (state, task) => state.tasks[task.parentId]?.to ?? task.from;
    const waitsFor = (state, id, target, seen = new Set()) => {
        if (id === target) return true;
        if (seen.has(id) || !state.tasks[id] || terminal(state.tasks[id])) return false;
        seen.add(id);
        return [...dependencies(state.tasks[id]), ...Object.values(state.tasks).filter(t => t.parentId === id && !terminal(t)).map(t => t.id)]
            .some(next => waitsFor(state, next, target, seen));
    };
    const resetClaimWait = task => {
        delete task.claimWaitSince; delete task.claimStalled;
    };
    const conflictHint = task => `taskId=${task.id}, recipient=${task.to}, status=${task.status}。` +
        (['blocked', 'queued'].includes(task.status) ? '请使用 reassign_task(taskId, recipient) 重派原任务，不要重复 delegate_task' : '请查看 list_tasks，不能重复委托已有范围');
    const partCache = new Map();
    const scopeCache = new Map();
    const supersededCache = new Map();
    const parts = (run, task) => {
        // 局部蓝图优先：任务自带 assignment 时只看自己的局部，不再回落到团队共享蓝图。
        const assignment = task?.assignment ?? run.assignment;
        if (!assignment) return [];
        const cacheKey = task?.assignment ? run.id + ':' + task.id + ':' + task.blueprintVersion : run.id + ':' + run.blueprintVersion;
        if (!partCache.has(cacheKey)) partCache.set(cacheKey, checklistParts({ assignment, removed: {} })
            .map(part => ({ ...part, keys: new Set(part.cells.map(cell => cell.pos.join(','))) })));
        return partCache.get(cacheKey);
    };
    let current, closed = false;
    const key = (run, partId, task) => `${run.id}:${task?.blueprintVersion ?? run.blueprintVersion}:${partId}${task ? ':task:' + task.id : ''}`;
    // full=true 是任务终结时的整体验收范围（含已转给下级协作的格子）。
    const taskParts = (run, task, full = false) => {
        const cacheKey = `${task.id}:${task.blueprintVersion}:${task.scopeRevision ?? 0}:${full}`;
        if (!scopeCache.has(cacheKey)) scopeCache.set(cacheKey, scopedParts(parts(run, task), task.partIds, taskScope(task, full))
            .map(part => ({ ...part, keys: new Set(part.cells.map(cell => cell.pos.join(','))) })));
        return scopeCache.get(cacheKey);
    };
    const overlaps = (a, b) => a.some(part => {
        const other = b.find(p => p.id === part.id);
        return other && part.cells.some(cell => other.keys?.has(cell.pos.join(',')) ?? other.cells.some(c => c.pos.join(',') === cell.pos.join(',')));
    });
    function externalSupport(run, task, positions) {
        if (!Array.isArray(positions) || !positions.length || positions.length > 16 ||
            task.site || task.kind === 'acceptance' || !capabilities(run.spec, task.to).canBuild) return [];

        const cells = taskParts(run, task).flatMap(part => part.cells);
        const workKeys = new Set(cells.map(({pos}) => pos.join(',')));
        const solids = new Set(cells.filter(cell => cell.block !== 'air').map(({pos}) => pos.join(',')));
        const samples = new Set(positions.filter(pos => Array.isArray(pos) && pos.length === 3 &&
            pos.every(Number.isSafeInteger) && !workKeys.has(pos.join(',')) &&
            faces.some(face => solids.has(pos.map((n, axis) => n + face[axis]).join(','))))
            .map(pos => pos.join(',')));
        if (!samples.size) return [];
        return parts(run, task).flatMap(part => part.cells
            .filter(cell => cell.block !== 'air' && samples.has(cell.pos.join(',')))
            .map(cell => ({partId:part.id,pos:cell.pos,block:cell.block})));
    }

    function queuedSupportTasks(state, run, task, cells) {
        if (!cells.length) return [];
        const samples = new Set(cells.map(cell => cell.pos.join(',')));
        // Yield only to work already assigned to this builder. Never discard
        // explicit dependencies, change task scope, or skip an authored phase.
        return Object.values(state.tasks).filter(other => other.runId === run.id &&
            other.blueprintVersion === task.blueprintVersion && other.to === task.to &&
            other.status === 'queued' && other.parentId === task.parentId && other.kind !== 'acceptance' &&
            !waitsFor(state, other.id, task.id) &&
            dependencies(other).every(id => state.tasks[id]?.status === 'completed') &&
            taskParts(run, other).some(part => part.cells.some(cell => cell.block !== 'air' && samples.has(cell.pos.join(',')))))
            .map(other => other.id);
    }
    const claimParts = (state, claim) => {
        const run = state.runs[claim.runId];
        return (claim.taskId ? taskParts(run, state.tasks[claim.taskId]) : parts(run)).filter(part => part.id === claim.partId);
    };
    const ancestorOwns = (state, task, name) => {
        let parent = task.parentId && state.tasks[task.parentId];
        while (parent) {
            if (parent.to === name && !terminal(parent)) return true;
            parent = parent.parentId && state.tasks[parent.parentId];
        }
        return false;
    };
    const descendantOwns = (state, task, name) => Object.values(state.tasks).some(child =>
        child.parentId === task.id && !terminal(child) && (child.to === name || descendantOwns(state, child, name)));
    const taskForWorker = ({ assignment, design, ...task }) => task;
    const publicTask = ({ token, finishedToken, scope, workScope, signature, assignment, design, ...task }) => ({ ...task,
        ...(design?.summary ? { designSummary: design.summary } : {}),
        scope: scopeSummary(scope), workScope: scopeSummary(workScope ?? scope) });
    // 局部蓝图任务在发布前没有自己的蓝图：报任务自己的版本（0），不借用团队蓝图的版本。
    const taskRun = (run, task) => task?.site || task?.assignment || task?.localBlueprint ? { ...run, origin: task.site?.origin ?? task.localOrigin ?? run.origin, assignment: task.assignment ?? null,
        design: task.design ?? null, blueprintVersion: task.blueprintVersion ?? 0 } : run;
    const runTasks = (state, run) => Object.values(state.tasks).filter(task => task.runId === run.id);
    function validateHandoffDistrict(state, run, region, taskId) {
        const districts = run.spec.handoffDistricts;
        if (!districts) return;
        const available = districts.filter(district => !runTasks(state, run).some(task =>
            task.id !== taskId && task.handoffStage && !['cancelled', 'superseded'].includes(task.status) &&
            task.scope?.region && containsRegion(district, task.scope.region)));
        if (!available.some(district => containsRegion(district, region) && [0, 2].every(axis =>
            region.min[axis] === district.min[axis] && region.max[axis] === district.max[axis]))) {
            throw new Error('接力施工范围必须使用一个未被其他工序占用的题卡子区的完整 X/Z 边界。可用子区（世界坐标）：' + JSON.stringify(available));
        }
    }
    // 平等协商的征询对象：入口能直接联系到的成员。够不到的成员既收不到提案也无法回复，
    // 把它们算进"全员"会让闸门永远无法通过（自定义画布删掉连线时尤其明显）。
    const consensusMembers = run => Object.keys(run.spec.agents)
        .filter(member => member !== run.root && edgeAllows(run.spec, run.root, member));
    // 委托给自己没有执行者：任务语义要求 from 与 to 是两个主体（等待/汇报/依赖环都基于此）。
    // 入口要自己施工走 claim_part，持任务的成员直接按 workScope 施工；这里给出可执行指路，
    // 而不是笼统的"画布没有允许此委托的连线"（run 73e75f7a 入口为此试了两次）。
    const rejectSelfDelegation = (name, recipient) => {
        if (recipient !== name) return;
        throw new Error('不能委托给自己：执行者就是你自己。要自己施工：入口（未持任务）先 claim_part 认领共享部件，' +
            '再用 partId+assignmentVersion 放置；持任务的成员直接按 workScope 施工，不需要再委托。');
    };
    const swarmMembers = run => Object.keys(run.spec.agents).filter(member => member !== run.root);
    const swarmContributionsReady = (run, tasks) => swarmMembers(run).every(member =>
        tasks.some(task => task.to === member && task.site && task.assignment && task.status === 'completed'));
    // Persisted tasks retain dispatch order, even if an old runtime queued several at once.
    const nextRouterTask = (state, run) => runTasks(state, run).find(task => task.status !== 'completed');
    const canStartTask = (state, run, task) => !isRouterRun(run) || nextRouterTask(state, run)?.id === task.id;
    const parallelDrafts = (state, run) => runTasks(state, run).filter(task => task.kind === 'blueprint_draft');
    const draftHeader = task => ({ id: task.id, author: task.to, status: task.status, version: task.blueprintVersion,
        ...(task.assignment ? { blocks: task.assignment.blueprint.blocks.length, bounds: task.assignment.blueprint.bounds,
            summary: task.design?.summary, shapeCount: task.design?.shapes?.length ?? 0 } : {}) });
    // 在指定工地上登记一个任务（草案竞争：先提交草案，择优后才按获选蓝图施工）。
    function queueSiteTask(state, run, to, kind, site, draft = null) {
        const task = { id: randomUUID(), runId: run.id, from: run.root, to, kind, site,
            scope: { region: site.region }, partIds: draft?.partIds ?? [], dependsOn: [],
            blueprintVersion: draft?.blueprintVersion ?? 0, description: run.request,
            success: kind === 'blueprint_draft' ? '提交一份覆盖整道题的完整蓝图' : '按获选蓝图施工并核验全部目标',
            status: 'queued', attempt: 0, createdAt: now(),
            ...(draft ? { assignment: draft.assignment, design: draft.design, draftId: draft.id } : {}) };
        state.tasks[task.id] = task;
        return task;
    }
    // 局部蓝图之间允许重叠：冲突格在施工时按覆盖处理，这里只守合计方量上限。
    function checkLocalBudget(state, run, task, assignment) {
        const peers = runTasks(state, run).filter(other => other.id !== task.id && other.assignment);
        const total = peers.reduce((n,other)=>n+other.assignment.blueprint.blocks.length, assignment.blueprint.blocks.length);
        if (run.spec.blockLimit && total > run.spec.blockLimit)
            throw new Error('所有局部合计 ' + total + ' 格，超过同一作品上限 ' + run.spec.blockLimit + ' 格，请缩小自己的局部');
    }
    // 写入留痕：格 -> 最后写入者。用于"被覆盖方停止返修"与验收证据。
    // 覆盖事件记录 坐标 / 原材料 / 新材料 / 执行者；"先 dig 再 place"算一次覆盖，以最终材料为准。
    function noteWrites(state, run, name, task, writes) {
        const ledger = (state.writes[run.id] ??= {});
        let recorded = 0;
        for (const { pos, block } of writes) {
            const key = pos.join(','), previous = ledger[key];
            const entry = { by: name, at: now(), block, taskId: task?.id ?? null };
            ledger[key] = entry;
            if (previous && previous.by !== name) {
                run.overwrites = [...(run.overwrites ?? []), { pos: [...pos], by: name, previousBy: previous.by,
                    before: previous.block ?? null, after: block, at: entry.at }].slice(-2000);
                // 拆掉队友方块的这一步先记为 air，等同一执行者放上新材料后回填。
                entry.pendingOverwrite = block === 'air';
                recorded++;
            } else if (previous?.pendingOverwrite && previous.by === name && block !== 'air') {
                for (let index = (run.overwrites ?? []).length - 1; index >= 0; index--) {
                    const event = run.overwrites[index];
                    if (event.pos.join(',') === key && event.by === name && event.after === 'air') {
                        event.after = block; event.at = entry.at;
                        break;
                    }
                }
                entry.pendingOverwrite = false;
            }
        }
        return recorded;
    }
    // 被队友覆盖的格子：自己负责范围内、自己先写过、之后被队友改写的格。
    // 只看覆盖事件（previousBy === name），队友首次写入的格子不算覆盖。
    function supersededCells(state, run, name, task) {
        const events = run.overwrites ?? [];
        const since = task?.blueprintAt ?? run.blueprintAt ?? null;
        if (!events.length || since == null) return [];
        // 任务自带局部蓝图时范围就是自己的局部蓝图；否则是委托的整体验收范围。
        const keys = new Set((task ? taskParts(run, task, true) : parts(run)).flatMap(part => part.cells.map(cell => cell.pos.join(','))));
        const result = new Map();
        for (const event of events) {
            const key = event.pos.join(',');
            if (event.previousBy !== name || event.by === name || event.at <= since || !keys.has(key)) continue;
            result.set(key, { pos: [...event.pos], by: event.by, at: event.at, block: event.after });
        }
        return [...result.values()];
    }
    // 被队友覆盖的格子（键集合）。大范围放置会逐格调用 assert_write，这里按覆盖日志的版本缓存。
    const supersededKeysFor = (state, run, name, task) => {
        const events = run.overwrites ?? [];
        if (!events.length) return new Set();
        const head = events[0];
        const cacheKey = [run.id, name, task?.id ?? '-', task?.blueprintAt ?? run.blueprintAt ?? '-', events.length,
            head.pos.join(','), head.at, head.previousBy].join(':');
        if (!supersededCache.has(cacheKey)) supersededCache.set(cacheKey,
            new Set(supersededCells(state, run, name, task).map(cell => cell.pos.join(','))));
        return supersededCache.get(cacheKey);
    };
    const finishHolders = run => Object.keys(run.spec.agents).filter(agent => capabilities(run.spec, agent).finishGate);
    // 局部蓝图全部完工后汇总成一份整体参考蓝图（冲突格按后发布者胜出）。
    // 汇总只用于验收参考与冲突可见性，不回写任何人的施工目标。
    // 还有施工任务在途（含尚未发布局部蓝图的接棒任务）时不汇总：
    // 汇总一旦出现，后续委托就会按"已有共享蓝图"的部件方式处理。
    // 汇总只是参考：之后仍可按范围继续委托，也允许再次汇总。
    // 真正发布过的共享蓝图（或 Benchmark 选定稿）不会被汇总覆盖。
    function aggregateIfSettled(state, run) {
        if (run.assignment && (run.blueprintSource ?? 'shared') !== 'aggregate' && run.spec.blueprintMode !== 'independent') return false;
        const construction = runTasks(state, run).filter(t => !['blueprint_draft', 'acceptance'].includes(t.kind));
        if (run.swarmWorkflow && !swarmContributionsReady(run, construction)) return false;
        const built = construction.filter(t => t.assignment);
        if (!built.length || !built.every(t => t.status === 'completed') || construction.some(t => !t.assignment && !terminal(t))) return false;
        const aggregate = aggregateAssignments(run.dimension, built);
        if (!aggregate) return false;
        run.assignment = aggregate;
        run.blueprintSource = 'aggregate';
        run.design = { origin: run.origin, summary: '已完工的局部蓝图汇总' };
        run.blueprintVersion++; run.blueprintAt = now();
        return true;
    }
    // 平等协商的协商记录。只在该范式下生效：
    //   • 入口向全组发消息（收件人覆盖全体其他成员）= 开启新一轮提案，之前的表态作废；
    //   • 成员回给入口的消息以【同意】/【反对】开头 = 表态，每轮只认第一次。
    // 记在工程上而不是消息库里：消息被 ack 后就删除，事后无法据此判断协商是否完成。
    // 入口点名发给某一位的消息不算新一轮提案（那是讨论，不是重新征求全组）。
    function recordConsensus(state, run, from, recipients, messageText) {
        if (!requiresUnanimousConsensus(run.spec) || runTasks(state, run).length) return;
        run.consensus ??= { round: 0, entry: run.root, responses: {} };
        const everyoneElse = consensusMembers(run);
        if (from === run.root) {
            // 覆盖到每一位能联系的成员才算"发给全组"：只发给一两个人是讨论，不是征询。
            const reached = recipients.filter(to => everyoneElse.includes(to));
            if (everyoneElse.length && everyoneElse.every(member => reached.includes(member))) {
                run.consensus = { round: run.consensus.round + 1, entry: run.root, at: now(), responses: {} };
            }
        } else if (run.consensus.round > 0 && recipients.includes(run.root)) {
            const stance = consentOf(messageText);
            // 反对也算表态：闸门要能如实报告"谁反对"，而不是把反对者当成没回复。
            if (stance) run.consensus.responses[from] ??= { stance, at: now() };
        }
    }
    // 协商闸门：平等协商的讨论阶段（工程里还没有任何任务）里，入口第一次派工前，
    // 全组必须已对最新一轮提案表态同意。run 9aafab0d 里入口只收到一位成员的同意就
    // 给两位成员派了工，第三位成员从未收到提案、却被派了第二棒。
    // 只拦入口：成员把自己范围内的活转交下一棒属于执行阶段，不受此限。
    // 超时放行：入口等待队友的时限到了之后记录 timedOut，避免一位掉线的成员让工程永久卡死；
    // 是否继续仍由入口向用户说明后决定。
    // 运行时错误到工具层只剩 message 文本（console/team-supervisor.js 只传 error.message），
    // 所以恢复指引必须写进文本本身，不能依赖 code/recovery 字段。
    function assertConsensus(state, run, name) {
        if (!requiresUnanimousConsensus(run.spec) || name !== run.root) return;
        // 已经派过工 = 已离开讨论阶段。
        if (runTasks(state, run).length) return;
        run.consensus ??= { round: 0, entry: run.root, responses: {} };
        const progress = consentProgress(run.consensus, consensusMembers(run), run.root);
        if (progress.passed || run.consensus.timedOut) return;
        const list = items => items.join('、');
        if (!run.consensus.round) {
            throw new Error('还不能派工：平等协商要求先把方案发给全组并取得全体成员同意，而本工程还没有向全组发过提案。' +
                '下一步：用 send_message 不带 recipient 把方案（选址、规模、分工、先后关系）发给全组，' +
                '等每位成员回复【同意】后再 delegate_task。');
        }
        const parts = [];
        if (progress.objected.length) parts.push('反对：' + list(progress.objected));
        if (progress.pending.length) parts.push('尚未同意：' + list(progress.pending));
        throw new Error('还不能派工：平等协商要求全组同意后才能进入派工，第 ' + run.consensus.round + ' 轮提案尚未取得全体同意（' +
            parts.join('；') + '）。已同意：' + (progress.agreed.length ? list(progress.agreed) : '无') + '。' +
            (progress.objected.length
                ? '下一步：读反对意见，修改方案后重新向全组发提案（不带 recipient 的 send_message），等全员回复【同意】再派工。'
                : '下一步：单独调用 wait_for_user，reason 以【等队友】开头，等待其余成员表态；全员同意会自动唤醒你。'));
    }
    const publicProposal = ({ scope, sourceToken, signature, ...proposal }) => ({ ...proposal, scope: scopeSummary(scope) });    function allocation(state, run) {
        if (!run.assignment || run.spec.blueprintMode === 'independent') return [];
        const owned = new Set();
        for (const task of Object.values(state.tasks)) {
            if (task.runId !== run.id || task.blueprintVersion !== run.blueprintVersion || ['cancelled', 'superseded'].includes(task.status)) continue;
            for (const part of taskParts(run, task, true)) for (const cell of part.cells) owned.add(cell.pos.join(','));
        }
        return parts(run).map(part => {
            const remaining = part.cells.filter(cell => !owned.has(cell.pos.join(',')));
            return { partId: part.id, total: part.cells.length, unallocated: remaining.length,
                sampleWorld: remaining.slice(0, 8).map(cell => cell.pos), truncated: remaining.length > 8 };
        });
    }
    const notify = (state, run, from, to, kind, payload) => {
        state.messages.push({ id: randomUUID(), runId: run.id, from, to, kind, payload, at: now() });
    };
    const report = (state, task, kind, detail = {}) => {
        const run = state.runs[task.runId];
        // An explicit report route hands workflow events directly to the next member.
        // Claims stay visible on the task board without waking the result recipient.
        if (task.reportTo && kind === 'task_started') return;
        const recipients = new Set(task.reportTo ? [task.reportTo] : [run.root, task.from, dispatcher(state, task)]);
        let parent = state.tasks[task.parentId];
        while (parent && !task.reportTo) { recipients.add(parent.to); parent = state.tasks[parent.parentId]; }
        recipients.delete(task.to);
        for (const to of recipients) notify(state, run, task.to, to, kind, {
            taskId: task.id, status: task.status,
            partIds: task.partIds, summary: task.summary ?? task.reason ?? '', ...detail
        });
        // blocked 结果额外给原委托者发一条**消息**：已完工的成员只对 message 事件开协调
        // 回合（task_result 只会记录进上下文，不会叫醒它），而 handoff 链上"上一棒交出的
        // 活被阻塞"正需要上一棒自己决定重派（run 862c309a：relay_3 的任务 blocked 后
        // relay_1 睡过去，入口又只收到普通等待，整条链就此停住）。
        // 入口自己派的活不发：入口已经收到 task_result 且有恢复提示，额外消息只是噪音。
        if (kind === 'task_result' && task.status === 'blocked' && task.from && task.from !== task.to && task.from !== run.root) {
            notify(state, run, task.to, task.from, 'message', {
                text: '你交出的任务「' + (task.key ?? task.id.slice(0, 8)) + '」被 ' + task.to + ' 报告阻塞：' +
                    String(task.reason ?? task.summary ?? '未说明原因').slice(0, 240) +
                    '。请用 reassign_task 换一个能施工的成员（保留原范围和依赖），或核对现场后说明处理方式。',
                context: { owner: run.owner, origin: run.origin, dimension: run.dimension, request: run.request }
            });
        }
    };
    function releaseTask(state, task) {
        for (const [id, claim] of Object.entries(state.claims)) if (claim.taskId === task.id) delete state.claims[id];
        for (const proposal of Object.values(state.proposals ?? {})) if (proposal.taskId === task.id && ['proposed', 'accepted'].includes(proposal.status)) proposal.status = 'expired';
        task.token = null;
    }
    function endRun(state, run, status, reason = '', by = run.root) {
        for (const task of Object.values(state.tasks)) if (task.runId === run.id && !terminal(task)) {
            task.status = 'cancelled'; task.reason = reason;
            task.finishedToken = task.token ?? task.finishedToken;
            releaseTask(state, task);
        }
        run.status = status; run.reason = reason; run.endedAt = now(); run.paused = false;
        state.messages = state.messages.filter(message => message.runId !== run.id);
        // 结束时通知其余成员（by 为结束者，null 表示全体）：取消 / 失败沿用 cancel；
        // 验收通过通知 completed，等待中的协调者据此按工程的最终状态收尾——
        // 没有验收权的入口（如流水线设计者）不会再被别的消息唤醒。
        for (const to of Object.keys(run.spec.agents)) if (to !== by) {
            notify(state, run, by ?? run.root, to, 'control', { action: status === 'completed' ? 'completed' : 'cancel' });
        }
        for (const [id, claim] of Object.entries(state.claims)) if (claim.runId === run.id) delete state.claims[id];
        for (const proposal of Object.values(state.proposals)) if (proposal.runId === run.id && ['proposed', 'accepted'].includes(proposal.status)) proposal.status = 'expired';
        return { status: run.status };
    }
    function leaseTask(state, run, task, session) {
        task.session = session; task.leaseUntil = now() + leaseMs;
        for (const part of taskParts(run, task)) state.claims[key(run, part.id, task)] = {
            runId: run.id, blueprintVersion: task.blueprintVersion, partId: part.id, taskId: task.id,
            owner: task.to, session, token: task.token, expiresAt: now() + leaseMs
        };
    }
    // Optional explicit handoff: completion of a construction task can enqueue
    // a read-only whole-project inspection. It is not a nested construction
    // delegation: the source keeps its scope and completes before inspection.
    function handoffAcceptance(state, run, source) {
        const to = run.spec.agents[source.to]?.taskAcceptanceTo;
        if (!to || source.kind === 'acceptance') return null;
        if (!edgeAllows(run.spec, source.to, to) || !isReadOnlyFinisher(run.spec, to)) {
            throw new Error('验收交接目标必须相连且仅有只读验收权限');
        }
        const existing = Object.values(state.tasks).find(task => task.runId === run.id &&
            task.blueprintVersion === run.blueprintVersion && task.kind === 'acceptance' && task.to === to);
        if (existing) return existing.id;
        const task = { id: randomUUID(), key: 'acceptance:' + to + ':' + run.blueprintVersion,
            kind: 'acceptance', sourceTaskId: source.id, runId: run.id, blueprintVersion: run.blueprintVersion,
            from: source.to, to, partIds: parts(run).map(part => part.id), scope: null,
            dependsOn: Object.values(state.tasks).filter(task => task.runId === run.id &&
                task.blueprintVersion === run.blueprintVersion && task.kind !== 'acceptance' &&
                !['cancelled', 'superseded'].includes(task.status)).map(task => task.id),
            description: '全场只读验收：用 inspect_build 取现场证据（blueprint 差异、site 实测、overwrites 覆盖留痕），对照原始要求判断整体建筑是否可接受，可接受就执行 finish。',
            success: '现场取证后判断整体可接受，原始要求逐项确认，并 finish',
            status: 'queued', attempt: 0, createdAt: now() };
        state.tasks[task.id] = task;
        return task.id;
    }

    function recover(state) {
        for (const [id, claim] of Object.entries(state.claims)) if (claim.expiresAt <= now()) delete state.claims[id];
        // 验收兜底：已有成员提交 finish，超时后未表态的 finishGate 成员视为弃权。
        for (const run of Object.values(state.runs)) {
            if (run.status !== 'active' || run.handoffWorkflow || !run.finishVotes || run.finishDeadline == null || now() < run.finishDeadline) continue;
            const abstained = finishHolders(run).filter(agent => !run.finishVotes[agent]);
            // 超时兜底没有唯一的结束者：通知全体（含尚未表态的入口）。
            endRun(state, run, 'completed', abstained.length
                ? '验收超时兜底：' + abstained.join('、') + ' 未在期限内表态，视为弃权'
                : '验收超时兜底', null);
        }
        for (const task of Object.values(state.tasks)) {
            if (task.status !== 'running') continue;
            if (task.leaseUntil > now() && taskParts(state.runs[task.runId], task).every(part => state.claims[key(state.runs[task.runId], part.id, task)]?.token === task.token)) continue;
            releaseTask(state, task);
            task.status = 'queued';
            resetClaimWait(task);
            task.reason = '执行者离线或租约失效，等待接管';
            report(state, task, 'task_requeued');
        }
        for (const task of Object.values(state.tasks)) {
            if (task.status !== 'queued' || task.site || live.has(task.to)) continue;
            const run = state.runs[task.runId];
            if (run.status !== 'active' || run.paused || isRouterRun(run) || run.handoffWorkflow) continue;
            const replacement = [...live.keys()].find(name => name !== run.root &&
                peerState(name).canAcceptTask &&
                !ancestorOwns(state, task, name) &&
                !descendantOwns(state, task, name) &&
                !Object.values(state.tasks).some(t => t.to === name && t.status === 'running') &&
                canWork(run.spec, name) && edgeAllows(run.spec, dispatcher(state, task), name));
            if (replacement) { task.to = replacement; resetClaimWait(task); report(state, task, 'task_reassigned'); }
        }
        for (const task of Object.values(state.tasks)) {
            if (task.status !== 'queued') continue;
            const run = state.runs[task.runId];
            if (run.status !== 'active' || run.paused || !canStartTask(state, run, task)) {
                delete task.claimWaitSince;
                continue;
            }
            if (task.supportTasks?.some(id => !['queued', 'running', 'completed'].includes(state.tasks[id]?.status))) {
                task.status = 'blocked';
                task.summary = '等待的相邻支撑委托未完成，请检查支撑任务后重派原委托。';
                delete task.supportTasks;
                resetClaimWait(task);
                report(state, task, 'task_result');
                continue;
            }
            if (!dependencies(task).every(id => state.tasks[id]?.status === 'completed')) {
                delete task.claimWaitSince;
                continue;
            }
            task.claimWaitSince ??= now();
            if (task.claimStalled || now() - task.claimWaitSince < taskClaimTimeoutMs) continue;
            task.claimStalled = true;
            report(state, task, 'task_unclaimed', { recipient: task.to, peer: peerState(task.to),
                summary: '任务超过领取时限仍未开始；检查成员 canAcceptTask，使用 reassign_task 重派原任务。用户主动暂停的成员需用户恢复。' });
        }
    }
    // A restarted supervisor cannot assume a previous worker still owns work.
    current = store.transaction('runtime', initial(), state => {
        state.proposals ??= {};
        state.writes ??= {};
        for (const old of oldRuns) endRun(state, state.runs[old.id], 'cancelled', '用户开始新版工程，保留旧版历史记录');
        if (pauseOnRestore) for (const run of Object.values(state.runs)) if (run.status === 'active') run.paused = true;
        for (const proposal of Object.values(state.proposals)) if (['proposed', 'accepted'].includes(proposal.status)) proposal.status = 'expired';
        state.claims = {};
        for (const task of Object.values(state.tasks)) if (task.status === 'running') {
            task.status = 'queued'; task.token = null; task.reason = '运行时已重启，等待重新执行';
        }
        for (const task of Object.values(state.tasks)) {
            const run = state.runs[task.runId];
            const region = task.scope?.region;
            if (!run?.handoffWorkflow || run.status !== 'active' || terminal(task) || !region || region.min[1] >= run.origin[1]) continue;
            const buildable = handoffWriteRegion(run, region);
            clearHandoffDesign(task);
            if (buildable) {
                task.scope = { region: buildable };
                task.localOrigin = handoffOrigin(buildable);
                task.reason = '已移除地表及以下施工权限，请在修正后的原点重新设计';
            } else {
                task.status = 'blocked';
                task.summary = '原委托全部位于地表及以下，请入口修正 scope.region 再派工';
            }
        }
        for (const task of Object.values(state.tasks)) if (task.status === 'queued') resetClaimWait(task);
        return state;
    });
    function mutate(fn) {
        let changed;
        try { changed = store.transaction('runtime', initial(), state => { recover(state); return { state, result: fn(state) }; }); }
        catch (error) { partCache.clear(); scopeCache.clear(); supersededCache.clear(); throw error; }
        const { state, result } = changed;
        current = state;
        onEvent();
        return structuredClone(result);
    }
    const runtime = {
        spec,
        archiveRun(runId, { status = 'cancelled', reason = '开始新测试' } = {}) {
            if (live.size) throw new Error('归档旧工程前必须停止所有团队成员');
            if (!['failed', 'cancelled'].includes(status)) throw new Error('无效的归档状态');
            return mutate(state => {
                const run = state.runs[runId];
                if (!run || run.status !== 'active') return { status: run?.status ?? 'missing' };
                return endRun(state, run, status, reason);
            });
        },
        connect(name, session = randomUUID()) {
            if (!spec.agents[name]) throw new Error('未知团队成员');
            if (live.has(name)) throw new Error('团队成员已连接：' + name);
            live.set(name, { session, lastSeen: now(), status: 'starting' });
            return session;
        },
        disconnect(name, session) {
            if (live.get(name)?.session !== session) return;
            live.delete(name);
            mutate(state => {
                for (const claim of Object.values(state.claims)) if (claim.owner === name) claim.expiresAt = 0;
                for (const task of Object.values(state.tasks)) if (task.to === name) task.leaseUntil = 0;
                recover(state);
                return { status: 'offline' };
            });
        },
        sweep() {
            for (const [name, peer] of live) if (peer.status !== 'starting' && now() - peer.lastSeen > leaseMs) live.delete(name);
            return mutate(() => ({ status: 'ok' }));
        },
        benchmarkBlueprints(runId) {
            const run = current.runs[runId];
            if (!run) return null;
            return structuredClone({
                shared: run.assignment ?? null,
                sites: runTasks(current,run).filter(task => task.site && task.kind !== 'blueprint_draft')
                    .map(({ to, site, assignment }) => ({ to, site, assignment: assignment ?? null })),
                // 局部蓝图：成员自行发布、不绑定工位的任务蓝图，同样属于本次声明的作品范围。
                locals: runTasks(current,run).filter(task => !task.site && task.assignment && task.kind !== 'blueprint_draft')
                    .map(({ id, to, kind, status, assignment }) => ({ id, to, kind, status, assignment })),
                ...(run.spec.draftCompetition === true ? { parallelDrafts: parallelDrafts(current,run).map(task=>({
                    ...draftHeader(task), assignment:task.assignment??null, design:task.design??null
                })), selection:run.parallelSelection??null } : {}),
            });
        },
        snapshot() {
            const state = current;
            return { agents: Object.entries(spec.agents).map(([name, config]) => ({ name, ...config,
                ...peerState(name), placementProgress: live.get(name)?.placementProgress })),
            runs: Object.values(state.runs).map(({ assignment, design, ...run }) => run),
            tasks: Object.values(state.tasks).map(publicTask), proposals: Object.values(state.proposals).map(publicProposal), claims: state.claims };
        },
        request(name, session, method, args = {}) {
            const peer = live.get(name);
            if (!peer || peer.session !== session) throw new Error('团队连接已失效');
            peer.lastSeen = now();
            if (method === 'heartbeat') {
                peer.status = args.status ?? 'idle';
                peer.canAcceptTask = args.canAcceptTask === true;
                const { total, verified, updatedAt } = args.placementProgress ?? {};
                peer.placementProgress = peer.status === 'building' && Number.isSafeInteger(total) && total > 0 &&
                    Number.isSafeInteger(verified) && verified >= 0 && verified <= total && Number.isFinite(updatedAt)
                    ? { total, verified, updatedAt } : undefined;
            }
            const readOnly = ['peers', 'context', 'claims', 'assert_write', 'inbox', 'blackboard_read', 'blackboard_wait', 'blackboard_draft_context', 'superseded', 'overwrites', 'run_status'].includes(method);
            const execute = readOnly ? fn => structuredClone(fn(current)) : mutate;
            return execute(state => {
                const run = args.runId && state.runs[args.runId];
                // 工程的最终状态：成员发现自己等待的工程已结束时据此收尾（工程结束后 context 等请求会被拒绝）。
                if (method === 'run_status') return run?.spec.agents[name] ? { status: run.status, reason: run.reason ?? '' } : null;
                const permission = { delegate_site: 'delegate_site', delegate: 'delegate_task', prepare_parallel: 'prepare_parallel_build', reassign: 'reassign_task',
                    propose_share: 'propose_task_share', respond_share: 'respond_task_share', commit_share: 'commit_task_share',
                    publish: 'design_blueprint', claim: 'claim_part', release: 'release_part', parallel_drafts: 'parallel_drafts',
                    message: args.recipient ? 'send_message' : 'broadcast' }[method];
                if (permission && !actionAllowed(run?.spec ?? spec, name, permission).allowed) throw new Error('权限不足：' + permission + '；请调整协作方案或由用户修改权限');
                const independent = run?.spec.blueprintMode === 'independent';
                const serialRouter = isRouterRun(run);
                const serialHandoff = run?.handoffWorkflow === true;
                if (run?.swarmWorkflow && ['delegate', 'prepare_parallel', 'propose_share', 'respond_share', 'commit_share'].includes(method)) {
                    throw new Error('Swarm 只用 delegate_site 分配共用工地，成员自行设计和完成局部贡献');
                }
                if (serialHandoff && ['prepare_parallel', 'propose_share', 'respond_share', 'commit_share', 'blackboard_publish'].includes(method)) {
                    throw new Error('接力施工由正式的下一棒委托推进');
                }
                const singleAssembly = run?.spec.pipelineSingleAssembly === true;
                if (singleAssembly && ['prepare_parallel', 'propose_share', 'respond_share', 'commit_share'].includes(method)) {
                    throw new Error('本 Pipeline 基准使用一张完整工单，请用 delegate_task 交付整份蓝图');
                }
                if (serialHandoff && ['assert_write', 'note_write', 'claim'].includes(method) && !args.taskId) {
                    throw new Error('接力施工需要本棒的正式委托');
                }
                const requireRun = () => {
                    if (!run || !run.spec.agents[name] || run.status !== 'active') throw new Error('工程不存在或已结束');
                    return run;
                };
                const requireTask = () => {
                    requireRun();
                    const task = state.tasks[args.taskId];
                    if (!task || task.runId !== run.id || task.to !== name || task.status !== 'running' ||
                        task.token !== args.token || (!task.site && !task.assignment && !task.localBlueprint && task.blueprintVersion !== run.blueprintVersion)) throw new Error('任务或执行租约已失效');
                    if (!canStartTask(state, run, task)) throw new Error('Router 前一段尚未验收交付，本段没有执行权限');
                    return task;
                };
                if (method.startsWith('blackboard_')) {
                    requireRun();
                    if (!blackboardEnabled(run.spec)) throw new Error('共享黑板模块未启用');
                    if (run.paused && !['blackboard_read','blackboard_draft_context'].includes(method)) throw new Error('团队工程已暂停');
                    return handleBlackboardRequest({state,run,name,method,args,notify,now});
                }
                if (method === 'heartbeat') {
                    for (const claim of Object.values(state.claims)) if (claim.owner === name && claim.session === session) claim.expiresAt = now() + leaseMs;
                    for (const task of Object.values(state.tasks)) if (task.to === name && task.session === session && task.status === 'running') task.leaseUntil = now() + leaseMs;
                    return { status: 'ok' };
                }
                if (method === 'peers') return Object.keys(spec.agents).filter(n => n !== name).map(peerState);
                if (method === 'open_run') {
                    if (name !== entryAgent(spec)) throw new Error('请向团队入口提交整体任务');
                    const id = text(args.id, '工程 ID', 80);
                    if (!state.runs[id]) {
                        const opened = state.runs[id] = { id, root: name, owner: text(args.owner, '用户', 16),
                            request: text(args.request, '工程目标', CHAT_TEXT_LIMIT),
                            origin: coordinates(args.origin, '施工原点'),
                            dimension: text(args.dimension, '维度', 100), spec, status: 'active', blueprintVersion: 0,
                            ...(spec.agents[name].role === 'relay' ? { handoffWorkflow: true } : {}),
                            ...(spec.blueprintMode === 'independent' && spec.agents[name].role === 'swarm' ? { swarmWorkflow: true } : {}) };
                    }
                    const opened=state.runs[id];
                    if (blackboardEnabled(opened.spec) && !opened.blackboard) {
                        boardFor(opened);
                        for (const to of Object.keys(opened.spec.agents)) if(to!==name && blackboardPermission(opened.spec,to,'read_blackboard'))
                            notify(state,opened,'blackboard',to,'blackboard_update',{revision:0,context:{owner:opened.owner,origin:opened.origin,dimension:opened.dimension,request:opened.request}});
                    }
                    return { runId: id };
                }
                if (method === 'context') {
                    requireRun();
                    const task = args.taskId ? requireTask() : null;
                    // 持任务的成员只看自己的局部蓝图；团队共享蓝图只作为只读摘要提供。
                    // 按范围委托、尚未发布局部蓝图的任务同样不把团队蓝图当成自己的施工目标。
                    const view = task?.assignment || task?.site ? task
                        : (independent || task?.localBlueprint) && name !== run.root ? {} : run;
                    const tasks=runTasks(state,run);
                    return { ...(blackboardPermission(run.spec,name,'read_blackboard') ? {blackboard:boardDigest(run)} : {}),
                        tasks: tasks.map(task => publicTask(run.swarmWorkflow && task.to !== name ? { ...task, design: undefined } : task)),
                        ...(run.swarmWorkflow ? { swarm: { site: run.swarmSite ?? run.spec.benchmarkSites?.[0] ?? null,
                            unassigned: swarmMembers(run).filter(member => !tasks.some(task => task.to === member && task.site)) } } : {}),
                        ...(serialHandoff ? { handoff: { stages: [], ...run.handoffPlan, firstBuildY: run.origin[1],
                            ...(run.spec.handoffDistricts ? { districts: run.spec.handoffDistricts } : {}) } } : {}),
                        ...(run.spec.draftCompetition === true && name===run.root ? {
                            parallelReview:{drafts:parallelDrafts(state,run).map(draftHeader),selection:run.parallelSelection??null}
                        } : {}),
                        ...(name === run.root ? { allocation: allocation(state, run) } : {}),
                        ...(view.assignment ? { blueprint: { version: view.blueprintVersion,
                            bounds: view.assignment.blueprint.bounds, blocks: view.assignment.blueprint.blocks.length },
                            sharedAssignment: view.assignment, sharedDesign: view.design } : {}),
                        ...(view !== run && run.assignment ? { teamBlueprint: { version: run.blueprintVersion,
                            bounds: run.assignment.blueprint.bounds, blocks: run.assignment.blueprint.blocks.length,
                            summary: run.design?.summary ?? null } } : {}),
                        ...(run.overwrites?.length ? { overwrites: run.overwrites.slice(-20) } : {}),
                        ...(run.finishVotes ? { finishVotes: Object.keys(run.finishVotes),
                            finishWaiting: finishHolders(run).filter(agent => !run.finishVotes[agent]),
                            finishDeadline: run.finishDeadline ?? null } : {}),
                        proposals: Object.values(state.proposals).filter(p => p.runId === run.id).map(publicProposal),
                        // 平等协商：让入口每轮都看到本轮谁已同意、谁还没表态，而不是靠回忆聊天记录。
                        ...(requiresUnanimousConsensus(run.spec) && name === run.root ? { consensus: {
                            ...consentProgress(run.consensus, consensusMembers(run), run.root), timedOut: run.consensus?.timedOut === true,
                            required: !tasks.length },
                            ownClaimedParts:Object.values(state.claims).filter(claim=>claim.runId===run.id &&
                                claim.owner===name && !claim.taskId && claim.blueprintVersion===run.blueprintVersion &&
                                claim.expiresAt>now()).map(claim=>claim.partId) } : {}),
                        currentTask: task && taskForWorker(task),
                        paused: run.paused ?? false, blueprintVersion: view.blueprintVersion ?? 0, peers: Object.keys(run.spec.agents).map(peerState) };
                }
                if (method === 'pause_run' || method === 'resume_run') {
                    requireRun(); if (run.root !== name) throw new Error('只有协调者可以暂停或恢复整个工程');
                    const paused = method === 'pause_run';
                    if (!!run.paused !== paused) {
                        run.paused = paused;
                        for (const to of Object.keys(run.spec.agents)) if (to !== name) notify(state, run, name, to, 'control', { action: paused ? 'pause' : 'resume' });
                        if(!paused && blackboardEnabled(run.spec)) for(const to of Object.keys(run.spec.agents))
                            if(to!==name && blackboardPermission(run.spec,to,'read_blackboard')) notify(state,run,'blackboard',to,'blackboard_update',{
                                revision:boardFor(run).revision,context:{owner:run.owner,origin:run.origin,dimension:run.dimension,request:run.request}});
                    }
                    return { status: paused ? 'paused' : 'active' };
                }
                // 平等协商：入口等待队友表态的时限到了（team-client 计时）。记下超时，
                // 协商闸门此后放行；是否继续派工仍由入口向用户说明后决定。
                if (method === 'consensus_timeout') {
                    const active = requireRun();
                    if (active.root !== name) throw new Error('只有工程入口可以标记协商等待超时');
                    if (!requiresUnanimousConsensus(active.spec)) return { status: 'ignored' };
                    if (active.consensus?.timedOut) return { status: 'already_timed_out' };
                    if (runTasks(state, active).length) return { status: 'ignored' };
                    active.consensus ??= { round: 0, entry: active.root, responses: {} };
                    active.consensus.timedOut = true; active.consensus.timedOutAt = now();
                    return { status: 'timed_out', ...consentProgress(active.consensus, consensusMembers(active), active.root) };
                }
                if (method === 'delegate_site') {
                    requireRun();
                    if (!independent || name !== run.root) throw new Error('只有独立蓝图工程的入口可以分配工地');
                    if (run.paused) throw new Error('团队工程已暂停');
                    const to = args.recipient;
                    if (to === name) throw new Error('不能把工地分配给自己：独立蓝图工程的入口不施工，请分配给候选成员');
                    if (!edgeAllows(run.spec, name, to)) throw new Error('执行者需要与入口直连');
                    const region = bounds(args.region, '工地边界');
                    const origin = coordinates(args.origin, '施工原点');
                    const site = { origin, region };
                    if (run.spec.benchmarkSites && !run.spec.benchmarkSites.some(site => isDeepStrictEqual(site,{region,origin})))
                        throw new Error('委托工位必须使用题卡列出的园内 region 和 origin');
                    if (!containsPosition(region, origin)) throw new Error('施工原点必须在工地内');
                    if (run.swarmWorkflow && run.swarmSite && !isDeepStrictEqual(site, run.swarmSite)) {
                        throw new Error('Swarm 所有成员必须使用同一工地和原点，请使用 ' + JSON.stringify(run.swarmSite));
                    }
                    const tasks = runTasks(state, run);
                    const existing = tasks.find(task => task.to === to);
                    if (existing) {
                        if (!isDeepStrictEqual(existing.site, site)) throw new Error(to + ' 已经分配了工地');
                        return { taskId: existing.id, recipient: to, site: existing.site, status: existing.status };
                    }
                    // 工地之间允许水平投影重叠：多人可以在同一片区域各做自己的部分，
                    // 冲突格在施工时按覆盖处理。
                    if (Math.hypot(...run.origin.map((n, i) => Math.max(Math.abs(n - region.min[i]), Math.abs(n - region.max[i])))) > 256) {
                        throw new Error('工地超出工程原点周围 256 格的范围');
                    }
                    bounds(enclosingBounds([...tasks.map(task => task.site.region), region]), '工地总范围');
                    if (run.swarmWorkflow) run.swarmSite ??= site;
                    const task = { id: randomUUID(), runId: run.id, from: name, to, site,
                        scope: { region }, partIds: [], dependsOn: [], blueprintVersion: 0, description: run.request,
                        success: run.swarmWorkflow ? '在共用工地完成同一件作品中的自主局部贡献，独立发布私有局部蓝图并核验自己的施工'
                            : run.spec.draftCompetition === true ? '提交一份覆盖整道题的完整蓝图草案'
                            : '在本工地独立交付符合原始要求的完整建筑，核验实体和预留空位',
                        ...(run.spec.draftCompetition === true ? { kind: 'blueprint_draft' } : {}),
                        status: 'queued', attempt: 0, createdAt: now() };
                    state.tasks[task.id] = task;
                    return { taskId: task.id, recipient: to, site: task.site, status: task.status };
                }
                if (method === 'publish') {
                    requireRun();
                    if (serialHandoff && !args.taskId) throw new Error('Handoff 蓝图由各棒在自己的正式委托内发布');
                    // 方量上限：权威闸口，与 tools.useSkill 的生成期校验互补。
                    const blockLimit = run.spec?.blockLimit;
                    if (blockLimit && (args.assignment?.blueprint?.blocks?.length ?? 0) > blockLimit) {
                        throw new Error('蓝图方块数 ' + args.assignment.blueprint.blocks.length + ' 超过上限 ' + blockLimit + '，请缩小设计');
                    }
                    // 局部蓝图：任何持有施工任务的成员都可以发布或修订自己的局部蓝图，
                    // 不再要求先有团队共享蓝图。局部之间允许重叠，冲突格在施工时按覆盖处理。
                    if (independent || args.taskId) {
                        const saved = state.tasks[args.taskId];
                        if (saved?.runId === run.id && saved.to === name && saved.kind === 'blueprint_draft' &&
                            saved.status === 'completed' && args.token && saved.finishedToken === args.token &&
                            isDeepStrictEqual(args.assignment,saved.assignment) && isDeepStrictEqual(args.design,saved.design))
                            return { assignmentVersion:saved.blueprintVersion, draftSubmitted:true, draftId:saved.id };
                        const task = requireTask();
                        if (run.paused) throw new Error('团队工程已暂停');
                        // 选案后按草案施工：获选蓝图锁定，施工中不能再重新设计。
                        if (task.kind === 'selected_construction') throw new Error('获选蓝图已锁定：按选定草案施工，不能重新设计');
                        if (args.assignment?.dimension !== run.dimension || args.assignment.region != null) throw new Error('需要当前维度的完整蓝图');
                        if (serialHandoff && args.assignment.blueprint?.bounds?.min[1] < run.origin[1]) {
                            throw new Error('接力蓝图不得占用现有地表或以下方块；首个可施工高度 Y=' + run.origin[1]);
                        }
                        if (task.assignment && args.previousVersion === task.blueprintVersion &&
                            isDeepStrictEqual(args.assignment, task.assignment) && isDeepStrictEqual(args.design, task.design)) {
                            return { assignmentVersion: task.blueprintVersion, currentTask: taskForWorker(task) };
                        }
                        if (args.previousVersion !== (task.blueprintVersion ?? 0)) throw new Error('蓝图版本已变化');
                        const localOrigin = task.site?.origin ?? task.localOrigin;
                        if (localOrigin && !isDeepStrictEqual(args.design?.origin, localOrigin)) {
                            throw new Error('设计原点必须使用工地原点');
                        }
                        const region = task.site?.region ?? task.scope?.region;
                        if (region) {
                            const blueprintBounds = bounds(args.assignment.blueprint?.bounds, '蓝图边界');
                            if (!containsPosition(region, blueprintBounds.min) || !containsPosition(region, blueprintBounds.max)) {
                                throw new Error('蓝图及预留空位必须在自己被委托的范围内');
                            }
                        }
                        // Competing drafts are alternative whole designs, not contributions to one build.
                        // The individual cap was checked before this branch.
                        if (task.kind!=='blueprint_draft') checkLocalBudget(state, run, task, args.assignment);
                        task.partIds = checklistParts({ assignment: args.assignment }).map(part => part.id);
                        task.assignment = args.assignment;
                        task.design = args.design;
                        task.blueprintVersion = (task.blueprintVersion ?? 0) + 1;
                        task.blueprintAt = now();
                        if (task.kind === 'blueprint_draft') {
                            task.status='completed';
                            task.finishedToken=task.token;
                            releaseTask(state,task);
                            report(state,task,'task_result');
                            return { assignmentVersion:task.blueprintVersion,draftSubmitted:true,draftId:task.id };
                        }
                        leaseTask(state, run, task, session);
                        return { assignmentVersion: task.blueprintVersion, currentTask: taskForWorker(task) };
                    }
                    // 设计者由团队协商推选：任何具备 design_blueprint 权限的成员都可发布，
                    // 不硬绑 run.root（peers 模式全员可设计；层级模式只有 lead）。
                    if (Object.values(state.tasks).some(t => t.runId === run.id && !terminal(t))) throw new Error('请先完成或取消现有子任务，再修订蓝图');
                    if (Object.values(state.claims).some(c => c.runId === run.id)) throw new Error('请先释放施工租约再修订蓝图');
                    if (args.previousVersion !== run.blueprintVersion) throw new Error('蓝图版本已变化');
                    if (args.assignment?.dimension !== run.dimension) throw new Error('蓝图维度不匹配');
                    checklistParts({ assignment: args.assignment });
                    run.assignment = args.assignment; run.design = args.design; run.blueprintSource = 'shared'; run.blueprintVersion++;
                    run.blueprintAt = now();
                    delete run.parallel;
                    for (const task of Object.values(state.tasks)) if (task.runId === run.id && task.status === 'completed') task.status = 'superseded';
                    return { assignmentVersion: run.blueprintVersion };
                }
                if (method === 'parallel_drafts') {
                    requireRun();
                    if (run.spec.draftCompetition !== true || name !== run.root) throw new Error('只有草案竞争的入口可以审阅和选案');
                    const drafts=parallelDrafts(state,run);
                    const draft=drafts.find(candidate=>candidate.id===args.draftId);
                    if (args.operation==='read') {
                        if (!args.draftId) return {status:'observed',drafts:drafts.map(draftHeader),selection:run.parallelSelection??null};
                        if (!draft?.assignment) throw new Error('指定草案尚未提交');
                        const offset=args.offset??0, shapes=draft.design?.shapes??[];
                        const slice=shapes.slice(offset,offset+Math.min(args.limit??24,32));
                        return {status:'observed',draft:draftHeader(draft),coverage:draft.design?.coverage,
                            offset,shapes:slice,nextOffset:offset+slice.length<shapes.length?offset+slice.length:null};
                    }
                    if (args.operation!=='select') throw new Error('无效的草案操作');
                    if (run.paused) throw new Error('团队工程已暂停');
                    if (run.parallelSelection) {
                        if (run.parallelSelection.draftId===args.draftId) return {status:'selected',...run.parallelSelection};
                        throw new Error('胜出蓝图已锁定');
                    }
                    if (drafts.length < 2 || drafts.some(d=>d.status!=='completed'||!d.assignment))
                        throw new Error('先等所有候选提交完整草案');
                    if (!draft) throw new Error('必须选定一份已提交的蓝图 ID');
                    const reason=text(args.reason,'选择理由');
                    const task=queueSiteTask(state,run,draft.to,'selected_construction',draft.site,draft);
                    run.parallelSelection={draftId:draft.id,author:draft.to,version:draft.blueprintVersion,reason,taskId:task.id};
                    return {status:'selected',...run.parallelSelection};
                }
                if (method === 'prepare_parallel') {
                    requireRun();
                    if (run.root !== name) throw new Error('只有工程协调者可以准备并行施工');
                    const groupKey = text(args.key, '并行 key', 80);
                    const workers = args.workers;
                    if (!Array.isArray(workers) || new Set(workers).size !== workers.length || workers.length < 2 || workers.length > 8) throw new Error('需要 2–8 名不同施工成员');
                    for (const worker of workers) if (!edgeAllows(run.spec, name, worker) || !capabilities(run.spec, worker).canBuild) throw new Error('施工成员缺少施工权限或协作连线');
                    const signature = JSON.stringify({ workers, axis: args.axis ?? 'auto', version: args.blueprintVersion });
                    if (run.parallel?.key === groupKey) {
                        if (run.parallel.signature !== signature) throw new Error('同一个 key 对应不同并行方案');
                        return { status: 'delegated', assignment: run.assignment, assignmentVersion: run.blueprintVersion, tasks: run.parallel.tasks };
                    }
                    if (!run.assignment || args.blueprintVersion !== run.blueprintVersion) throw new Error('请先发布当前蓝图');
                    if (Object.values(state.tasks).some(t => t.runId === run.id && !terminal(t)) || Object.values(state.claims).some(c => c.runId === run.id)) throw new Error('请先完成现有子任务并释放租约，再重新分区');
                    const assignment = partitionBuilding(run.assignment, workers.length, args.axis);
                    checklistParts({ assignment });
                    run.assignment = assignment; run.blueprintVersion++;
                    for (const task of Object.values(state.tasks)) if (task.runId === run.id && task.status === 'completed') task.status = 'superseded';
                    const tasks = assignment.blueprint.parts.map((part, i) => {
                        const task = { id: randomUUID(), key: groupKey + ':' + i, runId: run.id, blueprintVersion: run.blueprintVersion,
                            from: name, to: workers[i], partIds: [part.id], dependsOn: [],
                            description: '按共享蓝图完成' + part.title + '。只建本区，从低处向高处推进，与其他施工区并行。完成后移到不挡路的位置再回报。',
                            success: '本施工区所有方块现场验收通过，坐标和材料与共享蓝图一致', status: 'queued', attempt: 0, createdAt: now() };
                        state.tasks[task.id] = task;
                        return { taskId: task.id, recipient: task.to, partIds: task.partIds };
                    });
                    run.parallel = { key: groupKey, signature, tasks };
                    return { status: 'delegated', assignment, assignmentVersion: run.blueprintVersion, tasks };
                }
                if (method === 'delegate') {
                    requireRun();
                    if (run.paused) throw new Error('团队工程已暂停');
                    if (args.handoffPlan && !serialHandoff) throw new Error('handoffPlan 只用于接力的第一棒');
                    if (serialHandoff && (args.partIds?.length || args.scope?.positions || args.dependsOn?.length)) {
                        throw new Error('Handoff 使用 scope.region 派工，前序依赖由接力顺序登记');
                    }
                    if (serialRouter && (name !== run.root || args.partIds?.length || args.scope?.positions ||
                        (run.assignment && run.blueprintSource !== 'aggregate'))) {
                        throw new Error('Router 只能由入口使用 scope.region 派发独立施工段');
                    }
                    assertConsensus(state, run, name);
                    // 工程里没有任何蓝图：只能按范围委托，接收者自行设计并发布自己的局部蓝图。
                    // 只有完工后的汇总参考蓝图、且没有指定 partIds：同样按范围委托。
                    // 入口可以直接划范围；持任务的成员也可以把自己范围内的一块交给下一棒（接力）。
                    // 交接的只有范围和说明（总目标、当前进度、下一步），不转交任何蓝图格子。
                    // 已发布的共享蓝图仍按 partIds 派单：漏填 partIds 会像以前一样报错，不会悄悄变成"自己设计"。
                    if (singleAssembly && !run.assignment) throw new Error('请先发布完整蓝图，再用 delegate_task 派工');
                    if (!run.assignment || ((run.blueprintSource ?? 'shared') === 'aggregate' && !args.partIds?.length)) {
                        const parent = name === run.root ? null : requireTask();
                        if (!parent && name !== run.root) throw new Error('局部蓝图委托只能由工程入口发起');
                        const recipient = args.recipient;
                        rejectSelfDelegation(name, recipient);
                        if (!edgeAllows(run.spec, name, recipient)) throw new Error('画布没有允许此委托的连线');
                        if (!canWork(run.spec, recipient)) throw new Error('任务接收者需要施工或范围内委托权限');
                        if (recipient === run.root || (parent && (recipient === parent.to || ancestorOwns(state, parent, recipient)))) throw new Error('不能委托给正在等待它的上级任务执行者或工程入口');
                        const requestedRegion = args.scope?.region ? bounds(args.scope.region, '委托范围') : null;
                        if (!requestedRegion) throw new Error('请用 scope.region 指定该成员负责的范围，由其自行设计局部蓝图');
                        const region = serialHandoff ? handoffWriteRegion(run, requestedRegion) : requestedRegion;
                        if (!region) throw new Error('接力委托范围必须覆盖可施工高度 Y=' + run.origin[1] + ' 或以上，保留现有地表');
                        // 按范围委托的任务由接收者自己设计局部蓝图：没有设计权限的成员（如流水线施工段）
                        // 领了也无法开工，直接拒绝并指路"先发布共享蓝图，再按 partIds 派工"。
                        if (!actionAllowed(run.spec, recipient, 'design_blueprint').allowed) throw new Error('按范围委托需要 ' + recipient +
                            ' 自己设计局部蓝图，但它没有设计权限：请先 design_blueprint 发布共享蓝图，再按 partIds 派工');
                        // 持任务的成员只能交出自己被委托范围内的区域。
                        const ownRegion = parent?.scope?.region;
                        if (parent && !serialHandoff && (!ownRegion || !containsRegion(ownRegion, region))) throw new Error('不能委托自己施工范围以外的方块');
                        const localKey = text(args.key, '委托 key', 80);
                        const localDescription = text(args.description, '子任务目标'), localSuccess = text(args.success, '验收标准');
                        const localDependsOn = serialHandoff && parent ? [parent.id] : [...new Set(args.dependsOn ?? [])];
                        if (localDependsOn.some(id => !state.tasks[id] || state.tasks[id].runId !== run.id || ['cancelled', 'superseded'].includes(state.tasks[id].status))) throw new Error('任务依赖无效');
                        let handoffPlan;
                        if (serialHandoff && !parent) {
                            const districts = run.spec.handoffDistricts;
                            if (districts) {
                                // The benchmark task card owns the work boundaries and stage count.
                                handoffPlan = { projectRegion: enclosingBounds(districts),
                                    stages: districts.map(() => '在本棒工单指定的子区建造并核验一座雕像') };
                            } else {
                                const stages = args.handoffPlan?.stages;
                                if (!Array.isArray(stages) || !stages.length || stages.length > 20) {
                                    throw new Error('第一棒需要 handoffPlan，包含工程范围与按顺序的交付目标');
                                }
                                handoffPlan = { projectRegion: bounds(args.handoffPlan.projectRegion, '接力工程范围'),
                                    stages: stages.map(stage => text(stage, '工序目标')) };
                            }
                            const area = run.spec.benchmarkSites;
                            if (area && !area.some(site => containsRegion(site.region, handoffPlan.projectRegion))) {
                                throw new Error('接力工程范围必须落在题卡工位内');
                            }
                        }
                        if (serialHandoff && parent && args.handoffPlan) throw new Error('整场范围与工序由入口在第一棒登记');
                        const handoffStage = serialHandoff ? (parent?.handoffStage ?? 0) + 1 : undefined;
                        const localSignature = JSON.stringify({ to: recipient, region: requestedRegion, dependsOn: [...localDependsOn].sort(), description: localDescription, success: localSuccess,
                            ...(handoffPlan ? { handoffPlan } : {}) });
                        const localExisting = Object.values(state.tasks).find(t => t.runId === run.id && t.key === localKey && t.from === name && t.parentId === parent?.id);
                        if (localExisting) {
                            if (localExisting.signature !== localSignature) throw new Error('同一个 key 对应不同委托；' + conflictHint(localExisting));
                            return { taskId: localExisting.id, status: localExisting.status, scope: scopeSummary(localExisting.scope), recipient: peerState(recipient),
                                ...(parent ? { currentTask: taskForWorker(parent) } : {}) };
                        }
                        let localOrigin;
                        if (serialHandoff) {
                            const plan = handoffPlan ?? run.handoffPlan;
                            if (!plan || !containsRegion(plan.projectRegion, requestedRegion)) throw new Error('接力施工范围超出整场工程边界');
                            if ((!parent && run.handoffPlan) || (parent && handoffStage > plan.stages.length)) {
                                throw new Error('第一棒已经登记，或当前工序已经是末棒');
                            }
                            if (runTasks(state, run).some(task => task.handoffStage === handoffStage)) throw new Error('下一棒已登记，请检查现有任务');
                            validateHandoffDistrict(state, run, region);
                            localOrigin = handoffOrigin(region);
                        }
                        if (serialRouter) {
                            const earlier = runTasks(state, run);
                            const pending = nextRouterTask(state, run);
                            if (pending) throw new Error('Router 上一段尚未验收完成：' + pending.to + ' / ' + pending.status + '；请处理原任务再分派下一段');
                            if (earlier.some(task => {
                                const previous = task.scope?.region;
                                return previous && region.min.every((min, axis) =>
                                    min <= previous.max[axis] && region.max[axis] >= previous.min[axis]);
                            })) throw new Error('Router 新委托范围与已交付的施工段重叠');
                            if (run.spec.benchmarkSites && !run.spec.benchmarkSites.some(site =>
                                containsPosition(site.region, region.min) && containsPosition(site.region, region.max))) {
                                throw new Error('Router 委托范围必须落在题卡列出的单个园内工位内');
                            }
                            if (Math.hypot(...run.origin.map((n, i) => Math.max(Math.abs(n - region.min[i]), Math.abs(n - region.max[i])))) > 256) {
                                throw new Error('委托超出工程原点周围 256 格的范围');
                            }
                            localOrigin = region.min.map((min, axis) => axis === 1 ?
                                Math.min(region.max[axis], Math.max(min, run.origin[axis])) : Math.floor((min + region.max[axis]) / 2));
                        }
                        if (Object.values(state.tasks).some(t => t.to === recipient && t.status === 'running')) throw new Error('接收者仍在执行任务，请等待其空闲或选择其他成员，避免相互等待');
                        // 接力任务标记 handoff：交棒人交付自己的部分时不必等下一棒完成。
                        const localTask = { id: randomUUID(), key: localKey, signature: localSignature, runId: run.id, blueprintVersion: 0,
                            ...(parent ? { parentId: parent.id, handoff: true } : {}),
                            ...(localOrigin ? { localOrigin } : {}),
                            ...(serialHandoff ? { handoffStage } : {}),
                            from: name, to: recipient, partIds: [], scope: { region }, dependsOn: localDependsOn, localBlueprint: true,
                            description: localDescription, success: localSuccess, status: 'queued', attempt: 0, createdAt: now() };
                        state.tasks[localTask.id] = localTask;
                        if (handoffPlan) run.handoffPlan = handoffPlan;
                        return { taskId: localTask.id, status: localTask.status, scope: scopeSummary(localTask.scope), recipient: peerState(recipient),
                            ...(parent ? { currentTask: taskForWorker(parent) } : {}) };
                    }
                    if (args.blueprintVersion !== run.blueprintVersion) throw new Error('请先发布当前蓝图');
                    rejectSelfDelegation(name, args.recipient);
                    if (!edgeAllows(run.spec, name, args.recipient)) throw new Error('画布没有允许此委托的连线');
                    if (!canWork(run.spec, args.recipient)) throw new Error('任务接收者需要施工或范围内委托权限');
                    const parent = name === run.root ? null : requireTask();
                    if (args.recipient === run.root || (parent && (args.recipient === parent.to || ancestorOwns(state, parent, args.recipient)))) throw new Error('不能委托给正在等待它的上级任务执行者或工程入口');
                    const idempotencyKey = text(args.key, '委托 key', 80);
                    let partIds = [...new Set(args.partIds ?? [])];
                    const known = parts(run);
                    if (singleAssembly) {
                        if (parent || run.spec.agents[args.recipient].role !== 'builder' || args.scope || args.dependsOn?.length ||
                            (partIds.length && (partIds.length !== known.length || known.some(part => !partIds.includes(part.id))))) {
                            throw new Error('请向 Builder 一次委托整份蓝图，省略 partIds、scope 和 dependsOn');
                        }
                        partIds = known.map(part => part.id);
                    }
                    if (!partIds.length || partIds.some(id => !known.some(p => p.id === id))) throw new Error('委托包含未知部件');
                    const scope = normalizeScope(known, partIds, args.scope);
                    const selected = scopedParts(known, partIds, scope);
                    // Scope is the explicit requested subset. Store only modules
                    // actually intersecting it, so evidence never requires empty parts.
                    partIds = selected.map(part => part.id);
                    const dependsOn = [...new Set(args.dependsOn ?? [])];
                    const predecessor = run.spec.agents[args.recipient].taskAfter;
                    if (predecessor) {
                        const preceding = Object.values(state.tasks).filter(task => task.runId === run.id &&
                            task.blueprintVersion === run.blueprintVersion && task.to === predecessor && task.from === name &&
                            task.parentId === parent?.id && !['cancelled', 'superseded'].includes(task.status));
                        if (preceding.length !== 1) throw new Error('请先为 taskAfter 前序成员 ' + predecessor + ' 登记唯一的本轮任务');
                        if (!dependsOn.includes(preceding[0].id)) dependsOn.push(preceding[0].id);
                    }
                    if (dependsOn.some(id => !state.tasks[id] || state.tasks[id].runId !== run.id || state.tasks[id].blueprintVersion !== run.blueprintVersion || ['cancelled', 'superseded'].includes(state.tasks[id].status))) throw new Error('任务依赖无效');
                    const description = text(args.description, '子任务目标'), success = text(args.success, '验收标准');
                    if (parent && dependsOn.some(id => waitsFor(state, id, parent.id))) throw new Error('任务依赖会形成循环等待，不能依赖自己或等待自己的任务');
                    const signature = JSON.stringify({ to: args.recipient, partIds: [...partIds].sort(), dependsOn: [...dependsOn].sort(), description, success,
                        ...(parent ? { parentId: parent.id } : {}),
                        ...(scope ? { scope } : {}) });
                    const existing = Object.values(state.tasks).find(t => t.runId === run.id && t.blueprintVersion === run.blueprintVersion && t.key === idempotencyKey && t.from === name && t.parentId === parent?.id);
                    if (existing) { if (existing.signature !== signature) throw new Error('同一个 key 对应不同委托；' + conflictHint(existing)); return { taskId: existing.id, status: existing.status, partIds, scope: scopeSummary(scope), ...(parent ? { currentTask: parent } : {}) }; }
                    if (singleAssembly) {
                        const assembly = runTasks(state, run).find(task => task.blueprintVersion === run.blueprintVersion && task.kind !== 'acceptance');
                        if (assembly) throw new Error('本版本已经登记完整工单；' + conflictHint(assembly));
                    }
                    if (parent && Object.values(state.tasks).some(t => t.to === args.recipient && t.status === 'running')) throw new Error('接收者仍在执行任务，请等待其空闲或选择其他成员，避免相互等待');
                    const own = parent ? taskParts(run, parent).flatMap(p => p.cells) : [];
                    const transferred = new Set(selected.flatMap(p => p.cells.map(c => c.pos.join(','))));
                    if (parent) {
                        const ownKeys = new Set(own.map(c => c.pos.join(',')));
                        if ([...transferred].some(pos => !ownKeys.has(pos))) throw new Error('不能委托自己施工范围以外的方块');
                    }
                    // 其他共享建造允许覆盖。Parallel 分块施工的在途范围必须互斥。
                    const conflicting = Object.values(state.tasks).find(t => t.id !== parent?.id && t.runId === run.id && t.blueprintVersion === run.blueprintVersion && !terminal(t) && !(t.kind === 'acceptance' && t.status === 'blocked') && overlaps(selected, taskParts(run, t)));
                    if (conflicting && run.spec.agents[args.recipient]?.role === 'module_builder') {
                        throw new Error('并行施工范围与未结束工单重叠。恢复或重派原工单，或选择未分配坐标；' + conflictHint(conflicting));
                    }
                    const leased = Object.values(state.claims).some(c => (!parent || c.taskId !== parent.id) && c.runId === run.id && overlaps(selected, claimParts(state, c)));
                    const task = { id: randomUUID(), key: idempotencyKey, signature, runId: run.id, blueprintVersion: run.blueprintVersion,
                        ...(parent ? { parentId: parent.id } : {}),
                        from: name, to: args.recipient, partIds, scope, dependsOn, description, success,
                        ...(run.spec.agents[args.recipient].taskReportTo ? { reportTo: run.spec.agents[args.recipient].taskReportTo } : {}),
                        status: 'queued', attempt: 0, createdAt: now() };
                    if (parent) {
                        for (const [id, claim] of Object.entries(state.claims)) if (claim.taskId === parent.id) delete state.claims[id];
                        parent.workScope = { positions: own.filter(c => !transferred.has(c.pos.join(','))).map(c => c.pos) };
                        parent.scopeRevision = (parent.scopeRevision ?? 0) + 1;
                        leaseTask(state, run, parent, session);
                    }
                    state.tasks[task.id] = task;
                    if (parent) report(state, task, 'task_delegated');
                    // 描述里提到的部件若不在生效范围内，执行者会被文字误导去等
                    // 无法写入的层（真实事故：pyr-b2 描述含 part-4/5 但 scope 只有
                    // 底层）。不阻止委托，但让 lead 立即看到矛盾。
                    const mentioned = [...description.matchAll(/part-\d+/gi)].map(m => m[0].toLowerCase());
                    const outside = [...new Set(mentioned)].filter(id => !partIds.includes(id) && known.some(p => p.id === id));
                    const overlapWarnings = [
                        ...(conflicting ? ['本范围与在途任务 ' + conflicting.id + '（' + conflicting.to + '）重叠；重叠格按后写者胜出，被覆盖方会自动停止返修。'] : []),
                        ...(leased ? ['本范围与在途施工租约重叠；重叠格按后写者胜出。'] : []),
                        ...(outside.length ? ['描述提到了不在本任务施工范围内的部件 ' + outside.join(', ') +
                            '；这些格不在 workScope 内且不可写入。请让描述与范围一致，或用 scope 扩大委托'] : []),
                    ];
                    return { taskId: task.id, status: task.status, partIds, scope: scopeSummary(scope), ...(parent ? { currentTask: parent } : {}),
                        ...(overlapWarnings.length ? { warning: overlapWarnings.join(' ') } : {}) };
                }
                if (method === 'propose_share') {
                    const task = requireTask();
                    if (run.paused) throw new Error('团队工程已暂停');
                    if (!edgeAllows(run.spec, name, args.recipient) || !canWork(run.spec, args.recipient)) throw new Error('协作需要双方连线及接收者的施工或委托权限');
                    if (args.recipient === run.root || ancestorOwns(state, task, args.recipient)) throw new Error('不能转交给正在等待它的上级任务执行者或工程入口');
                    const idempotencyKey = text(args.key, '协作 key', 80);
                    const description = text(args.description, '协作目标'), success = text(args.success, '协作验收标准');
                    let partIds = [...new Set(args.partIds ?? [])];
                    if (!args.scope) throw new Error('协作必须明确 scope 范围');
                    const scope = normalizeScope(parts(run), partIds, args.scope);
                    partIds = scopedParts(parts(run), partIds, scope).map(part => part.id);
                    const signature = JSON.stringify({ recipient: args.recipient, partIds: [...partIds].sort(), scope, description, success });
                    const existing = Object.values(state.proposals).find(p => p.taskId === task.id && p.key === idempotencyKey);
                    if (existing) {
                        if (existing.signature !== signature) throw new Error('同一个 key 对应不同协作提案');
                        return { status: existing.status, proposal: publicProposal(existing) };
                    }
                    const ownKeys = new Set(taskParts(run, task).flatMap(p => p.cells.map(c => c.pos.join(','))));
                    if (scope.positions.some(pos => !ownKeys.has(pos.join(',')))) throw new Error('不能转交自己施工范围以外的方块');
                    const proposal = { id: randomUUID(), key: idempotencyKey, signature, runId: run.id,
                        taskId: task.id, from: name, to: args.recipient, partIds, scope, description, success,
                        sourceToken: task.token, status: 'proposed', createdAt: now() };
                    state.proposals[proposal.id] = proposal;
                    notify(state, run, name, proposal.to, 'share_proposal', {
                        text: '协作提案 ' + proposal.id + '：' + description + '。查看 list_tasks 的 proposals，用 respond_task_share 明确接受或拒绝；接受后等待原执行者正式交接，不能直接施工。',
                        context: { owner: run.owner, origin: run.origin, dimension: run.dimension, request: run.request }
                    });
                    return { status: 'proposed', proposal: publicProposal(proposal) };
                }
                if (method === 'respond_share') {
                    requireRun();
                    const proposal = state.proposals[args.proposalId];
                    if (!proposal || proposal.runId !== run.id || proposal.to !== name || typeof args.accept !== 'boolean') throw new Error('无权回应此协作提案');
                    const status = args.accept ? 'accepted' : 'declined';
                    if (proposal.status === status || (proposal.status === 'committed' && args.accept)) return { status: proposal.status, proposal: publicProposal(proposal) };
                    if (proposal.status !== 'proposed') throw new Error('提案已经回应，请重新协商');
                    const source = state.tasks[proposal.taskId];
                    if (source.status !== 'running' || source.token !== proposal.sourceToken) throw new Error('原任务执行会话已变化，请重新提出协作');
                    proposal.status = status;
                    notify(state, run, name, proposal.from, 'share_response', { proposalId: proposal.id, status });
                    return { status, proposal: publicProposal(proposal) };
                }
                if (method === 'commit_share') {
                    const task = requireTask();
                    const proposal = state.proposals[args.proposalId];
                    if (!proposal || proposal.runId !== run.id || proposal.taskId !== task.id || proposal.from !== name) throw new Error('无权交接此协作提案');
                    if (proposal.status === 'committed') return { status: 'delegated', taskId: proposal.childTaskId, currentTask: task };
                    if (run.paused || proposal.status !== 'accepted' || proposal.sourceToken !== task.token) throw new Error('协作尚未接受、工程暂停或原执行会话已变化');
                    if (Object.values(state.tasks).some(t => t.to === proposal.to && !terminal(t))) throw new Error('接收者仍有未完成任务，请协商完成或交还现有任务后再交接');
                    const own = taskParts(run, task).flatMap(p => p.cells);
                    const ownKeys = new Set(own.map(c => c.pos.join(',')));
                    const transferred = new Set(proposal.scope.positions.map(pos => pos.join(',')));
                    if ([...transferred].some(pos => !ownKeys.has(pos))) throw new Error('协作范围已变化，请重新提出提案');
                    const child = { id: randomUUID(), key: 'share:' + proposal.id, runId: run.id, blueprintVersion: run.blueprintVersion,
                        parentId: task.id, from: name, to: proposal.to, partIds: proposal.partIds, scope: proposal.scope,
                        dependsOn: [], description: proposal.description, success: proposal.success,
                        status: 'queued', attempt: 0, createdAt: now() };
                    // The source calls this between actions. Acceptance alone never
                    // revokes a write while its placement operation is in flight.
                    for (const [id, claim] of Object.entries(state.claims)) if (claim.taskId === task.id) delete state.claims[id];
                    task.workScope = { positions: own.filter(cell => !transferred.has(cell.pos.join(','))).map(cell => cell.pos) };
                    task.scopeRevision = (task.scopeRevision ?? 0) + 1;
                    leaseTask(state, run, task, session);
                    state.tasks[child.id] = child;
                    proposal.status = 'committed'; proposal.childTaskId = child.id;
                    report(state, child, 'task_shared');
                    return { status: 'delegated', taskId: child.id, currentTask: task };
                }
                if (method === 'take_task') {
                    if (Object.values(state.tasks).some(t => t.to === name && t.status === 'running')) return null;
                    const task = Object.values(state.tasks).find(t => t.to === name && t.status === 'queued' && state.runs[t.runId].status === 'active' && !state.runs[t.runId].paused &&
                        !state.runs[t.runId].finishVotes?.[name] &&
                        !ancestorOwns(state, t, name) &&
                        canStartTask(state, state.runs[t.runId], t) &&
                        dependencies(t).every(id => state.tasks[id]?.status === 'completed'));
                    if (!task) return null;
                    const assignedRun = state.runs[task.runId];
                    task.status = 'running'; task.token = randomUUID(); task.attempt++;
                    delete task.supportTasks;
                    resetClaimWait(task);
                    peer.canAcceptTask = false;
                    leaseTask(state, assignedRun, task, session);
                    report(state, task, 'task_started');
                    return { task: taskForWorker(task), run: taskRun(assignedRun, task) };
                }
                if (method === 'claim') {
                    requireRun();
                    const task = args.taskId ? requireTask() : null;
                    if (args.blueprintVersion !== (task?.blueprintVersion ?? run.blueprintVersion) || !parts(run, task).some(p => p.id === args.partId)) throw new Error('蓝图版本或部件无效');
                    if (task) {
                        if (!taskParts(run, task).some(p => p.id === args.partId)) throw new Error('部件不属于当前任务的自行施工范围');
                        return { status: 'claimed', ...state.claims[key(run, args.partId, task)] };
                    }
                    if (independent || run.root !== name) throw new Error('请先接受施工委托');
                    const held = state.claims[key(run, args.partId)];
                    if (held && (held.owner !== name || held.taskId !== args.taskId)) return { status: 'conflict', owner: held.owner };
                    if (!args.taskId && Object.values(state.tasks).some(t => t.runId === run.id && !terminal(t) && taskParts(run, t).some(p => p.id === args.partId))) throw new Error('该部件已委托');
                    const claim = held ?? { runId: run.id, blueprintVersion: run.blueprintVersion, partId: args.partId,
                        taskId: args.taskId, owner: name, session, token: randomUUID() };
                    claim.expiresAt = now() + leaseMs;
                    state.claims[key(run, args.partId)] = claim;
                    return { status: 'claimed', ...claim };
                }
                if (method === 'release') {
                    requireRun();
                    if (args.taskId) throw new Error('委托部件由运行时在任务结束时释放');
                    const held = state.claims[key(run, args.partId)];
                    if (held?.owner !== name) throw new Error('未持有该部件');
                    delete state.claims[key(run, args.partId)]; return { status: 'released' };
                }
                if (method === 'claims') {
                    requireRun();
                    const leases = Object.values(state.claims).filter(c => c.runId === run.id && (!independent || c.owner === name));
                    return { leases, claims: Object.fromEntries([...leases.filter(c => c.owner !== name), ...leases.filter(c => c.owner === name)].map(c => [c.partId, c])) };
                }
                if (method === 'assert_write') {
                    if (run?.designRevisionRequest) throw new Error('等待设计返修，施工已暂停');
                    requireRun();
                    if (serialHandoff && args.positions?.some(pos => pos[1] < run.origin[1])) {
                        throw new Error('地表受保护，接力只允许在 Y=' + run.origin[1] + ' 或以上放置和拆除');
                    }
                    if (!capabilities(run.spec, name).canBuild) throw new Error('缺少施工权限');
                    if (run.paused) throw new Error('团队工程已暂停');
                    if (run.finishVotes?.[name]) throw new Error('你已提交验收，不能继续施工；如需返修请等待验收结论');
                    const task = args.taskId ? requireTask() : null;
                    if (task?.kind==='blueprint_draft') throw new Error('草案阶段没有施工授权，等选案后再建造');
                    if (independent && !task?.assignment) throw new Error('请先发布自己的局部蓝图');
                    if (args.blueprintVersion !== (task?.blueprintVersion ?? run.blueprintVersion)) throw new Error('拒绝旧蓝图施工');
                    if (task && !task.partIds.includes(args.partId)) throw new Error('超出委托部件范围');
                    const held = state.claims[key(run, args.partId, task)];
                    if (!held || held.expiresAt <= now() || held.owner !== name || held.session !== session || (args.taskId && held.token !== args.token)) throw new Error('必须持有有效施工租约');
                    const selected = (task ? taskParts(run, task) : parts(run)).find(p => p.id === args.partId);
                    if (!args.positions?.length || args.positions.some(pos => !selected?.keys.has(coordinates(pos, '施工坐标').join(',')))) throw new Error('施工坐标超出认领部件');
                    // 后写者胜出：自己写过、之后被队友改写的格子不再允许写回，避免互相拆改；
                    // 重新发布自己的蓝图（blueprintAt 更新）后可以再次接手。
                    const taken = [...new Set(args.positions.map(pos => pos.join(',')))].filter(key => supersededKeysFor(state, run, name, task).has(key));
                    if (taken.length) throw Object.assign(new Error('施工坐标 ' + taken.slice(0, 4).join('、') + ' 已被队友覆盖（后写者胜出），不再由你施工；该格已从你的差异与建议中剔除，不要拆回。确需改回请先重新发布自己的局部蓝图'), { code: 'CELL_SUPERSEDED', field: 'args.position' });
                    // 同一工程内允许覆盖队友的格子（后写者胜出，由 note_write 留痕）；
                    // 不同工程仍然不允许互相踩同一片物理世界。
                    for (const claim of Object.values(state.claims)) {
                        if (claim.runId === run.id) continue;
                        const other = state.runs[claim.runId];
                        if (other.dimension !== run.dimension) continue;
                        const occupied = claimParts(state, claim)[0]?.keys;
                        if (claim.expiresAt > now() && args.positions.some(pos => occupied?.has(pos.join(',')))) throw new Error('施工位置被其他工程占用');
                    }
                    return { status: 'allowed' };
                }
                if (method === 'note_write') {
                    requireRun();
                    const task = args.taskId ? requireTask() : null;
                    const writes = Array.isArray(args.writes) ? args.writes.slice(0, 4096) : [];
                    const valid = writes.filter(cell => Array.isArray(cell?.pos) && cell.pos.length === 3 &&
                        cell.pos.every(Number.isSafeInteger) && typeof cell.block === 'string');
                    if (!valid.length) return { status: 'ignored', overwrites: 0 };
                    const overwrites = noteWrites(state, run, name, task, valid);
                    const parallelWorker = run.spec.agents[name]?.role === 'module_builder';
                    if (requiresUnanimousConsensus(run.spec) || parallelWorker) {
                        const observed = new Map(valid.map(cell => [cell.pos.join(','),cell.block]));
                        for (const blocked of runTasks(state,run)) {
                            if (blocked.status !== 'blocked' || blocked.to === name || blocked.blueprintVersion !== run.blueprintVersion ||
                                !blocked.blockedOnSupport?.some(cell => observed.get(cell.pos.join(',')) === cell.block)) continue;
                            if (parallelWorker) {
                                blocked.blockedOnSupport = blocked.blockedOnSupport.filter(cell =>
                                    observed.get(cell.pos.join(',')) !== cell.block);
                                if (blocked.blockedOnSupport.length) continue;
                            }
                            blocked.status = 'queued';
                            blocked.reason = '队友已确认放好所需支撑，按原工单重新检查';
                            delete blocked.blockedOnSupport;
                            resetClaimWait(blocked);
                            report(state,blocked,'task_requeued',{summary:blocked.reason});
                        }
                    }
                    return { status: 'recorded', overwrites };
                }
                if (method === 'superseded') {
                    requireRun();
                    const task = args.taskId ? requireTask() : null;
                    return { cells: supersededCells(state, run, name, task) };
                }
                if (method === 'overwrites') {
                    requireRun();
                    return { events: (run.overwrites ?? []).slice(-(args.limit ?? 50)) };
                }
                if (method === 'task_result') {
                    const previous = state.tasks[args.taskId];
                    if (args.token && previous?.runId === args.runId && previous.to === name && previous.finishedToken === args.token &&
                        (previous.finishedStatus ?? previous.status) === args.status)
                        return { status: previous.status, ...(previous.acceptanceTaskId ? { acceptanceTaskId: previous.acceptanceTaskId } : {}) };
                    const task = requireTask();
                    if (!['completed', 'blocked', 'cancelled'].includes(args.status)) throw new Error('任务结果无效');
                    if (args.status === 'completed' && task.assignment && args.blueprintVersion !== task.blueprintVersion) {
                        throw new Error('需使用本任务已发布的当前蓝图提交验收');
                    }
                    if (args.status === 'completed' && !task.assignment && !run.assignment) {
                        throw new Error('需先发布蓝图才能提交验收');
                    }
                    if (serialHandoff && args.status === 'completed') {
                        if (!task.assignment || !task.partIds.length) throw new Error('接力须先提交本棒局部蓝图与现场验收证据');
                        if (task.handoffStage < run.handoffPlan.stages.length &&
                            !runTasks(state, run).some(child => child.parentId === task.id && !['cancelled', 'superseded'].includes(child.status))) {
                            throw new Error('请先登记下一棒；完成本棒后系统会开放下一棒领单');
                        }
                    }
                    if (serialRouter && args.status === 'completed' && !task.assignment) {
                        throw new Error('本段需要独立蓝图和现场验收证据');
                    }
                    if (args.status === 'completed' && Object.values(state.tasks).some(t => t.parentId === task.id && !t.handoff && t.status !== 'completed')) throw new Error('协作子任务尚未完成，请等待或联系 lead 处理');
                    if (args.status === 'completed') {
                        if (!Array.isArray(args.evidence) || args.evidence.length !== task.partIds.length || task.partIds.some(id => {
                            const part = taskParts(run, task, true).find(p => p.id === id);
                            const entry = args.evidence.find(e => e.partId === id);
                            return !part || !entry || entry.remaining !== 0 || entry.total !== part.cells.length - (entry.superseded ?? 0);
                        })) throw new Error('缺少任务范围现场验收证据');
                    }
                    task.status = args.status; task.summary = text(args.summary, '任务结果'); task.evidence = args.evidence ?? [];
                    if (serialRouter && args.status === 'blocked' && Number.isSafeInteger(args.confirmedPlacements) && args.confirmedPlacements >= 0) {
                        task.routerNoProgress = args.confirmedPlacements > 0 || args.removalCount > 0 ? 0 : (task.routerNoProgress ?? 0) + 1;
                        task.routerRetryExhausted = task.routerNoProgress >= ROUTER_NO_PROGRESS_LIMIT;
                    }
                    task.finishedToken = task.token;
                    task.finishedStatus = args.status;
                    const supportCells = task.status === 'blocked' ? externalSupport(run,task,args.supportPositions) : [];
                    const supports = queuedSupportTasks(state,run,task,supportCells);
                    if ((requiresUnanimousConsensus(run.spec) || run.spec.agents[name]?.role==='module_builder') &&
                        !task.assignment && supportCells.length && !supports.length)
                        task.blockedOnSupport = supportCells;
                    else delete task.blockedOnSupport;
                    if (supports.length) {
                        task.status = 'queued';
                        task.supportTasks = supports;
                        resetClaimWait(task);
                        task.summary = '现场缺少相邻支撑。先执行已排队的支撑委托，验收后恢复原委托。';
                        releaseTask(state, task);
                        report(state, task, 'task_requeued', { supportTasks: supports });
                        return { status: task.status };
                    }
                    releaseTask(state, task); report(state, task, 'task_result');
                    if (task.status === 'completed') {
                            if (task.kind === 'selected_construction') {
                                run.assignment = task.assignment; run.design = task.design; run.blueprintSource = 'shared';
                            run.blueprintVersion++; run.blueprintAt = now();
                        } else aggregateIfSettled(state, run);
                        const acceptanceTaskId = handoffAcceptance(state, run, task);
                        if (acceptanceTaskId) task.acceptanceTaskId = acceptanceTaskId;
                    }
                    return { status: task.status, ...(task.acceptanceTaskId ? { acceptanceTaskId: task.acceptanceTaskId } : {}) };
                }
                if (method === 'reassign') {
                    requireRun(); const task = state.tasks[args.taskId];
                    const correctScope = args.scope !== undefined;
                    if (correctScope && !serialHandoff) throw new Error('修改委托范围仅用于 Handoff');
                    const amendFinal = serialHandoff && correctScope && task?.handoffStage === run.handoffPlan?.stages.length && task?.status === 'completed';
                    if (!task || task.runId !== run.id || (dispatcher(state, task) !== name && run.root !== name) ||
                        (!amendFinal && !['blocked', 'queued'].includes(task.status))) throw new Error('只能重派阻塞或排队中的自己的委托；已交付的末棒可纠正范围');
                    if (!canStartTask(state, run, task)) throw new Error('Router 只能重派当前等待交付的施工段');
                    if (args.recipient === name) throw new Error('不能把任务重派给自己：自己施工直接按当前任务范围进行；入口要自己补剩余部分请先 claim_part 认领部件');
                    if (!edgeAllows(run.spec, name, args.recipient) || !canWork(run.spec, args.recipient)) throw new Error('目标没有可用的协作连线或施工能力');
                    if (args.recipient === run.root) throw new Error('不能重派给正在等待它的工程入口');
                    if (serialRouter && task.routerRetryExhausted) {
                        throw new Error('Router 本段已连续两次没有施工进展，请报告现场障碍并等待用户介入');
                    }
                    if ((serialRouter || serialHandoff) && !actionAllowed(run.spec, args.recipient, 'design_blueprint').allowed) {
                        throw new Error('接单者需要独立设计及施工权限');
                    }
                    if (task.site && args.recipient !== task.to) throw new Error('独立工地只能由原执行者续建');
                    if (descendantOwns(state, task, args.recipient)) throw new Error('不能把上级任务重派给尚未完成下级任务的成员');
                    let parent = task.parentId && state.tasks[task.parentId];
                    while (parent) {
                        if (parent.to === args.recipient && !terminal(parent)) throw new Error('不能把协作任务派给正在等待它的上级任务执行者');
                        parent = parent.parentId && state.tasks[parent.parentId];
                    }
                    if (args.dependsOn !== undefined) {
                        if (serialHandoff || task.site || task.kind === 'acceptance' || task.blueprintVersion !== run.blueprintVersion ||
                            run.spec.agents[task.to].taskAfter || run.spec.agents[args.recipient].taskAfter)
                            throw new Error('不能改变独立工地、验收、旧版本或固定流程任务的依赖');
                        if (!Array.isArray(args.dependsOn) || args.dependsOn.length > 200 || args.dependsOn.some(id => {
                            const predecessor = state.tasks[id];
                            return typeof id !== 'string' || !predecessor || predecessor.runId !== run.id ||
                                predecessor.blueprintVersion !== task.blueprintVersion || ['cancelled', 'superseded'].includes(predecessor.status) ||
                                waitsFor(state, id, task.id);
                        })) throw new Error('任务依赖无效或形成循环等待');
                        task.dependsOn = [...new Set(args.dependsOn)];
                    }
                    if (correctScope) {
                        const requestedRegion = bounds(args.scope?.region, '纠正后的接力范围');
                        if (!containsRegion(run.handoffPlan.projectRegion, requestedRegion)) throw new Error('纠正后的范围超出整场工程边界');
                        const region = handoffWriteRegion(run, requestedRegion);
                        if (!region) throw new Error('纠正后的范围必须覆盖可施工高度 Y=' + run.origin[1] + ' 或以上');
                        validateHandoffDistrict(state, run, region, task.id);
                        if (amendFinal || !isDeepStrictEqual(task.scope.region, region)) {
                            task.scope = { region };
                            task.localOrigin = handoffOrigin(region);
                            clearHandoffDesign(task);
                            if (amendFinal) {
                                delete run.assignment;
                                delete run.design;
                                delete run.blueprintSource;
                            }
                        }
                    }
                    if (task.kind === 'acceptance') {
                        if (!isReadOnlyFinisher(run.spec, args.recipient)) throw new Error('验收任务只能重派给只读验收成员');
                        task.dependsOn = Object.values(state.tasks).filter(candidate => candidate.runId === run.id &&
                            candidate.blueprintVersion === run.blueprintVersion && candidate.kind !== 'acceptance' &&
                            !['cancelled', 'superseded'].includes(candidate.status)).map(candidate => candidate.id);
                    }
                    task.to = args.recipient; task.status = 'queued'; task.reason = null;
                    delete task.blockedOnSupport;
                    resetClaimWait(task);
                    report(state, task, 'task_reassigned', args.dependsOn !== undefined ? { dependsOn: task.dependsOn } : {});
                    return { taskId: task.id, status: task.status, recipient: peerState(task.to), dependsOn: task.dependsOn,
                        ...(correctScope ? { scope: scopeSummary(task.scope) } : {}) };
                }
                if (method === 'message') {
                    requireRun();
                    const recipients = args.recipient ? [args.recipient] : Object.keys(run.spec.agents).filter(to => edgeAllows(run.spec, name, to));
                    for (const to of recipients) {
                        if (!edgeAllows(run.spec, name, to)) throw new Error('画布没有允许此消息的连线');
                        notify(state, run, name, to, 'message', { text: text(args.text, '消息', CHAT_TEXT_LIMIT),
                            context: { owner: run.owner, origin: run.origin, dimension: run.dimension, request: run.request } });
                    }
                    recordConsensus(state, run, name, recipients, args.text);
                    return { status: 'delivered', delivered: recipients.length, channel: 'team-inbox',
                        ...(requiresUnanimousConsensus(run.spec) && name === run.root && run.consensus?.round ? { consensus: consentProgress(run.consensus, consensusMembers(run), run.root) } : {}) };
                }
                if (method === 'inbox') return state.messages.filter(m => m.to === name).slice(0, 50);
                if (method === 'ack') { state.messages = state.messages.filter(m => m.to !== name || !args.ids?.includes(m.id)); return { status: 'ok' }; }
                if (method === 'finish_run' || method === 'cancel_run' || method === 'fail_run') {
                    const status = { finish_run: 'completed', cancel_run: 'cancelled', fail_run: 'failed' }[method];
                    if (run?.root === name && run.status === status) return { status }; // lost-response retry
                    requireRun();
                    // 全局验收权独立于入口：验收成员持有 finishGate 即可提交 finish。
                    // 判断式验收：不再要求"世界 == 蓝图"，也不再要求子任务全部终结；
                    // 全部 finishGate 成员都提交后工程才结束，超时由 recover 兜底。
                    if (method === 'finish_run') {
                        if (run.designRevisionRequest) throw new Error('等待设计返修，不能结束工程');
                        if (!capabilities(run.spec, name).finishGate) throw new Error('缺少全局验收权限，请由持有 finishGate 的验收成员执行 finish');
                        if (serialHandoff) {
                            if (name !== run.root) throw new Error('接力成员用 complete_task 交付，由入口执行整体验收');
                            const dispatched = runTasks(state, run);
                            const conversation = args.outcome === 'conversation' && !dispatched.length && !run.assignment;
                            if (!conversation && (!run.handoffPlan || dispatched.length !== run.handoffPlan.stages.length ||
                                dispatched.some(task => task.status !== 'completed' || !task.assignment))) {
                                throw new Error('接力工序尚未全部完成现场验收并交付');
                            }
                            if (!conversation && (run.blueprintSource !== 'aggregate' || args.verifiedVersion !== run.blueprintVersion)) {
                                throw new Error('接力整体验收必须核对所有局部成果汇总后的现场版本');
                            }
                            run.finishVotes = { [name]: { at: now(), summary: args.summary ?? '' } };
                            return endRun(state, run, 'completed', args.summary ?? '', name);
                        }
                        if (serialRouter) {
                            const dispatched = runTasks(state, run);
                            const conversation = args.outcome === 'conversation' && !dispatched.length && !run.assignment;
                            if (!conversation && (!dispatched.length || dispatched.some(task => task.status !== 'completed'))) {
                                throw new Error('Router 必须等待已派发的所有施工段完成验收');
                            }
                        }
                        if (run.swarmWorkflow) {
                            const dispatched = runTasks(state, run);
                            const conversation = args.outcome === 'conversation' && !dispatched.length && !run.assignment;
                            if (!conversation && !swarmContributionsReady(run, dispatched)) {
                                throw new Error('Swarm 须等待所有施工成员交付各自的局部贡献，再验收同一件作品');
                            }
                        }
                        if (run.spec.draftCompetition === true) {
                            if (!run.parallelSelection) throw new Error('先选定一份草案再验收');
                            const winner = state.tasks[run.parallelSelection.taskId];
                            if (winner?.kind!=='selected_construction' || winner.status!=='completed') {
                                throw new Error('胜出者的锁定草案施工工单尚未交付。待胜出者现场核验并 complete_task，再整体验收');
                            }
                        }
                    } else if (run.root !== name) throw new Error('只有协调者可以取消或失败整个工程');
                    if (method === 'finish_run') {
                        const summary = typeof args.summary === 'string' ? args.summary.slice(0, 1000) : '';
                        run.finishVotes ??= {};
                        run.finishVotes[name] = { at: now(), summary };
                        const finisherTask = Object.values(state.tasks).find(t => t.runId === run.id && t.to === name && t.status === 'running');
                        if (finisherTask) {
                            finisherTask.status = 'completed';
                            finisherTask.summary = summary || '整体验收通过，工程完成';
                            finisherTask.finishedToken = finisherTask.token;
                            releaseTask(state, finisherTask);
                            report(state, finisherTask, 'task_result');
                            // 末棒直接 finish 结算了自己的任务：同样在全部完工后汇总参考蓝图。
                            aggregateIfSettled(state, run);
                        }
                        const waiting = finishHolders(run).filter(agent => !run.finishVotes[agent]);
                        if (!waiting.length) return endRun(state, run, 'completed', summary, name);
                        run.finishDeadline ??= now() + finishTimeoutMs;
                        for (const to of waiting) {
                            notify(state, run, name, to, 'message', {
                                text: '【验收】' + name + ' 已提交 finish（' + (summary || '无说明') + '）。你也有全局验收权：请核验现场后调用 finish；全部 finishGate 成员提交后工程结束。',
                                context: { owner: run.owner, origin: run.origin, dimension: run.dimension, request: run.request } });
                        }
                        return { status: 'finish_pending', votes: Object.keys(run.finishVotes), waiting,
                            deadline: run.finishDeadline, note: '已记录你的验收声明；等待其余 finishGate 成员表态，超时后未表态者视为弃权。' };
                    }
                    return endRun(state, run, status, method === 'fail_run' ? text(args.reason, '失败原因') : '');
                }
                throw new Error('未知团队请求：' + method);
            });
        },
        close() {
            if (closed) return;
            closed = true;
            store.transaction('owner', {}, owner => { if (owner.token === ownerToken) { delete owner.pid; delete owner.token; } });
            store.close();
        }
    };
    return runtime;
}
