import { createRequire } from 'node:module';
import vec3 from 'vec3';
import { siteLayout } from './tasks.js';
import { contains } from './rules.js';

const require = createRequire(import.meta.url);
const VERSION = '1.21.4'; // Most recent 1.21 texture atlas bundled with prismarine-viewer.
const { Vec3 } = vec3;
const WIDTH = 960;
const HEIGHT = 800;

export function fixedViews(task, group = siteLayout(task,'pipeline')[0]) {
    const large = task.scale === 'large';
    if (task.id === 'T05')
        return [[0,0,large?47:28,0.61], ...group.districts.map(({min,max}) =>
            [(min[0]+max[0])/2-group.center[0],(min[2]+max[2])/2-group.center[1],large?23:13,0.61])];
    const distance = large ? 45 : 25;
    return [[0,0,distance,0],[0,0,distance,0.65],[0,0,distance,3.80], ...(task.id === 'T06' ? [[0,0,distance,2.25]] : [])];
}

export async function renderMinecraftFrames(snapshot, task, preset, selected = 0) {
    const group = siteLayout(task,preset)[selected];
    if (!group) return [];
    const viewerRequire = createRequire(require.resolve('prismarine-viewer/package.json'));
    const THREE = require('three');
    const { createCanvas, loadImage } = require('node-canvas-webgl/lib');
    const { World } = viewerRequire('./viewer/lib/world');
    const { getSectionGeometry } = viewerRequire('./viewer/lib/models');
    const blockStates = viewerRequire('./public/blocksStates/' + VERSION + '.json');
    const registry = viewerRequire('prismarine-registry')(VERSION);
    const Chunk = viewerRequire('prismarine-chunk')(VERSION);
    const Block = viewerRequire('prismarine-block')(VERSION);
    const biome = registry.biomesByName.desert.id;
    const canvas = createCanvas(WIDTH,HEIGHT);
    const gl = canvas.getContext('webgl',{preserveDrawingBuffer:true,antialias:true,alpha:false});
    if (!gl) throw new Error('无法初始化用于 Minecraft 定机位截图的 WebGL');
    const previousWindow = globalThis.window;
    globalThis.window ??= { requestAnimationFrame: (fn) => setTimeout(fn,16), cancelAnimationFrame: clearTimeout };
    let renderer;
    try {
        renderer = new THREE.WebGLRenderer({canvas,context:gl,preserveDrawingBuffer:true});
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
    }
    renderer.setSize(WIDTH,HEIGHT,false);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xc8e2f8);
    scene.add(new THREE.AmbientLight(0xffffff,0.55));
    const sun = new THREE.DirectionalLight(0xfff5df,0.65);
    sun.position.set(-25,42,30);
    scene.add(sun);
    const geometries = [];
    const material = new THREE.MeshLambertMaterial({vertexColors:true,transparent:true,alphaTest:0.1});
    try {
        const atlas = await loadImage(viewerRequire.resolve('./public/textures/' + VERSION + '.png'));
        material.map = new THREE.CanvasTexture(atlas);
        material.map.magFilter = THREE.NearestFilter;
        material.map.minFilter = THREE.NearestFilter;
        material.map.flipY = false;
        const world = new World(VERSION);
        const [cx,cz] = group.center;
        const columns = new Map();
        const states = new Map();
        const insert = (x,y,z,id) => {
            const X=Math.floor(x/16)*16,Z=Math.floor(z/16)*16;
            const key=X+','+Z;
            let entry=columns.get(key);
            if (!entry) {
                entry={x:X,z:Z,chunk:new Chunk({minY:0,worldHeight:256})};
                columns.set(key,entry);
            }
            const pos=new Vec3(x-X,y,z-Z);
            entry.chunk.setBlockStateId(pos,id);
            entry.chunk.setBiome(pos,biome);
        };
        const sand=registry.blocksByName.sand.defaultState;
        for (let x=group.bounds.min[0]-3;x<=group.bounds.max[0]+3;x++)
            for (let z=group.bounds.min[2]-3;z<=group.bounds.max[2]+3;z++) insert(x,1,z,sand);
        let top=0;
        for (const {pos,block,properties} of snapshot.cells) {
            if (pos[1]<1 || !contains(group.bounds,pos)) continue;
            const cacheKey=block+' '+JSON.stringify(properties??{});
            let id=states.get(cacheKey);
            if (id==null) {
                const type=registry.blocksByName[block];
                if (!type) throw new Error('固定截图资源缺少方块模型：'+block);
                id=properties && Object.keys(properties).length
                    ? Block.fromProperties(block,properties,biome).stateId : type.defaultState;
                states.set(cacheKey,id);
            }
            insert(pos[0],pos[1]+1,pos[2],id);
            top=Math.max(top,pos[1]);
        }
        for (const {x,z,chunk} of columns.values()) world.addColumn(x,z,chunk.toJson());
        for (const {x,z} of columns.values()) for (let y=0;y<=top+1;y+=16) {
            const data = getSectionGeometry(x,y,z,world,blockStates);
            if (!data.positions.length) continue;
            const geometry = new THREE.BufferGeometry();
            for (const [name, values, size] of [
                ['position',data.positions,3], ['normal',data.normals,3], ['color',data.colors,3], ['uv',data.uvs,2],
            ]) geometry.setAttribute(name,new THREE.BufferAttribute(values,size));
            geometry.setIndex(data.indices);
            geometries.push(geometry);
            const mesh = new THREE.Mesh(geometry,material);
            mesh.position.set(data.sx,data.sy,data.sz);
            scene.add(mesh);
        }
        return fixedViews(task,group).map(([ox,oz,distance,yaw],index)=>{
            const x=cx+ox,z=cz+oz;
            const camera=new THREE.PerspectiveCamera(index===0 && task.id==='T05'?63:62,WIDTH/HEIGHT,0.1,500);
            const elevation=task.id==='T05' && index===0?1.18:0.77;
            const d=distance*(index===0 && task.id==='T05'?1.55:1.7);
            const targetY=task.scale==='large'?Math.max(6,top*0.48):task.id==='T05'?6:8;
            camera.position.set(x+Math.sin(yaw)*d*Math.cos(elevation), targetY+d*Math.sin(elevation),
                z+Math.cos(yaw)*d*Math.cos(elevation));
            camera.lookAt(x,targetY,z);
            renderer.render(scene,camera);
            return { id:'view_'+String(index+1).padStart(2,'0'), data:canvas.toBuffer('image/png') };
        });
    } finally {
        for (const geometry of geometries) geometry.dispose();
        material.map?.dispose();
        material.dispose();
        renderer.dispose();
        gl.getExtension('STACKGL_destroy_context')?.destroy();
    }
}
