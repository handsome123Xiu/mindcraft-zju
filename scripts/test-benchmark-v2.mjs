import assert from 'node:assert/strict';
import { CHAT_TEXT_LIMIT } from '../src/building/action-protocol.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { TASKS, PRESETS, getTask, taskPrompt, siteCenter, siteLayout, sharedBlueprintOrigin, PARK_LAYOUT_VERSION, toWorld, trialBounds } from '../benchmark/tasks.js';
import { matrixPlot, overlaps, reservePlots, parkBounds, nearSpawnOrigin, compactPlot, compactParkBounds } from '../benchmark/plots.js';
import { oldParkRemoval, parkLayout, parkSignLines, compactParkLayout } from '../benchmark/park.js';
import { saveJson } from '../benchmark/files.js';
import { score, usageFromRecords } from '../benchmark/scoring.js';
import { evaluateWorld, addWalking, contains } from '../benchmark/rules.js';
import { AESTHETICS, validateAesthetics, requestJudge, judgeAesthetics, judgeCompletion, completionMeasurements, judgeCompletionItems, planCompletion } from '../benchmark/judge.js';
import { assertParkSurface, detectSandHeight, foundationCommands, observerColumns, parkBaselineConflict, planClearance } from '../benchmark/world.js';
import { playerWarnings } from '../benchmark/monitor.js';
import { benchmarkDesignFrame, benchmarkWriteGuard, validateBenchmarkBlueprint } from '../benchmark/design-validation.js';
import { exhibitPlan } from '../benchmark/exhibit.js';
import { benchmarkSpec } from '../benchmark/driver.js';
import { exportBatch } from '../benchmark/export.js';
import { createBenchmarkRunner, validateBatch } from '../benchmark/runner.js';
import { inspectPart } from '../src/building/checklist.js';
import { createBlueprintSkill } from '../src/building/planner.js';
import { createBuildingLoop, validateFinishReview } from '../src/building/loop-agent.js';
import { compileBlueprint } from '../src/building/blueprint.js';
import { compactDecisionContext, recentModelEvents } from '../src/building/decision-context.js';
import { createProgressTracker } from '../src/building/progress.js';
import { worldSignature } from '../benchmark/walking-evidence.js';
import { createTeamRuntime, entryAgent } from '../src/building/team-runtime.js';
import { createTeamClient } from '../src/building/team-client.js';
import { extractNativeActions, nativeFunctions } from '../src/building/native-actions.js';
const base=[128,-61,128];
assert.equal(detectSandHeight(([x,y,z])=>y>-1?(y===0&&x===z?'dead_bush':'air'):y===-1?'sand':'stone',[0,0,0],-64,319),-1);
assert.equal(detectSandHeight(([,y])=>y>0?'air':y===0?'grass_block':y===-1?'sand':'stone',[0,0,0],-64,319),undefined);
assert.throws(()=>assertParkSurface({origin:base,cells:[{pos:[0,0,0],block:'stone'}]}),/Y=-61 没有沙面/);
assert.doesNotThrow(()=>assertParkSurface({origin:base,cells:[{pos:[0,0,0],block:'sand'}]}));
assert.deepEqual(TASKS.map((task)=>task.id),Array.from({length:6},(_,i)=>'T0'+(i+1)));
assert.equal(PRESETS.length,10);
assert.equal(PRESETS.at(-1),'parallel');
assert(PRESETS.includes('debating'));
const map=[];
for (const [row,preset] of PRESETS.entries()) for (const [col,task] of TASKS.entries()) {
    const plot=matrixPlot(base,task.id,preset,1);
    assert.deepEqual([plot.index,plot.row,plot.column],[6*row+col,row,col]);
    assert(!map.some((other)=>overlaps(other.bounds,plot.bounds)));
    map.push(plot);
    assert.doesNotMatch(taskPrompt(task,plot.origin,preset),/"shapes"|严格蓝图|fixture/);
    assert.match(taskPrompt(task,plot.origin,preset),/自行生成蓝图/);
    assert(benchmarkSpec(preset,task,plot.origin));
    const districts=siteLayout(task,preset).flatMap(({districts})=>districts);
    for (const [i,district] of districts.entries()) {
        assert(district.min[0]>=-47 && district.max[0]<=46 && district.min[2]>=-47 && district.max[2]<=46);
        assert(!districts.slice(0,i).some(other=>overlaps(district,other)));
    }
    assert.equal(Math.round(task.criteria.reduce((sum,c)=>sum+c.weight,0)),100);
}
assert.deepEqual(map.at(-1).origin,[648,-61,1064]);
assert.equal(matrixPlot(base,'T01','pipeline',2).index,60);
assert.equal(matrixPlot(base,'T01','pipeline',2).origin[2],1296);
assert.deepEqual(parkBounds(base),{min:[68,-61,68],max:[707,-21,1227]});
const park=parkLayout(base,1,{foundation:true});
assert.deepEqual(observerColumns([179,-61,3632],['fill 177 -61 3584 182 -61 3679 minecraft:smooth_sandstone replace minecraft:sand']),
    Array.from({length:6},(_,i)=>[11,224+i]));
const firstDecoration=park.operations.findIndex(({foundation})=>!foundation);
const slabTiles=park.operations.slice(0,firstDecoration);
assert.equal(slabTiles.reduce((area,{foundation:{min,max}})=>area+(max[0]-min[0]+1)*(max[2]-min[2]+1),0),640*1160);
assert(park.operations.slice(firstDecoration).every(({anchor,commands})=>observerColumns(anchor,commands).length>0));
assert.equal(park.slots.length,60);
assert.deepEqual(parkSignLines(park.slots.at(-1)),['并行','T06 内庭金字塔','','']);
assert(park.operations.some(({commands})=>commands.some((command)=>command.includes('["并行","T06 内庭金字塔","",""]'))));
const obstruction=new Map([['0,-1,0','lava'],['0,0,0','cactus'],['0,1,0','cactus'],['1,1,0','short_grass'],['1,2,0','lava']]);
obstruction.set('1,0,1','fire');
obstruction.set('1,2,1','soul_fire');
const patch={min:[0,0,0],max:[1,0,1]};
const slab=foundationCommands(patch,(...pos)=>obstruction.get(pos.join(','))??'air');
assert(slab.some((command)=>/sandstone replace minecraft:lava$/.test(command)));
for(const block of ['cactus','short_grass','lava','fire','soul_fire']) assert(slab.some((command)=>command.endsWith('air replace minecraft:'+block)));
assert.equal(slab.at(-1),'fill 0 0 0 1 0 1 minecraft:sandstone');
assert.throws(()=>foundationCommands(patch,()=> 'diamond_block'),/超出可清理/);
assert.throws(()=>foundationCommands(patch,()=> 'campfire'),/超出可清理/);
const previous=oldParkRemoval([{anchor:[0,0,0],commands:['fill 0 1 0 1 1 0 minecraft:cut_sandstone replace minecraft:air','fill 0 0 0 1 0 0 minecraft:smooth_sandstone replace minecraft:sand']}]);
assert.deepEqual(previous[0].commands,['fill 0 1 0 1 1 0 minecraft:air replace minecraft:cut_sandstone']);
assert.equal(siteLayout(getTask('T05'),'swarm')[0].districts.length,3);
assert.equal(siteLayout(getTask('T05'),'competitive').length,2);

const visual={status:'ok',score:80,analyses:Object.fromEntries(Object.keys(AESTHETICS).map((k)=>[k,{
    status:'ok',reason:'砂岩轮廓可辨识',evidence_ids:['view_01'],
}]))};
assert.deepEqual(validateAesthetics(visual,['view_01']),visual);
assert.throws(()=>validateAesthetics(visual,['view_02']),/证据/);
const transport=await requestJudge({api:'openai_chat',url:'http://localhost',model:'test',keyName:'TEST'},
    '固定评分提示','建筑题面',[{id:'view_01',data:Buffer.from('mock')}],{
        key:'mock-key',fetcher:async(url,{body})=>{
            assert.match(url,/chat\/completions$/);
            assert.match(body,/data:image\/png;base64/);
            return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(visual)}}],usage:{prompt_tokens:10,completion_tokens:20}});
        },
    });
assert.equal(transport.value.score,80);
assert.equal(usageFromRecords([transport],null).tokens,30);
let transportCalls=0;
const retriedTransport=await requestJudge({api:'openai_chat',url:'http://localhost',model:'test',keyName:'TEST'},
    'fixed','input',[{data:Buffer.from('mock')}],{key:'test',retryDelayMs:0,fetcher:async()=>{
        if(++transportCalls===1) throw new TypeError('fetch failed');
        if(transportCalls===2) return Response.json({}, {status:503});
        return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(visual)}}]});
    }});
assert.equal(transportCalls,3);
assert.equal(retriedTransport.transportFailures.length,2);
assert.deepEqual(retriedTransport.value,visual);
const designBrief='建筑简述'.repeat(350);
assert.equal(JSON.parse(extractNativeActions({output:[{type:'function_call',name:'design_blueprint',
    arguments:JSON.stringify({brief:designBrief})}]},nativeFunctions(['skill'],[]))).args.brief,designBrief);
assert.deepEqual(playerWarnings([{name:'watcher',position:base,gamemode:3}],[],base,0),[]);
assert.equal(playerWarnings([{name:'builder',position:base,gamemode:1}],[],base,0).length,1);
const judgeConfig={api:'openai_chat',url:'http://localhost',model:'test',keyName:'TEST'};
const judgeTask=getTask('T03');
const pictures=[{id:'view_01',data:Buffer.from('mock')}];
const completionItem=rating=>({rating,reason:'场景观察记录',evidence_ids:['view_01']});
const completionResponse=value=>Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(value)}}],
    usage:{prompt_tokens:10,completion_tokens:20}});
