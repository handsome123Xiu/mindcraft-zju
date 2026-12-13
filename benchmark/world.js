import mineflayer from 'mineflayer';
import vec3 from 'vec3';
import pathfinder from 'mineflayer-pathfinder';
import { setTimeout as delay } from 'node:timers/promises';
import { PLOT, toWorld, trialBounds } from './tasks.js';
import { plotBounds, validateOrigin } from './plots.js';
import { FOUNDATION_BLOCK, PARK_GROUND, foundationOperations } from './park.js';
import { createWalkingNavigation } from '../src/building/navigation.js';
import { isSpectator } from '../src/building/mineflayer-world.js';

const { Vec3 } = vec3;
export { isSpectator, validateOrigin };
export const AIR = new Set(['air', 'cave_air', 'void_air']);
const PLANTS = new Set(['cactus', 'cactus_flower', 'dead_bush', 'grass', 'short_grass', 'tall_grass', 'short_dry_grass', 'tall_dry_grass', 'bush', 'firefly_bush', 'fern', 'large_fern', 'leaf_litter', 'vine']);
const FLUIDS = new Set(['lava','water']);
const FIRES = new Set(['fire','soul_fire']);
const clearable = (block) => PLANTS.has(block) || FLUIDS.has(block) || FIRES.has(block);
const MAX_CLEAR_HEIGHT = 48;

export function observerColumns(origin, commands, area) {
    const columns = new Map();
    const add = (x1,z1,x2,z2) => {
        for (let x=Math.floor(Math.min(x1,x2)/16);x<=Math.floor(Math.max(x1,x2)/16);x++)
            for (let z=Math.floor(Math.min(z1,z2)/16);z<=Math.floor(Math.max(z1,z2)/16);z++)
                columns.set(x+','+z,[x,z]);
    };
    if (area&&!commands) {
        add(origin[0]+area.min[0],origin[2]+area.min[2],origin[0]+area.max[0],origin[2]+area.max[2]);
    } else if (!commands) {
        add(origin[0]-49,origin[2]-49,origin[0]+48,origin[2]+48);
    } else for (const command of commands) {
        const fill=/^fill (-?\d+) -?\d+ (-?\d+) (-?\d+) -?\d+ (-?\d+) /.exec(command);
        const point=/^(?:setblock|execute if block) (-?\d+) -?\d+ (-?\d+) /.exec(command);
        if (fill) add(...fill.slice(1).map(Number));
        else if (point) add(Number(point[1]),Number(point[2]),Number(point[1]),Number(point[2]));
        else throw new Error('无法判定园景命令的区块范围');
    }
    return [...columns.values()];
}

export function assertParkSurface({origin,cells}) {
    const ground=cells.filter(({pos:[x,y,z]})=>y===0&&x>=-48&&x<=47&&z>=-48&&z<=47);
    if (ground.some(({block})=>block==='sand')) return;
    const blocks=[...new Set(ground.map(({block})=>block))].slice(0,5).join('、');
    throw new Error('公园布景暂停：首个工地 '+origin.join(',')+' 的 Y='+origin[1]+' 没有沙面（实测 '+(blocks||'无区块数据')+'）。请检查是否已打开沙漠超平坦世界，以及地表 Y 是否正确。');
}

export function detectSandHeight(readBlock, [x,,z], minY, maxY) {
    const counts=new Map();
    for (const dx of [-12,0,12]) for (const dz of [-12,0,12]) {
        for (let y=maxY;y>=minY;y--) {
            const name=readBlock([x+dx,y,z+dz]);
            if (!name) break;
            if (AIR.has(name)||PLANTS.has(name)||FIRES.has(name)) continue;
            if (name==='sand') counts.set(y,(counts.get(y)??0)+1);
            break;
        }
    }
    return [...counts].find(([y,samples])=>samples>=5&&y>=-63&&y<=290)?.[0];
}

export function inPlot(position, origin, maxHeight = PLOT.height, area=trialBounds()) {
    return [0,2].every(i=>position[i]>=origin[i]+area.min[i]-0.3&&position[i]<=origin[i]+area.max[i]+1.3)
        && position[1] + 1.8 >= origin[1] && position[1] <= origin[1] + maxHeight + 1;
}

