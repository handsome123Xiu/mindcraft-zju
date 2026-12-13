import { isParkLayout, PLOT, SIDES, pyramidSize, region, siteLayout, trialBounds } from './tasks.js';
import { worldSignature } from './walking-evidence.js';

const AIR = new Set(['air', 'cave_air', 'void_air']);
const key = (pos) => pos.join(',');
const compass = SIDES;
const neighbors = [...compass.map(([x,z]) => [x,0,z]), [0,1,0], [0,-1,0]];
const add = (a,b) => a.map((v,i) => v + b[i]);
const solid = (cell) => Boolean(cell && !AIR.has(cell.block) && cell.solid !== false);
export const contains = (area, pos) => pos.every((value, axis) => value >= area.min[axis] && value <= area.max[axis]);

function pathBetween(start, goal, adjacent, allowed = () => true) {
    if (!allowed(start)) return null;
    const queue = [start];
    const previous = new Map([[key(start), null]]);
    for (let i = 0; i < queue.length; i++) {
        const position = queue[i];
        if (goal(position)) {
            const result = [];
            let current = position;
            while (current) {
                result.push(current);
                current = previous.get(key(current));
            }
            return result.reverse();
        }
        for (const next of adjacent(position)) {
            const id = key(next);
            if (previous.has(id) || !allowed(next)) continue;
            previous.set(id, position);
            queue.push(next);
        }
    }
    return null;
}

