import { appendFile, mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { createTeamSupervisor } from '../console/team-supervisor.js';
import { TEAM_PRESETS, validateTeamSpec } from '../src/building/team-state.js';
import { entryAgent } from '../src/building/team-runtime.js';
import { getTask, hasSharedSeparators, isCenteredPark, isCompactPark, isParkLayout, jobSites, PARK_LAYOUT_VERSION, sharedBlueprintOrigin, siteCenter, siteLayout, taskPrompt, toWorld, trialBounds } from './tasks.js';
import { AIR, assertParkSurface, connectObserver, inPlot, isSpectator, observerColumns, validateOrigin } from './world.js';
import { addWalking, evaluateWorld } from './rules.js';
import { renderEvidence } from './render.js';
import { renderMinecraftFrames } from './minecraft-views.js';
import { AESTHETICS_VERSION, completionMeasurements, judgeAesthetics, judgeCompletion, judgeCompletionItems, loadJudgeConfig } from './judge.js';
import { saveJson, readJson, readUsage } from './files.js';
import { DEFAULT_PRICE, usageFromRecords } from './scoring.js';
import { buildArchitectureMetrics } from './architecture-metrics.js';
import { terminalBlock, playerWarnings } from './monitor.js';
import { worldSignature } from './walking-evidence.js';
import { diagnoseTrial } from './diagnostics.js';
import { parkScoreWall } from './park.js';
import { exhibitPlan } from './exhibit.js';
const alive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid,0); return true; } catch (error) { return error.code!=='ESRCH'; }
};