export function parkBaselineConflict(cells,origin,fixedBlocks=[]) {
    const expected=new Map(fixedBlocks.map(({pos,block})=>[pos.map((n,i)=>n-origin[i]).join(','),block]));
    for(const cell of cells) {
        const key=cell.pos.join(',');
        if(cell.pos[1]===0) {
            if(!PARK_GROUND.includes(cell.block)) return cell;
        } else if(expected.get(key)!==cell.block) return cell;
        else expected.delete(key);
    }
    if(expected.size) {
        const [key,block]=expected.entries().next().value;
        return {pos:key.split(',').map(Number),block:'缺少园区固定方块 '+block};
    }
}

export function planClearance(cells, allowGeneratedStructures, groundBlock='sand') {
    const offSurface = cells.filter((c) => c.pos[1] > 0);
    const unknown = offSurface.find((c) => !clearable(c.block));
    const uneven = cells.find((c) => c.pos[1] === 0 && c.block !== groundBlock);
    if (!allowGeneratedStructures && (unknown || uneven)) {
        const first = unknown ?? uneven;
        const error = new Error('布场暂停：' + first.pos.join(',') + ' 处存在 ' + first.block + '，无法确认来源或地表不为沙地');
        error.retryableSetup = true;
        throw error;
    }
    const boundary = offSurface.find(({ pos, block }) => !clearable(block)
        && (pos[0] === -48 || pos[0] === 47 || pos[2] === -48 || pos[2] === 47 || pos[1] === MAX_CLEAR_HEIGHT));
    if (boundary) {
        const error = new Error('布场暂停：疑似跨界结构，边界方块 ' + boundary.pos.join(',') + ' ' + boundary.block);
        error.retryableSetup = true;
        throw error;
    }
    return { remove: offSurface, restoreSand: Boolean(uneven) };
}

export function foundationCommands({min,max}, readBlock) {
    const [x0,y,z0]=min;
    const [x1,,z1]=max;
    const above=new Map();
    const below=new Set();
    for (let x=x0;x<=x1;x++) for (let z=z0;z<=z1;z++) {
        const raw=readBlock(x,y-1,z);
        if (FLUIDS.has(raw)) below.add(raw);
        for (let h=y;h<=y+PLOT.height;h++) {
            const block=readBlock(x,h,z);
            if (!block) throw new Error(`地基区块未加载 ${x},${h},${z}`);
            if (AIR.has(block) || (h===y&&block===FOUNDATION_BLOCK)) continue;
            if (!clearable(block))
                throw Object.assign(new Error(`铺设暂停：${x},${h},${z} 有 ${block}，超出可清理的植被、流体与火焰范围`),{retryableSetup:true});
            const span=above.get(block)??[h,h];
            span[0]=Math.min(span[0],h);
            span[1]=Math.max(span[1],h);
            above.set(block,span);
        }
    }
    const commands=[];
    for (const block of below)
        commands.push(`fill ${x0} ${y-1} ${z0} ${x1} ${y-1} ${z1} minecraft:${FOUNDATION_BLOCK} replace minecraft:${block}`);
    const maxLayers=Math.floor(32768/((x1-x0+1)*(z1-z0+1)));
    for (const [block,[lo,hi]] of above) for (let h=lo;h<=hi;h+=maxLayers)
        commands.push(`fill ${x0} ${h} ${z0} ${x1} ${Math.min(hi,h+maxLayers-1)} ${z1} minecraft:air replace minecraft:${block}`);
    commands.push(`fill ${x0} ${y} ${z0} ${x1} ${y} ${z1} minecraft:${FOUNDATION_BLOCK}`);
    return commands;
}