let partialAestheticsCalls=0;
const partialAesthetics=await judgeAesthetics(judgeConfig,getTask('T02'),pictures,{
    key:'mock',measured:{builtBlocks:36},fetcher:async(_url,{body})=>{
        const payload=JSON.parse(body);
        assert.match(payload.messages[0].content,/一条方块行或一层基座也属于可评价的形态/);
        const scene=JSON.parse(payload.messages[1].content[0].text);
        assert.equal(scene.builtBlocks,36);
        if (partialAestheticsCalls++===0) return completionResponse({...visual,status:'unknown',score:null});
        assert.match(scene.correction,/已建部分给出整体数值/);
        return completionResponse({...visual,score:18});
    },
});
assert.equal(partialAesthetics.value.score,18);
assert.equal(partialAesthetics.attempts.length,2);
const completionCalls=[];
const repairedJudge=await judgeCompletion(judgeConfig,judgeTask,judgeTask.criteria.filter(c=>['S2','S4','F1'].includes(c.id)),pictures,{
    key:'mock',fetcher:async(url,{body})=>{
        const input=JSON.parse(JSON.parse(body).messages[1].content[0].text);
        completionCalls.push(input.criteria.map(c=>c.id));
        assert(input.criteria.every(c=>JSON.stringify(c.allowedRatings)==='[0,1,null]'));
        return completionResponse(completionCalls.length===1?{S2:completionItem(1),S4:completionItem(0.75),F1:completionItem(1)}
            :{S4:completionItem(0)});
    },
});
assert.deepEqual(completionCalls,[['S2','S4','F1'],['S4']]);
assert.deepEqual(Object.fromEntries(Object.entries(repairedJudge.value).map(([key,result])=>[key,result.rating])),{S2:1,F1:1,S4:0});
assert.equal(repairedJudge.error,undefined);
assert.equal(usageFromRecords(repairedJudge.attempts,null).tokens,60);
const insufficient=await judgeCompletion(judgeConfig,judgeTask,judgeTask.criteria.filter(c=>c.id==='S4'),pictures,{
    key:'mock',fetcher:async()=>completionResponse({S4:completionItem(null)}),
});
assert.equal(insufficient.attempts.length,1);
assert.equal(insufficient.value.S4.rating,null);
const statueTask=getTask('T05'),walkId='walk_R1S4';
const routeEvidence={world:{cells:[{pos:[0,1,0],block:'stone'}]},rules:{
    group:{min:[-1,1,-1],max:[1,12,1]},worldSignature:'frozen',
    sculptureGeometry:[{district:1,hasContinuousBase:true,heightAboveGround:12,grounded:true}],
}};
const walk={worldSignature:'frozen',checks:{R1S4:1},details:[{id:'R1S4',reached:true,goals:[[0,1,2],[0,1,1]]}]};
const statueMeasured=completionMeasurements(routeEvidence,walk);
assert.equal(completionMeasurements(routeEvidence,{...walk,worldSignature:'obsolete'}).walking,undefined);
const statueCriteria=judgeCompletionItems(statueTask,{},{},statueMeasured);
assert.equal(statueCriteria.find(item=>item.id==='R1S3').geometry.heightAboveGround,12);
let statueCalls=0;
const statueJudge=await judgeCompletion(judgeConfig,statueTask,statueCriteria.filter(item=>item.id==='R1S4'),pictures,{
    key:'mock',measured:statueMeasured,fetcher:async(url,{body})=>{
        const request=JSON.parse(JSON.parse(body).messages[1].content[0].text);
        assert.equal(request.criteria[0].walking.evidenceId,walkId);
        return completionResponse({R1S4:statueCalls++?{...completionItem(1),evidence_ids:['view_01',walkId]}:completionItem(null)});
    },
});
assert.equal(statueJudge.value.R1S4.rating,1);
const guardianWalk=completionMeasurements(routeEvidence,{...walk,checks:{F2:1},details:[{...walk.details[0],id:'F2'}]});
assert.equal(judgeCompletionItems(judgeTask,{},{},guardianWalk).find(item=>item.id==='F2').walking.evidenceId,'walk_F2');
const terraceWalk=completionMeasurements(routeEvidence,{...walk,checks:{side0:1,side2:1},details:[
    {...walk.details[0],id:'side0'},{...walk.details[0],id:'side2'},
]});
assert.equal(terraceWalk.walking.F1.reached,true);
assert.equal(terraceWalk.walking.F1.routes.length,2);
const abstractTask=getTask('T04'), abstractChecks={P1:null,P2:1,P3:1,P4:1};
const formalWorld={origin:base,cells:[{pos:[0,1,0],block:'stone'},{pos:[1,1,0],block:'sandstone'}]};
const formalBlueprint=compileBlueprint({shapes:[{kind:'box',min:[0,0,0],max:[1,0,0],block:'stone'}]},[128,-60,128]);
const formalEvidence=completionMeasurements({world:formalWorld,rules:{
    group:{min:[-2,1,-2],max:[2,10,2]},siteIntegrity:{evidenceId:'site_P4',siteIntact:true,entryClear:true,hasGroundRoute:true},
}},null,{version:1,blueprint:formalBlueprint});
const formalItems=judgeCompletionItems(abstractTask,{},{},formalEvidence);
assert.equal(formalItems.find(item=>item.id==='P2').formalBlueprint.matched,1);
assert.equal(formalItems.find(item=>item.id==='P4').siteIntegrity.hasGroundRoute,true);
const formalRatings=await judgeCompletion(judgeConfig,abstractTask,formalItems.filter(item=>['P2','P4'].includes(item.id)),pictures,{
    key:'mock',measured:formalEvidence,fetcher:async()=>completionResponse({
        P2:{...completionItem(1),evidence_ids:['blueprint_P2','site_P4','measured']},P4:{...completionItem(1),evidence_ids:['site_P4']},
    }),
});
assert.deepEqual(Object.keys(formalRatings.value),['P2','P4']);
assert.deepEqual(formalRatings.value.P2.evidence_ids,['blueprint_P2']);
const wrongEvidence=await judgeCompletion(judgeConfig,abstractTask,formalItems.filter(item=>item.id==='P2'),pictures,{
    key:'mock',measured:formalEvidence,fetcher:async()=>completionResponse({
        P2:{...completionItem(1),evidence_ids:['site_P4','measured']},
    }),
});
assert.equal(wrongEvidence.value.P2,undefined,'an unrelated evidence reference alone cannot justify a rating');
const measured=completionMeasurements({
    world:{cells:[{pos:[-15,1,0],block:'stone'},{pos:[15,13,12],block:'stone'},
        {pos:[40,30,0],block:'stone'},{pos:[0,0,0],block:'sandstone'}]},
    rules:{group:{min:[-16,1,-16],max:[16,40,16]},builtBlocks:2},
});
assert.deepEqual(measured.dimensionsXYZ,[31,13,13]);
// Evidence preparation includes all criteria. Only the visual subset goes to the model.
const reference={P1:1,P2:0.5,P3:0,P4:1};
const everyItem=judgeCompletionItems(abstractTask,{},reference,measured);
assert.deepEqual(everyItem.map(item=>item.id),abstractTask.criteria.map(({id})=>id));
assert(everyItem.every(item=>item.reference===reference[item.id]&&typeof item.text==='string'),'each item carries its machine reference score');
const abstractItems=judgeCompletionItems(abstractTask,abstractChecks,reference,measured);
assert.deepEqual(abstractItems.map(item=>item.id),['P1'],'already rated criteria are not asked again');
assert.match(abstractItems[0].text,/程序.*28 格/);
assert.equal(abstractItems[0].reference,1);
assert.deepEqual(judgeCompletionItems(abstractTask,abstractChecks,{},undefined).map(item=>item.reference),[null],'a missing reference is reported as null, never invented');
let abstractCalls=0;
const correctedAbstract=await judgeCompletion(judgeConfig,abstractTask,abstractItems,pictures,{key:'mock',measured,
    fetcher:async(url,{body})=>{
        const data=JSON.parse(JSON.parse(body).messages[1].content[0].text);
        assert.deepEqual(data.measured.dimensionsXYZ,[31,13,13]);
        if(!abstractCalls++) return completionResponse({P1:completionItem(null)});
        assert.match(data.correction,/尺寸已由程序确认/);
        return completionResponse({P1:completionItem(0.75)});
    },
});
assert.equal(correctedAbstract.value.P1.rating,0.75);
assert.equal(correctedAbstract.error,undefined);
{
    const visualIds = [[],['S1','S2','S4'],['S2','S4','F1'],['P1','P2'],['R1S1','R2S1','R3S1'],[]];
    for(const [i,card] of TASKS.entries()) {
        const pending = Object.fromEntries(card.criteria.map(({id})=>[id,null]));
        const rules = {artifact:true,checks:pending,worldSignature:'current'};
        const {items,judgment} = planCompletion(card,rules);
        assert.deepEqual(items.map(c=>c.id),visualIds[i]);
        assert(items.every(c=>!('reference' in c)));
        assert(Object.values(judgment.checks).every(value=>value===null));
        const failed = Object.fromEntries(card.criteria.map(({id})=>[id,0]));
        const blocked = planCompletion(card,{...rules,checks:failed});
        assert.deepEqual(blocked.items,[]);
        assert.deepEqual(blocked.judgment.checks,failed);
    }
    const measuredRules={artifact:true,worldSignature:'current',checks:{P1:null,P2:null,P3:null,P4:0}};
    const initial=planCompletion(abstractTask,measuredRules,measured).judgment;
    const cached={...initial,completion:{P1:{source:'vision',rating:0.75},P3:{source:'vision',rating:1},P4:{source:'vision',rating:1}}};
    const resumed=planCompletion(abstractTask,measuredRules,measured,cached);
    assert.deepEqual(resumed.items.map(c=>c.id),['P2']);
    assert.deepEqual(resumed.judgment.checks,{P1:0.75,P3:null,P4:0});
    assert.equal(planCompletion(abstractTask,measuredRules,measured,{...cached,worldSignature:'stale'}).items.length,2);
    const model=await judgeCompletion(judgeConfig,abstractTask,resumed.items,pictures,{
        key:'mock',measured,fetcher:async()=>completionResponse({P2:completionItem(1),P4:completionItem(1)}),
    });
    assert.deepEqual(Object.keys(model.value),['P2'],'ignore model answers for program-owned criteria');
}
const limitedResult=score(abstractTask,{checks:abstractChecks,aesthetics:visual});
assert.equal(limitedResult.score,null);
assert.deepEqual(limitedResult.scoreRange,{min:77.5,max:90});
assert.deepEqual(limitedResult.unresolvedChecks,['P1']);
await assert.rejects(requestJudge({api:'openai_chat',url:'http://localhost',model:'test',keyName:'TEST'},
    'test','test',[{data:Buffer.from('mock')}],{key:'mock',fetcher:async()=>Response.json(
        {error:{code:'Arrearage',message:'provider payload'}},{status:400})}),
    error=>/Judge HTTP 400 · Arrearage · 阿里云/.test(error.message)&&!error.message.includes('provider payload'));
const cost=usageFromRecords([{usage:{input_tokens:280000,output_tokens:20000,input_tokens_details:{cached_tokens:180000}}}]);
assert.equal(cost.cost,0.3672);
assert.equal(usageFromRecords([{usage:{input_tokens:10,output_tokens:1}}]).cost,null);
assert.equal(usageFromRecords([{usage:{input_tokens:10,output_tokens:1}}],cost.price,'all-input-uncached').cost,0.000028);
const task=getTask('T02');
const checks=Object.fromEntries(task.criteria.map(({id})=>[id,1]));
assert.deepEqual(score(task,{checks,aesthetics:visual},cost).score,94);
assert.equal(score(task,{checks}).completionScore,100);
assert.equal(score(task,{checks}).score,null);
assert.equal(score(task,{noArtifact:true},cost).mvptp,0);

const terrain=[
    {pos:[0,0,0],block:'sand'}, {pos:[2,1,0],block:'cactus'},
    {pos:[3,1,0],block:'sandstone'},
];
assert.throws(()=>planClearance(terrain,false),(error)=>error.retryableSetup && error.message.includes('3,1,0'));
assert.equal(planClearance(terrain,true).remove.length,2);
assert.throws(()=>planClearance([...terrain,{pos:[47,2,0],block:'sandstone'}],true),/跨界/);
assert.throws(()=>validateBenchmarkBlueprint({blocks:[{pos:[130,-60,156],block:'sandstone'}]},
    {read:()=> 'sand'}, {origin:base,taskId:'T02',preset:'handoff'}),/越界/);

const sand=[];
for(let x=-48;x<48;x++)for(let z=-48;z<48;z++) sand.push({pos:[x,0,z],block:'sand'});
const baseline={cells:sand,origin:base,dimension:'overworld'};
const build=[...sand];
for (let level=0;level<3;level++) {
    const r=7-level*2,h=1+level*2;
    for(let x=-r;x<=r;x++)for(let z=-r;z<=r;z++)for(let y=h;y<=h+1;y++)
        build.push({pos:[x,y,z],block:'sandstone'});
    for(let x=-1;x<=1;x++) build.push({pos:[x,h,r+1],block:'sandstone'});
}
build.push({pos:[0,7,0],block:'gold_block'});
const legacyTask=getTask('T01');
delete legacyTask.scale;
const rules=evaluateWorld(legacyTask,'pipeline',baseline,{...baseline,cells:build},0);
assert.equal(rules.builtBlocks,800);
assert.deepEqual(rules.routes.map(({id})=>id),['E2','F1']);
addWalking(rules,{checks:{E2:1,F1:1}});
assert.equal(score(getTask('T01'),rules).score,null);
assert.equal(score(getTask('T01'),{...rules,aesthetics:visual}).score,97);
const excess=evaluateWorld(legacyTask,'pipeline',baseline,{...baseline,cells:[...build,{pos:[0,8,0],block:'gold_block'}]},0);
assert.equal(excess.checks.S4,0);
const largeBuild=[...sand,{pos:[0,10,0],block:'gold_block'}];
for (const [i,r] of [11,8,5].entries()) {
    const y=1+3*i;
    for(let x=-r;x<=r;x++)for(let z=-r;z<=r;z++)for(let h=y;h<=y+2;h++)
        largeBuild.push({pos:[x,h,z],block:'sandstone'});
    for(let x=-2;x<=2;x++) {
        largeBuild.push({pos:[x,y,r+2],block:'sandstone'}, {pos:[x,y,r+1],block:'sandstone'},
            {pos:[x,y+1,r+1],block:'sandstone'});
    }
}
const largeRules=evaluateWorld(getTask('T01'),'pipeline',baseline,{...baseline,cells:largeBuild},0);
assert.equal(largeRules.builtBlocks,2863);
const strictSite={origin:base,taskId:'T01',task:getTask('T01'),preset:'pipeline'};
const strictWorld={read:([,y])=>y===base[1]?'sandstone':'air'};
const strictBlocks=largeBuild.filter(({pos})=>pos[1]>0).map(({pos,block})=>({pos:pos.map((n,i)=>n+base[i]),block}));
assert.doesNotThrow(()=>validateBenchmarkBlueprint({blocks:strictBlocks},strictWorld,strictSite));
assert.throws(()=>validateBenchmarkBlueprint({blocks:strictBlocks.map(c=>({...c,pos:[c.pos[0]+10,c.pos[1],c.pos[2]+10]}))},
    strictWorld,strictSite,base.map((v,i)=>v+(i===1?1:-48))),
    error=>error.code==='BENCHMARK_TASK_GEOMETRY'&&error.expected.missingCount>0&&error.expected.center[0]===48);
assert.deepEqual(largeRules.routes.map(({id})=>id),['E2','F1']);
assert.equal(score(getTask('T01'),addWalking({...largeRules,aesthetics:visual},{checks:{E2:1,F1:1}})).score,97);