function matchesCheckpoint(state, checkpoint) {
    if (state.dimension!==checkpoint.dimension) return false;
    if (worldSignature(state)===checkpoint.worldSignature) return true;
    if (!checkpoint.cells || !checkpoint.planned) return false;
    const previous=new Map(checkpoint.cells.map((cell)=>[cell.pos.join(','),cell]));
    const planned=new Map(checkpoint.planned.map((cell)=>[cell.pos.join(','),cell.block]));
    for (const cell of state.cells) {
        const id=cell.pos.join(',');
        const old=previous.get(id);
        previous.delete(id);
        if (old?.block===cell.block && JSON.stringify(old.properties)===JSON.stringify(cell.properties)) continue;
        if (cell.pos[1]<1 || planned.get(id)!==cell.block) return false;
    }
    return previous.size===0;
}
export function benchmarkSpec(preset, task, origin) {
    const spec = TEAM_PRESETS[preset === 'debating' ? 'peers' : preset]();
    // The selected construction model is the same for all agents.
    for (const node of Object.values(spec.agents)) delete node.profile;
    if (preset === 'debating' && task.id === 'T05') {
        spec.agents[entryAgent(spec)].instructions +=
            '\n协商方案要覆盖题卡三个子区。入口的 design_blueprint 发布的是覆盖全场的共享蓝图；如果入口要亲自建某个子区，先发布覆盖三区的共享蓝图，再按部件派工并认领自己负责的部件。' +
            '如果选择由成员各自设计局部蓝图，为每个子区登记带实际 scope.region 的工单；同一成员可以分段领取多个工单。两张局部工单的成果汇总只覆盖已派的区域。' +
            'finish 前核对 inspect_build.site.districts 中三个子区，不能以汇总蓝图零差异断言未施工的子区已完成。';
    }
    if (preset === 'pipeline') {
        spec.pipelineSingleAssembly = true;
        const builder = Object.keys(spec.agents).find(name => spec.agents[name].role === 'builder');
        spec.agents[entryAgent(spec)].instructions +=
            '\n蓝图发布后，只调用一次 delegate_task 将整份蓝图交给 ' + builder +
            '。仅填写 recipient、key、description 和 success，省略 partIds、scope 和 dependsOn。' +
            'Builder 在一张工单内处理构件之间的支撑依赖，完成后由验收员核查。';
    }
    if (preset === 'handoff' && origin) {
        const sites = jobSites(task, preset);
        spec.benchmarkSites = sites.map(site => ({
            region: { min: toWorld(site.min, origin), max: toWorld(site.max, origin) },
            origin: toWorld(siteCenter(site), origin)
        }));
        if (task.id === 'T05') {
            spec.handoffDistricts = siteLayout(task, preset).flatMap(({ districts }) => districts.map(district => ({
                min: toWorld(district.min, origin), max: toWorld(district.max, origin)
            })));
            spec.agents[entryAgent(spec)].instructions =
                '观察场地，用 update_plan 记录原始要求和整体验收标准。题卡自动确定工程范围和三棒施工。' +
                '用 delegate_task 登记第一棒，scope.region 使用一个题卡子区的完整 X/Z 边界。后续接手人和施工方案由接力成员决定。' +
                '三棒交付后由你检查整体并调用 finish。子区世界坐标：' + JSON.stringify(spec.handoffDistricts);
        } else {
            spec.agents[entryAgent(spec)].instructions += '\n题卡授权工位（世界坐标）：' + JSON.stringify(spec.benchmarkSites) +
                '。handoffPlan.projectRegion 必须在其中一处完整工位内；根据题意自行决定实际工序与施工范围。';
        }
    }
    if (spec.blueprintMode === 'independent' && origin) {
        const root = spec.agents[entryAgent(spec)];
        const sites = jobSites(task, preset).map((site) => ({
            region: { min: toWorld(site.min, origin), max: toWorld(site.max, origin) },
            origin: toWorld(isCenteredPark(task.layout)?siteCenter(site):site.min, origin),
        }));
        if (preset === 'router') {
            root.instructions += '\n可用园内工位：' + JSON.stringify(sites) +
                '。按建造依赖和专长依次安排施工段，每段的 scope.region 必须完全落在其中一个工位里。每次只发本段目标和验收标准，等它完成才派下一段。';
            spec.benchmarkSites = sites;
        } else if (preset === 'competitive' && task.layout===PARK_LAYOUT_VERSION) {
            spec.benchmarkSites = sites;
            root.instructions += '\n唯一共用工位（世界坐标）：' + JSON.stringify(sites[0]) +
                '。对两名候选人分别调用 delegate_site，两次都原样使用这个 region 和 origin。' +
                '两人独立提交覆盖整个工位的完整草案；选案后只在这一工位施工。';
        } else if (preset === 'swarm') {
            spec.benchmarkSites = sites.slice(0, 1);
            root.instructions += '\n题卡的共用工地（世界坐标）：' + JSON.stringify(spec.benchmarkSites[0]) +
                '。向每名施工成员原样发送同一组 region 和 origin。';
        } else {
            root.instructions += '\n可用施工工位及坐标基准：' + JSON.stringify(sites) + '。各工位由团队自行分配。';
            if (isCompactPark(task.layout)) {
                root.instructions += '派工时从清单选一处，原样使用其 region 和 origin。';
                spec.benchmarkSites=sites;
            }
        }
        if (preset === 'competitive')
            root.instructions += '\n择优后请明确报告胜出成员的机器人名。以单行“胜出者：机器人名”开头，作为正式作品认定依据。';
    }
    delete spec.blockLimit;
    if(task.blockLimit) spec.blockLimit=task.blockLimit;
    for (const node of Object.values(spec.agents))
        node.instructions = node.instructions?.replace(
            /本次竞争限制：[^\n]*/g,
            '本次体量按公开题卡决定。',
        );
    const check = validateTeamSpec(spec);
    if (!check.ok) throw new Error(check.errors.join('；'));
    return spec;
}
export function createMinecraftDriver({
    root,
    readSettings,
    busy = () => false,
    log = () => {},
}) {
    let settings;
    async function constructionProfile(path) {
        if (typeof path !== 'string') throw new Error('请选择施工Profile');
        const file = resolve(root, path),
            rel = relative(root, file);
        if (rel.startsWith('..') || isAbsolute(rel) || !file.endsWith('.json'))
            throw new Error('施工Profile必须位于项目内');
        const config = await readJson(file);
        if (
            !['course_responses', 'deepseek_responses'].includes(
                config.model?.api,
            )
        )
            throw new Error('施工模型配置无效');
        return {
            file,
            model: config.model.model,
            sampling: Object.fromEntries(
                Object.entries(config.model.params ?? {}).filter(([key]) =>
                    [
                        'temperature',
                        'top_p',
                        'reasoning',
                        'max_output_tokens',
                        'request_timeout_ms',
                    ].includes(key),
                ),
            ),
        };
    }
    return {
        async preflight(config) {
            if (busy()) throw new Error('普通团队或单Agent正在运行，请先停止');
            validateOrigin(config.origin);
            settings = await readSettings();
            await constructionProfile(config.profile);
            if (!config.deferJudge && config.judgeProfile) await loadJudgeConfig(root, config.judgeProfile);
        },
        async readWorldSite(config) {
            const observer=await connectObserver(settings,config.port);
            try {
                const spawn=await observer.worldSpawn();
                const groundY=await observer.sandGroundNear(spawn);
                return {spawn,groundY};
            }
            finally { observer.close(); }
        },
        async buildPark(parks,config,signal,{step=0,trialOrigin,onProgress=async()=>{}}={}) {
            const observer=await connectObserver(settings,config.port,signal);
            try {
                if (observer.bot.game.dimension!=='overworld') throw new Error('公园必须在主世界布置');
                const rawGround=config.layeredGround?toWorld([0,-1,0],trialOrigin):trialOrigin;
                await observer.moveObserver(rawGround);
                assertParkSurface(observer.capture(rawGround));
                const operations=parks.flatMap(({operations})=>operations);
                for (let i=step;i<operations.length;i++) {
                    const {anchor,commands,foundation}=operations[i];
                    signal.throwIfAborted();
                    await observer.moveObserver(anchor,foundation?undefined:{commands});
                    const columns=foundation?null:observerColumns(anchor,commands);
                    const requireVacant=()=>{
                        const occupant=observer.players().find(({name,gamemode,position:[x,y,z]})=>name!==observer.bot.username &&
                            !isSpectator({gamemode}) &&
                            y>=anchor[1]-3&&y<=anchor[1]+41&&(foundation?
                            x>=foundation.min[0]&&x<foundation.max[0]+1&&z>=foundation.min[2]&&z<foundation.max[2]+1:
                            columns.some(([cx,cz])=>cx===Math.floor(x/16)&&cz===Math.floor(z/16))));
                        if (occupant) throw new Error('公园布置暂停：'+occupant.name+' 请离开园景施工点 '+anchor.join(','));
                    };
                    requireVacant();
                    if (foundation) await observer.prepareFoundation(foundation,requireVacant);
                    else for (const command of commands) {
                        requireVacant();
                        await observer.command('/'+command);
                    }
                    await onProgress(i+1);
                }
            } finally { observer.close(); }
        },
        async updateParkScoreWall(job,batch,signal) {
            const config=batch.config;
            const observer=await connectObserver(settings,config.port,signal);
            try {
                const wall=parkScoreWall(batch.matrixOrigin,job.repeat,batch.jobs);
                await observer.moveObserver(wall.anchor,{commands:wall.commands});
                for (const command of wall.commands) await observer.command('/'+command);
            } finally { observer.close(); }
        },
        async publishExhibit(job,{path,config,signal}) {
            const evidence=await readJson(join(path,'evidence.json'));
            if(!evidence.rules.artifact||evidence.rules.submissionMissing) return;
            const task=await readJson(join(path,'task.json'));
            const baseline=await readJson(join(path,'baseline.json'));
            const plan=exhibitPlan(task,job,evidence,baseline);
            if(!plan.commands.length) return;
            const observer=await connectObserver(settings,config.port,signal);
            try {
                if(observer.bot.game.dimension!==evidence.world.dimension) throw new Error('展示园和正式作品不在相同世界维度');
                await observer.moveObserver(job.plot.exhibit,{area:plan.area});
                const empty=()=>{
                    if(observer.players().some(p=>p.name!==observer.bot.username&&!isSpectator(p)&&inPlot(p.position,job.plot.exhibit,plan.area.max[1],plan.area)))
                        throw new Error('展示暂停：请先离开展区 '+job.plot.exhibit.join(','));
                };
                const check=(complete)=>{
                    const cells=observer.capture(job.plot.exhibit,plan.area).cells.filter(c=>c.pos[1]>0&&!AIR.has(c.block));
                    const found=new Map(cells.map(c=>[c.pos.join(','),c]));
                    const conflict=cells.find(c=>!plan.matches(c,plan.expected.get(c.pos.join(','))));
                    const missing=complete&&[...plan.expected].find(([key,c])=>!plan.matches(found.get(key),c));
                    if(conflict||missing) throw new Error('展示区与正式作品不一致：'+(conflict?.pos.join(',')??missing[0]));
                };
                empty();
                check(false);
                for(const command of plan.commands) {
                    signal.throwIfAborted();
                    empty();
                    await observer.command('/'+command);
                }
                check(true);
            } finally {observer.close();}
        },
        async run({
            job,
            config,
            path,
            signal,
            phase,
            resume = false,
            onProgress = async () => {},
        }) {
            const origin = job.origin ?? config.origin;
            const task = resume ? await readJson(join(path,'task.json')) : getTask(job.taskId,config.layout??null);
            if(isParkLayout(config.layout)&&!resume) task.layout=config.layout;
            const area=isParkLayout(task.layout)?trialBounds(task,job.preset):undefined;
            const exhibitSite=hasSharedSeparators(task.layout)&&!job.plot?.staged ? {
                min:area.min.map(n=>n+1),max:area.max.map((n,i)=>i===1?n:n-1),
            } : undefined;
            const spec = resume ? await readJson(join(path,'spec.json')) : benchmarkSpec(job.preset, task, origin);
            const profile = await constructionProfile(config.profile);
            const checkpointFile=join(path,'checkpoint.json');
            const checkpoint=resume ? await readJson(checkpointFile) : null;
            if (checkpoint && (checkpoint.id!==job.id || checkpoint.origin.join(',')!==origin.join(',') || checkpoint.model!==profile.model))
                throw new Error('Checkpoint 与当前试验、坐标或模型不一致');
            if (checkpoint?.pids.some(alive)) throw new Error('旧施工进程尚未退出，暂不能恢复写入');
            const workdir = join(path, 'workspace');
            await mkdir(workdir, { recursive: true });
            // Pass secrets through the child environment, never copy keys.json.
            const keyFile = await readJson(join(root, 'keys.json')).catch(
                (error) => {
                    if (error.code === 'ENOENT') return {};
                    throw error;
                },
            );
            const environment = Object.fromEntries(
                Object.entries(keyFile).filter(
                    ([key, val]) =>
                        /^[A-Z][A-Z0-9_]*_KEY$/.test(key) &&
                        typeof val === 'string',
                ),
            );
            environment.MINDCRAFT_BENCHMARK_SITE = JSON.stringify({ origin, taskId: task.id, preset: job.preset, task });
            environment.MINDCRAFT_BENCHMARK_SECONDS = String(config.budget.seconds);
            const price = config.price ?? (profile.model === DEFAULT_PRICE.model ? DEFAULT_PRICE : null);
            if (price && price.model !== profile.model) throw new Error('参考价模型与施工模型不一致');
            let selectedActor = checkpoint?.selectedActor ?? null;
            let serviceError;
            let requested = checkpoint?.requested ?? 0;
            const supervisor = createTeamSupervisor({
                root,
                log: (line) => {
                    if (/ API\] requesting /.test(line)) requested++;
                    if (job.preset === 'competitive' && line.includes('胜出者：') && line.includes(entryAgent(spec)))
                        selectedActor = line.match(/胜出者：\s*([a-zA-Z0-9_]{1,16})/)?.[1] ?? selectedActor;
                    log(line);
                },
                workdir,
                environment,
                benchmark: true,
                onBenchmarkError: issue => { serviceError ??= issue; },
            });
            let observer,
                baseline,
                evidence,
                started,
                ended,
                constructionStatus = 'failed';
            const elapsed=()=>(checkpoint?.elapsedSeconds ?? 0)+(started==null?0:((ended ?? Date.now())-started)/1000);
            const saveCheckpoint=async (pids)=>{
                const state=observer.capture(origin,area);
                const run=supervisor.snapshot().runs.at(-1);
                const blueprint=run ? supervisor.benchmarkBlueprints(run.id) : null;
                const planned=blueprint?.shared?.blueprint?.blocks ??
                    [...(blueprint?.sites ?? []),...(blueprint?.locals ?? [])]
                        .flatMap(({assignment})=>assignment?.blueprint?.blocks ?? []);
                await saveJson(checkpointFile,{id:job.id,origin,model:profile.model,dimension:state.dimension,
                    worldSignature:worldSignature(state),elapsedSeconds:elapsed(),pids,selectedActor,requested,
                    cells:state.cells,planned:planned.map(({pos,block})=>({pos:pos.map((value,i)=>value-origin[i]),block}))});
            };
            try {
                signal.throwIfAborted();
                await phase('preparing');
                observer = await connectObserver(settings, config.port, signal);
                signal.throwIfAborted();
                if (resume) {
                    baseline=await readJson(join(path,'baseline.json'));
                    const manifest=await readJson(join(path,'config.json'));
                    if (manifest.dimension!==checkpoint.dimension) throw new Error('Checkpoint 维度与基线不一致');
                    await observer.moveObserver(origin,{area});
                    const state=observer.capture(origin,area);
                    if (!matchesCheckpoint(state,checkpoint))
                        throw new Error('原工地与最近的 checkpoint 不一致，保留当前现场，待人工核对后补跑');
                    await access(join(workdir,'bots','team-runtime.sqlite'));
                } else {
                    if (job.retryWorldSignature) {
                        await observer.moveObserver(origin,{area});
                        if (worldSignature(observer.capture(origin,area)) !== job.retryWorldSignature)
                            throw Object.assign(new Error('原工位与空场检查点不一致，已暂停原址补跑'),{retryableSetup:true});
                    }
                    const prepared = await observer.prepare(origin,config,area,job.plot?.fixedBlocks);
                    baseline = prepared.baseline;
                    if (job.retryWorldSignature && worldSignature(baseline) !== job.retryWorldSignature)
                        throw Object.assign(new Error('原工位与空场检查点不一致，已暂停原址补跑'),{retryableSetup:true});
                    await saveJson(join(path, 'clearance.json'), prepared.clearance);
                    signal.throwIfAborted();
                    await saveJson(join(path, 'baseline.json'), baseline);
                    await saveJson(join(path, 'task.json'), task);
                    await saveJson(join(path, 'spec.json'), spec);
                    const code = {};
                    for (const name of [
                        'benchmark/tasks.js',
                        'benchmark/driver.js',
                        'benchmark/design-validation.js',
                        'benchmark/scoring.js',
                        'benchmark/rules.js',
                        'benchmark/world.js',
                        'benchmark/render.js',
                        'benchmark/minecraft-views.js',
                        'benchmark/judge.js',
                        'benchmark/architecture-metrics.js',
                        'benchmark/architecture-rubric.js',
                        'src/building/loop-agent.js',
                        'src/building/start.js',
                        'src/building/tools.js',
                        'src/building/decision-context.js',
                        'src/building/planner.js',
                        'src/building/blueprint.js',
                        'src/models/course_responses.js',
                        'src/building/team-state.js',
                        'src/building/team-client.js',
                        'src/building/team-runtime.js',
                    ]) {
                        code[name] = createHash('sha256')
                            .update(await readFile(join(root, name)))
                            .digest('hex');
                    }
                    await saveJson(join(path, 'config.json'), {
                        schemaVersion: 'desert-benchmark-v2',
                        code,
                        model: profile.model,
                        sampling: profile.sampling,
                        origin,
                        dimension: baseline.dimension,
                        budget: config.budget,
                        price,
                        pricingMode: config.pricingMode,
                        matrix: job.plot,
                    });
                }
                await supervisor.start({
                    spec,
                    settings,
                    port: config.port,
                    profile: profile.file,
                    fresh: !resume,
                });
                const readyDeadline = Date.now() + 150000;
                while (!supervisor.ready()) {
                    signal.throwIfAborted();
                    if (serviceError?.kind === 'startup') return {paused:true,requeue:!checkpoint,
                        infrastructureError:serviceError.error,retryableModelService:serviceError.retryable};
                    if (serviceError) throw new Error(serviceError.error);
                    if (
                        supervisor.snapshot().processes.length !==
                        Object.keys(spec.agents).length
                    )
                        throw new Error('成员启动失败');
                    if (Date.now() > readyDeadline)
                        throw new Error('等待全体成员就绪超时');
                    await delay(300);
                }
                await observer.positionMembers(
                    Object.keys(spec.agents),
                    origin,area,exhibitSite,
                );
                signal.throwIfAborted();
                await phase('running');
                started = Date.now();
                const request = taskPrompt(task, origin, job.preset);
                if (resume) {
                    const previous=supervisor.snapshot().runs.at(-1);
                    if (!previous) throw new Error('缺少此前的团队运行记录');
                    if (previous.status==='active') {
                        await access(join(workdir,'bots',previous.root,'builds',previous.id+'.state.json'));
                        supervisor.resumeBenchmark();
                    }
                } else {
                    await writeFile(join(path, 'task-prompt.txt'), request, 'utf8');
                    supervisor.submitBenchmark({
                    request,
                    origin: sharedBlueprintOrigin(task,origin),
                    owner: 'BenchObserver',
                    });
                }
                let blockedSince = null,
                    lastProgress = 0;
                const warned = new Map();
                const warnings = [];
                await observer.announce(job, origin,area);
                while (true) {
                    const snapshot = supervisor.snapshot();
                    const runs = snapshot.runs;
                    if (signal.aborted) { constructionStatus='paused'; break; }
                    if (serviceError) {
                        if (serviceError.kind !== 'model_service') throw new Error(serviceError.error);
                        constructionStatus = 'paused';
                        break;
                    }
                    if (Date.now() - lastProgress >= 10000) {
                        const humans = observer.players();
                        for (const warning of playerWarnings(
                            humans,
                            Object.keys(spec.agents),
                            origin,
                            Date.now(),
                            warned,area,
                        )) {
                            warnings.push(warning);
                            await observer.notice(warning.text);
                        }
                        await onProgress({
                            elapsedSeconds: elapsed(),
                            changedBlocks: observer.changedBlocks(
                                origin,area,exhibitSite,
                            ),
                            agents: snapshot.agents.map((a) => ({
                                name: a.name,
                                status: a.status,
                            })),
                            warnings: warnings.slice(-10),
                        });
                        if (runs.length) await saveCheckpoint(snapshot.processes.map(({pid})=>pid));
                        lastProgress = Date.now();
                    }
                    if (terminalBlock(snapshot)) blockedSince ??= Date.now();
                    else blockedSince = null;
                    if (blockedSince && Date.now() - blockedSince >= 60000) {
                        constructionStatus = 'blocked';
                        job.constructionReason =
                            '全队无运行任务且存在blocked任务持续60秒：' +
                            snapshot.tasks
                                .filter((t) => t.status === 'blocked')
                                .map((t) => t.summary ?? t.id)
                                .join('；');
                        break;
                    }
                    if (
                        elapsed() >=
                        config.budget.seconds
                    ) {
                        constructionStatus = 'budget_exhausted';
                        break;
                    }
                    if (
                        runs.length &&
                        runs.every((r) => r.status !== 'active')
                    ) {
                        constructionStatus = runs.some(
                            (r) => r.status === 'completed',
                        )
                            ? 'completed'
                            : 'construction_failed';
                        break;
                    }
                    if (
                        snapshot.processes.length !==
                        Object.keys(spec.agents).length
                    ) {
                        throw new Error('施工团队连接中断，等待从 checkpoint 恢复');
                    }
                    await delay(500);
                }
                ended = Date.now();
                // Capture the final published agent-generated blueprint before stopping the children.
                const runtime = supervisor.snapshot();
                const run = runtime.runs.at(-1);
                const published = run ? supervisor.benchmarkBlueprints(run.id) : null;
                await supervisor.stop();
                if (!run && signal.aborted) return {paused:true,requeue:true};
                await saveCheckpoint([]);
                if (constructionStatus==='paused' || signal.aborted) {
                    return {paused:true,constructionStatus:'paused',
                        ...(serviceError?.kind === 'model_service'
                            ? {infrastructureError:serviceError.error, retryableModelService:serviceError.retryable} : {})};
                }
                await phase('capturing');
                const world = observer.capture(origin,area);
                const selected=published?.selection?.author??
                    observer.submissions.filter(entry=>entry.actor===entryAgent(spec)).at(-1)?.selected??selectedActor;
                const choice=published?.sites?.find(site=>site.to===selected&&site.assignment);
                const official = job.preset === 'competitive'
                    ? (choice?siteLayout(task,job.preset).findIndex(group=>
                        choice.site.region.min.every((n,i)=>n===group.bounds.min[i]+origin[i]))
                        : area?-1:Object.keys(spec.agents).slice(1).indexOf(selected))
                    : 0;
                const declared = published?.shared?.blueprint?.blocks ??
                    [...(published?.sites ?? []),...(published?.locals ?? [])]
                        .flatMap(({ assignment }) => assignment?.blueprint?.blocks ?? []);
                const frozen = new Map(world.cells.map((cell) => [cell.pos.join(','), cell]));
                if (['blocked','construction_failed'].includes(constructionStatus) && declared.length && declared.every(({pos,block})=>
                    frozen.get(pos.map((n,i)=>n-origin[i]).join(','))?.block===block))
                    constructionStatus='acceptance_blocked';
                const ruleResult = evaluateWorld(task, job.preset, baseline, world, official);
                if (constructionStatus==='completed' && (!ruleResult.artifact || ruleResult.submissionMissing))
                    constructionStatus='construction_failed';
                // 蓝图保真度不再计分：局部蓝图允许相互覆盖，成品以现场为准。机器规则分只作参考。
                const walking = await observer.walkRoutes(ruleResult.routes, origin).catch((error) =>
                    ({ checks: {}, details: [], error: error.message }));
                addWalking(ruleResult, walking);
                const evidence = { world, rules: ruleResult, officialGroup: official, submittedBy: selected,
                    ...(published?.selection ? { designSelection:published.selection } : {}),
                    submission: ruleResult.group, imageKind: 'minecraft-textured-render', images: [] };
                evidence.architecture = buildArchitectureMetrics(world, { baseline, submission: ruleResult.group });
                let images;
                try {
                    images = await renderMinecraftFrames(world, task, job.preset, official);
                } catch (error) {
                    evidence.imageKind = 'frozen-voxel-preview';
                    evidence.imageError = error.message;
                    images = renderEvidence(world, task, job.preset, official);
                }
                for (const image of images) await writeFile(join(path, image.id + '.png'), image.data);
                evidence.images = images.map(({ id }) => id);
                await saveJson(join(path, 'architecture.json'), evidence.architecture);
                await saveJson(join(path, 'evidence.json'), evidence);
                await saveJson(join(path, 'runtime.json'), runtime);
                await saveJson(join(path, 'agent-blueprints.json'), published);
                await saveJson(join(path, 'walking.json'), { ...walking, worldSignature: ruleResult.worldSignature });
                const diagnostics = await diagnoseTrial(path);
                await saveJson(join(path, 'diagnostics.json'), diagnostics);
                const records = await readUsage(join(workdir, 'logs', 'api-usage.jsonl'));
                while (records.length < requested) records.push({ interrupted: true });
                const metrics = usageFromRecords(records, price, config.pricingMode);
                return {
                    constructionStatus, origin, warnings, diagnostics,
                    architectureVersion: evidence.architecture.version,
                    model: profile.model, members: Object.keys(spec.agents).length,
                    metrics: { ...metrics, seconds: elapsed() },
                };
            } finally {
                // Failure to stop prevents capture/reset and pauses the queue.
                try {
                    await supervisor.stop();
                } finally {
                    supervisor.close();
                    observer?.close();
                }
            }
        },
        async judge({ job, config, path, signal }) {
            const evidence = await readJson(join(path, 'evidence.json'));
            const task = await readJson(join(path, 'task.json'));
            const supplemental = await readJson(join(path, 'walking.json')).catch((error) => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (supplemental?.worldSignature === evidence.rules.worldSignature) addWalking(evidence.rules, supplemental);
            // 裁判 agent 判分是唯一计分来源；机器规则分保留在 referenceChecks 中仅作参考。
            const judgment = {
                noArtifact: !evidence.rules.artifact || Boolean(evidence.rules.submissionMissing),
                referenceChecks: { ...evidence.rules.checks },
                checks: {},
            };
            if (judgment.noArtifact) {
                return { task, judgment, error: evidence.rules.submissionMissing ? '缺少负责人选定的正式作品' : undefined };
            }
            if (!evidence.images?.length) return {task,judgment,error:evidence.imageError??'没有冻结视角可供评审'};
            if (config.deferJudge || !config.judgeProfile)
                return { task, judgment, error: '等待配置多模态 Judge Profile' };

            let assignment;
            const optional=async name=>readJson(join(path,name)).catch(error=>{
                if(error.code==='ENOENT') return null;
                throw error;
            });
            if(task.id==='T04') {
                const published=await optional('agent-blueprints.json');
                assignment=evidence.submittedBy
                    ?published?.sites?.find(site=>site.to===evidence.submittedBy)?.assignment??published?.shared
                    :published?.shared;
            }
            const replaySite=!evidence.rules.siteIntegrity && task.criteria.some(item=>['E1','P4'].includes(item.id));
            const replayPlatform=task.id==='T06' && !evidence.rules.platformGeometry;
            const replayRoute=task.id==='T02' && !evidence.rules.beastRouteGeometry;
            const replayLight=task.id==='T03' && !evidence.rules.lightGeometry;
            if (replaySite || replayPlatform || replayRoute || replayLight) {
                const baseline=await optional('baseline.json');
                if (baseline) {
                    const replay=evaluateWorld(task,job.preset,baseline,evidence.world,evidence.officialGroup);
                    if (replaySite) evidence.rules.siteIntegrity=replay.siteIntegrity;
                    if (replayPlatform) {
                        evidence.rules.platformGeometry=replay.platformGeometry;
                        judgment.referenceChecks.S4=replay.checks.S4;
                    }
                    if (replayRoute) evidence.rules.beastRouteGeometry=replay.beastRouteGeometry;
                    if (replayLight) evidence.rules.lightGeometry=replay.lightGeometry;
                }
            }
            const measured=completionMeasurements(evidence,supplemental,assignment);
            let judge, error;
            const attempts = [];
            const runJudge = async (kind, execute) => {
                const started = Date.now();
                try {
                    const result = await execute();
                    if (result.attempts) attempts.push(...result.attempts.map(attempt=>({kind,...attempt})));
                    else attempts.push({kind,seconds:(Date.now()-started)/1000,...result});
                    if (result.error) error = result.error;
                    return result.value;
                } catch (failure) {
                    attempts.push({ kind, seconds: (Date.now() - started) / 1000, error: failure.message,
                        raw: failure.raw ?? null, usage: failure.judgeUsage ?? null,
                        ...(failure.transportFailures?{transportFailures:failure.transportFailures}:{}) });
                    error = failure.message;
                    return null;
                }
            };
            try {
                judge = await loadJudgeConfig(root, config.judgeProfile);
                const photos = await Promise.all(evidence.images.map(async (id) => ({
                    id, data: await readFile(join(path, id + '.png')),
                })));
                const keyFile = await readJson(join(root, 'keys.json')).catch((failure) => {
                    if (failure.code === 'ENOENT') return {};
                    throw failure;
                });
                const options = { signal, key: process.env[judge.keyName] ?? keyFile[judge.keyName], measured };
                job.judgeModel = judge.model;
                if(config.onlyMissing) {
                    for(const [id,value] of Object.entries(job.judgment?.completion??{})) {
                        if(judgment.checks[id]==null&&value.rating!=null) {
                            (judgment.completion??={})[id]=value;
                            judgment.checks[id]=value.rating;
                        }
                    }
                    if(job.judgment?.aesthetics?.status==='ok') {
                        judgment.aesthetics=job.judgment.aesthetics;
                        judgment.promptVersion=job.judgment.promptVersion;
                    }
                }
                const items = judgeCompletionItems(task,judgment.checks,judgment.referenceChecks,measured);
                if (items.length) {
                    const completion=await runJudge('completion',()=>judgeCompletion(judge,task,items,photos,options));
                    if(completion) {
                        judgment.completion={...judgment.completion,...completion};
                        for(const [id,value] of Object.entries(completion)) judgment.checks[id]=value.rating;
                    }
                }
                if (!judgment.aesthetics&&!attempts.some((attempt)=>/Judge HTTP |鉴权/.test(attempt.error??'')))
                    judgment.aesthetics = await runJudge('aesthetics', () => judgeAesthetics(judge, task, photos, options));
                judgment.promptVersion ??= AESTHETICS_VERSION;
            } catch (failure) {
                error = failure.message;
            }
            await saveJson(join(path,'judge.json'),{model:judge?.model,error,attempts,judgment,measured});
            for (const { raw, value, ...attempt } of attempts) {
                await appendFile(join(path, 'judge-usage.jsonl'), JSON.stringify({ model: judge.model, ...attempt }) + '\n');
            }
            job.judgeCost = usageFromRecords(await readUsage(join(path, 'judge-usage.jsonl')), null);
            return { task, judgment, error };
        },
    };
}