export async function connectObserver(settings, port, signal) {
    signal?.throwIfAborted();
    const bot = mineflayer.createBot({
        username: 'BenchObserver', host: settings.host, port,
        version: settings.minecraft_version, auth: settings.auth, viewDistance: 10, checkTimeoutInterval: 30000,
    });
    bot.on('error', () => {});
    let spawnPosition;
    bot._client.on('spawn_position',({location})=>{
        if (location && [location.x,location.y,location.z].every(Number.isSafeInteger))
            spawnPosition=[location.x,location.y,location.z];
    });
    bot.loadPlugin(pathfinder.pathfinder);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('Minecraft 观察员连接超时')), 15000);
        const aborted = () => finish(signal.reason);
        const spawned = () => finish();
        const ended = (reason) => finish(new Error('Minecraft 观察员断开：' + String(reason)));
        function finish(error) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', aborted);
            bot.off('spawn', spawned);
            bot.off('error', finish);
            bot.off('end', ended);
            if (error) {
                bot.end();
                reject(error);
            } else resolve();
        }
        bot.once('spawn', spawned);
        bot.once('error', finish);
        bot.once('end', ended);
        signal?.addEventListener('abort', aborted, { once: true });
    });

    let ended = false;
    let commandError;
    const submissions = [];
    bot.on('end', () => { ended = true; });
    bot.on('messagestr', (message) => {
        if (/unknown or incomplete command|incorrect argument|permission|not allowed|not loaded|outside of the world|未知或不完整|没有权限|未加载|未载入/i.test(message))
            commandError = message;
    });
    const recordSubmission = (actor, text) => {
        try {
            const value = JSON.parse(text).submission;
            if (typeof value?.actor === 'string') submissions.push({ actor, selected: value.actor });
        } catch {
            // Regular chat isn't a formal submission.
        }
    };
    bot.on('chat', recordSubmission);
    bot.on('whisper', recordSubmission);

    function assertLive() {
        if (ended) throw new Error('Minecraft 连接已断开');
    }
    async function command(text) {
        assertLive();
        if (!text.startsWith('/') || /[\r\n]/.test(text)) throw new Error('无效评测命令');
        commandError = null;
        bot.chat(text);
        await delay(200);
        assertLive();
        if (commandError) throw new Error('Minecraft 拒绝命令：' + commandError);
    }
    const blockAt = (local, origin) => bot.blockAt(new Vec3(...toWorld(local, origin)));
    async function moveObserver(origin, {commands,area}={}) {
        // A spectator arriving in untouched terrain may not generate the surrounding chunks.
        await command('/gamemode creative @s');
        const ground = toWorld([0.5, 1, 0.5], origin);
        const columns=observerColumns(origin,commands,area);
        const unloaded=()=>columns.filter(([x,z])=>!bot.world.getColumn(x,z));
        await command('/tp @s ' + ground.join(' '));
        let deadline = Date.now() + 12000;
        let retried = false;
        for (;;) {
            signal?.throwIfAborted();
            assertLive();
            const at = bot.entity.position;
            const arrived=Math.hypot(at.x-ground[0],at.z-ground[2])<1;
            const missing=unloaded();
            if (arrived && !missing.length) break;
            if (Date.now() >= deadline) {
                if (!retried && arrived && missing.length) {
                    retried=true;
                    const [x,z]=missing[0];
                    await command('/tp @s '+[x*16+8.5,ground[1],z*16+8.5].join(' '));
                    await delay(1000);
                    await command('/tp @s '+ground.join(' '));
                    deadline=Date.now()+18000;
                    continue;
                }
                const detail=arrived?'已到达，尚缺 '+missing.length+'/'+columns.length+' 个区块（'+missing.slice(0,6).map((p)=>p.join(',')).join(' / ')+'）'
                    :'传送未确认，当前位置 '+at.toArray().map(Math.floor).join(',');
                throw Object.assign(new Error('观察员待就绪：'+detail+'；目标 '+ground.map(Math.floor).join(',')), {retryableSetup:true});
            }
            await delay(150);
        }
        await command('/gamemode spectator @s');
        await command('/tp @s ' + toWorld([0.5, 58, 0.5], origin).join(' '));
    }
    function scan(origin, from, to, ring = 0, area=trialBounds()) {
        assertLive();
        const cells = [];
        const position = new Vec3(0, 0, 0);
        for (let x = area.min[0]-ring; x <= area.max[0]+ring; x++)
            for (let z = area.min[2]-ring; z <= area.max[2]+ring; z++)
                for (let y = from; y <= to; y++) {
                    position.set(origin[0] + x, origin[1] + y, origin[2] + z);
                    const block = bot.blockAt(position, false);
                    if (!block) throw new Error('试验区域未加载 ' + position.toString());
                    if (y !== 0 && AIR.has(block.name)) continue;
                    cells.push({ pos: [x, y, z], block: block.name, properties: block.getProperties(), solid: block.boundingBox === 'block' });
                }
        return cells;
    }
    const players = () => Object.entries(bot.players).filter(([, p]) => p.entity?.position)
        .map(([name, p]) => ({ name, position: p.entity.position.toArray(), gamemode: p.gamemode }));
    async function notice(text) {
        await command('/tellraw @a ' + JSON.stringify({ text: '[Benchmark] ' + text, color: 'yellow' }));
    }
    function occupants(origin,area) {
        return players().filter((p) => p.name !== bot.username && !isSpectator(p) &&
            inPlot(p.position, origin, MAX_CLEAR_HEIGHT,area));
    }
    async function requireEmpty(origin,area) {
        const people = occupants(origin,area);
        if (!people.length) return;
        const text = '布场暂停，请移出试验区：' + people.map((p) =>
            p.name + ' @ ' + p.position.map(Math.floor).join(',')).join('、');
        await notice(text);
        throw Object.assign(new Error(text), { retryableSetup: true });
    }
    function capture(origin,area) {
        return { id: 'world', origin, dimension: bot.game.dimension, capturedAt: new Date().toISOString(), cells: scan(origin, 0, PLOT.height+2, area?0:1,area) };
    }
    async function prepareFoundation(bounds, beforeWrite=async()=>{}) {
        const cursor=new Vec3(0,0,0);
        const readBlock=(x,y,z)=>{
            cursor.set(x,y,z);
            return bot.blockAt(cursor,false)?.name;
        };
        for (const text of foundationCommands(bounds,readBlock)) {
            signal?.throwIfAborted();
            await beforeWrite();
            await command('/'+text);
        }
        const [x0,y,z0]=bounds.min;
        const [x1,,z1]=bounds.max;
        for (let x=x0;x<=x1;x++) for (let z=z0;z<=z1;z++) {
            if (readBlock(x,y,z)!==FOUNDATION_BLOCK)
                throw Object.assign(new Error(`地基校验未通过 ${x},${y},${z}`),{retryableSetup:true});
        }
    }
    const placements = (cells) => cells.filter((cell) => cell.pos[1] > 0);
    const showPosition = (pos, origin) => toWorld(pos, origin).join(' ');
    const prep = async (origin, options, area, fixedBlocks) => {
        const started = Date.now();
        signal?.throwIfAborted();
        validateOrigin(origin);
        await command('/gamemode spectator @s');
        if (bot.game.dimension !== 'overworld') throw new Error('评测须在主世界执行');
        await moveObserver(origin,{area});
        await requireEmpty(origin,area);
        if(area) {
            const bounds={min:toWorld(area.min,origin),max:toWorld(area.max,origin)};
            if(!options.decoratePark)
                for (const {foundation} of foundationOperations(bounds))
                    await prepareFoundation(foundation,()=>requireEmpty(origin,area));
            let conflict=parkBaselineConflict(scan(origin,0,MAX_CLEAR_HEIGHT,0,area),origin,fixedBlocks);
            if (options.decoratePark && conflict?.block.startsWith('缺少园区固定方块 ')) {
                for (const {pos,block} of fixedBlocks) {
                    if (block!=='cut_sandstone') continue;
                    const local=pos.map((value,axis)=>value-origin[axis]);
                    const current=blockAt(local,origin)?.name;
                    if (!AIR.has(current)) continue;
                    await requireEmpty(origin,area);
                    const coordinate=pos.join(' ');
                    await command('/execute if block '+coordinate+' minecraft:'+current+' run setblock '+coordinate+' minecraft:'+block);
                }
                conflict=parkBaselineConflict(scan(origin,0,MAX_CLEAR_HEIGHT,0,area),origin,fixedBlocks);
            }
            if(conflict) throw Object.assign(new Error('工地基线校验失败 '+showPosition(conflict.pos,origin)+' '+conflict.block),{retryableSetup:true});
            return {baseline:capture(origin,area),clearance:{bounds,cleared:0,materials:{},preparedByPark:options.decoratePark}};
        }
        const groundBlock=options.layeredGround?FOUNDATION_BLOCK:'sand';
        if (options.layeredGround&&!options.decoratePark) {
            const naturalGround=toWorld([0,-1,0],origin);
            assertParkSurface({origin:naturalGround,cells:scan(naturalGround,0,0)});
            for (const {foundation} of foundationOperations(plotBounds(origin)))
                await prepareFoundation(foundation,()=>requireEmpty(origin));
        }
        const cells = scan(origin, 0, MAX_CLEAR_HEIGHT);
        const clearance = planClearance(cells, options.allowGeneratedStructures, groundBlock);
        // Clear only surveyed obstructions. The opt-in applies to dedicated pristine terrain.
        if (clearance.remove.length || clearance.restoreSand) {
            const byColumn = new Map();
            for (const { pos: [x,y,z] } of clearance.remove) {
                const key = x + ',' + z;
                const item = byColumn.get(key) ?? { x, z, lo: y, hi: y };
                item.lo = Math.min(item.lo, y);
                item.hi = Math.max(item.hi, y);
                byColumn.set(key, item);
            }
            if (options.allowGeneratedStructures && byColumn.size > 60 && clearance.remove.some(({block})=>!clearable(block))) {
                // On an explicitly designated fresh plot, clear in slices below the vanilla fill limit.
                const levels = clearance.remove.map((cell) => cell.pos[1]);
                let top = 1;
                for (const level of levels) top = Math.max(top, level);
                for (let y = 1; y <= top; y += 3) {
                    signal?.throwIfAborted();
                    await requireEmpty(origin);
                    await command('/fill ' + showPosition([-48, y, -48], origin)
                        + ' ' + showPosition([47, Math.min(y + 2, top), 47], origin) + ' air');
                }
            } else {
                for (const { x, z, lo, hi } of byColumn.values()) {
                    signal?.throwIfAborted();
                    await requireEmpty(origin);
                    await command('/fill ' + showPosition([x, lo, z], origin)
                        + ' ' + showPosition([x, hi, z], origin) + ' air');
                }
            }
            if (clearance.restoreSand) {
                signal?.throwIfAborted();
                await requireEmpty(origin);
                await command('/fill ' + showPosition([-48, 0, -48], origin)
                    + ' ' + showPosition([47, 0, 47], origin) + ' ' + groundBlock);
            }
        }
        const verified = scan(origin, 0, MAX_CLEAR_HEIGHT);
        const residue = verified.find(({ pos, block }) => pos[1] > 0 || block !== groundBlock);
        if (residue) throw Object.assign(new Error('布场校验失败 ' + showPosition(residue.pos, origin) + ' ' + residue.block),{retryableSetup:true});
        return {
            baseline: capture(origin),
            clearance: {
                bounds: plotBounds(origin), cleared: clearance.remove.length,
                materials: Object.fromEntries([...new Set(clearance.remove.map((c) => c.block))]
                    .map((block) => [block, clearance.remove.filter((c) => c.block === block).length])),
                restoredSand: clearance.restoreSand, seconds: (Date.now() - started) / 1000,
                assumedNatural: options.allowGeneratedStructures,
            },
        };
    };

    async function walkRoutes(routes, origin, maxMs = 70000) {
        const moves = new pathfinder.Movements(bot);
        moves.canDig = false;
        moves.allow1by1towers = false;
        moves.allowParkour = false;
        moves.canOpenDoors = false;
        moves.scafoldingBlocks = [];
        const walk = createWalkingNavigation(bot, { timeoutMs: 11000, stuckMs: 3000 });
        const checks = {};
        const details = [];
        const deadline = Date.now() + maxMs;
        if (!routes.length) return { checks, details };
        const teleport = (position) => command('/tp @s ' + showPosition([
            position[0] + 0.5, position[1], position[2] + 0.5,
        ], origin) + ' 0 0');
        bot.physicsEnabled = false;
        bot.clearControlStates();
        await teleport(routes[0].points[0]);
        await command('/gamemode adventure @s');
        bot.entity.velocity.set(0,0,0);
        bot.pathfinder.setMovements(moves);
        try {
            for (const route of routes) {
                if (Date.now() >= deadline) {
                    checks[route.id] = null;
                    details.push({ id: route.id, reason: '验收时间不足' });
                    continue;
                }
                const [first, ...goals] = route.points;
                bot.physicsEnabled = false;
                await teleport(first);
                bot.entity.velocity.set(0,0,0);
                bot.physicsEnabled = true;
                const trail = [];
                const track = () => trail.push(bot.entity.position.toArray().map((v, i) => v - origin[i]));
                bot.on('physicsTick', track);
                let reached = true;
                try {
                    for (const goal of goals) {
                        if (Date.now() >= deadline) { reached = null; break; }
                        if (!(await walk(new pathfinder.goals.GoalBlock(...toWorld(goal, origin))))) {
                            reached = false;
                            break;
                        }
                    }
                } catch {
                    assertLive();
                    reached = null;
                } finally {
                    bot.off('physicsTick', track);
                    bot.pathfinder.setGoal(null);
                    bot.physicsEnabled = false;
                }
                if (reached && route.corridor) {
                    const allowed = new Set(route.corridor.map((point) => point.join(',')));
                    if (trail.some(([x,y,z]) => {
                        const bx = Math.floor(x), by = Math.floor(y + 0.01), bz = Math.floor(z);
                        return !allowed.has([bx, by, bz].join(',')) && !allowed.has([bx, by - 1, bz].join(','));
                    })) reached = false;
                }
                checks[route.id] = reached == null ? null : Number(reached);
                details.push({ id: route.id, reached, goals: route.points, trail });
            }
        } finally {
            bot.physicsEnabled = false;
            await command('/gamemode spectator @s');
            await moveObserver(origin);
        }
        return { checks, details };
    }

    return {
        bot, command, capture, moveObserver, players, notice, submissions, walkRoutes, prepare: prep, prepareFoundation,
        async worldSpawn() {
            const deadline=Date.now()+5000;
            while (!spawnPosition && Date.now()<deadline) {
                signal?.throwIfAborted();
                assertLive();
                await delay(100);
            }
            if (bot.game.dimension!=='overworld' || !spawnPosition)
                throw new Error('未读到主世界出生点，请确认 LAN 世界已进入主世界，或手动指定首格坐标');
            return spawnPosition;
        },
        async sandGroundNear(spawn) {
            const minY=bot.game.minY??-64;
            const maxY=minY+(bot.game.height??384)-1;
            const [x,spawnY,z]=spawn;
            const hint=Math.max(minY,Math.min(maxY-1,spawnY-1));
            await moveObserver([x,hint,z]);
            const y=detectSandHeight((pos)=>bot.blockAt(new Vec3(...pos),false)?.name,spawn,minY,maxY);
            if (y==null) throw new Error('出生点附近未检测到统一沙面。请打开沙漠超平坦世界，或关闭自动选址后填写已确认的坐标和沙面 Y。');
            return y;
        },
        async announce(job, origin, area) {
            const bounds = area?{min:toWorld(area.min,origin),max:toWorld(area.max,origin)}:plotBounds(origin);
            await notice(job.taskId + ' / ' + job.preset + '，工地 ' + bounds.min.join(',') + ' 至 ' + bounds.max.join(',') + '。请在边界外观察。');
        },
        changedBlocks(origin,area,exhibitSite) {
            return placements(scan(origin,1,PLOT.height,0,exhibitSite??area)).length;
        },
        async positionMembers(names, origin, area, exhibitSite) {
            const arrival=[];
            if(exhibitSite) {
                const {min,max}=exhibitSite;
                const columns=[0,-1,1];
                for(let d=2;d<=Math.max(-min[0],max[0]);d++) columns.push(-d,d);
                for(let z=max[2]+1;z>=min[2]&&arrival.length<names.length;z--) for(const x of columns) {
                    if(x<min[0]||x>max[0]) continue;
                    const feet=blockAt([x,1,z],origin), head=blockAt([x,2,z],origin);
                    if(AIR.has(feet?.name)&&AIR.has(head?.name)&&blockAt([x,0,z],origin)?.boundingBox==='block')
                        arrival.push([x+0.5,1,z+0.5]);
                }
            }
            for (const [index, name] of names.entries()) {
                if (!/^[a-zA-Z0-9_]{1,16}$/.test(name)) throw new Error('非法成员名');
                await command('/gamemode creative ' + name);
                const position=exhibitSite?(arrival[index]??[index+0.5,PLOT.height+4,0.5])
                    :[-12+index*3+0.5,1,area?area.max[2]+0.5:41.5];
                await command('/tp ' + name + ' ' + showPosition(position,origin));
            }
        },
        close() { bot.quit(); },
    };
}
