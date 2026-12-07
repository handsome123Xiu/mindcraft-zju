import { createCanvas } from 'canvas';
import { siteLayout } from './tasks.js';
import { contains } from './rules.js';

function color(name) {
    if (name.includes('gold')) return '#ffd048';
    if (name.includes('sand')) return '#dec492';
    if (name.includes('quartz')) return '#e6ded0';
    if (name.includes('glass')) return '#95c9d0';
    if (name.includes('lantern') || name.includes('glowstone')) return '#ffe19b';
    if (name.includes('white')) return '#eee9df';
    if (name.includes('black')) return '#393336';
    if (name.includes('terracotta')) return '#bd7959';
    if (name.includes('wood') || name.includes('planks') || name.includes('log')) return '#906442';
    if (name.includes('copper')) return '#619c85';
    return '#aca596';
}

// Deterministic voxel views, rather than a Minecraft client screenshot.
export function renderEvidence(snapshot, task, preset, selected = 0) {
    const group = siteLayout(task,preset)[selected];
    if (!group) return [];
    const large = task.scale === 'large';
    const range = large?30:17;
    const specs = task.id === 'T05'
        ? [[0,0,large?44:25,0.55], ...group.districts.map(({min,max})=>
            [(min[0]+max[0])/2-group.center[0],(min[2]+max[2])/2-group.center[1],large?14:8,0.55])]
        : [[0,0,range,0.07],[0,0,range,0.69],[0,0,range,3.85],...(task.id==='T06'?[[0,0,range,2.30]]:[])];
    return specs.map(([ox,oz,r,angle],i)=>{
        const canvas=createCanvas(960,800);
        const context=canvas.getContext('2d');
        const cx=group.center[0]+ox, cz=group.center[1]+oz;
        const shown=snapshot.cells.filter((c)=>c.pos[1]>0 && contains(group.bounds,c.pos)
            && Math.abs(c.pos[0]-cx)<=r && Math.abs(c.pos[2]-cz)<=r);
        const height=shown.reduce((maximum,c)=>Math.max(maximum,c.pos[1]),0);
        const zoom=Math.min(20,880/(2*r*1.46),height?450/(height+r*0.75):20);
        const cos=Math.cos(angle), sin=Math.sin(angle);
        const project=(x,y,z)=>{
            const dx=x-cx,dz=z-cz;
            return [480+(dx*cos-dz*sin)*zoom,535+(dx*sin+dz*cos)*zoom*0.53-y*zoom];
        };
        const poly=(coords,fill,outline)=>{
            context.beginPath();
            coords.forEach((point,n)=>{
                const [x,y]=project(...point);
                if(n) context.lineTo(x,y); else context.moveTo(x,y);
            });
            context.closePath();
            context.fillStyle=fill;
            context.fill();
            if(outline) {
                context.strokeStyle=outline;
                context.stroke();
            }
        };
        context.fillStyle='#f4ead7';
        context.fillRect(0,0,960,800);
        poly([[cx-r,0,cz-r],[cx+r,0,cz-r],[cx+r,0,cz+r],[cx-r,0,cz+r]],'#e2c799');
        const depths=({pos:[x,y,z]})=>x*sin+z*cos+y*0.04;
        shown.sort((a,b)=>depths(a)-depths(b)||a.pos[1]-b.pos[1]);
        for(const {pos:[x,y,z], block} of shown) {
            const fill=color(block);
            const outline='#4e382625';
            const a=x+(sin>0?1:0),b=z+(cos>0?1:0);
            poly([[a,y-1,z],[a,y-1,z+1],[a,y,z+1],[a,y,z]],fill,outline);
            poly([[x,y-1,b],[x+1,y-1,b],[x+1,y,b],[x,y,b]],fill,outline);
            poly([[x,y,z],[x+1,y,z],[x+1,y,z+1],[x,y,z+1]],fill,outline);
        }
        return {id:'view_'+String(i+1).padStart(2,'0'),data:canvas.toBuffer('image/png')};
    });
}