const parks=PRESETS.map(preset=>compactParkLayout(base,1,preset));
for(const [index,park] of parks.entries()) {
    const {bounds,slots}=park;
    const width=75;
    assert.deepEqual([bounds.max[0]-bounds.min[0]+1,bounds.max[2]-bounds.min[2]+1],[width,111]);
    assert(!parks.slice(0,index).some(other=>overlaps(other.bounds,bounds)));
    assert(!overlaps(bounds,compactParkBounds(base,park.preset,2)));
    assert.deepEqual(slots.map(s=>s.taskId),['T01','T06','T02','T04','T03','T05']);
    for(const i of [0,2,4]) {
        const left=slots[i].display,right=slots[i+1].display;
        assert.equal(right.min[0]-left.max[0]-1,1);
        assert.equal(left.min[2],right.min[2]);
        assert.equal(left.max[2],right.max[2]);
    }
    for(const i of [2,4]) assert.equal(slots[i-2].display.min[2]-slots[i].display.max[2]-1,1);
    assert(park.operations.every(({anchor,foundation})=>contains(bounds,anchor)&&
        (!foundation||contains(bounds,foundation.min)&&contains(bounds,foundation.max))));
    const stones=new Set(park.fixedBlocks.filter(cell=>cell.block==='cut_sandstone').map(({pos})=>pos.join(',')));
    const at=(x,z)=>[x,base[1]+1,z].join(',');
    const [left,y,north]=bounds.min,[right,,south]=bounds.max;
    const foundation=park.operations.filter(({foundation})=>foundation&&contains(bounds,foundation.min));
    assert.equal(foundation.reduce((cells,{foundation:{min,max}})=>cells+(max[0]-min[0]+1)*(max[2]-min[2]+1),0),width*111);
    const groupsFor=slot=>siteLayout({id:slot.taskId,layout:slot.layout},park.preset);
    const frontGate=new Set(slots.slice(0,2).flatMap(slot=>groupsFor(slot)
        .flatMap(({center:[x]})=>[-1,0,1].map(dx=>slot.origin[0]+x+dx))));
    const eastGate=new Set([-1,0,1].map(dz=>slots[1].exhibit[2]+dz));
    for(let x=left;x<=right;x++) {
        assert(stones.has(at(x,north)));
        assert.equal(stones.has(at(x,south)),!frontGate.has(x));
    }
    for(let z=north;z<=south;z++) {
        assert(stones.has(at(left,z)));
        assert.equal(stones.has(at(right,z)),!eastGate.has(z));
    }
    const separators=new Set();
    for(const {commands} of park.operations) for(const command of commands) {
        if(!command.endsWith('minecraft:stone_bricks replace minecraft:sandstone')) continue;
        const [minX,,minZ,maxX,,maxZ]=command.split(' ').slice(1,7).map(Number);
        for(let x=minX;x<=maxX;x++) for(let z=minZ;z<=maxZ;z++) separators.add(x+','+z);
    }
    for(let x=left;x<=right;x++) for(let z=north;z<=south;z++) {
        const work=Number(!separators.has(x+','+z)&&slots.some(slot=>contains(slot.display,[x,y,z])));
        assert.equal(work+Number(separators.has(x+','+z)),1,`tile ${x},${z}`);
        if(x>left&&x<right&&z>north&&z<south) assert(!stones.has(at(x,z)),'internal dividers are flush');
    }
    for(const [i,slot] of slots.entries()) {
        assert(!slots.slice(0,i).some(other=>overlaps(slot.display,other.display)));
        assert.equal(slot.staged,false);
        assert.deepEqual(slot.origin,slot.exhibit);
        assert(contains(bounds,slot.bounds.min)&&contains(bounds,slot.bounds.max));
        assert(!park.fixedBlocks.some(({pos})=>overlaps(slot.display,{min:pos,max:pos})));
        const groups=groupsFor(slot);
        for(const {center:[x,z],bounds:site} of groups) {
            const [ox,,oz]=slot.origin;
            assert(!stones.has(at(ox+x,oz+site.max[2]+1)));
            assert(!separators.has([ox+x,oz+z].join(',')));
            assert(contains(slot.bounds,[ox+site.min[0],y+site.min[1],oz+site.min[2]]));
            assert(contains(slot.bounds,[ox+site.max[0],y+site.max[1],oz+site.max[2]]));
            if(slot.taskId==='T06') {
                assert(!stones.has(at(ox+x,oz+site.min[2]-1)));
                assert(!stones.has(at(ox+site.min[0]-1,oz+z)));
                assert(!stones.has(at(ox+site.max[0]+1,oz+z)));
            }
        }
        assert(separators.has([slot.display.max[0]+1,slot.display.max[2]+1].join(',')));
        const spec=benchmarkSpec(park.preset,{...getTask(slot.taskId),layout:PARK_LAYOUT_VERSION},slot.origin);
        const sites=spec.benchmarkSites??[];
        assert(sites.every(({region},n)=>contains(slot.bounds,region.min)&&contains(slot.bounds,region.max)&&
            sites.slice(0,n).every(({region:other})=>!overlaps(region,other))));
        assert.equal(groups.length,1);
        assert.deepEqual(groups,siteLayout({id:slot.taskId,layout:slot.layout},'pipeline'));
        if (park.preset==='swarm') assert.equal(sites.length,1,'the shared lot is delegated to every member');
        if (park.preset==='parallel') assert.equal(spec.benchmarkSites,undefined,'parallel builds one shared design: no per-member sites');
        if (park.preset==='competitive') assert.equal(sites.length,1);
    }
}
assert.equal(parks[1].bounds.min[0]-parks[0].bounds.max[0]-1,0);
assert.equal(parks[5].bounds.min[2]-parks[0].bounds.max[2]-1,0);
const legacyT06={...getTask('T06','parks-v1'),layout:'parks-v1'};
const compactT06={...getTask('T06'),layout:PARK_LAYOUT_VERSION};
const compactT02={...getTask('T02'),layout:PARK_LAYOUT_VERSION};
const oldCompetitive=compactParkLayout(base,1,'competitive','parks-v7');
assert.equal(oldCompetitive.bounds.max[0]-oldCompetitive.bounds.min[0]+1,149);
assert.equal(siteLayout({id:'T02',layout:'parks-v7'},'competitive').length,2);
assert.deepEqual(getTask('T02','parks-v7'),getTask('T02'), 'archived layouts retain their task rubric');
assert.deepEqual(trialBounds(legacyT06,'pipeline'),{min:[-23,0,-23],max:[23,40,23]});
assert.deepEqual(trialBounds(compactT06,'pipeline'),{min:[-19,0,-19],max:[19,40,19]});
assert.deepEqual(siteLayout(compactT02,'pipeline')[0].bounds,{min:[-21,1,-15],max:[21,40,15]});
assert.deepEqual(sharedBlueprintOrigin(compactT06,base),[128,-60,128]);
assert.deepEqual(sharedBlueprintOrigin(legacyT06,base),[80,-60,80]);
assert.deepEqual(sharedBlueprintOrigin({...legacyT06,layout:'parks-v2'},base),[128,-60,128]);
assert.deepEqual(trialBounds({...getTask('T03','parks-v3'),layout:'parks-v3'},'pipeline'),
    {min:[-16,0,-16],max:[16,40,16]});
assert.deepEqual(trialBounds({...getTask('T03','parks-v4'),layout:'parks-v4'},'pipeline'),
    {min:[-16,0,-25],max:[16,40,25]});
assert.deepEqual(trialBounds({...getTask('T03'),layout:PARK_LAYOUT_VERSION},'pipeline'),
    {min:[-16,0,-20],max:[16,40,20]});
assert.match(taskPrompt(compactT06,base,'pipeline'),/27×27格.*9×9露天内庭.*至少10格.*5×5/);
assert.match(taskPrompt(legacyT06,base,'pipeline'),/29×29格.*9×9露天内庭/);
assert.match(taskPrompt(compactT02,base,'pipeline'),/至少36格.*至少18格/);
const originalT02=getTask('T02','parks-v6');
assert.deepEqual(getTask('T02'),{...originalT02,
    title:originalT02.title.replace('卧姿巨兽','狮身人面像'),
    brief:originalT02.brief.replace('卧姿巨兽','狮身人面像'),
});
assert.match(judgeCompletionItems(compactT02,{},{},{dimensionsXYZ:[36,11,18]})[0].text,/只判断截图中的主体是否可辨认为狮身人面像。$/);
for(const preset of PRESETS) {
    assert.equal(benchmarkSpec(preset,compactT02,base).blockLimit,2500);
    assert.equal(benchmarkSpec(preset,compactT06,base).blockLimit,2500);
}
assert.match(taskPrompt(compactT02,base,'pipeline'),/最多包含 2500/);
assert.equal(getTask('T02','parks-v4').blockLimit,2000);
assert.equal(getTask('T06','parks-v2').blockLimit,undefined);
assert.match(getTask('T02','parks-v2').brief,/至少40格.*至少20格/);
const example=parks[0].slots.find(slot=>slot.taskId==='T06');
const stone=parks[0].fixedBlocks.find(({pos})=>contains(example.bounds,pos));
const parkFence=parks[0].operations.flatMap(({commands})=>commands).filter(command=>
    command.includes('minecraft:cut_sandstone replace minecraft:'));
assert(parkFence.some(command=>command.endsWith('replace minecraft:cave_air')));
assert(parkFence.some(command=>command.endsWith('replace minecraft:void_air')));
const protectedCell={...stone,pos:stone.pos.map((n,i)=>n-example.origin[i])};
assert.equal(parkBaselineConflict([protectedCell],example.origin,[stone]),undefined);
assert.match(parkBaselineConflict([],example.origin,[stone]).block,/缺少园区固定方块/);
assert.deepEqual(parkBaselineConflict([{pos:[0,1,0],block:'dirt'}],example.origin,[stone]),{pos:[0,1,0],block:'dirt'});
const compactT05={...getTask('T05'),layout:PARK_LAYOUT_VERSION};
const compactDistricts=siteLayout(compactT05,'parallel')[0].districts;
assert.match(taskPrompt(compactT05,base,'parallel'),/19×19/);
assert.match(getTask('T05','parks-v4').brief,/23×23/);
assert(compactDistricts.every((d,i)=>d.max[0]-d.min[0]+1===19&&d.max[2]-d.min[2]+1===19
    &&!compactDistricts.slice(0,i).some(other=>overlaps(d,other))));
const compactT01={...getTask('T01'),layout:PARK_LAYOUT_VERSION};
const compactRules=evaluateWorld(compactT01,'pipeline',baseline,{...baseline,cells:largeBuild},0);
assert.equal(score(compactT01,addWalking({...compactRules,aesthetics:visual},{checks:{E2:1,F1:1}})).score,97);
const guard=benchmarkWriteGuard({task:compactT01,preset:'pipeline',origin:[0,0,0]});
assert.doesNotThrow(()=>guard([0,1,0]));
assert.throws(()=>guard([0,0,0]),/园区铺装/);
assert.throws(()=>guard([trialBounds(compactT01,'pipeline').max[0],1,0]),/园区铺装/);

const centeredT04={...getTask('T04'),layout:PARK_LAYOUT_VERSION};
const sculptureSite={task:centeredT04,taskId:'T04',preset:'pipeline',origin:base};
const floorBlock={read:([,y])=>y===base[1]?'sandstone':'air'};
const firstLayer=sharedBlueprintOrigin(centeredT04,base);
const footprint=(width,depth,y=0)=>({
    kind:'box',min:[-Math.floor(width/2),y,-Math.floor(depth/2)],
    max:[Math.ceil(width/2)-1,y,Math.ceil(depth/2)-1],block:'sandstone',
});
const beast=compileBlueprint({shapes:[footprint(36,18)]},firstLayer);
const beastSite={task:compactT02,taskId:'T02',preset:'pipeline',origin:base};
assert.doesNotThrow(()=>validateBenchmarkBlueprint(beast,floorBlock,beastSite,firstLayer));
const atLimit=compileBlueprint({shapes:[footprint(40,20),footprint(40,20,1),footprint(40,20,2),footprint(10,10,3)]},firstLayer);
assert.equal(atLimit.blocks.length,2500);
assert.doesNotThrow(()=>validateBenchmarkBlueprint(atLimit,floorBlock,beastSite,firstLayer));
const overLimit={blocks:[...atLimit.blocks,{block:'sandstone',pos:[firstLayer[0],firstLayer[1]+4,firstLayer[2]]}]};
assert.throws(()=>validateBenchmarkBlueprint(overLimit,floorBlock,beastSite,firstLayer),
    error=>error.code==='BENCHMARK_BLOCK_LIMIT'&&error.expected.overBy===1);