function baseSize(cells, size) {
    const base = new Set(cells.filter(({ pos, ...cell }) => pos[1] === 1 && solid(cell)).map(({ pos: [x,,z] }) => key([x,z])));
    return [...base].some((coordinate) => {
        const [x,z] = coordinate.split(',').map(Number);
        for (let dx = 0; dx < size; dx++) for (let dz = 0; dz < size; dz++)
            if (!base.has(key([x + dx,z + dz]))) return false;
        return true;
    });
}
function narrows(cells) {
    const span = new Map();
    for (const { pos: [x,y,z] } of cells) {
        const row = span.get(y) ?? [x,x,z,z];
        span.set(y, [Math.min(row[0],x), Math.max(row[1],x), Math.min(row[2],z), Math.max(row[3],z)]);
    }
    const levels = [...span].sort(([a],[b]) => a - b).map(([,row]) => row);
    if (levels.length < 2) return false;
    const area = ([a,b,c,d]) => (b-a+1)*(d-c+1);
    return area(levels[0]) > area(levels.at(-1)) && levels.every((row,i) => !i || area(row) <= area(levels[i-1]));
}
function grounded(cells, at) {
    if (!cells.length) return false;
    const remaining = new Map(cells.map((cell) => [key(cell.pos), cell.pos]));
    const queue = [];
    for (const cell of cells) {
        const [x,y,z] = cell.pos;
        if (y === 1 && solid(at([x,0,z]))) {
            remaining.delete(key(cell.pos));
            queue.push(cell.pos);
        }
    }
    for (let i = 0; i < queue.length; i++) for (const step of neighbors) {
        const next = add(queue[i], step);
        const id = key(next);
        if (remaining.delete(id)) queue.push(next);
    }
    return remaining.size === 0;
}
function measureGuardian(cells) {
    const blocks = cells.filter(solid);
    const occupied = new Set(blocks.map(({pos})=>key(pos)));
    const levels = new Map();
    for (const {pos:[x,y,z]} of blocks) {
        const row = levels.get(y) ?? { y, xs: new Set(), minZ: z, maxZ: z };
        row.xs.add(x);
        row.minZ = Math.min(row.minZ,z);
        row.maxZ = Math.max(row.maxZ,z);
        levels.set(y,row);
    }
    const rows = [...levels.values()].sort((a,b)=>a.y-b.y).map(row=>{
        const xs = [...row.xs].sort((a,b)=>a-b);
        const gaps = xs.slice(1).flatMap((x,i)=>x>xs[i]+1?[[xs[i],x]]:[]);
        return {...row, minX:xs[0], maxX:xs.at(-1), width:xs.at(-1)-xs[0]+1, gaps};
    });
    const base = rows[0];
    const split = rows.findIndex((row,i)=>i>0 && row.gaps.length);
    // A terrace is an inset solid span below the leg gap. Compare only consecutive lower layers.
    const terracedBase = base?.y===1 && rows.slice(1,split<0 ? rows.length : split).some((row,i)=>{
        const below = rows[i];
        return row.y===below.y+1 && !row.gaps.length && !below.gaps.length &&
            row.minX>=below.minX && row.maxX<=below.maxX && row.minZ>=below.minZ && row.maxZ<=below.maxZ &&
            (row.width<below.width || row.maxZ-row.minZ<below.maxZ-below.minZ);
    });
    let joinedLegs = false, shouldersAndNeck = false;
    for (const row of rows.slice(1)) for (const [left,right] of row.gaps) {
        const higher = rows.filter(upper=>upper.y>row.y);
        const shoulderProfile = higher.some(shoulder=>shoulder.minX<=left && shoulder.maxX>=right && !shoulder.gaps.length &&
            higher.some(neck=>neck.y>shoulder.y && neck.minX>shoulder.minX && neck.maxX<shoulder.maxX && !neck.gaps.length &&
                higher.some(head=>head.y>neck.y && head.width>neck.width)));
        if (joinedLegs && !shoulderProfile) continue;
        // A 3-D path joins the two visible legs above the gap, excluding shortcuts through the pedestal.
        const joined = blocks.some(({pos})=>pos[0]===left && pos[1]===row.y &&
            pathBetween(pos, p=>p[0]===right && p[1]===row.y, p=>neighbors.map(step=>add(p,step)),
                p=>p[1]>=row.y && occupied.has(key(p))));
        joinedLegs ||= joined;
        shouldersAndNeck ||= joined && shoulderProfile;
        if (shouldersAndNeck) return {terracedBase:Boolean(terracedBase),legGap:true,joinedLegs,shouldersAndNeck};
    }
    return {terracedBase:Boolean(terracedBase),legGap:split>=0,joinedLegs,shouldersAndNeck};
}
const quartzOrGlass = (name) => /glass|quartz/.test(name);
const emitsLight = (name) => /^(?:sea_lantern|glowstone|shroomlight|ochre_froglight|verdant_froglight|pearlescent_froglight|lantern|soul_lantern|end_rod|redstone_lamp)$/.test(name);
const rectDistance = (pos, min, max) =>
    pos.reduce((distance, value, i) => distance + Math.max(min[i] - value, value - max[i], 0), 0);

// Test constraints directly against the frozen build. This never constructs or supplies a blueprint.
function pyramidRegions(center, {sides, rise, width}) {
    const [cx,cz] = center;
    const half = (width-1)/2;
    const top = sides.length*rise+1;
    const regions = sides.map((side,i) => {
        const r = (side-1)/2, b = 1+i*rise;
        const layer=[{min:[cx-r,b,cz-r],max:[cx+r,b+rise-1,cz+r]}];
        for(let j=0;j<rise-1;j++) {
            const z=cz+r+rise-1-j;
            layer.push({min:[cx-half,b,z],max:[cx+half,b+j,z]});
        }
        return {block:'sandstone',regions:layer};
    });
    return [...regions,{block:'gold_block',regions:[{min:[cx,top,cz],max:[cx,top,cz]}]}];
}

