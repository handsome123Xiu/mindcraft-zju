import { PARK, compactParkBounds, compactPlot, matrixPlot, parkBounds } from './plots.js';
import { EXHIBIT_ORDER, PLOT, PRESETS, TASKS, siteCenter, siteLayout } from './tasks.js';

const names = ['阶梯金字塔','狮身人面像','光影守卫','抽象雕塑','三座小雕像','内庭金字塔'];
const rows = ['流水线','中心化','路由','竞争','投票','对等协作','接力','共享黑板','群体独立协作','并行'];
const publicCells = ['公园总图','任务导览墙','西入口广场','东入口广场','批次成绩墙','休息观景区'];
const style = 'minecraft:';
const airOnly = (a,b,block,air='air') => `fill ${a.join(' ')} ${b.join(' ')} ${style}${block} replace minecraft:${air}`;
export const FOUNDATION_BLOCK = 'sandstone';
export const PARK_GROUND=[FOUNDATION_BLOCK,'smooth_sandstone','cut_sandstone','stone_bricks','terracotta'];

function signText(lines) {
    return `{front_text:{messages:${JSON.stringify(lines)}}}`;
}

function sign(position, lines) {
    return `setblock ${position.join(' ')} minecraft:acacia_sign[rotation=0]${signText(lines)} keep`;
}

export function parkSignLines(slot) {
    return [rows[PRESETS.indexOf(slot.preset)], slot.taskId+' '+names[slot.column], '', ''];
}

export function foundationOperations({min,max}) {
    const operations=[];
    for (let x=min[0];x<=max[0];x+=64) for (let z=min[2];z<=max[2];z+=64) {
        const endX=Math.min(x+63,max[0]);
        const endZ=Math.min(z+63,max[2]);
        operations.push({
            anchor:[Math.floor((x+endX)/2),min[1],Math.floor((z+endZ)/2)],
            foundation:{min:[x,min[1],z],max:[endX,min[1],endZ]},
            commands:[],
        });
    }
    return operations;
}

export function compactParkLayout(base,repeat,preset,layout) {
    const bounds=compactParkBounds(base,preset,repeat,layout);
    const [west,y,northEdge]=bounds.min,[east,,southEdge]=bounds.max;
    const slots=EXHIBIT_ORDER.flatMap(row=>row.map((taskId,side)=>{
        const plot=compactPlot(base,taskId,preset,repeat,layout);
        const {display,exhibit}=plot;
        const signX=side?display.max[0]+1:display.min[0]-1;
        return {taskId,preset,repeat,...plot,sign:[signX,y+2,exhibit[2]+3]};
    }));
    const edges=new Map(), entries=new Set();
    const key=(x,z)=>x+','+z;
    const groupsFor=slot=>siteLayout({id:slot.taskId,layout:slot.layout},preset);
    function border(left,north,right,south) {
        for(let x=left;x<=right;x++) for(const z of [north,south]) edges.set(key(x,z),[x,z]);
        for(let z=north+1;z<south;z++) for(const x of [left,right]) edges.set(key(x,z),[x,z]);
    }
    for(const slot of slots) {
        const [originX,,originZ]=slot.origin;
        for(const {bounds:{min,max},center:[x,z]} of groupsFor(slot)) {
            const left=originX+min[0]-1,north=originZ+min[2]-1;
            const right=originX+max[0]+1,south=originZ+max[2]+1;
            border(left,north,right,south);
            for(const d of [-1,0,1]) {
                entries.add(key(originX+x+d,south));
                if(slot.taskId==='T06') {
                    entries.add(key(originX+x+d,north));
                    entries.add(key(left,originZ+z+d));
                    entries.add(key(right,originZ+z+d));
                }
            }
        }
    }
    const operations=foundationOperations(bounds);
    const fixedBlocks=[];
    const add=(anchor,commands)=>operations.push({anchor,commands});
    const paving=(x0,z0,x1,z1,block,from=FOUNDATION_BLOCK)=>`fill ${x0} ${y} ${z0} ${x1} ${y} ${z1} minecraft:${block} replace minecraft:${from}`;
    for(const [px,pz] of edges.values()) {
        const onPerimeter=px===west||px===east||pz===northEdge||pz===southEdge;
        if(onPerimeter&&!entries.has(key(px,pz)))
            fixedBlocks.push({pos:[px,y+1,pz],block:'cut_sandstone'});
    }
    // Combine adjacent cells before emitting Minecraft commands.
    function spanEdges(points,emit) {
        const remaining=new Map(points.map(([x,z])=>[key(x,z),[x,z]]));
        for(const [x,z] of points) {
            if(!remaining.has(key(x,z))) continue;
            let right=x,south=z;
            while(remaining.has(key(right+1,z))) right++;
            while(remaining.has(key(x,south+1))) south++;
            if(right-x>=south-z) south=z;
            else right=x;
            for(let u=x;u<=right;u++) for(let v=z;v<=south;v++) remaining.delete(key(u,v));
            emit(x,z,right,south);
        }
    }
    const midpoint=(a,b)=>Math.floor((a+b)/2);
    spanEdges([...edges.values()],(a,b,c,d)=>add([midpoint(a,c),y,midpoint(b,d)],[paving(a,b,c,d,'stone_bricks')]));
    spanEdges(fixedBlocks.map(({pos:[x,,z]})=>[x,z]),(a,b,c,d)=>
        add([midpoint(a,c),y,midpoint(b,d)],['air','cave_air','void_air'].map(air=>
            airOnly([a,y+1,b],[c,y+1,d],'cut_sandstone',air))));
    for(const slot of slots) {
        fixedBlocks.push({pos:slot.sign,block:'acacia_sign'});
        add(slot.sign,[sign(slot.sign,parkSignLines(slot))]);
        const [left,,top]=slot.display.min,[end,,bottom]=slot.display.max;
        add(slot.exhibit,[paving(left,top,end,bottom,'smooth_sandstone')]);
        const [originX,,originZ]=slot.origin;
        for(const {center:[x,z],districts} of groupsFor(slot)) {
            if(slot.taskId==='T03') {
                const cx=originX+x,cz=originZ+z,r=14;
                const marked=(a,b,c,d)=>paving(a,b,c,d,'cut_sandstone','smooth_sandstone');
                add([cx,y,cz],[marked(cx-r,cz-r,cx+r,cz-r),marked(cx-r,cz+r,cx+r,cz+r),
                    marked(cx-r,cz-r+1,cx-r,cz+r-1),marked(cx+r,cz-r+1,cx+r,cz+r-1)]);
            }
            if(slot.taskId==='T05') for(const district of districts) {
                const [dx]=siteCenter(district);
                const padZ=originZ+district.max[2]+1,padX=originX+dx;
                add([padX,y,padZ],[paving(padX-1,padZ,padX+1,padZ,'terracotta','smooth_sandstone'),
                    paving(padX-1,padZ,padX+1,padZ,'terracotta','stone_bricks'),
                    paving(padX-1,padZ,padX+1,padZ,'terracotta',FOUNDATION_BLOCK)]);
            }
        }
    }
    return {preset,repeat,bounds,slots,operations,fixedBlocks};
}

