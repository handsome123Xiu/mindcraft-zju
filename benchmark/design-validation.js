import { centerTolerance, getTask, hasSharedSeparators, isCenteredPark, isParkLayout, pyramidSize, siteCenter, siteLayout, toWorld, trialBounds } from './tasks.js';
import { checkStrictPyramid, contains } from './rules.js';

const OFFSETS = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];
const empty = new Set(['air', 'cave_air', 'void_air', 'water', 'lava']);
const relative = (pos, origin) => pos.map((v,i)=>v-origin[i]);
const plus = (pos, offset) => pos.map((v,i)=>v+offset[i]);

export function benchmarkWriteGuard(site) {
    if(!isParkLayout(site.task?.layout)) return;
    const districts=siteLayout(site.task,site.preset).flatMap(group=>group.districts);
    return (pos,assignedRegion)=>{
        if((assignedRegion&&!contains(assignedRegion,pos))||!districts.some(d=>contains(d,relative(pos,site.origin))))
            throw new Error('施工坐标超出授权地块或侵入园区铺装：'+pos.join(','));
    };
}

function intersectRegion(region, limit) {
    if (!limit) return region;
    const min = region.min.map((n, axis) => Math.max(n, limit.min[axis]));
    const max = region.max.map((n, axis) => Math.min(n, limit.max[axis]));
    return min.every((n, axis) => n <= max[axis]) ? { min, max } : null;
}

export function benchmarkDesignFrame(site, blueprintOrigin, assignedRegion) {
    const { origin, taskId, preset } = site;
    const task=site.task??getTask(taskId);
    const sites = siteLayout(task, preset);
    const localRegions = sites.flatMap(({districts}) => districts.flatMap(district => {
        const region = intersectRegion({ min: toWorld(district.min, origin), max: toWorld(district.max, origin) }, assignedRegion);
        if (!region) return [];
        const center = toWorld(siteCenter(district), origin).map((n, axis) => Math.min(region.max[axis], Math.max(region.min[axis], n)));
        return [{ ...region, center }];
    }))
        .map(({min,max,center})=>({
            min:relative(min,blueprintOrigin), max:relative(max,blueprintOrigin), center:relative(center,blueprintOrigin)
        }));
    return {
        taskId,
        origin: blueprintOrigin,
        plotCenter: origin,
        localRegions,
        ...(isCenteredPark(task.layout)?{centerTolerance:centerTolerance(task)}:{}),
        ...(task.minimumFootprint?{minimumFootprint:task.minimumFootprint}:{}),
        ...(task.blockLimit?{blockLimit:task.blockLimit}:{}),
        note: 'localRegions 已经是 shapes 坐标，center 是作品工位中心。不要再次平移。y=0 为首层。',
    };
}

function validateCenters(blueprint,task,origin,blueprintOrigin,districts) {
    // T01's existing geometry check already distinguishes its centered tiers and south-facing steps.
    if(!isCenteredPark(task.layout)||task.id==='T01') return;
    const tolerance=centerTolerance(task);
    const local=blueprint.blocks.map(({pos})=>relative(pos,origin));
    const issues=[];
    for(const district of districts) {
        const cells=local.filter(pos=>contains(district,pos));
        if(!cells.length) continue;
        const foundation=cells.filter(pos=>pos[1]===1);
        const center=relative(toWorld(siteCenter(district),origin),blueprintOrigin);
        if(!foundation.length) {
            issues.push({center,problem:'首层没有接地基座'});
            continue;
        }
        const baseCenter=[0,2].map(axis=>{
            const range=foundation.map(pos=>pos[axis]+origin[axis]-blueprintOrigin[axis]);
            return (Math.min(...range)+Math.max(...range))/2;
        });
        const offset=[baseCenter[0]-center[0],baseCenter[1]-center[2]];
        if(offset.some(n=>Math.abs(n)>tolerance)) issues.push({center,baseCenter,offset});
    }
    if(issues.length) throw Object.assign(new Error('基座未对准工位中心，请修正首层和相连构件。'),{
        code:'BENCHMARK_OFF_CENTER',field:'shapes',expected:{issues,tolerance,
            repair:'center 是目标 shapes 坐标，offset 按 X/Z 给出基座相对目标的偏移。修订基座及其相连构件，保留原题的通道、朝向和净空，复核授权边界。'}
    });
}