export function checkStrictPyramid(cells, center, size, {details=false}={}) {
    const groups=pyramidRegions(center,size);
    const count = [0,0,0,0], wrong = [false,false,false,false];
    const expectedCount=groups.map(({regions})=>regions.reduce((n,{min,max})=>
        n+max.reduce((volume,v,i)=>volume*(v-min[i]+1),1),0));
    let extraCount=0;
    const extra=[], missing=[];
    const regionMatches=new Map();
    for (const cell of cells) {
        const distances=groups.map(({regions})=>Math.min(...regions.map(({min,max})=>rectDistance(cell.pos,min,max))));
        const closest = Math.min(...distances);
        const group = distances.indexOf(closest);
        if (closest === 0 && cell.block === groups[group].block) {
            count[group]++;
            if(details) {
                const region=groups[group].regions.find(region=>contains(region,cell.pos));
                regionMatches.set(region,(regionMatches.get(region)??0)+1);
            }
        }
        else {
            wrong[group]=true;
            extraCount++;
            if(details && extra.length<4) extra.push(cell);
        }
    }
    const checks=expectedCount.map((n,i)=>Number(!wrong[i]&&count[i]===n));
    if(!details) return checks;
    const missingCount=expectedCount.reduce((n,size,i)=>n+size-count[i],0);
    if(missingCount) {
        const actual=new Map(cells.map(({pos,block})=>[key(pos),block]));
        for(const [group,{regions,block}] of groups.entries()) for(const [i,region] of regions.entries()) {
            const {min,max}=region;
            const missingInRegion=max.reduce((volume,v,axis)=>volume*(v-min[axis]+1),1)-(regionMatches.get(region)??0);
            if(!missingInRegion) continue;
            findSample: for(let y=min[1];y<=max[1];y++) for(let x=min[0];x<=max[0];x++)
                for(let z=min[2];z<=max[2];z++) if(actual.get(key([x,y,z]))!==block) {
                    missing.push({pos:[x,y,z],block,group:group+1,
                        component:group===3?'顶层金块':i===0?'台体':i===1?'外侧踏步':'贴墙踏步',missingInRegion});
                    break findSample;
                }
        }
    }
    return {checks,missingCount,extraCount,missing,extra};
}
const setFour = (checks, values) => values.forEach((value,i) => { checks['S' + (i+1)] = value == null ? null : Number(value); });
const regularGround = (position) => position[1] === 1;
const blockHeight = (cells) => cells.reduce((height, cell) => Math.max(height, cell.pos[1]), 0);
const square = (x,y,z,r=1) => Array.from({ length:(2*r+1)**2 }, (_,i) =>
    [x-r+i%(2*r+1), y, z-r+Math.floor(i/(2*r+1))]);
const turnBack = (path) => {
    const up = new Set();
    for (let i=1; i<path.length; i++) {
        if (path[i][1] <= path[i-1][1]) continue;
        const dx=path[i][0]-path[i-1][0], dz=path[i][2]-path[i-1][2];
        if (up.has(key([-dx,-dz]))) return true;
        up.add(key([dx,dz]));
    }
    return false;
};