export function oldParkRemoval(operations) {
    return operations.flatMap(({anchor,commands})=>{
        const removal=commands.flatMap((command)=>{
            const fill=/^fill ((?:-?\d+ ){5}-?\d+) (minecraft:\w+) replace minecraft:air$/.exec(command);
            const sign=/^setblock ((?:-?\d+ ){2}-?\d+) minecraft:acacia_sign\[/.exec(command);
            if (fill) return [`fill ${fill[1]} minecraft:air replace ${fill[2]}`];
            if (sign) return [`fill ${sign[1]} ${sign[1]} minecraft:air replace minecraft:acacia_sign`];
            return [];
        });
        return removal.length?[{anchor,commands:removal}]:[];
    });
}

export function parkScoreWall(base, repeat, jobs) {
    const center=[base[0]+4*PLOT.stride,base[1],base[2]+(repeat-1)*PARK.repeatStride+PRESETS.length*PLOT.stride];
    const [x,y,z]=center;
    const commands=TASKS.flatMap(({id},i)=>{
        const records=jobs.filter((job)=>job.repeat===repeat&&job.taskId===id);
        const scores=records.map((job)=>job.metrics?.score).filter(Number.isFinite);
        const value=scores.length?'均分 '+(scores.reduce((sum,n)=>sum+n,0)/scores.length).toFixed(1):'均分 —';
        const position=[x-10+i*4,y+2,z+5];
        const lines=[id+' '+names[i],value,'已评分 '+scores.length+'/'+records.length,'第 '+repeat+' 轮'];
        return [sign(position,lines), `execute if block ${position.join(' ')} minecraft:acacia_sign run data merge block ${position.join(' ')} ${signText(lines)}`];
    });
    return {anchor:center,commands};
}

export function parkLayout(base, repeat, {foundation=false,cleanup=[]}={}) {
    const step=PLOT.stride;
    const [firstX,y,firstZ]=base;
    const z0=firstZ+(repeat-1)*PARK.repeatStride;
    const bounds=parkBounds([firstX,y,z0]);
    const minX=bounds.min[0], maxX=bounds.max[0], minZ=bounds.min[2], maxZ=bounds.max[2];
    const slots=PRESETS.flatMap((preset)=>TASKS.map(({id:taskId})=>{
        const plot=matrixPlot(base,taskId,preset,repeat);
        const [x,,z]=plot.origin;
        return { taskId,preset,repeat,...plot,sign:[x+4,y+2,z+48] };
    }));
    const paving=(a,b,block='smooth_sandstone')=>`fill ${a.join(' ')} ${b.join(' ')} ${style}${block} replace minecraft:${foundation?FOUNDATION_BLOCK:'sand'}`;
    const operations=[...cleanup,...(foundation?foundationOperations(bounds):[])];
    const add=(x,z,commands)=>operations.push({ anchor:[x,y,z],commands });
    const southRow=z0+step*PRESETS.length;
    const parkGate=firstX+step*2+49;
    for (let row=0;row<=PRESETS.length;row++) for (let col=0;col<TASKS.length;col++) {
        const x=firstX+col*step,z=z0+row*step;
        if (col<TASKS.length-1) {
            add(x+51,z,[paving([x+49,y,z-48],[x+54,y,z+47]),
                airOnly([x+48,y+1,z-48],[x+48,y+1,z+47],'cut_sandstone'),
                airOnly([x+55,y+1,z-48],[x+55,y+1,z+47],'cut_sandstone')]);
        }
        if (row<PRESETS.length) {
            const slot=slots[row*TASKS.length+col];
            add(x,z+51,[paving([x-48,y,z+49],[x+47,y,z+54]),
                airOnly([x-48,y+1,z+48],[x-2,y+1,z+48],'cut_sandstone'),
                airOnly([x+2,y+1,z+48],[x+47,y+1,z+48],'cut_sandstone'),
                sign(slot.sign,parkSignLines(slot))]);
            if (col<TASKS.length-1) add(x+51,z+51,[paving([x+48,y,z+48],[x+55,y,z+55])]);
            if (col===0) add(x-52,z,[airOnly([x-52,y+1,z],[x-52,y+1,z],'cut_sandstone'),
                sign([x-52,y+2,z],[rows[row],PRESETS[row],'第 '+(row+1)+' 行',''])]);
        } else {
            const label=publicCells[col];
            add(x,z,[paving([x-18,y,z-10],[x+18,y,z+10],'cut_sandstone'),
                airOnly([x-10,y+1,z-8],[x-10,y+3,z-8],'acacia_log'),
                airOnly([x+10,y+1,z-8],[x+10,y+3,z-8],'acacia_log'),
                airOnly([x-10,y+4,z-9],[x+10,y+4,z-5],'acacia_planks'),
                airOnly([x-4,y+1,z+5],[x+4,y+1,z+5],'smooth_sandstone'),
                airOnly([x,y+1,z-3],[x,y+1,z-3],'cut_sandstone'),
                sign([x,y+2,z-3],[label,'沙漠遗址公园','第 '+repeat+' 轮',''])]);
        }
    }
    for (let col=0;col<TASKS.length;col++) {
        const x=firstX+col*step;
        const from=col===0?minX:x-52, to=col===TASKS.length-1?maxX:x+51;
        for (const z of [minZ,maxZ]) {
            const segments=z===maxZ && from<=parkGate+5 && to>=parkGate
                ? [[from,Math.min(to,parkGate-1)],[Math.max(from,parkGate+6),to]].filter(([a,b])=>a<=b) : [[from,to]];
            for (const [a,b] of segments) add(Math.floor((a+b)/2),z,[
                airOnly([a,y+1,z],[b,y+1,z],'cut_sandstone'),
                paving([a,y,z===minZ?z+4:z-7],[b,y,z===minZ?z+7:z-4])]);
        }
    }
    for (let row=0;row<=PRESETS.length;row++) {
        const z=z0+row*step;
        const from=row===0?minZ+1:z-52, to=row===PRESETS.length?maxZ-1:z+51;
        for (const x of [minX,maxX]) add(x,Math.floor((from+to)/2),[
            airOnly([x,y+1,from],[x,y+1,to],'cut_sandstone'),
            paving([x===minX?x+4:x-7,y,from],[x===minX?x+7:x-4,y,to])]);
    }
    add(parkGate+2,Math.floor((southRow+47+maxZ)/2),[
        paving([parkGate,y,southRow+48],[parkGate+5,y,maxZ]),
        airOnly([parkGate-1,y+1,maxZ],[parkGate-1,y+4,maxZ],'chiseled_sandstone'),
        airOnly([parkGate+6,y+1,maxZ],[parkGate+6,y+4,maxZ],'chiseled_sandstone'),
        airOnly([parkGate-1,y+5,maxZ],[parkGate+6,y+5,maxZ],'smooth_sandstone')]);
    return { repeat,bounds,slots,operations };
}