const entrance={kind:'box',part:'entrance',block:'sandstone',min:[-2,0,15],max:[2,0,16]};
const muzzle={kind:'box',part:'muzzle',block:'sandstone',min:[21,0,8],max:[22,0,10]};
const clear={kind:'opening',min:[-22,0,0],max:[-22,0,1]};
const beastBase=footprint(42,24);
const beastBoundsDraft={shapes:[beastBase,entrance,muzzle,clear]};
const fixedEntrance={...entrance,max:[2,0,15]};
const fixedMuzzle={...muzzle,max:[21,0,10]};
const validateBeast=blueprint=>validateBenchmarkBlueprint(blueprint,floorBlock,beastSite,firstLayer);
const boundsFailure=shapes=>{
    let error;
    assert.throws(()=>validateBeast(compileBlueprint({shapes},firstLayer)),caught=>{
        error=caught;
        return caught.code==='BENCHMARK_SITE_BOUNDS';
    });
    return {status:'error',code:error.code,expected:error.expected};
};
const firstBoundsFailure=boundsFailure(beastBoundsDraft.shapes);
assert.equal(firstBoundsFailure.expected.outsideCount,10);
assert.deepEqual(firstBoundsFailure.expected.issues.map(({part,count,directions})=>[part,count,directions]),[
    ['entrance',5,{south:5}],['muzzle',3,{east:3}],[undefined,2,{west:2}],
]);
const tracker=createProgressTracker({plan:{steps:[]}}, {snapshot:()=>({})});
const designAction={name:'design_blueprint'};
assert.equal(tracker(designAction,firstBoundsFailure).progressed,true);
assert.equal(tracker(designAction,firstBoundsFailure).progressed,false);
const afterEntrance=boundsFailure([beastBase,fixedEntrance,muzzle,clear]);
assert.equal(afterEntrance.expected.outsideCount,5);
assert.equal(tracker(designAction,afterEntrance).idle,0);
assert.equal(tracker({name:'get_tool_help'},{status:'observed'}).idle,1);
assert.equal(tracker(designAction,firstBoundsFailure).idle,2);
let boundaryCalls=0;
const correctedDraft=await createBlueprintSkill({sendRequest:async(turns)=>{
    if (!boundaryCalls++) return JSON.stringify(beastBoundsDraft);
    const repair=JSON.parse(turns.at(-1).content).blueprintRepair;
    assert.equal(repair.code,'BENCHMARK_SITE_BOUNDS');
    assert.equal(repair.expected.issues.length,3);
    assert.match(repair.nextStep,/every listed boundary issue/);
    return JSON.stringify({edits:[{index:1,shapes:[fixedEntrance]},{index:2,shapes:[fixedMuzzle]},{index:3,shapes:[]}]});
}})({request:'test boundary repair',origin:firstLayer,context:{benchmarkFrame:benchmarkDesignFrame(beastSite,firstLayer)},validate:validateBeast});
assert.equal(boundaryCalls,2);
assert.deepEqual(correctedDraft.shapes,[beastBase,fixedEntrance,fixedMuzzle]);
assert.throws(()=>validateBenchmarkBlueprint(beast,floorBlock,{
    ...beastSite,task:{...getTask('T02','parks-v2'),layout:'parks-v2'}},firstLayer),
    error=>error.code==='BENCHMARK_TASK_GEOMETRY');
const terraced=compileBlueprint({shapes:[
    footprint(27,27),
    {kind:'box',min:[7,1,0],max:[7,9,0],block:'sandstone'},
    ...[[-7,1,0],[0,1,7],[0,1,-7]].map(at=>({kind:'point',at,block:'sandstone'})),
]},firstLayer);
const pyramidSite={task:compactT06,taskId:'T06',preset:'pipeline',origin:base};
assert.doesNotThrow(()=>validateBenchmarkBlueprint(terraced,floorBlock,pyramidSite,firstLayer));
const siteWorld=blueprint=>({...baseline,cells:[...baseline.cells,...blueprint.blocks.map(cell=>({
    ...cell,pos:cell.pos.map((n,i)=>n-base[i]),
}))]});
const beastWorld=siteWorld(beast);
const beastRules=evaluateWorld(compactT02,'pipeline',baseline,beastWorld,0);
assert.equal(beastRules.checks.S1,null);
const beastMeasured=completionMeasurements({world:beastWorld,rules:beastRules},{
    worldSignature:beastRules.worldSignature,checks:{E2:1},details:[{id:'E2',reached:true,goals:[[0,1,0]]}],
});
const beastRoute=judgeCompletionItems(compactT02,{},beastRules.checks,beastMeasured).find(item=>item.id==='F1');
const beastSiteCriterion=judgeCompletionItems(compactT02,{},beastRules.checks,beastMeasured).find(item=>item.id==='E1');
assert.equal(beastSiteCriterion.siteIntegrity.evidenceId,'site_E1');
assert.equal(beastSiteCriterion.siteIntegrity.siteIntact,Boolean(beastRules.checks.E1));
const siteJudge=await judgeCompletion(judgeConfig,compactT02,[beastSiteCriterion],pictures,{
    key:'mock',measured:beastMeasured,fetcher:async()=>completionResponse({
        E1:{...completionItem(1),evidence_ids:['site_E1']},
    }),
});
assert.equal(siteJudge.value.E1.rating,1);
assert.equal(beastRoute.routeGeometry.qualifyingRouteFound,false);
assert.equal(beastRoute.walking,undefined);
const beastJudge=await judgeCompletion(judgeConfig,compactT02,[beastRoute],pictures,{
    key:'mock',measured:beastMeasured,fetcher:async(_url,init)=>{
        const payload=JSON.parse(JSON.parse(init.body).messages.at(-1).content[0].text);
        assert.equal(payload.measured.walking,undefined);
        assert.deepEqual(payload.criteria[0].allowedEvidenceIds,['view_01','route_F1']);
        return completionResponse({F1:{...completionItem(0),evidence_ids:['route_F1']}});
    },
});
assert.equal(beastJudge.value.F1.rating,0);
assert.equal(evaluateWorld(compactT06,'pipeline',baseline,siteWorld(terraced),0).checks.S1,1);
assert.equal(evaluateWorld(legacyT06,'pipeline',baseline,siteWorld(terraced),0).checks.S1,0);
const openPlatform=compileBlueprint({shapes:[
    {kind:'box',min:[0,0,0],max:[0,8,0],block:'sandstone'},
    {kind:'box',min:[-2,9,-2],max:[2,9,2],block:'sandstone'},
]},firstLayer);
const platformWorld=siteWorld(openPlatform);
const platformRules=evaluateWorld(compactT06,'pipeline',baseline,platformWorld,0);
assert.equal(platformRules.checks.S3,0,'a standing platform need not have four independent access paths');
assert.equal(platformRules.checks.S4,1);
{
    // A visible roof and an unrelated walk cannot establish access from four sides.
    const fakeWalk={checks:{F1:1,F2:1,side0:1,side1:1,side2:1,side3:1}};
    const locked=planCompletion(compactT06,addWalking(structuredClone(platformRules),fakeWalk));
    assert.deepEqual(locked.items,[]);
    assert.equal(locked.judgment.checks.F1,0);
    assert.equal(locked.judgment.checks.F2,0);
    assert.equal(locked.judgment.checks.S4,1);
    assert.equal(locked.judgment.completion.S4.source,'rules');
}
assert.equal(platformRules.platformGeometry.heightAboveGround,10);
const platformMeasured=completionMeasurements({world:platformWorld,rules:platformRules});
const platformItem=judgeCompletionItems(compactT06,{},{},platformMeasured).find(item=>item.id==='S4');
assert.equal(platformItem.platform.found,true);
const platformJudge=await judgeCompletion(judgeConfig,compactT06,[platformItem],pictures,{
    key:'mock',measured:platformMeasured,fetcher:async()=>completionResponse({
        S4:{...completionItem(1),evidence_ids:['platform_S4']},
    }),
});
assert.equal(platformJudge.value.S4.rating,1);
const sculpture=z=>compileBlueprint({shapes:[
    {kind:'box',part:'base',min:[-14,0,z-2],max:[14,1,z+2],block:'sandstone'},
]},firstLayer);
assert.deepEqual(benchmarkDesignFrame(sculptureSite,firstLayer).localRegions[0].center,[0,0,0]);
assert.doesNotThrow(()=>validateBenchmarkBlueprint(sculpture(2),floorBlock,sculptureSite,firstLayer));
assert.throws(()=>validateBenchmarkBlueprint(sculpture(-3),floorBlock,sculptureSite,firstLayer),
    error=>error.code==='BENCHMARK_OFF_CENTER'&&error.expected.issues[0].offset.join(',')==='0,-3');
assert.doesNotThrow(()=>validateBenchmarkBlueprint(sculpture(-3),floorBlock,{
    ...sculptureSite,task:{...centeredT04,layout:'parks-v1'}},firstLayer));
const statueSite={task:compactT05,taskId:'T05',preset:'pipeline',origin:base};
function statues(shift) {
    return compileBlueprint({shapes:siteLayout(compactT05,'pipeline')[0].districts.map((district,i)=>{
        const [x,,z]=siteCenter(district);
        const dx=i===1?shift:0;
        return {kind:'box',part:'statue-'+i,min:[x+dx-2,0,z-2],max:[x+dx+2,11,z+2],block:'sandstone'};
    })},firstLayer);
}
assert.doesNotThrow(()=>validateBenchmarkBlueprint(statues(0),floorBlock,statueSite,firstLayer));
assert.throws(()=>validateBenchmarkBlueprint(statues(-5),floorBlock,statueSite,firstLayer),
    error=>error.code==='BENCHMARK_OFF_CENTER'&&error.expected.issues.length===1&&
        error.expected.issues[0].offset.join(',')==='-5,0');
// Competitive 在一个工位比较两份私有草案，Parallel 在同样的工位施工。
const design=benchmarkSpec('competitive',compactT05,base);
assert.equal(design.draftCompetition,true);
assert.equal(design.benchmarkSites.length,1);
assert.equal(benchmarkSpec('parallel',compactT05,base).blueprintMode,undefined);

const testTask={...getTask('T03'),layout:PARK_LAYOUT_VERSION};
assert.match(taskPrompt(testTask,base,'router'),/贴地基座居中，宽至少10格/);
assert.match(testTask.criteria.find(({id})=>id==='S1').text,/宽至少10格/);
assert.doesNotMatch(taskPrompt(testTask,base,'router'),/玻璃|石英/);
assert.match(taskPrompt(testTask,base,'router'),/退台.*双腿.*肩部.*盔冠/);
const guardianShapes = [
    {kind:'box',min:[-5,0,-4],max:[4,0,4]},
    {kind:'box',min:[-4,1,-3],max:[3,1,3]},
    {kind:'box',min:[-4,2,-1],max:[-2,8,1]},
    {kind:'box',min:[2,2,-1],max:[4,8,1]},
    {kind:'box',min:[-5,9,-1],max:[5,15,1]},
    {kind:'box',min:[-1,16,-1],max:[1,16,1]},
    {kind:'box',min:[-2,17,-1],max:[2,19,1]},
];
const guardianBlueprint = (shapes,block) => compileBlueprint({
    shapes:shapes.map(shape=>({...shape,block})),
},firstLayer);
const guardianWorld = (shapes,block) => siteWorld(guardianBlueprint(shapes,block));
const guardSite={task:testTask,taskId:'T03',preset:'router',origin:base};
const narrowGuardian = guardianShapes.map((shape,i)=>i===0 ? {...shape,min:[-4,0,-4]} : shape);
assert.doesNotThrow(()=>validateBenchmarkBlueprint(guardianBlueprint(guardianShapes,'sandstone'),floorBlock,guardSite,firstLayer));
assert.throws(()=>validateBenchmarkBlueprint(guardianBlueprint(narrowGuardian,'sandstone'),floorBlock,guardSite,firstLayer),
    error=>error.code==='BENCHMARK_TASK_GEOMETRY' && /东西宽至少10格/.test(error.message));
assert.equal(evaluateWorld(testTask,'router',baseline,guardianWorld(narrowGuardian,'sandstone'),0).checks.S1,0);
for(const block of ['sandstone','quartz_block']) {
    const world = guardianWorld(guardianShapes,block);
    const rules = evaluateWorld(testTask,'router',baseline,world,0);
    assert.equal(rules.checks.S1,1);
    assert.equal(rules.checks.S2,null,'a plausible connected silhouette goes to the visual judge with either material');
    assert.equal(rules.checks.S3,1);
    assert.deepEqual(completionMeasurements({world,rules}).guardianGeometry,
        {terracedBase:true,legGap:true,joinedLegs:true,shouldersAndNeck:true});
}
const solidGuardian = guardianWorld([{kind:'box',min:[-7,0,-4],max:[7,19,4]}],'quartz_block');
const litGuardian = guardianWorld(guardianShapes,'sandstone');
litGuardian.cells.push({pos:[8,10,2],block:'sea_lantern'}, {pos:[8,11,2],block:'sea_lantern'},
    {pos:[8,12,2],block:'redstone_lamp',properties:{lit:false}});
