import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getTask, isParkLayout, PARK_LAYOUT_VERSION, PRESETS, TASKS, toWorld } from './tasks.js';
import { saveJson, readJson, readUsage } from './files.js';
import { scoreBreakdown, usageFromRecords } from './scoring.js';
import { acquireBatchLock } from './lock.js';
import { compactPlot, reservePlots, validateOrigin } from './plots.js';
import { compactParkLayout } from './park.js';
import { contains } from './rules.js';
import { worldSignature } from './walking-evidence.js';
const pendingPhases = new Set(['preparing', 'running', 'capturing', 'judging']);
const runnable = new Set(['queued','paused_trial','judging']);
const graded=new Set(['completed','graded_with_gaps']);
const completedStatus=jobs=>jobs.some(job=>job.status==='graded_with_gaps')?'completed_with_gaps':'completed';
const optionalJson=async (file)=>readJson(file).catch((error)=>{
    if (error.code==='ENOENT') return null;
    throw error;
});
export function validateBatch(options) {
    if (
        !options ||
        !Array.isArray(options.tasks) ||
        !options.tasks.length ||
        new Set(options.tasks).size !== options.tasks.length
    )
        throw new Error('请选择不重复的题目');
    options.tasks.forEach(getTask);
    if (
        !Array.isArray(options.presets) ||
        !options.presets.length ||
        new Set(options.presets).size !== options.presets.length ||
        options.presets.some((p) => !PRESETS.includes(p))
    )
        throw new Error('请选择有效范式');
    const c = structuredClone(options);
    c.repeats ??= 1;
    c.budget ??= { seconds: 1800 };
    if (
        !Number.isInteger(c.repeats) ||
        c.repeats < 1 ||
        c.repeats > 20 ||
        c.repeats * c.tasks.length * c.presets.length > 2000
    )
        throw new Error('重复数须为1..20，批次不超过2000次');
    if (
        !Number.isFinite(c.budget.seconds) ||
        c.budget.seconds <= 0 ||
        c.budget.seconds > 86400
    )
        throw new Error('时长上限必须大于零且不超过86400秒');
    c.budget = { seconds: c.budget.seconds };
    if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535)
        throw new Error('LAN端口无效');
    if (c.confirmReset !== true)
        throw new Error('请确认分配区域可用于独立工地布场');
    validateOrigin(c.origin ?? [128, -61, 128]);
    if (c.nearSpawn!=null && typeof c.nearSpawn!=='boolean') throw new Error('自动选址参数无效');
    if (c.reuseMatrixFrom != null && (typeof c.reuseMatrixFrom !== 'string' || !/^batch-[a-z0-9-]+$/.test(c.reuseMatrixFrom)))
        throw new Error('复用场地的原批次 ID 无效');
    const pricingMode = c.pricingMode ?? 'reported-cache';
    if (!['reported-cache', 'all-input-uncached'].includes(pricingMode)) throw new Error('定价口径无效');
    let price = null;
    if (c.price != null) {
        price = Object.fromEntries(['model', 'date', 'cachedInput', 'uncachedInput', 'output'].map((key) => [key, c.price[key]]));
        if (typeof price.model !== 'string' || !price.model || !/^\d{4}-\d{2}-\d{2}$/.test(price.date)
            || ![price.cachedInput,price.uncachedInput,price.output].every((value) => Number.isFinite(value) && value >= 0))
            throw new Error('模型参考价无效');
        Object.assign(price, { currency:'CNY', per:1000000, source:'用户固定参考价' });
    }
    // Persist only public parameters. Credentials never enter batch manifests.
    return {
        tasks: c.tasks,
        presets: c.presets,
        repeats: c.repeats,
        pricingMode,
        price,
        budget: c.budget,
        port: c.port,
        origin: c.origin ?? [128, -61, 128],
        nearSpawn: !c.reuseMatrixFrom && (c.nearSpawn ?? (c.origin==null)),
        ...(c.reuseMatrixFrom ? {reuseMatrixFrom:c.reuseMatrixFrom} : {}),
        profile: c.profile,
        judgeProfile: c.judgeProfile,
        confirmReset: true,
        deferJudge: c.deferJudge === true,
        allowGeneratedStructures: c.allowGeneratedStructures === true,
        decoratePark: c.decoratePark === true,
        layeredGround: true,
        layout: PARK_LAYOUT_VERSION,
    };
}
export function createBenchmarkRunner({
    directory,
    driver,
    now = Date.now,
    onChange = () => {},
    autoRecoverDelayMs = 30000,
}) {
    let batch = null,
        active = null,
        controller = null,
        reserving = false,
        cancelRequested = false;
    let releaseLock;
    const persist = async () => {
        await saveJson(join(directory, batch.id, 'batch.json'), batch);
        onChange(batch);
    };
    async function load(id) {
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('批次ID无效');
        return readJson(join(directory, id, 'batch.json'));
    }
    async function execute() {
        const signal = controller.signal;
        let fatal = false;
        try {
            const compact=isParkLayout(batch.config.layout);
            const venues=compact&&batch.config.decoratePark ? await readJson(join(directory,batch.id,'park.json')) : [];
            if (batch.config.decoratePark && !batch.parkReady && !compact) {
                try {
                    const parks=await readJson(join(directory,batch.id,'park.json'));
                    batch.parkStepTotal=parks.reduce((total,park)=>total+park.operations.length,0);
                    delete batch.error;
                    await persist();
                    await driver.buildPark(parks,batch.config,signal,{
                        step:batch.parkSteps ?? 0,
                        trialOrigin:batch.jobs[0].origin,
                        onProgress:async (step)=>{batch.parkSteps=step;await persist();},
                    });
                    batch.parkReady=true;
                    delete batch.error;
                    await persist();
                } catch (error) {
                    batch.error=error.message;
                    batch.status='paused';
                    return;
                }
            }
            const queue = batch.jobs.filter((job) => runnable.has(job.status));
            for (let index = 0; index < queue.length; index++) {
                if (signal.aborted) break;
                const job = queue[index];
                const path = join(directory, batch.id, job.id);
                await mkdir(path, { recursive: true });
                if(venues.length) {
                    const key=job.repeat+':'+job.preset;
                    batch.venues??={};
                    const venue=venues.find(v=>v.repeat===job.repeat&&v.preset===job.preset);
                    const state=batch.venues[key]??={completed:0,total:venue.operations.length};
                    if(!state.ready) {
                        try {
                            batch.parkNow=key;
                            delete batch.error;
                            await persist();
                            await driver.buildPark([venue],batch.config,signal,{
                                step:state.completed,trialOrigin:job.origin,
                                onProgress:async step=>{state.completed=step;await persist();}
                            });
                            state.ready=true;
                            delete batch.parkNow;
                            await persist();
                        } catch(error) {
                            batch.error=error.message;
                            batch.status='paused';
                            return;
                        }
                    }
                }
                try {
                    const result = job.status==='judging' ? null : await driver.run({
                        job,
                        config: batch.config,
                        path,
                        signal,
                        resume: job.status==='paused_trial',
                        phase: async (status) => {
                            job.status = status;
                            if (status === 'running') {
                                delete job.error;
                                if (job.constructionStatus === 'paused') delete job.constructionStatus;
                            }
                            await persist();
                        },
                        onProgress: async (progress) => {
                            job.progress = progress;
                            await persist();
                        },
                    });
                    if (result?.paused) {
                        job.status=result.requeue?'queued':'paused_trial';
                        job.constructionStatus='paused';
                        if (result.infrastructureError) {
                            job.error = result.infrastructureError;
                            if (result.retryableModelService && !job.autoRecoveredModelService && !signal.aborted) {
                                job.autoRecoveredModelService = true;
                                await persist();
                                await delay(autoRecoverDelayMs, undefined, {signal}).catch(error => {
                                    if (!signal.aborted) throw error;
                                });
                                index--;
                                continue;
                            }
                            fatal = true;
                        }
                        break;
                    }
                    if (result) {
                        await saveJson(join(path,'submission.json'),result);
                        Object.assign(job, result);
                    }
                    job.status = 'judging';
                    await persist();
                    if (signal.aborted) break;
                    if(job.plot?.staged&&batch.config.decoratePark)
                        await driver.publishExhibit(job,{path,config:batch.config,signal});
                    await evaluate(job, path, signal);
                    if (batch.config.decoratePark && !compact && !signal.aborted)
                        await driver.updateParkScoreWall(job,batch,signal).catch((error)=>{job.signWarning=error.message;});
                } catch (error) {
                    job.error = error.message;
                    if (job.status!=='judging') {
                        const checkpoint=await optionalJson(join(path,'checkpoint.json'));
                        job.status=checkpoint?'paused_trial':signal.aborted||error.retryableSetup?'queued':'infrastructure_error';
                    }
                    fatal = !signal.aborted;
                }
                await persist();
                // A setup/capture failure can leave world state uncertain.
                if (fatal) break;
            }
            batch.status =
                signal.aborted || fatal
                    ? 'paused'
                    : batch.jobs.some((job) => job.status === 'judge_pending')
                      ? 'awaiting_judge'
                      : completedStatus(batch.jobs);
        } finally {
            batch.updatedAt = new Date(now()).toISOString();
            try {
                await persist();
            } finally {
                try {
                    await releaseLock?.();
                } finally {
                    releaseLock = null;
                    active = null;
                    controller = null;
                }
            }
        }
    }
    async function evaluate(job, path, signal, config = batch.config) {
        const started = now();
        try {
            const result = await driver.judge({ job, config, path, signal });
            job.judgment = result.judgment;
            const calculation = scoreBreakdown(result.task ?? getTask(job.taskId,config.layout??null),job.judgment,job.metrics);
            const { completionScore, aestheticsScore, score, mvptp, complete, aestheticsApplicable, scoreRange, unresolvedChecks } = calculation;
            job.metrics = {...job.metrics,completionScore,aestheticsScore,score,mvptp,complete,aestheticsApplicable,scoreRange,unresolvedChecks};
            job.status = score != null ? 'completed' :
                !result.error && job.judgment.aesthetics ? 'graded_with_gaps' : 'judge_pending';
            job.calculation = calculation;
            job.error = result.error ?? (job.status==='graded_with_gaps'
                ? '证据不足，保留得分区间' : score==null ? '有未完成的验收项或评分项' : null);
        } catch (error) {
            job.status = 'judge_pending';
            job.error = error.message;
        }
        job.judgeSeconds = (job.judgeSeconds ?? 0) + (now() - started) / 1000;
        await saveJson(join(path, 'result.json'), job);
    }
    function launch() {
        controller = new AbortController();
        // Catch persistence failures as well as job errors without unhandled rejection.
        active = execute().catch((error) => {
            if (batch) {
                batch.status = 'paused';
                batch.error = error.message;
            }
            active = null;
            controller = null;
            onChange(batch);
        });
    }
    return {
        running: () => !!active || reserving,
        snapshot: () => (batch ? structuredClone(batch) : null),
        async list() {
            await mkdir(directory, { recursive: true });
            const entries = await readdir(directory);
            const values = await Promise.all(
                entries.map((id) => load(id).catch(() => null)),
            );
            return values.filter(Boolean).map((v) => ({
                id: v.id,
                status: v.status,
                createdAt: v.createdAt,
                jobs: v.jobs.length,
            }));
        },
        async get(id) {
            const manifest = batch?.id === id ? structuredClone(batch) : await load(id);
            await Promise.all(manifest.jobs.filter(job=>job.judgeCost?.missing && job.judgeCost.tokens==null).map(async job=>{
                const records = await readUsage(join(directory,id,job.id,'judge-usage.jsonl'));
                if (records.length) job.judgeCost = usageFromRecords(records,null);
            }));
            return manifest;
        },
        async start(options) {
            if (active || reserving) throw new Error('已有评测正在运行');
            const config = validateBatch(options);
            reserving = true;
            cancelRequested = false;
            try {
                releaseLock = await acquireBatchLock(directory);
                await driver.preflight(config);
                if (cancelRequested) throw new Error('预检已取消');
            } catch (error) {
                await releaseLock?.();
                releaseLock = null;
                reserving = false;
                throw error;
            }
            const id = 'batch-' + randomUUID();
            const jobs = [];
            // Rotate preset order between repeats to reduce time-of-day bias.
            for (const taskId of config.tasks)
                for (let repeat = 1; repeat <= config.repeats; repeat++)
                    for (let i = 0; i < config.presets.length; i++) {
                        const preset =
                            config.presets[
                                (i + repeat - 1) % config.presets.length
                            ];
                        jobs.push({
                            id: 'trial-' + randomUUID(),
                            taskId,
                            freedom: getTask(taskId).freedom,
                            preset,
                            repeat,
                            status: 'queued',
                        });
                    }
            batch = {
                id,
                version: 2,
                catalog: { tasks: TASKS.map(({id})=>id), presets: [...PRESETS] },
                createdAt: new Date(now()).toISOString(),
                status: 'running',
                config,
                jobs,
            };
            try {
                const source=config.reuseMatrixFrom ? await load(config.reuseMatrixFrom) : null;
                if (source) {
                    if (source.config.layout!==config.layout || source.config.repeats<config.repeats)
                        throw new Error('原场地的布局版本或轮数无法覆盖本次批次');
                    validateOrigin(source.matrixOrigin);
                    config.origin=toWorld([0,-1,0],source.matrixOrigin);
                    if (source.worldSpawn) batch.worldSpawn=source.worldSpawn;
                }
                const site=config.nearSpawn ? await driver.readWorldSite(config) : undefined;
                if (cancelRequested) throw new Error('选址已取消');
                if (site) {
                    config.origin[1]=site.groundY;
                    validateOrigin(config.origin);
                    batch.worldSpawn=site.spawn;
                }
                const spawn=site?.spawn;
                const surfaceOrigin=toWorld([0,1,0],config.origin);
                validateOrigin(surfaceOrigin);
                jobs.sort((a,b)=>a.repeat-b.repeat||
                    ((config.presets.indexOf(a.preset)-a.repeat+1+config.presets.length)%config.presets.length)-
                    ((config.presets.indexOf(b.preset)-b.repeat+1+config.presets.length)%config.presets.length));
                let allocation;
                if (source) {
                    const entries=(await readdir(directory,{withFileTypes:true}))
                        .filter(entry=>entry.isDirectory() && /^batch-[a-z0-9-]+$/.test(entry.name));
                    const existing=await Promise.all(entries.map(entry=>optionalJson(join(directory,entry.name,'batch.json'))));
                    const requested=new Set(jobs.map(job=>job.repeat+':'+job.preset));
                    const conflicts=existing.filter(other=>other?.matrixOrigin?.every((value,axis)=>value===surfaceOrigin[axis]))
                        .flatMap(other=>other.jobs.filter(job=>requested.has(job.repeat+':'+job.preset)));
                    if (conflicts.length) throw new Error('原场地的所选范式公园已有测试记录，不能覆盖');
                    allocation={base:surfaceOrigin,plots:jobs.map(job=>compactPlot(surfaceOrigin,job.taskId,job.preset,job.repeat,config.layout))};
                } else {
                    allocation=await reservePlots(directory,surfaceOrigin,jobs,config.repeats,{spawn,layout:config.layout});
                }
                batch.matrixOrigin = allocation.base;
                jobs.forEach((job, index) => {
                    job.plot = allocation.plots[index];
                    job.origin = job.plot.origin;
                });
                const parks=Array.from({length:config.repeats},(_,i)=>PRESETS
                    .map(preset=>compactParkLayout(allocation.base,i+1,preset,config.layout))).flat();
                if(config.decoratePark) for(const job of jobs) {
                    const park=parks.find(park=>park.repeat===job.repeat&&park.preset===job.preset);
                    job.plot.fixedBlocks=park.fixedBlocks.filter(({pos})=>contains(job.plot.bounds,pos));
                }
                await saveJson(join(directory,id,'park.json'),parks);
                await persist();
                launch();
                return structuredClone(batch);
            } catch (error) {
                await releaseLock?.();
                releaseLock = null;
                throw error;
            } finally {
                reserving = false;
            }
        },
        async stop() {
            cancelRequested = true;
            controller?.abort(new Error('用户停止评测'));
            if (active) await active;
            return batch;
        },
        async retryEmpty(id, jobId) {
            if (active || reserving) throw new Error('请等当前批次结束后再原址补跑');
            if (!/^trial-[a-z0-9-]+$/.test(jobId)) throw new Error('试验 ID 无效');
            reserving = true;
            cancelRequested = false;
            try {
                releaseLock = await acquireBatchLock(directory);
                batch = await load(id);
                if (!['completed','completed_with_gaps','awaiting_judge'].includes(batch.status) ||
                    batch.jobs.some(job => runnable.has(job.status) || pendingPhases.has(job.status)))
                    throw new Error('原批次还有待跑条目，请先继续原队列');
                const index = batch.jobs.findIndex(job => job.id === jobId);
                const job = batch.jobs[index];
                const venue = job && batch.venues?.[job.repeat+':'+job.preset];
                const recordedEmpty = job?.judgment?.noArtifact===true && job?.progress?.changedBlocks===0;
                if (!batch.config.decoratePark || !isParkLayout(batch.config.layout) || !venue?.ready ||
                    !job.plot || job.plot.staged || job.status !== 'completed' || (job.constructionStatus !== 'construction_failed' && !recordedEmpty))
                    throw new Error('原址补跑要求已布置公园内、已结算且施工失败的正式工位');
                const path = join(directory,id,jobId);
                const [baseline,checkpoint] = await Promise.all([
                    readJson(join(path,'baseline.json')), readJson(join(path,'checkpoint.json')),
                ]);
                if (checkpoint.id !== jobId || checkpoint.origin?.join(',') !== job.origin.join(',') ||
                    checkpoint.pids?.length !== 0 || job.progress?.changedBlocks > 0 ||
                    checkpoint.worldSignature !== worldSignature(baseline))
                    throw new Error('原试验仍有施工进程、已落块或现场与基线不同，无法按空工位补跑');
                await driver.preflight(batch.config);
                if (cancelRequested) throw new Error('原址补跑已取消');
                const { taskId, preset, repeat, freedom, plot, origin } = job;
                batch.jobs[index] = { id:'trial-'+randomUUID(), taskId, preset, repeat, freedom, plot, origin, status:'queued',
                    previousTrialIds:[...(job.previousTrialIds ?? []), job.id], retryWorldSignature:checkpoint.worldSignature };
                batch.status = 'running';
                delete batch.error;
                await persist();
                launch();
                return structuredClone(batch);
            } catch (error) {
                await releaseLock?.();
                releaseLock = null;
                throw error;
            } finally {
                reserving = false;
            }
        },
        async resume(id, {port}={}) {
            if (active || reserving) throw new Error('已有评测正在运行');
            reserving = true;
            cancelRequested = false;
            try {
                batch = await load(id);
                if (batch.version !== 2) throw new Error('该批次属于旧版评测');
                if (!batch.catalog) throw new Error('旧批次可查看和重评；请用当前目录创建新批次进行施工');
                if (port!=null) {
                    if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('LAN端口无效');
                    batch.config.port=port;
                }
                releaseLock = await acquireBatchLock(directory);
                for (const job of batch.jobs.filter(({status,error})=>pendingPhases.has(status)||status==='paused_trial'||
                    (status==='infrastructure_error' && /^\[Benchmark\] \S+: (?:启动API检测未通过|用户消息 不能为空或超出长度限制|工程目标 无效)/.test(error??'')))) {
                    const path=join(directory,batch.id,job.id);
                    const result=await optionalJson(join(path,'result.json'));
                    const submission=await optionalJson(join(path,'submission.json'));
                    const checkpoint=await optionalJson(join(path,'checkpoint.json'));
                    if (result?.status==='completed') Object.assign(job,result);
                    else if (submission) { Object.assign(job,submission); job.status='judging'; }
                    else if (checkpoint) job.status='paused_trial';
                    else if (job.status==='preparing' || job.status==='infrastructure_error') job.status='queued';
                    else { job.status='infrastructure_error'; job.error='施工没有可验证的 checkpoint，已保留原工地'; }
                }
                if (!batch.jobs.some((j) => runnable.has(j.status))) {
                    await persist();
                    throw new Error('没有待运行条目；评分可单独重试');
                }
                if (batch.jobs.some(job => ['queued','paused_trial'].includes(job.status) && job.plot?.staged))
                    throw new Error('此批次含尚未结束的园外工位。现场和检查点已保留，请用新版园区开始新批次。');
                await driver.preflight(batch.config);
                if (batch.jobs.some((job) => runnable.has(job.status) && !job.plot))
                    throw new Error('待运行条目缺少固定矩阵坐标');
                if (cancelRequested) throw new Error('预检已取消');
                batch.status = 'running';
                await persist();
                launch();
                return batch;
            } catch (error) {
                await releaseLock?.();
                releaseLock = null;
                throw error;
            } finally {
                reserving = false;
            }
        },
        async rejudge(id, jobId, judgeProfile, {onlyMissing=false}={}) {
            if (active || reserving)
                throw new Error('请等待施工批次结束再重评');
            reserving = true;
            try {
                batch = await load(id);
                const job = batch.jobs.find((j) => j.id === jobId);
                if (!job?.metrics) throw new Error('没有可用的冻结证据');
                const profile=judgeProfile??batch.config.judgeProfile;
                const config={...batch.config,deferJudge:false,judgeProfile:profile,
                    onlyMissing:onlyMissing&&profile===batch.config.judgeProfile};
                controller = new AbortController();
                active = (async () => {
                    try {
                        await evaluate(
                            job,
                            join(directory, id, jobId),
                            controller.signal, config,
                        );
                        if (
                            batch.jobs.every(
                                (value) => graded.has(value.status),
                            )
                        )
                            batch.status = completedStatus(batch.jobs);
                        else if (
                            !batch.jobs.some(
                                (value) => value.status === 'queued',
                            ) &&
                            batch.jobs.some(
                                (value) => value.status === 'judge_pending',
                            )
                        )
                            batch.status = 'awaiting_judge';
                        await persist();
                    } finally {
                        active = null;
                        controller = null;
                    }
                })();
                await active;
                return job;
            } finally {
                reserving = false;
            }
        },
    };
}
