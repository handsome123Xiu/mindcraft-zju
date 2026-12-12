import { join } from 'node:path';
import { EXHIBIT_ORDER, EXHIBIT_SIZES, PARK_LAYOUT_VERSION, PLOT, PRESETS, TASKS, isCompactPark, parkExhibitSize, toWorld, trialBounds } from './tasks.js';
import { readJson, saveJson } from './files.js';

const columns = TASKS.length;
const rows = PRESETS.length;
export const PARK = Object.freeze({ publicRows: 1, border: 12, repeatStride: 1168 });
const aisle=1, margin=1;
const sum=sizes=>sizes.reduce((total,size)=>total+size,0);
const rowDepths=EXHIBIT_ORDER.map(([left])=>EXHIBIT_SIZES[left][1]);
const parkRows=[PRESETS.slice(0,5),PRESETS.slice(5)];
const parkDepth=sum(rowDepths)+(EXHIBIT_ORDER.length-1)*aisle+2*margin;
const repeatStride=parkDepth*parkRows.length;
const parkWidth=(preset,layout)=>{
    const widths=EXHIBIT_ORDER.map(row=>sum(row.map(id=>parkExhibitSize(id,preset,layout)[0]))+aisle);
    if(widths.some(width=>width!==widths[0])) throw new Error('各排工地宽度须一致');
    return widths[0]+2*margin;
};
const campusWidth=layout=>Math.max(...parkRows.map(row=>sum(row.map(preset=>parkWidth(preset,layout)))));

export function compactParkBounds(base,preset,repeat,layout=PARK_LAYOUT_VERSION) {
    const index=PRESETS.indexOf(preset);
    const row=Math.floor(index/5);
    const left=sum(parkRows[row].slice(0,index%5).map(member=>parkWidth(member,layout)));
    const min=toWorld([left,0,(repeat-1)*repeatStride+row*parkDepth],base);
    return {min,max:toWorld([parkWidth(preset,layout)-1,PLOT.height,parkDepth-1],min)};
}

export function compactPlot(base,taskId,preset,repeat,layout=PARK_LAYOUT_VERSION) {
    const old=matrixPlot(base,taskId,preset,repeat);
    const park=compactParkBounds(base,preset,repeat,layout);
    const depthIndex=EXHIBIT_ORDER.findIndex(row=>row.includes(taskId));
    const row=EXHIBIT_ORDER[depthIndex], side=row.indexOf(taskId);
    const [width,depth]=parkExhibitSize(taskId,preset,layout);
    const west=park.min[0]+margin+(side?parkExhibitSize(row[0],preset,layout)[0]+aisle:0);
    const south=park.max[2]-margin-sum(rowDepths.slice(0,depthIndex))-depthIndex*aisle;
    const display={min:[west,base[1],south-depth+1],max:[west+width-1,base[1],south]};
    const exhibit=[west+(width-1)/2,base[1],south-(depth-1)/2];
    const origin=exhibit;
    const local=trialBounds({id:taskId,layout},preset);
    return {...old,origin,exhibit,display,staged:false,layout,
        bounds:{min:toWorld(local.min,origin),max:toWorld(local.max,origin)}};
}

function campusBounds(base,repeats,layout) {
    return {min:[...base],max:toWorld([campusWidth(layout)-1,PLOT.height,repeatStride*repeats-1],base)};
}

export function validateOrigin(origin) {
    if (!Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isSafeInteger)
        || Math.abs(origin[0]) > 29000000 || Math.abs(origin[2]) > 29000000
        || origin[1] < -63 || origin[1] > 290)
        throw new Error('试验格地表中心坐标无效');
    return origin;
}

export function plotBounds(origin) {
    validateOrigin(origin);
    return { min: toWorld([-48, 0, -48], origin), max: toWorld([47, PLOT.height, 47], origin) };
}

export function overlaps(a, b) {
    return [0, 2].every((i) => a.min[i] <= b.max[i] && a.max[i] >= b.min[i]);
}

export function matrixPlot(base, taskId, preset, repeat) {
    const column = TASKS.findIndex((task) => task.id === taskId);
    const presetRow = PRESETS.indexOf(preset);
    if (column < 0 || presetRow < 0 || !Number.isInteger(repeat) || repeat < 1)
        throw new Error('试验矩阵索引无效');
    const row = rows * (repeat - 1) + presetRow;
    const origin = toWorld([PLOT.stride * column, 0, PARK.repeatStride * (repeat - 1) + PLOT.stride * presetRow], base);
    return { index: columns * row + column, row, column, origin, bounds: plotBounds(origin) };
}