const lightingRules = evaluateWorld(testTask,'router',baseline,litGuardian,0);
assert.equal(lightingRules.checks.S4,null,'adjacent lights still need a visual contour judgment');
assert.deepEqual(lightingRules.lightGeometry,{
    evidenceId:'light_S4',count:2,hasAdjacentLights:true,materials:{sea_lantern:2},
    levels:[{y:10,count:1,minXZ:[8,2],maxXZ:[8,2]},{y:11,count:1,minXZ:[8,2],maxXZ:[8,2]}],
});
const measuredLighting = completionMeasurements({world:litGuardian,rules:lightingRules});
assert.deepEqual(judgeCompletionItems(testTask,{},lightingRules.checks,measuredLighting)
    .find(item=>item.id==='S4').lighting,lightingRules.lightGeometry);
const solidRules = evaluateWorld(testTask,'router',baseline,solidGuardian,0);
assert.equal(solidRules.checks.S1,0,'a plain full-height prism has no stepped base');
assert.equal(solidRules.checks.S2,0,'quartz cannot substitute for a guardian silhouette');
const disconnectedGuardian = guardianWorld(guardianShapes.map((shape,i)=>i===4 ? {...shape,min:[-5,10,-1]} : shape),'sandstone');
assert.equal(evaluateWorld(testTask,'router',baseline,disconnectedGuardian,0).guardianGeometry.joinedLegs,false);
const testOrigin=sharedBlueprintOrigin(testTask,base);
const testSite={task:testTask,taskId:'T03',preset:'swarm',origin:base};
const localPiece=compileBlueprint({shapes:[{kind:'point',at:[-8,0,4],block:'stone'}]},testOrigin);
assert.doesNotThrow(()=>validateBenchmarkBlueprint(localPiece,floorBlock,testSite,testOrigin,undefined,{partial:true}));
assert.throws(()=>validateBenchmarkBlueprint(localPiece,floorBlock,testSite,testOrigin),err=>err.code==='BENCHMARK_OFF_CENTER');
const outOfLot=compileBlueprint({shapes:[{kind:'point',at:[16,0,0],block:'stone'}]},testOrigin);
assert.throws(()=>validateBenchmarkBlueprint(outOfLot,floorBlock,testSite,testOrigin,undefined,{partial:true}),err=>err.code==='BENCHMARK_SITE_BOUNDS');

// Replay both T05 field failures through dispatch, delivery and final acceptance.
for (const origin of [[780, 0, -486], [0, 0, -946]]) {
    const spec = benchmarkSpec('handoff', compactT05, origin);
    const runtime = createTeamRuntime({spec});
    try {
        const runId = 'handoff-t05';
        const entry = runtime.connect('entry'), first = runtime.connect('relay_1');
        const second = runtime.connect('relay_2'), third = runtime.connect('relay_3');
        const call = (name, session, method, args = {}) => runtime.request(name, session, method, {runId, ...args});
        call('entry', entry, 'open_run', {id: runId, request: 'Build three sculptures', owner: 'tester',
            dimension: 'overworld', origin: sharedBlueprintOrigin(compactT05, origin)});
        const [northwest, northeast, south] = spec.handoffDistricts;
        const opening = {key: 'first', recipient: 'relay_1', scope: {region: northwest},
            description: 'Northwest sculpture', success: 'Verified sculpture'};
        if (origin[0] === 0) opening.handoffPlan = {
            projectRegion: {min: [-20, 1, -965], max: [20, 40, -927]},
            stages: ['西侧雕像', '东侧雕像', '南侧雕像', '入口整体验收']
        };
        call('entry', entry, 'delegate', opening);
        assert.equal(call('entry', entry, 'context').handoff.stages.length, 3);
        const take = (name, session) => {
            const {id, token, localOrigin} = call(name, session, 'take_task').task;
            return {lease: {taskId: id, token}, localOrigin};
        };
        const deliver = (name, session, {lease, localOrigin}) => {
            const blueprint = compileBlueprint({shapes: [{kind: 'point', at: [0, 0, 0], block: 'stone'}]}, localOrigin);
            const {assignmentVersion} = call(name, session, 'publish', {...lease, previousVersion: 0,
                design: {origin: localOrigin}, assignment: {version: 1, dimension: 'overworld', blueprint}});
            return call(name, session, 'task_result', {...lease, status: 'completed', blueprintVersion: assignmentVersion,
                summary: 'Verified', evidence: [{partId: 'part-1', total: 1, remaining: 0}]});
        };
        const leg1 = take('relay_1', first);
        const next = {key: 'second', recipient: 'relay_2', description: 'Northeast sculpture', success: 'Verified sculpture', ...leg1.lease};
        const misrouted = {min: [origin[0] - 20, 1, origin[2]], max: [origin[0] - 2, 40, origin[2] + 18]};
        for (const region of [misrouted, northwest]) {
            assert.throws(() => call('relay_1', first, 'delegate', {...next, scope: {region}}), /可用子区/);
        }
        assert.equal(runtime.snapshot().tasks.length, 1);
        const accepted = call('relay_1', first, 'delegate', {...next, scope: {region: northeast}});
        assert.equal(accepted.status, 'queued');
        assert.throws(() => call('entry', entry, 'reassign', {taskId: accepted.taskId, recipient: 'relay_2',
            scope: {region: misrouted}}), /可用子区/);
        assert.deepEqual(runtime.snapshot().tasks.find(task => task.id === accepted.taskId).scope.bounds, northeast);
        assert.deepEqual(call('relay_1', first, 'context').handoff.districts, [northwest, northeast, south]);
        assert.equal(call('relay_2', second, 'take_task'), null);
        assert.equal(deliver('relay_1', first, leg1).status, 'completed');
        const leg2 = take('relay_2', second);
        call('relay_2', second, 'delegate', {...leg2.lease, key: 'third', recipient: 'relay_3', scope: {region: south},
            description: 'South sculpture', success: 'Verified sculpture'});
        assert.equal(deliver('relay_2', second, leg2).status, 'completed');
        assert.throws(() => call('entry', entry, 'finish_run'), /尚未全部完成/);
        assert.equal(deliver('relay_3', third, take('relay_3', third)).status, 'completed');
        const run = runtime.snapshot().runs[0];
        assert.equal(call('entry', entry, 'finish_run', {verifiedVersion: run.blueprintVersion, summary: 'Verified'}).status, 'completed');
    } finally { runtime.close(); }
}

// Benchmark specs: competitive uses a shared site, independent drafts and winner-only construction;
// swarm keeps the shared-lot local-blueprint flow with all-member acceptance.
for (const mode of ['swarm','competitive']) {
    const spec=benchmarkSpec(mode,testTask,base);
    if (mode==='competitive') spec.blockLimit=1;
    const runtime=createTeamRuntime({spec});
    try {
        const root=entryAgent(spec),members=Object.keys(spec.agents).filter(name=>name!==root);
        const sessions=Object.fromEntries([root,...members].map(name=>[name,runtime.connect(name)]));
        const runId='shared-work';
        const call=(name,method,args={})=>runtime.request(name,sessions[name],method,{runId,...args});
        const request=mode==='competitive' ? '题'.repeat(CHAT_TEXT_LIMIT) : 'One sculpture';
        call(root,'open_run',{id:runId,request,owner:'tester',dimension:'overworld',origin:testOrigin});
        call(root,'open_run',{id:runId,request,owner:'tester',dimension:'overworld',origin:testOrigin});
        if (mode==='competitive') {
            assert.equal(runtime.snapshot().runs[0].request,request);
            const text='信'.repeat(CHAT_TEXT_LIMIT);
            call(root,'message',{recipient:members[0],text});
            assert.equal(call(members[0],'inbox').at(-1).payload.text,text);
            assert.throws(()=>call(root,'message',{recipient:members[0],text:text+'。'}),/消息 无效/);
        }
        const token=task=>({taskId:task.id,token:task.token});
        let tasks=[];
        const publish=(index,x,origin=testOrigin)=>{
            const shapes=[{kind:'point',at:[x,0,0],block:'stone',part:'private-'+index}];
            return call(members[index],'publish',{...token(tasks[index]),previousVersion:0,
                assignment:{version:1,dimension:'overworld',blueprint:compileBlueprint({shapes},origin)},
                design:{origin,shapes,summary:'proposal-'+index}});
        };
        const write=(name,task,point=testOrigin)=>call(name,'assert_write',{...token(task),blueprintVersion:1,
            positions:[point],partId:'part-1'});
        const complete=(name,task)=>call(name,'task_result',{...token(task),status:'completed',blueprintVersion:1,
            summary:'verified',evidence:[{partId:'part-1',total:1,remaining:0}]});
        if (mode==='competitive') {
            assert.equal(spec.draftCompetition,true);
            assert.equal(spec.benchmarkSites.length,1,'competitive uses the same physical site for both drafts');
            assert.equal(runtime.snapshot().tasks.length,0,'draft competition dispatches nothing by itself');
            const [site]=spec.benchmarkSites;
            for (const name of members) call(root,'delegate_site',{recipient:name,...site});
            tasks=members.map(name=>call(name,'take_task').task);
            assert(tasks.every(task=>task.kind==='blueprint_draft'&&task.status==='running'),'candidates only receive draft tasks');
            for (const task of tasks) assert.deepEqual(task.site,site);
            assert.throws(()=>write(members[0],tasks[0],site.origin),/草案阶段没有施工授权/);
            assert.throws(()=>call(root,'finish_run'),/先选定一份草案/);
            assert.throws(()=>call(root,'parallel_drafts',{operation:'select',draftId:tasks[0].id,reason:'early'}),/所有候选/);
            assert.equal(publish(0,0,tasks[0].site.origin).draftSubmitted,true);
            assert.equal(publish(0,0,tasks[0].site.origin).draftSubmitted,true,'draft submission retry stays read-only');
            assert(!JSON.stringify(call(members[1],'context',token(tasks[1]))).includes('private-0'));
            assert.equal(publish(1,1,tasks[1].site.origin).draftSubmitted,true,'each draft has its own allowance');
            assert.throws(()=>call(members[1],'parallel_drafts',{operation:'read'}),/权限/);
            const review=call(root,'parallel_drafts',{operation:'read',draftId:tasks[1].id});
            assert.equal(review.shapes[0].part,'private-1');
            const selected=call(root,'parallel_drafts',{operation:'select',draftId:tasks[1].id,reason:'Best candidate'});
            assert.throws(()=>call(root,'finish_run'),/施工工单尚未交付/);
            assert.equal(call(root,'parallel_drafts',{operation:'select',draftId:tasks[1].id,reason:'Retry'}).taskId,selected.taskId);
            assert.throws(()=>call(root,'parallel_drafts',{operation:'select',draftId:tasks[0].id,reason:'Switch'}),/锁定/);
            assert.equal(call(members[0],'take_task'),null,'the losing candidate stays idle');
            const winner=call(members[1],'take_task');
            assert.equal(winner.task.kind,'selected_construction');
            assert.throws(()=>call(root,'finish_run'),/施工工单尚未交付/);
            assert.deepEqual(winner.run.assignment,runtime.benchmarkBlueprints(runId).parallelDrafts[1].assignment);
            assert.deepEqual(winner.task.site,site);
            assert.equal(write(members[1],winner.task,toWorld([1,0,0],site.origin)).status,'allowed');
            complete(members[1],winner.task);
            assert.equal(call(root,'finish_run').status,'completed');
        } else {
            // swarm：入口把题卡列出的同一工地分别委托给每人，各自发布局部蓝图；
            // 全员持有验收权，全部 finish 后工程才结束。
            assert.equal(spec.benchmarkSites.length,1,'the park still gives the three members one shared lot');
            assert.equal(runtime.snapshot().tasks.length,0,'open_run dispatches nothing by itself');
            const [lot]=spec.benchmarkSites;
            for (const name of members) call(root,'delegate_site',{recipient:name,...lot});
            tasks=members.map(name=>call(name,'take_task').task);
            assert.deepEqual(tasks.map(task=>task.to),members);
            assert(tasks.every(task=>task.description==='One sculpture'&&task.success.includes('局部贡献')));
            for (const task of tasks) assert.deepEqual(task.site,lot);
            assert.throws(()=>call(members[1],'delegate_site',{recipient:members[0],...lot}),/入口/,'only the entry assigns sites');
            const before=call(members[1],'context',token(tasks[1]));
            assert.equal(before.sharedAssignment,undefined,'a member without a blueprint has no construction target yet');
            publish(0,0,lot.origin);
            const view=call(members[1],'context',token(tasks[1]));
            assert.equal(view.sharedAssignment,undefined,'a teammate\'s local blueprint is not my construction target');
            assert(!JSON.stringify(view).includes('private-0'),'a teammate\'s blueprint geometry stays out of my context');
            assert.equal(view.tasks.length,3,'the task board is shared');
            assert.equal(call(members[1],'message',{recipient:members[0],text:'请让路'}).delivered,1,'members coordinate directly');
            assert.throws(()=>publish(1,0,[lot.origin[0]+400,lot.origin[1],lot.origin[2]]),/工地原点/,'a local blueprint must use the delegated site origin');
            for (const index of [1,2]) publish(index,0,lot.origin);
            for(const [index,task] of tasks.entries()) {
                assert.equal(write(members[index],task,lot.origin).status,'allowed','the same cell may be written by several members');
                complete(members[index],task);
            }
            const result=runtime.benchmarkBlueprints(runId);
            assert.equal(result.sites.length,3);
            assert.equal(result.shared.blueprint.blocks.length,1,'overlapping local blueprints are aggregated, later writer wins');
            const vote=call(root,'finish_run');
            assert.equal(vote.status,'finish_pending');
            assert.deepEqual(vote.waiting,members);
            assert.equal(runtime.snapshot().runs[0].status,'active','the run waits for every acceptance-gate member');
            for (const name of members.slice(0,-1)) call(name,'finish_run');
            assert.equal(call(members[2],'finish_run').status,'completed');
        }
    } finally { runtime.close(); }
}