const boundaryNames = [['west','east'], ['below','above'], ['north','south']];

function boundaryDirections(pos, regions) {
    let nearest, distance = Infinity;
    for (const {min,max} of regions) {
        const delta = pos.map((n,axis) => n - Math.min(max[axis],Math.max(min[axis],n)));
        const steps = delta.reduce((total,n) => total + Math.abs(n),0);
        if (steps < distance) { nearest = delta; distance = steps; }
    }
    return (nearest ?? []).flatMap((n,axis) => n === 0 ? [] : [boundaryNames[axis][Number(n > 0)]]);
}

function validateBounds(blueprint, site, blueprintOrigin, regions, clearanceRegions, assignedRegion) {
    const partAt = new Map();
    const issues = new Map();
    const outside = (pos, allowed) => !allowed.some(region => contains(region,pos));
    const solids = blueprint.blocks.filter(({pos}) => outside(pos,regions));
    const clearances = (blueprint.clearance ?? []).filter(pos => outside(pos,clearanceRegions));
    const outsideCount = solids.length + clearances.length;
    if (!outsideCount) return;

    for (const part of blueprint.parts ?? []) {
        for (const pos of part.positions) partAt.set(pos.join(','),part);
    }
    function add(pos, kind, allowed, part) {
        const key = part ?? kind;
        const local = relative(pos,blueprintOrigin);
        if (!issues.has(key)) issues.set(key,{kind,...(part ? {part:part.title,partId:part.id} : {}),
            count:0,min:[...local],max:[...local],directions:{}});
        const issue = issues.get(key);
        issue.count++;
        for (const direction of boundaryDirections(pos,allowed))
            issue.directions[direction] = (issue.directions[direction] ?? 0) + 1;
        for (const [axis,n] of local.entries()) {
            issue.min[axis] = Math.min(issue.min[axis],n);
            issue.max[axis] = Math.max(issue.max[axis],n);
        }
    }
    for (const {pos} of solids) add(pos,'block',regions,partAt.get(pos.join(',')));
    for (const pos of clearances) add(pos,'clearance',clearanceRegions);
    const first = solids[0]?.pos ?? clearances[0];
    const summary = [...issues.values()].map(({part,kind,count}) => (part ?? (kind === 'clearance' ? '预留空气' : '未分部件方块')) + ' ' + count + ' 格');
    throw Object.assign(new Error('评测蓝图越界 '+outsideCount+' 格：'+summary.slice(0,8).join('、')+
        (summary.length > 8 ? '等 '+summary.length+' 项' : '')+'。请按每项的 shapes 坐标与方向一次返修。'),{
        code:'BENCHMARK_SITE_BOUNDS',field:'shapes',
        expected:{outsideCount,solidCount:solids.length,clearanceCount:clearances.length,
            position:relative(first,blueprintOrigin),part:partAt.get(first.join(','))?.title,issues:[...issues.values()],
            repair:'issues 的 min/max 是越界格的外接范围，directions 是按最近授权区边界统计的各方向格数。检查所有部件及预留空气，只编辑受影响的 shapes。工位界外的步行起点仅供验收，保持原地面与净空。',
            ...benchmarkDesignFrame(site,blueprintOrigin,assignedRegion)}
    });
}

