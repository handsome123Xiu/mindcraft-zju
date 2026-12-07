import { contains } from './rules.js';
import { hasSharedSeparators, siteLayout, toWorld, trialBounds } from './tasks.js';

const key=pos=>pos.join(',');
const properties=cell=>Object.entries(cell.properties??{}).sort(([a],[b])=>a.localeCompare(b));
const matches=(a,b)=>Boolean(a&&b&&a.block===b.block&&JSON.stringify(properties(a))===JSON.stringify(properties(b)));

function minecraftState(cell) {
    const props=properties(cell);
    if(!/^[a-z0-9_]+$/.test(cell.block)||props.some(([k,v])=>!/^[a-z0-9_]+$/.test(k)||!/^[a-z0-9_.-]+$/.test(String(v))))
        throw new Error('正式作品含无法安全写入展示园的方块状态');
    return 'minecraft:'+cell.block+(props.length?'['+props.map(([k,v])=>k+'='+v).join(',')+']':'');
}

export function exhibitPlan(task,job,evidence,baseline) {
    const group=siteLayout(task,job.preset)[evidence.officialGroup];
    const area=hasSharedSeparators(task.layout)?siteLayout(task,'pipeline')[0].bounds:trialBounds(task,'pipeline');
    const expected=new Map(), commands=[];
    if(!group) return {area,expected,commands,matches};
    const before=new Map(baseline.cells.map(c=>[key(c.pos),c]));
    const [cx,cz]=group.center;
    for(const cell of evidence.world.cells) {
        if(cell.pos[1]<1||!contains(group.bounds,cell.pos)||matches(cell,before.get(key(cell.pos)))) continue;
        const pos=[cell.pos[0]-cx,cell.pos[1],cell.pos[2]-cz];
        if(!contains(area,pos)) throw new Error('正式作品超出展示区');
        expected.set(key(pos),{...cell,pos});
    }
    const ordered=[...expected.values()].sort((a,b)=>a.pos[1]-b.pos[1]||a.pos[2]-b.pos[2]||a.pos[0]-b.pos[0]);
    const remaining=new Map(ordered.map(cell=>[key(cell.pos),minecraftState(cell)]));
    for(const {pos} of ordered) {
        const [x,y,z]=pos;
        const state=remaining.get(key(pos));
        if(!state)continue;
        let endX=x,endZ=z;
        while(remaining.get(key([endX+1,y,z]))===state) endX++;
        const columns=Array.from({length:endX-x+1},(_,i)=>x+i);
        while(columns.every(v=>remaining.get(key([v,y,endZ+1]))===state))endZ++;
        for(const v of columns) for(let u=z;u<=endZ;u++)remaining.delete(key([v,y,u]));
        commands.push('fill '+toWorld(pos,job.plot.exhibit).join(' ')+' '+
            toWorld([endX,y,endZ],job.plot.exhibit).join(' ')+' '+state+' replace minecraft:air');
    }
    return {area,expected,commands,matches};
}