export function parkBounds(base, repeats = 1) {
    const margin = PLOT.radius + PARK.border;
    return {
        min: toWorld([-margin, 0, -margin], base),
        max: toWorld([PLOT.stride * (columns - 1) + margin - 1, PLOT.height,
            PARK.repeatStride * (repeats - 1) + PLOT.stride * (rows + PARK.publicRows - 1) + margin - 1], base),
    };
}

const allocationGap = 8;
const spawnRadius = 64;

function withGap(bounds) {
    return {
        min: toWorld([-allocationGap, 0, -allocationGap], bounds.min),
        max: toWorld([allocationGap, 0, allocationGap], bounds.max),
    };
}

export function nearSpawnOrigin(spawn, groundY, jobs, repeats, reserved, layout) {
    const compact=isCompactPark(layout);
    const boundsFor=compact?campusBounds:parkBounds;
    const plotFor=compact?compactPlot:matrixPlot;
    const relative = boundsFor([0, groundY, 0], repeats,layout);
    const selected = jobs.map(({taskId,preset,repeat}) => {
        const plot=plotFor([0,groundY,0],taskId,preset,repeat,layout);
        return plot.exhibit??plot.origin;
    });
    const protectedBounds = {
        min: [spawn[0]-spawnRadius, groundY, spawn[2]-spawnRadius],
        max: [spawn[0]+spawnRadius, groundY, spawn[2]+spawnRadius],
    };
    const occupied = [protectedBounds, ...reserved.map(({bounds})=>bounds)];
    const candidates = [0,2].map((axis) => {
        const positions=selected.map((origin)=>origin[axis]);
        const center=(Math.min(...positions)+Math.max(...positions))/2;
        return new Set([Math.round(spawn[axis]-center), ...occupied.flatMap(({min,max})=>[
            min[axis]-relative.max[axis]-allocationGap-1,
            max[axis]-relative.min[axis]+allocationGap+1,
        ])]);
    });
    let best;
    for (const x of candidates[0]) for (const z of candidates[1]) {
        const origin=[x,groundY,z];
        const bounds=boundsFor(origin,repeats,layout);
        if ([bounds.min,bounds.max].some(([x,,z])=>Math.abs(x)>29000000||Math.abs(z)>29000000)) continue;
        const buffer=withGap(bounds);
        if (occupied.some((area)=>overlaps(buffer,area))) continue;
        let farthest=0, total=0;
        for (const [dx,,dz] of selected) {
            const squared=(x+dx-spawn[0])**2+(z+dz-spawn[2])**2;
            farthest=Math.max(farthest,squared);
            total+=squared;
        }
        if (!best || farthest<best.farthest || (farthest===best.farthest && total<best.total))
            best={origin,farthest,total};
    }
    if (!best) throw new Error('出生点附近没有可用的完整园区，请指定首格坐标');
    return best.origin;
}

// Reserve full matrices. Sparse selection or later retries never move another cell.
export async function reservePlots(directory, base, jobs, repeats, {spawn,layout}={}) {
    const file = join(directory, 'plot-allocation.json');
    const ledger = await readJson(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return { version: 2, reserved: [] };
    });
    if (ledger.version !== 2) throw new Error('不兼容的分区记录');
    const compact=isCompactPark(layout);
    const boundsFor=compact?campusBounds:parkBounds;
    const plotFor=compact?compactPlot:matrixPlot;
    const reserve = async (actual) => {
        const plots=jobs.map((job)=>plotFor(actual,job.taskId,job.preset,job.repeat,layout));
        ledger.reserved.push({origin:actual,bounds:boundsFor(actual,repeats,layout),repeats,...(layout?{layout}:{})});
        await saveJson(file,ledger);
        return {base:actual,plots};
    };
    if (spawn) return reserve(nearSpawnOrigin(spawn,base[1],jobs,repeats,ledger.reserved,layout));
    const span = (compact?repeatStride:PARK.repeatStride) * repeats;
    for (let shift = 0; shift < 10000; shift++) {
        const actual = toWorld([0, 0, shift * span], base);
        const bounds = boundsFor(actual, repeats,layout);
        if (ledger.reserved.some((item)=>overlaps(withGap(bounds),item.bounds))) continue;
        return reserve(actual);
    }
    throw new Error('无法分配完整的展示矩阵，请选择新起点');
}