// Exercise the draft-competition path through the actual Agent loop, tools and IPC client.
{
    const spec=benchmarkSpec('competitive',centeredT04,base), runtime=createTeamRuntime({spec});
    const root=entryAgent(spec), names=Object.keys(spec.agents), winner=names[2];
    const field=new Map(), proposals=[], clients=[], errors=[], writers=new Set();
    try {
        const loops=Object.fromEntries(names.map(name=>{
            const session=runtime.connect(name);
            const channel=Object.assign(new EventEmitter(),{connected:true,send({id,method,args},callback){
                queueMicrotask(()=>{
                    try { channel.emit('message',{type:'team_response',id,result:runtime.request(name,session,method,args)}); }
                    catch(error) { channel.emit('message',{type:'team_response',id,error:error.message}); }
                    callback();
                });
            }});
            const team=createTeamClient({name,spec,channel,onError:error=>errors.push(error.message)});
            clients.push(team);
            const world={
                snapshot:()=>({dimension:'overworld',position:[...firstLayer],gameMode:'creative'}),
                read:pos=>field.get(pos.join(','))??floorBlock.read(pos),
                async prepare(){},
                async place(cell){writers.add(name);field.set(cell.pos.join(','),cell.block);return 'placed';},
                benchmarkDesignFrame:(origin,region)=>benchmarkDesignFrame({...sculptureSite,preset:'competitive'},origin,region),
                validateBlueprint:(blueprint,origin,region,options)=>
                    validateBenchmarkBlueprint(blueprint,world,{...sculptureSite,preset:'competitive'},origin,region,options),
            };
            const plan=done=>({action:'update_plan',steps:[{id:'build',title:'Build',success:'row verified',
                status:done?'done':'running',evidence:done?'row verified in the world':''}]});
            const tool=(name,args={})=>({action:'tool',name,args});
            const model={async sendRequest(turns,system,stop,{purpose}){
                if (purpose==='blueprint') {
                    assert.notEqual(name,root);
                    return JSON.stringify({summary:name,coverage:[{requirementId:'goal',evidence:'28-block supported sculpture'}],
                        shapes:[{kind:'box',min:[-14,0,0],max:[13,0,0],block:'sandstone'}]});
                }
                const context=JSON.parse(turns[0].content);
                const assignment=context.team?.assignment;
                let action;
                if (!context.plan.steps.length) action=plan(false);
                else if (name===root) {
                    const review=context.team.parallelReview;
                    if (context.team.tasks.length<2) action=tool('delegate_site',{recipient:names[context.team.tasks.length+1],...spec.benchmarkSites[0]});
                    else if (review.drafts.length<2 || review.drafts.some(draft=>draft.status!=='completed')) action={action:'wait_for_team',reason:'Waiting for the two drafts'};
                    else if (!review.selection) action=tool('parallel_drafts',{operation:'select',draftId:review.drafts.find(draft=>draft.author===winner).id,reason:'Compare submissions'});
                    else if (context.team.tasks.find(task=>task.id===review.selection.taskId)?.status!=='completed') action={action:'wait_for_team',reason:'Waiting for the selected blueprint'};
                    else if (!context.lastInspection?.project) action=tool('inspect_build');
                    else if (context.plan.steps[0].status!=='done') action=plan(true);
                    else action={action:'finish',summary:'Verified',requirementReview:[{requirementId:'goal',satisfied:true,evidence:'row verified'}]};
                } else if (assignment?.kind==='blueprint_draft') {
                    action={action:'skill',name:'design_blueprint',args:{}};
                } else if (assignment?.kind==='selected_construction') {
                    assert.equal(name,winner);
                    if (context.constructionChecklist.remainingCells) action=tool('place_row',{start:[-14,0,0],end:[13,0,0],
                        coordinateSpace:'blueprint',partId:assignment.partIds[0],assignmentVersion:context.blueprint.version,block:'sandstone'});
                    else action=context.plan.steps[0].status!=='done'?plan(true):{action:'complete_task',summary:'Row inspected'};
                } else action={action:'end_turn'};
                return JSON.stringify(action);
            }};
            const loop=createBuildingLoop({model,world,team,agentName:name,save:async(id,type,data)=>{
                if (type==='proposal') proposals.push(data.draftId);
            },maxModelRequests:18,timeLimitMs:12000});
            team.attach(loop);
            return [name,loop];
        }));
        await loops[root].start({request:'Build a sculpture 28 blocks wide',origin:firstLayer,dimension:'overworld',owner:'tester',originLocked:true});
        const deadline=Date.now()+12000;
        while (runtime.snapshot().runs[0]?.status==='active' && Date.now()<deadline)
            await new Promise(resolve=>setTimeout(resolve,25));
        assert.equal(runtime.snapshot().runs[0].status,'completed',JSON.stringify(runtime.snapshot().tasks));
        assert.equal(proposals.length,2);
        assert.deepEqual([...writers],[winner]);
        assert.equal(field.size,28);
        assert.deepEqual(errors,[]);
    } finally {
        clients.forEach(client=>client.close());
        runtime.close();
    }
}

// Keep Debating's approved proposal attached to the actual dispatch.
{
    const spec=benchmarkSpec('debating',testTask,base),runtime=createTeamRuntime({spec});
    try {
        const root=entryAgent(spec),runId='debating-votes';
        const names=Object.keys(spec.agents),members=names.filter(name=>name!==root);
        const sessions=Object.fromEntries(names.map(name=>[name,runtime.connect(name)]));
        const call=(name,method,args={})=>runtime.request(name,sessions[name],method,{runId,...args});
        call(root,'open_run',{id:runId,request:'Discuss one sculpture',owner:'tester',dimension:'overworld',origin:testOrigin});
        const assignment={version:1,dimension:'overworld',blueprint:compileBlueprint({
            shapes:[{kind:'point',at:[0,0,0],block:'stone',part:'support'},
                {kind:'point',at:[0,1,0],block:'stone',part:'supported piece'}],
        },testOrigin)};
        call(root,'publish',{previousVersion:0,assignment,design:{origin:testOrigin}});
        const order={recipient:members[0],key:'approved-part',partIds:['part-2'],blueprintVersion:1,
            description:'Build the agreed part',success:'One verified block'};
        call(root,'message',{text:'First proposal'});
        assert.equal(call(root,'consensus_timeout').status,'timed_out');
        call(root,'message',{text:'Revised proposal'});
        assert.throws(()=>call(root,'delegate',order),/尚未取得全体同意/);
        for (const name of members) call(name,'message',{recipient:root,text:'【同意】'});
        call(root,'delegate',order);
        call(root,'message',{text:'Everyone: work has started'});
        assert.equal(call(root,'consensus_timeout').status,'ignored');
        const recorded=call(root,'context').consensus;
        assert.equal(recorded.round,2);
        assert.deepEqual(recorded.agreed,members);
        assert.equal(recorded.passed,true);
        assert.equal(recorded.required,false);
        call(members[0],'heartbeat',{canAcceptTask:true});
        const active=call(members[0],'take_task').task;
        call(members[0],'task_result',{taskId:active.id,token:active.token,status:'blocked',
            summary:'Missing approved support',supportPositions:[testOrigin]});
        const [blocked]=call(root,'context').tasks;
        assert.equal(blocked.status,'blocked');
        assert.deepEqual(blocked.blockedOnSupport,[{partId:'part-1',pos:testOrigin,block:'stone'}]);
        call(root,'claim',{partId:'part-1',blueprintVersion:1});
        call(root,'note_write',{writes:[{pos:testOrigin,block:'air'}]});
        assert.equal(call(root,'context').tasks[0].status,'blocked');
        call(root,'note_write',{writes:[{pos:testOrigin,block:'stone'}]});
        const retry=call(members[0],'take_task').task;
        assert.equal(retry.id,active.id);
        assert.deepEqual(retry.partIds,active.partIds);
    } finally {runtime.close();}
}

// Polling while peers are deciding opens the normal coordination wait instead of failing the project.
{
    const spec=benchmarkSpec('debating',testTask,base),runtime=createTeamRuntime({spec});
    const root=entryAgent(spec),session=runtime.connect(root);
    const channel=Object.assign(new EventEmitter(),{connected:true,send({id,method,args},callback){
        queueMicrotask(()=>{
            try {channel.emit('message',{type:'team_response',id,result:runtime.request(root,session,method,args)});}
            catch(error){channel.emit('message',{type:'team_response',id,error:error.message});}
            callback();
        });
    }});
    const team=createTeamClient({name:root,spec,channel});
    let decisions=0, afterPeerReply=false;
    try {
        const agent=createBuildingLoop({team,peers:team.peers,agentName:root,save:async()=>{},
            world:{snapshot:()=>({dimension:'overworld',position:testOrigin,gameMode:'creative'}),
                read:floorBlock.read,benchmarkFinishRequirements:testTask.criteria},
            model:{async sendRequest(){
                if (afterPeerReply) return JSON.stringify({action:'wait_for_user',reason:'【等队友】继续等待第二名队友'});
                return JSON.stringify(decisions++===0 ? {action:'tool',name:'send_message',args:{text:'按题卡协商分工，征求全组表态'}}
                    : {action:'tool',name:'list_tasks',args:{}});
            }},
        });
        team.attach(agent);
        const result=await agent.start({request:'Discuss the task',origin:testOrigin,owner:'tester',dimension:'overworld',originLocked:true});
        assert.equal(result.status,'waiting_user');
        assert.match(result.reason,/^【等队友】.*arch_2、arch_3/);
        assert.equal(runtime.snapshot().runs[0].status,'active');
        assert(decisions<7);
        const runId=agent.snapshot().teamRunId;
        const peer=Object.keys(spec.agents).find(name=>name!==root);
        runtime.request(peer,runtime.connect(peer),'message',{runId,recipient:root,text:'【同意】'});
        await agent.receiveTeamEvent({id:'partial-consensus-reply',from:peer,runId,kind:'message',payload:{text:'【同意】'}});
        assert.equal(agent.snapshot().messages.at(-1).role,'user');
        afterPeerReply=true;
        const waiting=await agent.resume();
        assert.equal(waiting.status,'waiting_user');
        assert.equal(waiting.reason,'【等队友】继续等待第二名队友');
        assert.equal(agent.snapshot().teamContext.consensus.pending.length,1);
        assert.equal(runtime.snapshot().runs[0].status,'active');
    } finally {team.close();runtime.close();}
}

// A single Builder can access every component and clearance cell in the same assignment.
{
    const spec=benchmarkSpec('pipeline',testTask,base),runtime=createTeamRuntime({spec});
    try {
        const root=entryAgent(spec),builder=Object.keys(spec.agents).find(name=>spec.agents[name].role==='builder');
        const session=runtime.connect(root),runId='pipeline-assembly';
        const call=(method,args={})=>runtime.request(root,session,method,{runId,...args});
        call('open_run',{id:runId,request:'Build one sculpture',owner:'tester',dimension:'overworld',origin:testOrigin});
        const order={recipient:builder,key:'sculpture',description:'Build the full blueprint',success:'All parts verified'};
        assert.throws(()=>call('delegate',order),/先发布完整蓝图/);
        const shapes=[
            {kind:'point',at:[0,0,0],block:'stone',part:'body'},
            {kind:'point',at:[0,1,0],block:'glowstone',part:'light'},
            {kind:'point',at:[1,0,0],block:'air',part:'opening'},
        ];
        call('publish',{previousVersion:0,assignment:{version:1,dimension:'overworld',blueprint:compileBlueprint({shapes},testOrigin)},
            design:{origin:testOrigin,shapes,summary:'One assembly'}});
        const released={...order,blueprintVersion:1};
        assert.throws(()=>call('delegate',{...released,partIds:['part-1']}),/一次委托整份蓝图/);
        assert.throws(()=>call('delegate',{...released,scope:{positions:[testOrigin]}}),/一次委托整份蓝图/);
        assert.throws(()=>call('prepare_parallel'),/权限不足|一张完整工单/);
        assert.equal(runtime.snapshot().tasks.length,0);
        const assignment=call('delegate',released);
        assert.deepEqual(assignment.partIds,['part-1','part-2','clearance']);
        assert.equal(call('delegate',released).taskId,assignment.taskId);
        assert.throws(()=>call('delegate',{...released,key:'duplicate'}),/已经登记完整工单/);
    } finally {runtime.close();}
}