export function evaluateWorld(task, preset, baseline, world, submittedGroup, runtime = {}) {
    const layout = siteLayout(task, preset);
    const group = layout[submittedGroup];
    const area=trialBounds(task,preset);
    const compact=isParkLayout(task.layout);
    const initial = new Map(baseline.cells.filter((cell)=>cell.pos[1]>0).map((cell)=>[key(cell.pos),cell.block]));
    const changed = world.cells.filter((c) => c.pos[1] > 0 && !AIR.has(c.block) && initial.get(key(c.pos))!==c.block);
    const selected = group ? changed.filter((c) => contains(group.bounds,c.pos)) : [];
    const map = new Map(world.cells.map((c) => [key(c.pos),c]));
    const at = (point) => map.get(key(point));
    const empty = (point) => !solid(at(point));
    const stand = ([x,y,z]) => y >= 1 && y <= PLOT.height + 1 && x >= area.min[0] && x <= area.max[0] && z >= area.min[2] && z <= area.max[2]
        && solid(at([x,y-1,z])) && empty([x,y,z]) && empty([x,y+1,z]);
    const groundSteps = ([x,y,z]) => compass.map(([dx,dz]) => [x+dx,y,z+dz]);
    const steps = ([x,y,z]) => compass.flatMap(([dx,dz]) => [0,1,-1].map((dy) => [x+dx,y+dy,z+dz]));
    const floorPath = (start, destination, permit = () => true) =>
        pathBetween(start, (p) => key(p) === key(destination), groundSteps, (p) => stand(p) && permit(p));
    const origin = [compact?(group?.center[0]??0):0,1,area.max[2]];
    const entryClear = [-1,0,1].every(dx=>stand([origin[0]+dx,1,origin[2]]));
    const surfaceUnchanged = baseline.cells.filter((c) => c.pos[1] === 0).every((c) => {
        const found = at(c.pos);
        return found?.block === c.block && JSON.stringify(found.properties) === JSON.stringify(c.properties);
    });
    const authorizedRegions=layout.flatMap(site=>site.districts);
    const outsideAuthorized=changed.filter(cell=>!authorizedRegions.some(bounds=>contains(bounds,cell.pos)));
    const siteIntact=surfaceUnchanged && outsideAuthorized.length===0;
    const siteFacts={siteIntact,surfaceUnchanged,unauthorizedPlacementCount:outsideAuthorized.length,authorizedRegions};
    const routes = [];
    let guardianGeometry;
    let lightGeometry;
    let siteIntegrity;
    let platformGeometry;
    let beastRouteGeometry;
    const sculptureGeometry = [];
    const checks = Object.fromEntries(task.criteria.map(({id}) => [id,null]));
    const plan = (id, path, exact = true) => {
        if (!path?.length) return false;
        // GoalBlock on every turn or rise, and periodic checkpoints on straight legs.
        const points = path.filter((p,i) => i===0 || i===path.length-1 || i%5===0 || path
            .slice(i-1,i+2).some((v) => v[1]!==p[1])
            || (i>0 && i<path.length-1 && (p[0]-path[i-1][0]!==path[i+1][0]-p[0]
                || p[2]-path[i-1][2]!==path[i+1][2]-p[2])));
        routes.push({ id, points, ...(exact ? { corridor: path } : {}) });
        return true;
    };
    const finish = (extra = {}) => ({
        artifact: changed.length > 0,
        submissionMissing: !group && changed.length > 0,
        checks, routes, group: group?.bounds ?? null,
        builtBlocks: selected.length,
        worldSignature: worldSignature(world),
        ...(guardianGeometry ? {guardianGeometry} : {}),
        ...(lightGeometry ? {lightGeometry} : {}),
        ...(siteIntegrity ? {siteIntegrity} : {}),
        ...(platformGeometry ? {platformGeometry} : {}),
        ...(beastRouteGeometry ? {beastRouteGeometry} : {}),
        ...(sculptureGeometry.length ? {sculptureGeometry} : {}),
        ...extra,
    });
    if (!group || !selected.length) return finish({ artifact: !group ? changed.length > 0 : false });
    const [cx,cz] = group.center;
    const large = task.scale === 'large';
    const pyramid = pyramidSize(task);
    const rim = large ? 14 : 9;
    const approach = group.bounds.max[0]-cx+1;
    const approachZ=group.bounds.max[2]-cz+1;
    const platformRadius = large ? 2 : 1;
    const platformHeight = large ? 11 : 6;
    const extent = axis => {
        const span=selected.reduce(([min,max],c)=>[Math.min(min,c.pos[axis]),Math.max(max,c.pos[axis])],[Infinity,-Infinity]);
        return span[1]-span[0]+1;
    };
    const local = (x,y,z) => [x+cx,y,z+cz];
    const entrances = {
        T01: local(0,1,(pyramid.sides[0]-1)/2+pyramid.rise), T02: local(0,1,approachZ), T03: local(0,1,rim),
        T05: [cx,1,group.bounds.max[2]+1], T06: local(0,1,approachZ),
    };
    const first = entrances[task.id];
    if ('E1' in checks) {
        checks.E1=Number(siteIntact);
        siteIntegrity={evidenceId:'site_E1',...siteFacts};
    }
    if ('E2' in checks) {
        checks.E2 = 0;
        if (entryClear && plan('E2',floorPath(origin,first),false)) checks.E2 = null;
    }
    if (task.id === 'T01') {
        setFour(checks, checkStrictPyramid(selected,group.center,pyramid));
        const stair = [first,...pyramid.sides.flatMap((side,i)=>Array.from({length:pyramid.rise},(_,j)=>
            local(0,2+i*pyramid.rise+j,(side-1)/2+pyramid.rise-1-j)))];
        checks.F1 = stair.every(stand) && plan('F1',stair) ? null : 0;
        const pad = (pyramid.pad-1)/2;
        checks.F2 = Number(square(cx,1+pyramid.rise*3,cz+(pyramid.sides[2]-1)/2-pad,pad).every(stand));
    } else if (task.id === 'T03') {
        const base = selected.filter(({pos}) => pos[1] === 1);
        const isCentered = (axis, offset) => {
            const span = base.map(({pos}) => pos[axis]-offset);
            return span.length && Math.abs(Math.min(...span)+Math.max(...span)) <= 1;
        };
        const lights = selected.filter(({block,properties}) => emitsLight(block) && properties?.lit !== false);
        if(task.subject==='standing_guardian') guardianGeometry=measureGuardian(selected);
        checks.S1 = Number(Boolean(isCentered(0,cx) && isCentered(2,cz)
            && (!large || new Set(base.map(c=>c.pos[0])).size >= (task.minimumBaseWidth??15))
            && base.every((c) => contains(region(cx,cz,large?10:6),c.pos))
            && (!guardianGeometry || guardianGeometry.terracedBase)));
        checks.S2 = guardianGeometry
            ? (guardianGeometry.shouldersAndNeck && grounded(selected.filter(solid),at) ? null : 0)
            : (selected.filter(c=>quartzOrGlass(c.block)).length>selected.length/2 ? null : 0);
        checks.S3 = Number(blockHeight(selected) >= (large?20:8));
        const occupiedLight = new Set(lights.map(({pos})=>key(pos)));
        const hasAdjacentLights = lights.some(({pos}) => neighbors.some(step=>occupiedLight.has(key(add(pos,step)))));
        const levels = new Map(), materials = new Map();
        for (const {pos:[x,y,z],block} of lights) {
            const level = levels.get(y) ?? {y,count:0,minXZ:[x,z],maxXZ:[x,z]};
            level.count++;
            level.minXZ = [Math.min(x,level.minXZ[0]), Math.min(z,level.minXZ[1])];
            level.maxXZ = [Math.max(x,level.maxXZ[0]), Math.max(z,level.maxXZ[1])];
            levels.set(y,level);
            materials.set(block,(materials.get(block)??0)+1);
        }
        lightGeometry = {evidenceId:'light_S4',count:lights.length,hasAdjacentLights,
            materials:Object.fromEntries(materials),levels:[...levels.values()].sort((a,b)=>a.y-b.y)};
        checks.S4 = hasAdjacentLights ? null : 0;
        checks.F1 = stand(first) ? null : 0;
        const loop = [first];
        for (const [dx,dz,count] of [[1,0,rim],[0,-1,2*rim],[-1,0,2*rim],[0,1,2*rim],[1,0,rim]])
            for (let i = 0; i < count; i++) loop.push(add(loop.at(-1),[dx,0,dz]));
        checks.F2 = loop.every(stand) && plan('F2',loop) ? null : 0;
    } else if (task.id === 'T05') {
        for (const [i,district] of group.districts.entries()) {
            const cells = selected.filter((c) => contains(district,c.pos));
            const ids = [1,2,3,4].map((n) => 'R'+(i+1)+'S'+n);
            if (!cells.length) {
                sculptureGeometry.push({district:i+1,hasContinuousBase:false,heightAboveGround:0,grounded:false});
                for (const id of ids) checks[id]=0;
                continue;
            }
            const hasBase = cells.some(({pos:[x,y,z]}) => y===1 && square(x,1,z,platformRadius).every((p) =>
                contains(district,p) && solid(at(p))));
            const height = blockHeight(cells);
            const supported = grounded(cells,at);
            sculptureGeometry.push({district:i+1,hasContinuousBase:hasBase,heightAboveGround:height,grounded:supported});
            checks[ids[1]]=Number(hasBase);
            checks[ids[2]]=Number(hasBase && height >= (large?12:7) && supported);
            const position=[(district.min[0]+district.max[0])/2,1,district.max[2]+1];
            checks[ids[3]]=entryClear && plan(ids[3],floorPath(origin,position),false) ? null : 0;
        }
    } else if (task.freedom === 'free') {
        const perimeter = [];
        for (let n=1-approach; n<approach; n++)
            perimeter.push(local(n,1,approachZ),local(n,1,-approachZ));
        for (let n=1-approachZ; n<approachZ; n++)
            perimeter.push(local(approach,1,n),local(-approach,1,n));
        if (large && Math.max(...[0,1,2].map(extent)) < 28) checks.P1=0;
        const viewing = pathBetween(origin,(p)=>perimeter.some((q)=>key(p)===key(q)),groundSteps,stand);
        const validGround = grounded(selected,at);
        checks.P3 = entryClear && validGround && plan('P3',viewing,false) ? null : 0;
        checks.P4 = Number(siteIntact && entryClear && Boolean(viewing));
        siteIntegrity={evidenceId:'site_P4',...siteFacts,entryClear,hasGroundRoute:Boolean(viewing),southernEntrance:origin};
    } else {
        const occupied = selected.map(({pos}) => pos);
        const spans = [0,2].map(extent);
        const beast = task.id === 'T02';
        const courtyard = () => {
            const radius=large?4:1;
            for (let x=group.bounds.min[0]+radius+1;x<group.bounds.max[0]-radius;x++)
                for (let z=group.bounds.min[2]+radius+1;z<group.bounds.max[2]-radius;z++) {
                if (!square(x,1,z,radius).every(([u,,v]) => solid(at([u,1,v])) &&
                    Array.from({length:PLOT.height-1},(_,i)=>i+2).every((y)=>empty([u,y,v])))) continue;
                if (SIDES.every(([dx,dz]) => occupied.some(([u,h,v]) => h>1 &&
                    (dx ? dx*(u-x)>radius && Math.abs(v-z)<=radius : dz*(v-z)>radius && Math.abs(u-x)<=radius)))) return true;
            }
            return false;
        };
        const [beastLong,beastShort]=task.minimumFootprint??[40,20];
        checks.S1 = beast ? (Math.max(...spans) >= 1.5*Math.min(...spans)
            && (!large || Math.max(...spans)>=beastLong && Math.min(...spans)>=beastShort) ? null : 0)
            : Number(baseSize(selected,large?(task.minimumBase??29):11) && courtyard());
        checks.S2 = beast ? (grounded(selected,at) ? null : 0) : Number(narrows(selected));
        const tops = [];
        for (let feet=blockHeight(selected)+1;feet>=platformHeight;feet--)
            for (let x=group.bounds.min[0]+platformRadius;x<=group.bounds.max[0]-platformRadius;x++)
                for (let z=group.bounds.min[2]+platformRadius;z<=group.bounds.max[2]-platformRadius;z++) {
            const points = square(x,feet,z,platformRadius);
            if (points.every(stand)) tops.push(points);
        }
        if (task.id === 'T02') {
            checks.S3 = 0;
            checks.S4 = tops.length ? null : 0;
            checks.F1 = 0;
            checks.F2 = 0;
            let reachedPlatformBySearch = false;
            for (const pad of tops) {
                const feet = pad[0][1];
                const target = new Set(pad.map(key));
                const route = pathBetween(first,(p)=>target.has(key(p)),steps,(p)=>
                    stand(p) && (key(p)===key(first) || contains(group.bounds,p))
                    && (p[1]===1 || target.has(key(p)) || p[1]===feet
                        || selected.some((c)=>c.pos[0]===p[0] && c.pos[2]===p[2] && c.pos[1]>p[1]+1)));
                if (!route) continue;
                reachedPlatformBySearch = true;
                if (!turnBack(route)) continue;
                checks.S3 = 1;
                checks.F2 = 1;
                if (plan('F1',route)) checks.F1 = null;
                break;
            }
            beastRouteGeometry = {
                evidenceId: 'route_F1', southStart: first, clearHeight: 2,
                platformCandidates: tops.length, reachedPlatformBySearch,
                qualifyingRouteFound: routes.some(route=>route.id==='F1'),
            };
        } else {
            const platform = tops[0];
            platformGeometry = {
                evidenceId: 'platform_S4', requiredSide: platformRadius * 2 + 1,
                minimumHeight: platformHeight - 1, requiredHeadroom: 2, found: Boolean(platform),
                ...(platform ? { minStandingPosition: platform[0], maxStandingPosition: platform.at(-1),
                    heightAboveGround: platform[0][1] - 1 } : {}),
            };
            checks.S3 = 0;
            checks.S4 = Number(platformGeometry.found);
            checks.F1 = 0;
            checks.F2 = 0;
            // Try each order to avoid relying on a single greedy allocation of available paths.
            const orders = (list) => list.length ? list.flatMap((value,i) =>
                orders(list.filter((_,j)=>i!==j)).map((rest)=>[value,...rest])) : [[]];
            let paths = [];
            const triedPlatforms = new Set();
            for (const pad of tops) {
                if (triedPlatforms.has(key(pad[0]))) continue;
                const platform = [pad[0]];
                const target = new Set([key(pad[0])]);
                for (let i=0;i<platform.length;i++) for (const point of groundSteps(platform[i])) {
                    if (!contains(group.bounds,point.map((value,axis)=>axis===1?value-1:value)) || !stand(point) || target.has(key(point))) continue;
                    target.add(key(point)); platform.push(point);
                }
                for (const point of platform) triedPlatforms.add(key(point));
                let found = false;
                for (const order of orders([0,1,2,3])) {
                    const used = new Set(), candidates=[];
                    for (const index of order) {
                        const [dx,dz] = SIDES[index];
                        const start = local(dx*approach,1,dz*approachZ);
                        const path = pathBetween(start,(p)=>target.has(key(p)),steps,(p)=>
                            stand(p) && !used.has(key(p)) && (key(p)===key(start) || contains(group.bounds,p)));
                        if (!path) break;
                        candidates[index]=path;
                        for (const position of path.slice(0,-1)) used.add(key(position));
                    }
                    if (candidates[0] && candidates[1] && candidates[2] && candidates[3]) {
                        paths=candidates;
                        found=true;
                        break;
                    }
                }
                if (found) break;
            }
            if (paths.length === 4) {
                checks.S3 = 1;
                checks.F1 = null;
                checks.F2 = null;
                paths.forEach((path,i) => plan('side' + i,path));
            }
        }
    }
    return finish();
}

export function addWalking(rules, walking) {
    const planned = new Set(rules.routes.map(route=>route.id));
    for (const [id,status] of Object.entries(walking.checks)) {
        if (!planned.has(id) || id.startsWith('side') || ![0,1,null].includes(status)) continue;
        if (id in rules.checks) rules.checks[id] = status;
    }
    const combined = (a,b) => a===0 || b===0 ? 0 : a===1 && b===1 ? 1 : null;
    if (planned.has('side0')) {
        rules.checks.F1=combined(walking.checks.side0,walking.checks.side2);
        rules.checks.F2=combined(walking.checks.side1,walking.checks.side3);
    }
    rules.walking = walking;
    return rules;
}
