import { randomUUID } from 'node:crypto';

export function createTeamClient({ name, spec, channel = process, onError = error => console.error('[Team]', error.message) }) {
    const members = Object.keys(spec.agents);
    const entry = spec.entryAgent ?? members.find(agent => spec.agents[agent].role === 'lead') ?? members[0];
    const pending = new Map();
    const results = new Map();
    let controller, busy = false, ticking = false, closed = false;
    let latestReply, resumedReply;
    const send = (method, args = {}) => new Promise((resolve, reject) => {
        if (closed || !channel.connected) return reject(new Error('团队运行时已断开'));
        const id = randomUUID();
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('团队请求超时：' + method)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        channel.send({ type: 'team_request', id, method, args }, error => {
            if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
        });
    });
    const onMessage = message => {
        if (message?.type !== 'team_response') return;
        const request = pending.get(message.id);
        if (!request) return;
        clearTimeout(request.timer); pending.delete(message.id);
        if (message.error) request.reject(new Error(message.error)); else request.resolve(message.result);
    };
    const close = () => {
        if (closed) return;
        closed = true; clearInterval(poll); clearInterval(heartbeat);
        controller?.stop('paused');
        for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('团队运行时已断开')); }
        pending.clear(); channel.off('message', onMessage);
    };
    channel.on('message', onMessage);
    channel.once('disconnect', close);
    const scope = job => ({ runId: job.teamRunId, blueprintVersion: job.assignmentVersion,
        ...(job.teamTask ? { taskId: job.teamTask.id, token: job.teamTask.token } : {}) });
    async function settle(job, result) {
        if (!job?.teamRunId || job.teamCoordination || result.submittedDraft || result.status === 'waiting_user' || result.status === 'waiting_team') return;
        // User/team pauses retain their lease for explicit resume. Autonomous
        // failure pauses must release work and wake the coordinator for recovery.
        if (result.status === 'paused' && (result.stopRequested || job.teamPaused)) return;
        if (!job.teamTask) {
            if (!['failed', 'blocked', 'paused'].includes(result.status)) return;
            results.set('run:' + job.teamRunId, { method: 'fail_run', args: { runId: job.teamRunId,
                reason: (result.reason ?? '协调者执行失败').slice(0, 1000) } });
            try { await flushResults(); } catch (error) { onError(error); }
            return;
        }
        results.set(job.teamTask.id, { ...scope(job), status: result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'blocked',
            summary: result.summary ?? result.reason ?? result.status, evidence: result.teamEvidence,
            supportPositions: result.supportPositions, confirmedPlacements: result.confirmedPlacements,
            removalCount: result.removalCount });
        try { await flushResults(); } catch (error) { onError(error); }
    }
    async function flushResults() {
        for (const [id, result] of results) {
            try { await send(result.method ?? 'task_result', result.args ?? result); results.delete(id); }
            catch (error) {
                if (/已失效|已结束/.test(error.message)) { results.delete(id); onError(error); }
                else throw error;
            }
        }
    }
    // Profiles can wait for coordination before dispatch. Only a real
    // inbox reply wakes this coordination wait; player questions stay pending.
    function resumeCoordination() {
        if (!latestReply || latestReply.id === resumedReply || controller.status() !== 'waiting_user') return;
        const job = controller.snapshot();
        if (!job || job.teamRunId !== latestReply.runId || job.teamTask || job.teamCoordination ||
            !job.result?.reason?.startsWith('【等队友】')) return;
        try {
            const resumed = controller.resume();
            resumedReply = latestReply.id;
            resumed.catch(onError);
        } catch (error) {
            // A reply may arrive while the waiting checkpoint is finishing.
            if (error.message !== '当前任务仍在运行') throw error;
        }
    }
    async function tick() {
        if (!controller || ticking || closed) return;
        ticking = true;
        try {
            await flushResults();
            const messages = await send('inbox');
            const ack = [];
            for (const message of messages) {
                if (!await controller.receiveTeamEvent(message)) continue;
                ack.push(message.id);
                if (name === entry && message.kind === 'message' && spec.agents[message.from]) latestReply = message;
            }
            if (ack.length) await send('ack', { ids: ack });
            resumeCoordination();
            if (!busy && controller.canAcceptTask()) {
                const assignment = await send('take_task');
                if (assignment) {
                    busy = true;
                    controller.acceptTask(assignment).catch(onError).finally(() => { busy = false; });
                }
            }
        } catch (error) { onError(error); }
        finally { ticking = false; }
    }
    const sendHeartbeat = () => send('heartbeat', { status: controller.status(), canAcceptTask: !busy && controller.canAcceptTask(),
        placementProgress: controller.placementProgress?.() });
    const heartbeat = setInterval(() => { if (controller && !closed) sendHeartbeat().catch(onError); }, 2000);
    const poll = setInterval(tick, 1000);
    heartbeat.unref?.(); poll.unref?.();
    return {
        runtime: true, self: name, spec: () => spec, close,
        attach(value) { controller = value; sendHeartbeat().then(tick).catch(onError); },
        async openRun(job) {
            const result = await send('open_run', { id: job.id, request: job.request, owner: job.owner, origin: job.origin, dimension: job.dimension });
            job.teamRunId = result.runId;
        },
        async refresh(job) {
            const context = await send('context', scope(job));
            if (job.teamTask && context.currentTask) job.teamTask = context.currentTask;
            delete context.currentTask;
            // Coordination can use the shared design origin and blueprint metadata.
            // The full local assignment belongs to the construction job.
            if (job.teamCoordination) job.assignment = null;
            // 持任务的成员自己设计局部蓝图：不采纳团队共享蓝图作为自己的施工目标，
            // 共享蓝图只以 teamBlueprint 摘要形式提供参考。
            if (!job.teamTask && context.sharedAssignment && context.blueprintVersion > (job.assignmentVersion ?? 0)) {
                if (!job.teamCoordination) job.assignment = structuredClone(context.sharedAssignment);
                job.design = structuredClone(context.sharedDesign ?? null);
                job.assignmentVersion = context.blueprintVersion;
            }
            delete context.sharedAssignment;
            delete context.sharedDesign;
            job.teamContext = context;
            // 同步被队友覆盖的格子：它们不再计入缺失，也不再生成返修建议。
            try {
                const { cells } = await send('superseded', scope(job));
                job.superseded = cells.map(cell => cell.pos.join(','));
                job.supersededDetail = cells;
            } catch { /* 运行时不可用或任务已结算时保留上一份 */ }
        },
        async publish(job, assignment, design) {
            const { currentTask, ...result } = await send('publish', { ...scope(job), previousVersion: job.assignmentVersion, assignment, design });
            if (currentTask) job.teamTask = currentTask;
            return result;
        },
        blackboard: (job, operation, args = {}) => send('blackboard_' + operation, { ...scope(job), ...args }),
        delegateSite: (job, args) => send('delegate_site', { ...scope(job), ...args }),
        parallelDrafts: (job, args) => send('parallel_drafts', { ...scope(job), ...args }),
        async delegate(job, args) {
            const { currentTask, ...result } = await send('delegate', { ...scope(job), ...args });
            if (currentTask) job.teamTask = currentTask;
            return result;
        },
        proposeShare: (job, args) => send('propose_share', { ...scope(job), ...args }),
        respondShare: (job, args) => send('respond_share', { ...scope(job), ...args }),
        async commitShare(job, args) {
            const result = await send('commit_share', { ...scope(job), ...args });
            job.teamTask = result.currentTask;
            return { status: result.status, taskId: result.taskId };
        },
        prepareParallel: (job, args) => send('prepare_parallel', { ...scope(job), ...args }),
        reassign: (job, args) => send('reassign', { ...scope(job), ...args }),
        claim: (partId, assignmentVersion, job) => send('claim', { ...scope(job), partId }),
        release: (partId, job) => send('release', { ...scope(job), partId }),
        queryClaims: job => send('claims', scope(job)),
        assertWrite: (job, partId, positions) => send('assert_write', { ...scope(job), partId, positions }),
        noteWrite: (job, writes) => send('note_write', { ...scope(job), writes }),
        finish: (job, args = {}) => send('finish_run', { ...scope(job), ...args }),
        // 只读：工程的最终状态。成员等待期间工程被验收成员结束时，据此收尾。
        runStatus: job => send('run_status', { runId: job.teamRunId }),
        pause: job => send('pause_run', scope(job)),
        resume: job => send('resume_run', scope(job)),
        cancel: job => send(job.teamTask ? 'task_result' : 'cancel_run', { ...scope(job), status: 'cancelled', summary: '用户取消' }),
        settle,
        peers: {
            isPeer: peer => peer !== name && !!spec.agents[peer],
            list: () => send('peers'),
            sendToAgent: (recipient, text, job) => send('message', { ...scope(job), recipient, text }),
            broadcast: (text, job) => send('message', { ...scope(job), text })
        }
    };
}