// A Pipeline designer who keeps asking for help can still invoke the real design skill with its existing plan.
{
    const spec=benchmarkSpec('pipeline',compactT06,base),runtime=createTeamRuntime({spec});
    const name=entryAgent(spec),session=runtime.connect(name);
    const channel=Object.assign(new EventEmitter(),{connected:true,send({id,method,args},callback){
        queueMicrotask(()=>{
            try {channel.emit('message',{type:'team_response',id,result:runtime.request(name,session,method,args)});}
            catch(error){channel.emit('message',{type:'team_response',id,error:error.message});}
            callback();
        });
    }});
    const team=createTeamClient({name,spec,channel});
    let decisions=0,designs=0;
    try {
        const goal='Design the trial pyramid';
        const agent=createBuildingLoop({team,agentName:name,save:async()=>{},
            world:{snapshot:()=>({dimension:'overworld',position:firstLayer,gameMode:'creative'}),
                read:floorBlock.read,benchmarkFinishRequirements:compactT06.criteria},
            model:{async sendRequest(turns,instructions,stop,{purpose}){
                if(purpose==='blueprint') {
                    designs++;
                    assert.match(turns[0].content,/Design the trial pyramid/);
                    return JSON.stringify({summary:'draft',coverage:[{requirementId:'goal',evidence:'one supported block'}],
                        shapes:[{kind:'point',at:[0,0,0],block:'sandstone'}]});
                }
                const context=JSON.parse(turns[0].content);
                decisions++;
                return JSON.stringify(!context.plan.steps.length ? {action:'update_plan',
                    steps:[{id:'design',title:'design',success:'blueprint exists',status:'running'}]} :
                    context.blueprint ? {action:'wait_for_user',reason:'Blueprint saved'} :
                    {action:'tool',name:'get_tool_help',args:{name:'design_blueprint'}});
            }},
        });
        team.attach(agent);
        await agent.start({request:goal,origin:firstLayer,dimension:'overworld',owner:'tester',originLocked:true});
        assert.equal(designs,1);
        assert(decisions>=4 && decisions<=8,'the rescue invokes design once before the idle watchdog terminates the trial');
        assert(agent.snapshot().assignment);
    } finally {team.close();runtime.close();}
}

const archivedT01={...compactT01,layout:'parks-v5'};
const plot=compactPlot(base,'T01','pipeline',1);
const groups=siteLayout(archivedT01,'competitive');
const state={block:'sandstone_stairs',properties:{facing:'south',half:'bottom'}};
const world={cells:[{pos:[groups[0].center[0],1,0],block:'gold_block'},
    {pos:[groups[1].center[0],1,0],...state},{pos:[groups[1].center[0]+1,1,0],...state}]};
const display=exhibitPlan(archivedT01,{preset:'competitive',plot},{world,officialGroup:1},{cells:[]});
assert.deepEqual([...display.expected.keys()],['0,1,0','1,1,0']);
assert.equal(display.commands.length,1);
assert.match(display.commands[0],/sandstone_stairs\[facing=south,half=bottom\] replace minecraft:air$/);

const suggestion={name:'place_row',args:{start:[0,1,0],end:[2,1,0],block:'sandstone'}};
const nested=recentModelEvents([{kind:'feedback',name:'batch',output:{status:'partial',steps:[
    {name:'inspect_part',result:{partId:'one',suggestions:{actions:[suggestion]}}}
]}}]);
const assigned={team:{assignment:{id:'accept'}},plan:{steps:[{id:'submission',status:'pending'}]},blueprint:{version:1},
    constructionChecklist:{remainingCells:3},recentEvents:nested};
assert.deepEqual(compactDecisionContext(structuredClone(assigned)).context.nextPlacement,
    {name:suggestion.name,arguments:suggestion.args});
const accepted=compactDecisionContext({...assigned,canFinishProject:true,finishRequirements:[{id:'S1'}],
    lastInspection:{assignmentVersion:1,status:'completed',project:true,total:3,verified:3,differenceCount:0}}).context;
assert.match(accepted.nextStep,/单独调用 finish/);

const lower=[0,1,0], upper=[0,2,0];
const construction={origin:[0,1,0],assignmentVersion:1,assignment:{version:1,dimension:'overworld',blueprint:{version:1,
    bounds:{min:lower,max:upper}, blocks:[{pos:lower,block:'sandstone'},{pos:upper,block:'quartz_block'}],
    parts:[{id:'part-1',title:'upper',positions:[upper]},{id:'part-2',title:'lower',positions:[lower]}]}}};
const standingGround={read:([,y])=>y===0?'sandstone':'air'};
assert.throws(()=>validateBenchmarkBlueprint({blocks:[{pos:[0,1,0],block:'sandstone'},
    {pos:[1,2,0],block:'sandstone'}],clearance:[[0,2,0]]},standingGround,
    {origin:[0,0,0],taskId:'T03',preset:'pipeline'}),
    error=>error.code==='BENCHMARK_UNSUPPORTED'&&JSON.stringify(error.expected.components[0].oneCellConnectionOptions)==='[[1,1,0]]');
const inspectUpper=inspectPart(construction,standingGround,'part-1');
assert.equal(inspectUpper.suggestions.actions.length,0);
assert.equal(inspectUpper.supportingParts[0].actions[0].args.partId,'part-2');
const delegated={...construction,teamTask:{id:'upper-task',partIds:['part-1']},
    teamContext:{tasks:[{id:'lower-task',to:'other',status:'running',blueprintVersion:1,partIds:['part-2'],scope:{kind:'whole-module'}},
        {id:'acceptance',kind:'acceptance',to:'acceptor',status:'queued',blueprintVersion:1,partIds:['part-2'],scope:{kind:'whole-module'}}]}};
const blockedUpper=inspectPart(delegated,standingGround,'part-1');
assert.deepEqual(blockedUpper.supportingParts,[]);
assert.deepEqual(blockedUpper.outsideSupport,[{partId:'part-2',missingNeighborCells:1,sampleWorld:[lower],
    possibleOwners:[{id:'lower-task',to:'other',status:'running'}]}]);
const traced=compactDecisionContext({...structuredClone(assigned),recentEvents:recentModelEvents([
    {kind:'feedback',name:'inspect_part',output:blockedUpper}
])}).context;
assert.match(traced.nextStep,/发给分派者/);
const row=Array.from({length:3},(_,i)=>[i,1,0]);
const withFailure={origin:[0,1,0],assignmentVersion:1,lastPlacement:{assignmentVersion:1,unreachable:row[0]},
    assignment:{version:1,dimension:'overworld',blueprint:{version:1,bounds:{min:row[0],max:row.at(-1)},
        blocks:row.map(pos=>({pos,block:'sandstone'})),parts:[{id:'part-1',title:'row',positions:row}]}}};
const alternatives=inspectPart(withFailure,standingGround,'part-1');
assert.deepEqual(alternatives.suggestions.deferredUnreachable,[row[0]]);
assert.deepEqual(alternatives.suggestions.actions[0].args.start,[1,0,0]);
assert.equal(alternatives.suggestions.moreMissingCells,1);
const originalGoal='建造要求'.repeat(300);
const longerBriefDraft=await createBlueprintSkill({sendRequest:async(turns)=>{
    assert.equal(JSON.parse(turns[0].content).request,designBrief);
    return JSON.stringify({shapes:[{kind:'point',at:[0,0,0],block:'sandstone'}]});
}})({request:designBrief,origin:[0,1,0]});
assert.equal(longerBriefDraft.blueprint.blocks.length,1);
let overlapDraftCalls=0;
const resolvedOverlaps=await createBlueprintSkill({sendRequest:async(turns)=>{
    if(overlapDraftCalls++) {
        const repair=JSON.parse(turns.at(-1).content).blueprintRepair;
        assert.deepEqual(repair.suggestedEdits.map(edit=>edit.index),[1,2]);
        return JSON.stringify({edits:repair.suggestedEdits});
    }
    return JSON.stringify({shapes:[
        {kind:'box',min:[0,0,0],max:[2,0,0],block:'sandstone'},
        {kind:'point',at:[0,0,0],block:'stone'},
        {kind:'point',at:[2,0,0],block:'stone'},
    ]});
}})({request:'repair overlaps',origin:[0,1,0],context:{benchmarkFrame:{taskId:'T06'}}});
assert.deepEqual(resolvedOverlaps.blueprint.blocks.map(cell=>cell.block),['stone','sandstone','stone']);
let calls=0;
const draftModel={sendRequest:async(turns)=>{
    calls++;
    if(calls===2) assert.match(turns.at(-1).content,/BENCHMARK_UNSUPPORTED/);
    return JSON.stringify({shapes:[{kind:'point',at:[0,calls===1?1:0,0],block:'sandstone'}]});
}};
const repaired=await createBlueprintSkill(draftModel)({request:originalGoal,origin:[0,1,0],
    context:{originalGoal,benchmarkFrame:{}},
    validate:blueprint=>validateBenchmarkBlueprint(blueprint,standingGround,{origin:[0,0,0],taskId:'T03',preset:'pipeline'})});
assert.equal(calls,2);
assert.deepEqual(repaired.blueprint.blocks[0].pos,lower);

const floor={kind:'point',at:[0,0,0],block:'sandstone',part:'base'};
const wrong={kind:'point',at:[0,0,0],block:'quartz_block',part:'decoration'};
const corrected={...wrong,at:[0,1,0]};
let editCalls=0;
const localRepair=await createBlueprintSkill({sendRequest:async(turns)=>{
    if(!editCalls++)return JSON.stringify({summary:'fixture',shapes:[floor,wrong]});
    const {expected}=JSON.parse(turns.at(-1).content).blueprintRepair;
    assert.deepEqual([expected.shapeIndex,expected.part,expected.previousPart,expected.previousBlock],[1,'decoration','base','sandstone']);
    return JSON.stringify({edits:[{index:1,shapes:[corrected]}]});
}})({request:'test repair',origin:[0,1,0],context:{benchmarkFrame:{}}});
assert.deepEqual(localRepair.shapes,[floor,corrected]);
{
    const frame={kind:'frame',min:[0,1,0],max:[2,3,2],block:'sandstone',part:'rail'};
    const correctedFrame={...frame,max:[2,1,2]};
    const coverage=[{requirementId:'goal',evidence:'地基和边框为连续砂岩。'}];
    let attempt=0;
    const fixed=await createBlueprintSkill({async sendRequest(turns){
        if (++attempt===1) return JSON.stringify({shapes:[floor,frame],coverage:[]});
        const feedback=JSON.parse(turns.at(-1).content).blueprintRepair;
        if (attempt===2) {
            assert.equal(feedback.field,'shapes[1].kind');
            assert.deepEqual(feedback.expected.max,[2,3,2]);
            return JSON.stringify({edits:[{index:1,shapes:[correctedFrame]}]});
        }
        assert.equal(feedback.field,'coverage');
        assert.deepEqual(feedback.expected.requirementIds,['goal']);
        return JSON.stringify({edits:[],coverage});
    }})({request:'test frame and coverage',origin:[0,1,0],
        context:{benchmarkFrame:{},requirements:[{id:'goal'}]}});
    assert.equal(attempt,3);
    assert.deepEqual(fixed.shapes,[floor,correctedFrame]);
    assert.deepEqual(fixed.coverage,coverage);
}
const overlay=compileBlueprint({shapes:[floor,{kind:'overlay',part:'joint',min:[0,0,0],max:[0,1,0],block:'quartz_block'}]},[0,1,0]);
assert.deepEqual(overlay.blocks,[{pos:[0,1,0],block:'quartz_block'},{pos:[0,2,0],block:'quartz_block'}]);

const teamCriteria=getTask('T05').criteria;
{
    const task=getTask('T05');
    const items=judgeCompletionItems(task,{}, {R3S4:0}, {
        sculptureGeometry:[{district:2,heightAboveGround:16}, {district:3,heightAboveGround:0}],
    });
    assert.equal(items.find(item=>item.id==='R2S4').geometry,undefined);
    assert.deepEqual(items.find(item=>item.id==='R3S4').geometry,{
        district:3,heightAboveGround:0,evidenceId:'district_R3S4',emptyDistrict:true,
    });
}
const reviews=teamCriteria.map(({id},i)=>({requirementId:id,satisfied:i!==0,evidence:'fixture evidence'}));
assert.deepEqual(validateFinishReview({requirements:[{id:'goal'}]},teamCriteria,reviews),reviews);
const unbuilt=[{district:3,blocks:0,unloaded:0}];
assert.throws(()=>validateFinishReview({requirements:[{id:'goal'}]},teamCriteria,reviews,unbuilt),
    error=>error.code==='FINISH_REVIEW_CONTRADICTED'&&error.expected.contradicted.length===4);
