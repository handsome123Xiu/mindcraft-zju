import { createHash } from 'node:crypto';

// Text edits, repeated successful reads and repeated plan submissions are not
// construction progress. New facts and genuinely different geometry can help.
export function createProgressTracker(job, world) {
    const seen = new Map();
    let idle = 0;
    let maxDone = 0;
    let planned = false;
    const bestDesignErrors=new Map();
    const reviewedDraftShapes = new Map();
    function observe(key, value) {
        if (value == null) return false;
        const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
        if (!seen.has(key)) seen.set(key, new Set());
        if (seen.get(key).has(hash)) return false;
        seen.get(key).add(hash);
        return true;
    }
    function sample(action, output) {
        const facts = [
            observe('blackboard', job.blackboardSeenRevision),
            observe('placed', job.placed), observe('removed', job.removed),
            observe('position', world.snapshot().position?.map(Math.floor)),
            observe('blueprint', job.assignment?.blueprint.blocks),
            observe('demolition', job.demolition?.targets),
            observe('checklist', job.checklist),
            observe('team', job.teamContext && {
                tasks: job.teamContext.tasks?.map(t => [t.id, t.status, t.to, t.attempt]),
                proposals: job.teamContext.proposals?.map(p => [p.id, p.status])
            }),
            // 协商进展也算进展：成员的同意/反对到达、轮次推进、收到新的团队事件，
            // 都会重置"无进展"计数。run 50d8f16e 入口在等同意期间被判为空转熔断，
            // 而那时 arch_2/arch_3 的【同意】已经到达。
            observe('teamEvents', job.teamEventRevision == null ? null : job.teamEventRevision),
            observe('consensus', job.teamContext?.consensus && {
                round: job.teamContext.consensus.round,
                agreed: job.teamContext.consensus.agreed,
                objected: job.teamContext.consensus.objected,
                timedOut: job.teamContext.consensus.timedOut === true
            }),
            observe('observation', job.observation && { region: job.observation.region, counts: job.observation.counts,
                occupied: job.observation.occupied, offset: job.observation.offset, unloaded: job.observation.unloaded }),
            observe('inspection', job.lastInspection && { verified: job.lastInspection.verified, differences: job.lastInspection.differences })
        ];
        const toolResult = (name, result) => {
            if (['inspect_block', 'inspect_blueprint', 'inspect_part', 'list_materials'].includes(name) &&
                result && result.status !== 'error') facts.push(observe(name,result));
            if (name==='read_blackboard' && result?.status==='observed') facts.push(observe('blackboardRead',result));
            if (name === 'parallel_drafts' && result?.status === 'observed' && result.draft && result.shapes?.length) {
                const { draft, shapes, offset } = result;
                const key = JSON.stringify([draft.id, draft.version]);
                if (!reviewedDraftShapes.has(key)) reviewedDraftShapes.set(key, new Set());
                const reviewed = reviewedDraftShapes.get(key);
                const before = reviewed.size;
                const start = offset ?? (result.nextOffset ?? draft.shapeCount) - shapes.length;
                for (let index = start; index < start + shapes.length; index++) reviewed.add(index);
                facts.push(reviewed.size > before);
            }
            if (name==='claim_part' && result?.status==='claimed') {
                const identity = [result.partId,result.blueprintVersion,result.owner];
                if (job.teamContext?.blackboard) identity.push(result.token);
                facts.push(observe('partClaim',identity));
            }
            // Dispatch is real progress even before the next runtime refresh.
            if (['error','blocked'].includes(result?.status)) return;
            if (result?.taskId) facts.push(observe('task:' + result.taskId, [result.status, result.taskId]));
            if (result?.proposal?.id) facts.push(observe('proposal:' + result.proposal.id, result.proposal.status));
        };
        toolResult(action?.name,output);
        for (const step of output?.steps ?? []) if (!['error', 'blocked'].includes(step.status)) toolResult(step.name,step.result);
        if (!planned && job.plan.steps.length) { planned = true; facts.push(true); }
        const done = job.plan.steps.filter(step => step.status === 'done').length;
        if (done > maxDone) { maxDone = done; facts.push(true); }
        if(['design_blueprint','blueprint_blackboard'].includes(action?.name) && output?.expected) {
            const {missingCount,extraCount,unsupported,overBy,outsideCount}=output.expected;
            const remaining=output.code==='BENCHMARK_TASK_GEOMETRY'?missingCount+extraCount:
                output.code==='BENCHMARK_BLOCK_LIMIT'?overBy:
                output.code==='BENCHMARK_SITE_BOUNDS'?outsideCount:unsupported;
            if(Number.isFinite(remaining)) {
                const best=bestDesignErrors.get(output.code)??Infinity;
                if(remaining<best) {
                    bestDesignErrors.set(output.code,remaining);
                    facts.push(true);
                }
            }
        }
        if (output?.status === 'superseded') facts.push(true);
        return facts.some(Boolean);
    }
    sample();
    return (action, output) => {
        const progressed = sample(action, output);
        idle = progressed ? 0 : idle + 1;
        return { progressed, idle };
    };
}

export function failureFingerprint(action, output) {
    if (!['error', 'blocked', 'unreachable'].includes(output?.status)) return '';
    // Changing a plan title or the failing coordinates does not fix the cause.
    const reason = output.code ?? output.reason ?? output.differences?.[0]?.reason ??
        output.message?.replace(/-?\d+(?:\.\d+)?/g, '#').split('：')[0];
    return JSON.stringify([action?.name ?? action?.action ?? 'decision', reason, output.field ?? null]);
}