// This benchmark-only publication check reports invalid geometry; it never designs or places blocks.
export function validateBenchmarkBlueprint(blueprint, world, site, blueprintOrigin = site.origin, assignedRegion, {partial=false} = {}) {
    const { origin, taskId, preset } = site;
    const task=site.task ?? getTask(taskId);
    if(task.blockLimit && blueprint.blocks.length>task.blockLimit) {
        const parts=(blueprint.parts??[]).map(({title,positions})=>({title,blocks:positions.length}))
            .sort((a,b)=>b.blocks-a.blocks).slice(0,5);
        throw Object.assign(new Error('蓝图包含 '+blueprint.blocks.length+' 个最终实体方块，超过 '+task.blockLimit+' 个的上限。'),{
            code:'BENCHMARK_BLOCK_LIMIT',field:'shapes',expected:{blockLimit:task.blockLimit,
                blocks:blueprint.blocks.length,overBy:blueprint.blocks.length-task.blockLimit,largestParts:parts,
                repair:'优先减少最大部件的实心填充和重复装饰，保留规定的底座、结构、通路和净空。'}
        });
    }
    const groups=siteLayout(task,preset);
    const area=trialBounds(task,preset);
    const authorized = groups.flatMap((group) => group.districts);
    const asWorld = ({min,max}) => ({min:toWorld(min,origin),max:toWorld(max,origin)});
    const regions = authorized.map(asWorld).map(region => intersectRegion(region, assignedRegion)).filter(Boolean);
    const clearanceRegions = assignedRegion || hasSharedSeparators(task.layout) ? regions :
        [asWorld({...area,min:[area.min[0],1,area.min[2]]})];
    validateBounds(blueprint, site, blueprintOrigin, regions, clearanceRegions, assignedRegion);
    if (!partial) validateCenters(blueprint,task,origin,blueprintOrigin,authorized);
    const planned = new Map(blueprint.blocks.map((c) => [c.pos.join(','), c]));
    // 净结果支撑：本次预留空气的格视为将被拆除，不再为他人提供支撑；蓝图将覆盖的既有实体格视为已锚定。
    const voids = new Set((blueprint.clearance ?? []).map((pos) => pos.join(',')));
    const worldSolid = (pos) => {
        const value = world.read(pos);
        return value != null && !empty.has(value);
    };
    const keptSolid = (pos) => worldSolid(pos) && !voids.has(pos.join(','));
    const reached = new Set(),
        queue = [];
    for (const [key, cell] of planned) {
        const attached =
            typeof world.attachmentFailure === 'function' && !voids.size
                ? world.attachmentFailure(cell) === null
                : OFFSETS.some((d) => keptSolid(plus(cell.pos, d)));
        if (worldSolid(cell.pos) || attached) {
            reached.add(key);
            queue.push(cell.pos);
        }
    }
    for (let index = 0; index < queue.length; index++)
        for (const delta of OFFSETS) {
            const pos = queue[index].map((v, i) => v + delta[i]),
                key = pos.join(',');
            if (planned.has(key) && !reached.has(key)) {
                reached.add(key);
                queue.push(pos);
            }
        }
    const missing = new Map([...planned].filter(([key])=>!reached.has(key)));
    if (missing.size) {
        const unsupported=missing.size;
        const partAt=new Map((blueprint.parts??[]).flatMap(({title,positions})=>positions.map(pos=>[pos.join(','),title])));
        const components=[];
        for(const [key,cell] of missing) {
            const queue=[cell.pos], parts=new Set();
            missing.delete(key);
            for(let i=0;i<queue.length;i++) {
                const pos=queue[i], title=partAt.get(pos.join(','));
                if(title) parts.add(title);
                for(const offset of OFFSETS) {
                    const next=plus(pos,offset);
                    if(missing.delete(next.join(','))) queue.push(next);
                }
            }
            if(components.length<5) {
                const sample=queue.reduce((best,pos)=>pos[1]<best[1]?pos:best);
                let closest, distance=Infinity;
                for(const key of reached) {
                    const pos=planned.get(key).pos;
                    const d=pos.reduce((n,v,i)=>n+Math.abs(v-sample[i]),0);
                    if(d<distance) {closest=pos;distance=d;}
                }
                const bridge=distance===2?OFFSETS.map(offset=>plus(sample,offset)).filter(pos=>
                    pos.reduce((n,v,i)=>n+Math.abs(v-closest[i]),0)===1 &&
                    !planned.has(pos.join(','))&&!voids.has(pos.join(','))&&empty.has(world.read(pos))&&
                    authorized.some(region=>contains(region,relative(pos,origin)))&&
                    (!assignedRegion||contains(assignedRegion,pos))).map(pos=>relative(pos,blueprintOrigin)):[];
                components.push({blocks:queue.length,parts:[...parts].slice(0,8),
                    lowest:relative(sample,blueprintOrigin),
                    ...(closest?{nearestSupportedToSample:relative(closest,blueprintOrigin)}:{}),
                    ...(bridge.length?{oneCellConnectionOptions:bridge}:{})});
            }
        }
        throw Object.assign(
            new Error(
                '蓝图未发布：' +
                    unsupported +
                    ' 格没有到现场实体支撑的六面路径。悬空部件和最低点见 expected.components，坐标为 shapes 相对值。',
            ),
            { code: 'BENCHMARK_UNSUPPORTED', field: 'shapes', expected:{unsupported,components} },
        );
    }
    if(!partial && site.task?.scale==='large') {
        const local=blueprint.blocks.map(({pos,block})=>({pos:relative(pos,origin),block}));
        for(const group of groups) {
            const cells=local.filter(({pos})=>contains(group.bounds,pos));
            if(!cells.length) continue;
            if(task.id==='T01') {
                const check=checkStrictPyramid(cells,group.center,pyramidSize(task),{details:true});
                if(check.missingCount||check.extraCount) {
                    const samples=entries=>entries.map(({pos,...facts})=>({...facts,pos:relative(toWorld(pos,origin),blueprintOrigin)}));
                    throw Object.assign(new Error('严格题几何不符：缺失 '+check.missingCount+' 格，多余或材料错误 '+check.extraCount+' 格。检查工位中心、台体、踏步和金块。'),{
                        code:'BENCHMARK_TASK_GEOMETRY', field:'shapes', expected:{
                            ...check, missing:samples(check.missing), extra:samples(check.extra),
                            center:relative(toWorld([group.center[0],1,group.center[1]],origin),blueprintOrigin)
                        }
                    });
                }
            } else {
                const scale=entries=>[0,1,2].map(axis=>{
                    let lo=Infinity,hi=-Infinity;
                    for(const {pos} of entries) {lo=Math.min(lo,pos[axis]);hi=Math.max(hi,pos[axis]);}
                    return entries.length?hi-lo+1:0;
                });
                const size=scale(cells), top=cells.reduce((n,c)=>Math.max(n,c.pos[1]),0);
                const base=scale(cells.filter(({pos})=>pos[1]===1));
                let requirement;
                const [beastLong,beastShort]=task.minimumFootprint??[40,20];
                const minimumBase=task.minimumBase??29;
                const minimumBaseWidth=task.minimumBaseWidth??15;
                if(task.id==='T02' && (Math.max(size[0],size[2])<beastLong || Math.min(size[0],size[2])<beastShort ||
                    Math.max(size[0],size[2])<1.5*Math.min(size[0],size[2])))
                    requirement=(task.title?.replace(/^可进入的/,'')??'卧姿巨兽')+'长边至少'+beastLong+'、短边至少'+beastShort+'，长短边比至少1.5';
                if(task.id==='T03' && (top<20||base[0]<minimumBaseWidth))
                    requirement='守卫最高点至少20格，贴地基座东西宽至少'+minimumBaseWidth+'格';
                if(task.id==='T04' && Math.max(...size)<28) requirement='雕塑至少一个轴跨度28格';
                if(task.id==='T05') for(const district of group.districts) {
                    if(assignedRegion&&!contains(assignedRegion,toWorld(district.min,origin))) continue;
                    const members=cells.filter(({pos})=>contains(district,pos));
                    if(!members.some(c=>c.pos[1]>=12)) {requirement='每个授权子区都需要最高点至少12格的雕像';break;}
                }
                if(task.id==='T06' && (base[0]<minimumBase||base[2]<minimumBase||top<10))
                    requirement='内庭金字塔贴地基面跨度至少'+minimumBase+'×'+minimumBase+'，最高点至少10格';
                if(requirement) throw Object.assign(new Error('题卡尺寸不符：'+requirement),{
                    code:'BENCHMARK_TASK_GEOMETRY',field:'shapes',expected:{size,base,top,requirement}
                });
            }
        }
    }
    return { blocks: planned.size, supported: reached.size };
}