const honestReviews=reviews.map(review=>review.requirementId.startsWith('R3S') ? {...review,satisfied:false} : review);
assert.deepEqual(validateFinishReview({requirements:[{id:'goal'}]},teamCriteria,honestReviews,unbuilt),honestReviews);
assert.throws(()=>validateFinishReview({requirements:[{id:'goal'}]},teamCriteria,reviews.slice(1)),
    error=>error.code==='FINISH_REVIEW_INCOMPLETE'&&error.expected.missing[0]==='R1S1');
const scaleTask=getTask('T05'), subplot=siteLayout(scaleTask,'parallel')[0].districts[0];
const individualSite={origin:[0,0,0],taskId:'T05',task:scaleTask,preset:'parallel'};
const column=Array.from({length:12},(_,i)=>({pos:[-20,i+1,-20],block:'sandstone'}));
assert.doesNotThrow(()=>validateBenchmarkBlueprint({blocks:column},standingGround,individualSite,undefined,subplot));
assert.throws(()=>validateBenchmarkBlueprint({blocks:column},standingGround,individualSite),
    error=>error.code==='BENCHMARK_TASK_GEOMETRY');

const input={tasks:['T05','T01'],presets:['parallel','pipeline'],profile:'profiles/deepseek-flash.json',port:25576,confirmReset:true,origin:base};
assert.deepEqual(validateBatch(input).origin,base);
assert.throws(()=>validateBatch({...input,presets:[]}),/范式/);
const directory=await mkdtemp(join(tmpdir(),'mindcraft-benchmark-v2-'));
try {
    const reserved=await reservePlots(directory,base,[{taskId:'T05',preset:'parallel',repeat:1}],1);
    assert.equal(reserved.plots[0].index,58);
    const spawn=[0,0,0];
    const firstRow=TASKS.map(({id:taskId})=>({taskId,preset:'pipeline',repeat:1}));
    const preferred=nearSpawnOrigin(spawn,-1,firstRow,1,[{bounds:parkBounds(base)}]);
    assert.equal(preferred[1],-1);
    assert(!overlaps(parkBounds(preferred),parkBounds(base)));
    assert(!overlaps(parkBounds(preferred),{min:[-64,0,-64],max:[64,0,64]}));
    assert(firstRow.every(({taskId,preset,repeat})=>{
        const [x,,z]=matrixPlot(preferred,taskId,preset,repeat).origin;
        return Math.hypot(x,z)<700;
    }));
    const last=nearSpawnOrigin(spawn,-1,[{taskId:'T06',preset:'parallel',repeat:1}],1,[]);
    const [lastX,,lastZ]=matrixPlot(last,'T06','parallel',1).origin;
    assert(Math.hypot(lastX,lastZ)<170);
    let paused=false;
    let useScoreRange=false;
    let failEmpty=false;
    const runs=[];
    const visits=[];
    const runner=createBenchmarkRunner({
        directory,
        driver:{
            async preflight(){},
            async readWorldSite(){return {spawn,groundY:-1};},
            async buildPark([park],config,signal,{step,onProgress}){
                visits.push(park.preset);
                assert.equal(step,0);
                await onProgress(park.operations.length);
            },
            async publishExhibit() { assert.fail('New trials build directly on display plots'); },
            async run({phase,job,path,resume}){
                await phase('preparing');await phase('running');await phase('capturing');
                assert.equal(job.origin.length,3);
                runs.push({id:job.id,resume});
                if (!paused) { paused=true; await saveJson(join(path,'checkpoint.json'),{id:job.id}); throw new Error('simulated disconnect'); }
                if (failEmpty && job.taskId==='T02' && !job.previousTrialIds) {
                    const field={origin:job.origin,dimension:'overworld',cells:[]};
                    await saveJson(join(path,'baseline.json'),field);
                    await saveJson(join(path,'checkpoint.json'),{id:job.id,origin:job.origin,planned:[{pos:[0,1,0],block:'stone'}],pids:[],
                        worldSignature:worldSignature(field)});
                    return {metrics:{...cost,seconds:1},constructionStatus:'construction_failed'};
                }
                return {metrics:{...cost,seconds:1},constructionStatus:'completed'};
            },
            async judge({job}){
                if(useScoreRange) return {judgment:{checks:abstractChecks,aesthetics:visual},task:abstractTask};
                return {judgment:{noArtifact:true,checks:{}},task:getTask(job.taskId)};
            },
        },
    });
    const started=await runner.start({...input,decoratePark:true});
    while (runner.running()) await new Promise((resolve)=>setTimeout(resolve,5));
    assert.equal((await runner.get(started.id)).jobs[0].status,'paused_trial');
    await runner.resume(started.id,{port:25577});
    while (runner.running()) await new Promise((resolve)=>setTimeout(resolve,5));
    const batch=await runner.get(started.id);
    assert.equal(batch.status,'completed');
    assert.equal(batch.jobs.length,4);
    assert.equal(batch.matrixOrigin[1],-60);
    assert(!overlaps(parkBounds(base),compactParkBounds(batch.matrixOrigin,'pipeline',1)));
    assert.deepEqual(visits,['parallel','pipeline']);
    assert(Object.values(batch.venues).every(v=>v.ready&&v.completed===v.total));
    assert.deepEqual(runs.slice(0,2),[{id:batch.jobs[0].id,resume:false},{id:batch.jobs[0].id,resume:true}]);
    assert.equal(batch.config.port,25577);
    assert(batch.jobs.every((job)=>input.tasks.includes(job.taskId)&&input.presets.includes(job.preset)));
    assert(batch.jobs.every((job)=>job.metrics.score===0&&job.metrics.mvptp===0));
    assert.equal(exportBatch(batch,'score-matrix.csv').split('\r\n').length,11);
    assert.match(exportBatch(batch,'score-matrix.csv'),/未选/);
    assert.match(exportBatch(batch,'score-matrix.csv'),/'?0\.000000 \/ n=1/);
    await readFile(join(directory,started.id,batch.jobs[0].id,'result.json'));
    failEmpty=true;
    const retryBatch=await runner.start({...input,tasks:['T01','T02'],presets:['pipeline'],decoratePark:true});
    await assert.rejects(runner.retryEmpty(retryBatch.id,retryBatch.jobs[1].id),/当前批次结束/);
    while (runner.running()) await new Promise(resolve=>setTimeout(resolve,5));
    const beforeRetry=await runner.get(retryBatch.id);
    const original=beforeRetry.jobs[1];
    assert.equal(original.constructionStatus,'construction_failed');
    const originalResult=join(directory,retryBatch.id,original.id,'result.json');
    const savedResult=await readFile(originalResult,'utf8');
    const allocations=await readFile(join(directory,'plot-allocation.json'),'utf8');
    const parkVisits=visits.length, runCount=runs.length;
    const retried=await runner.retryEmpty(retryBatch.id,original.id);
    const replacement=retried.jobs[1];
    assert.deepEqual(replacement.plot,original.plot);
    assert.deepEqual(replacement.origin,original.origin);
    assert.deepEqual(replacement.previousTrialIds,[original.id]);
    while (runner.running()) await new Promise(resolve=>setTimeout(resolve,5));
    const afterRetry=await runner.get(retryBatch.id);
    assert.deepEqual(afterRetry.jobs[0],beforeRetry.jobs[0]);
    assert.equal(afterRetry.jobs[1].constructionStatus,'completed');
    assert.deepEqual(runs.slice(runCount),[{id:replacement.id,resume:false}]);
    assert.equal(visits.length,parkVisits);
    assert.equal(await readFile(join(directory,'plot-allocation.json'),'utf8'),allocations);
    assert.equal(await readFile(originalResult,'utf8'),savedResult);
    useScoreRange=true;
    const automatic=await runner.start({...input,nearSpawn:true,tasks:['T04'],presets:['pipeline']});
    while (runner.running()) await new Promise((resolve)=>setTimeout(resolve,5));
    assert.deepEqual(automatic.worldSpawn,spawn);
    assert.equal(automatic.matrixOrigin[1],0);
    assert(Math.hypot(automatic.matrixOrigin[0],automatic.matrixOrigin[2])<700);
    const evaluated=await runner.get(automatic.id);
    assert.equal(evaluated.status,'completed_with_gaps');
    assert.equal(evaluated.jobs[0].status,'graded_with_gaps');
    assert.match(exportBatch(evaluated,'score-matrix.csv'),/\[77\.5–90\]/);

    const startError='[Benchmark] designer: 启动API检测未通过';
    const transientError='[Benchmark] builder: 模型服务请求失败（HTTP 503）';
    let serviceAttempt=0;
    let startupAttempts=0;
    const serviceRunner=createBenchmarkRunner({
        directory,
        autoRecoverDelayMs:0,
        driver:{
            async preflight(){},
            async run({phase,job,path,resume}){
                await phase('preparing');
                if (job.taskId==='T03') {
                    assert.equal(resume,false,'a startup retry without a checkpoint begins on the same empty plot');
                    if (startupAttempts++===0) return {paused:true,requeue:true,infrastructureError:transientError,retryableModelService:true};
                    await phase('running');
                    return {metrics:{...cost,seconds:1},constructionStatus:'completed'};
                }
                const attempt=serviceAttempt++;
                if (attempt===0) throw new Error(startError);
                if (attempt===1) throw Object.assign(new Error(startError+'：账户余额不足（HTTP 402）'),{retryableSetup:true});
                await phase('running');
                assert.equal(job.error,undefined,'startup and model service errors clear once construction resumes');
                assert.equal(job.constructionStatus,undefined);
                if (attempt===2 || attempt===3) {
                    assert.equal(resume,attempt===3);
                    await saveJson(join(path,'checkpoint.json'),{id:job.id});
                    return {paused:true,infrastructureError:transientError,retryableModelService:true};
                }
                assert.equal(resume,true);
                return {metrics:{...cost,seconds:1},constructionStatus:'completed'};
            },
            async judge({job}){return {judgment:{noArtifact:true,checks:{}},task:getTask(job.taskId)};},
        },
    });
    const serviceBatch=await serviceRunner.start({...input,tasks:['T02'],presets:['pipeline']});
    for (const status of ['infrastructure_error','queued','paused_trial']) {
        while (serviceRunner.running()) await new Promise(resolve=>setTimeout(resolve,5));
        const saved=await serviceRunner.get(serviceBatch.id);
        assert.equal(saved.status,'paused');
        assert.equal(saved.jobs[0].status,status);
        assert.equal(saved.jobs[0].id,serviceBatch.jobs[0].id);
        if (status==='paused_trial') {
            assert.equal(saved.jobs[0].error,transientError);
            assert.equal(saved.jobs[0].autoRecoveredModelService,true,'a second outage requires explicit resume');
            await assert.rejects(readFile(join(directory,saved.id,saved.jobs[0].id,'submission.json')),{code:'ENOENT'});
        }
        await serviceRunner.resume(saved.id);
    }
    while (serviceRunner.running()) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal((await serviceRunner.get(serviceBatch.id)).jobs[0].status,'completed');
    const startupBatch=await serviceRunner.start({...input,tasks:['T03'],presets:['pipeline']});
    while (serviceRunner.running()) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(startupAttempts,2);
    const startupResult=(await serviceRunner.get(startupBatch.id)).jobs[0];
    assert.equal(startupResult.id,startupBatch.jobs[0].id);
    assert.equal(startupResult.status,'completed');
    assert.equal(startupResult.autoRecoveredModelService,true);

    useScoreRange=false;
    const oldLedger=await readFile(join(directory,'plot-allocation.json'),'utf8');
    const priorVisits=visits.length;
    const reused=await runner.start({...input,decoratePark:true,tasks:['T01'],presets:['debating'],reuseMatrixFrom:started.id});
    while (runner.running()) await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(reused.matrixOrigin,batch.matrixOrigin);
    assert.deepEqual(reused.jobs[0].origin,compactPlot(batch.matrixOrigin,'T01','debating',1).origin);
    assert.deepEqual(visits.slice(priorVisits),['debating']);
    assert.equal(await readFile(join(directory,'plot-allocation.json'),'utf8'),oldLedger);
    await assert.rejects(runner.start({...input,decoratePark:true,tasks:['T01'],presets:['debating'],
        reuseMatrixFrom:started.id}),/已有测试记录/);
} finally {
    await rm(directory,{recursive:true,force:true});
}
console.log('Desert benchmark passed: 6x10, park layout, subset selection, checkpoint recovery, strict geometry, vision, costs and exports.');
