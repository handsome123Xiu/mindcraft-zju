import { readFileSync } from 'node:fs';
import { compileBlueprint, MATERIALS } from './blueprint.js';
import { materialSummary } from './materials.js';
import { DESIGN_BRIEF_LIMIT } from './action-protocol.js';

export const BLUEPRINT_SKILL = Object.freeze({
    name: 'design_blueprint',
    description: 'Design or revise a blueprint using the goal, requirements, observations and failure feedback.',
    path: new URL('./skills/design-blueprint/SKILL.md', import.meta.url)
});

export const blueprintRepairErrors=new Set(['INVALID_BLUEPRINT_JSON','INVALID_BLUEPRINT_GEOMETRY',
    'BENCHMARK_UNSUPPORTED','BENCHMARK_SITE_BOUNDS','BENCHMARK_TASK_GEOMETRY','BENCHMARK_OFF_CENTER','BENCHMARK_BLOCK_LIMIT']);

function parseDesignReply(text, previous) {
    const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    let spec;
    try { spec = JSON.parse(json); } catch { throw Object.assign(new Error('模型没有返回有效的蓝图 JSON；返回单个包含 summary、coverage、shapes 的对象'), { code: 'INVALID_BLUEPRINT_JSON' }); }
    if(!previous?.shapes || !Object.hasOwn(spec??{},'edits')) return spec;
    const edits=spec.edits;
    const replacements=new Map();
    if(!Array.isArray(edits)||(!edits.length&&!Array.isArray(spec.coverage))||edits.length>previous.shapes.length+1)
        throw Object.assign(new Error('edits 必须是局部修改数组，仅修正 coverage 时可为空'),{code:'INVALID_BLUEPRINT_JSON'});
    for(const edit of edits) {
        const {index,shapes}=edit??{};
        if(!Number.isInteger(index)||index<0||index>previous.shapes.length||
            !Array.isArray(shapes)||replacements.has(index))
            throw Object.assign(new Error('edits 元素须为 {index,shapes}，使用有效且不重复的原草稿下标'),{code:'INVALID_BLUEPRINT_JSON'});
        replacements.set(index,shapes);
    }
    const shapes=previous.shapes.flatMap((shape,i)=>replacements.get(i)??[shape]);
    shapes.push(...(replacements.get(previous.shapes.length)??[]));
    return {...previous,shapes,summary:spec.summary??previous.summary,coverage:spec.coverage??previous.coverage};
}

function compileDesign(spec, origin, supportedMaterials) {
    let blueprint;
    try { blueprint = compileBlueprint(spec, origin, supportedMaterials); }
    catch (error) { error.code ??= 'INVALID_BLUEPRINT_GEOMETRY'; throw error; }
    return {
        blueprint,
        summary: typeof spec.summary === 'string' ? spec.summary.slice(0, 1000) : '',
        coverage: Array.isArray(spec.coverage) ? spec.coverage : [],
        shapes: spec.shapes
    };
}

// Shared skill instructions serve both the agent loop and standalone planner.
export function createBlueprintSkill(model) {
    const instructions = readFileSync(BLUEPRINT_SKILL.path, 'utf8');
    return async ({ request, origin, signal, runId, context, validate, previousRepair }) => {
        const fullBenchmarkGoal = context?.benchmarkFrame && request === context.originalGoal;
        if (typeof request !== 'string' || !request.trim() || (!fullBenchmarkGoal && request.length > DESIGN_BRIEF_LIMIT)) {
            throw new Error('建筑描述需为 1–'+DESIGN_BRIEF_LIMIT+' 个字符');
        }
        signal?.throwIfAborted();
        const { supportedMaterials = MATERIALS, ...details } = context ?? {};
        const input = JSON.stringify({ request, origin, materialCatalog: materialSummary(supportedMaterials), ...details });
        const benchmark=Boolean(details.benchmarkFrame);
        const partial = details.benchmarkFrame?.partial === true;
        const taskHint = partial
            ? 'Swarm: choose and design only a useful local contribution to the single work in the original goal. Use your own observations of actual blocks to make it fit. Keep the shared origin; the partial contribution need not be centered or meet the overall size on its own. Keep out of cells used by others. Do not reproduce the whole building.'
            : {
            T01: 'Place the summit marker at y equal to the sum of tier heights. Count each south stair row outward from that tier’s own south edge and fill it from the tier’s bottom y.',
            T02: 'Pick a long axis before designing. '
                +(details.benchmarkFrame?.minimumFootprint
                    ? 'Fit all limbs, head and stairs into the supplied region. Aim for a 38×20 horizontal envelope centered on the site and use a hollow body shell.'
                    : 'Aim for a 44×24 horizontal envelope around the supplied center, including every limb, head and stair. Keep the short axis to 20–29 blocks for a 44-block long axis.')
                +' Connect folded stairs and landings face-to-face through solid risers. Use a consistent structural material at intersections, and distinct materials on disjoint details.',
            T06: 'Use the same structural block type for base, terraces, stairs and landing at intersections. Each tread meets the next by a face or by its riser. The four walking start points outside the authorized edges are existing bare ground: place no blocks or planned clearance there. Start the actual stairs at or inside the allowed min/max even if the route starts farther out. Preserve all four routes and the open courtyard.',
        }[details.benchmarkFrame?.taskId]??'';
        const baseRule=partial?'Y=0 is the first buildable layer above the ground. Anchor local shapes to observed support.':
            'Center each work on its supplied center without shifting it. Always set the first physical layer to y=0.';
        const system = benchmark ? instructions + '\nBENCHMARK WINS OVER GENERAL ORIGIN RULES: localRegions and its center are already shapes coordinates. '+baseRule+' Prefer disjoint boxes. If you explicitly intend one complete volume of the final design to take precedence, use {"kind":"overlay","min":[x,y,z],"max":[x,y,z],"block":"sandstone","part":"name"}. It fills the chosen volume, including air, and replaces earlier draft materials there without a from field. Keep it small and never use it to fill a corridor or an opening. Use replace only over existing uniform source material. Ground every component through adjacent faces. '+taskHint+' Provide one coverage entry per requirement with 1–1000 characters of concrete design evidence. For a rejected draft, fix all reported expected.issues together. Prefer {"edits":[{"index":0,"shapes":[replacement]}]} using zero-based original indices. Empty shapes removes that operation; index equal to shape count appends. Keep verified components and unrelated operations unchanged. Choose a proposed connection only if it preserves intended clearances. You may return a full draft if necessary.' : instructions;
        let repair=benchmark ? previousRepair?.feedback : undefined;
        let previous=benchmark ? previousRepair?.draft : undefined;
        let repairAttempts = 0;
        let lastFailure;
        let recoveredTruncation = benchmark&&Boolean(previousRepair?.recoveredTruncation);
        for (;;) {
            signal?.throwIfAborted();
            const turns = [{ role: 'user', content: input }];
            if (repair) turns.push({ role: 'user', content: JSON.stringify({ blueprintRepair: repair }) });
            let text;
            try {
                text = await model.sendRequest(turns, system, null,
                    { signal, runId, purpose: 'blueprint', blueprintRepair: !!repair, blueprintRecovery: recoveredTruncation });
            } catch (error) {
                const truncated = error.code === 'API_INCOMPLETE' && (error.incompleteReason === 'max_output_tokens' ||
                    (error.outputBudget && error.outputTokens >= error.outputBudget));
                if (!truncated || recoveredTruncation) throw error;
                recoveredTruncation = true;
                continue;
            }
            signal?.throwIfAborted();
            try {
                const spec=parseDesignReply(text,previous);
                if(benchmark && Array.isArray(spec?.shapes) && spec.shapes.length<=512) previous=spec;
                const draft = compileDesign(spec, origin, supportedMaterials);
                await validate?.(draft.blueprint);
                if (benchmark) {
                    const invalid = (details.requirements ?? []).filter(({id})=>{
                        const evidence = draft.coverage.find(item=>item?.requirementId===id)?.evidence;
                        return typeof evidence !== 'string' || !evidence.trim() || evidence.length > 1000;
                    }).map(({id})=>id);
                    if (invalid.length) throw Object.assign(new Error('蓝图覆盖说明缺失或长度超限：'+invalid.join('、')), {
                        code:'INVALID_BLUEPRINT_JSON',field:'coverage',expected:{requirementIds:invalid,maxEvidenceChars:1000},
                    });
                }
                return draft;
            }
            catch (error) {
                if (!blueprintRepairErrors.has(error.code)) throw error;
                const rejected=benchmark&&previous ? JSON.stringify(previous) : text;
                const localized=error.code==='BENCHMARK_UNSUPPORTED'&&error.expected?.components.length===1&&
                    error.expected.components[0].oneCellConnectionOptions?.length>0;
                const solidOverlaps = benchmark ? (error.expected?.issues??[]).flatMap(issue=>{
                    const shape=previous?.shapes?.[issue.shapeIndex];
                    if (!issue.field?.endsWith('.block') || !issue.previousBlock || issue.previousBlock==='air' ||
                        !['point','box'].includes(shape?.kind)) return [];
                    return [{index:issue.shapeIndex,shapes:[{kind:'overlay',block:shape.block,part:shape.part,
                        min:shape.min??shape.at,max:shape.max??shape.at}]}];
                }) : [];
                const suggestedEdit=solidOverlaps.length===1 && error.expected.issueCount===1 ? solidOverlaps[0] : null;
                const shapeIndex = error.expected?.shapeIndex;
                const unknownFields = error.expected?.unknownFields;
                const unknownFieldEdit = benchmark && unknownFields?.every(field => field === 'note') && previous?.shapes?.[shapeIndex]
                    ? { index: shapeIndex, shapes: [Object.fromEntries(Object.entries(previous.shapes[shapeIndex])
                        .filter(([field]) => !unknownFields.includes(field)))] }
                    : null;
                repair = { code: error.code, field: error.field, message: error.message.slice(0, 1000), expected:error.expected,
                    ...(error.code==='BENCHMARK_SITE_BOUNDS'?{nextStep:'Return local edits for every listed boundary issue in the same response. Use expected.localRegions as inclusive shapes limits. Keep the origin, intended entrance, routes and other parts unchanged. External walking start points are existing ground with air above them. Do not place or reserve blocks outside the allowed site.'}:{}),
                    ...(localized?{nextStep:'Only one component is unconnected. If an offered coordinate preserves passage, append one authored point there using index equal to shape count and retain the rest of the draft. Otherwise give a local component edit.'}:{}),
                    ...(suggestedEdit?{suggestedEdit,nextStep:'If overwrite is intentional at this contact, return only {"edits":[suggestedEdit]} using the exact object provided. Otherwise move or split the overlapping part. Do not regenerate the rest.'}:{}),
                    ...(solidOverlaps.length&&!suggestedEdit?{suggestedEdits:solidOverlaps,nextStep:'Address every listed material overlap in one edits response. Use one material on intersecting structural components, split the intersecting boxes, or use the exact suggested overlay for each intentional overwrite. Keep unchanged coordinates and preserve corridors.'}:{}),
                    ...(unknownFieldEdit ? { suggestedEdit: unknownFieldEdit,
                        nextStep: 'Return {"edits":[suggestedEdit]} to remove the unsupported note while keeping the geometry and other shapes unchanged.' } : {}),
                    ...(error.field==='coverage'?{nextStep:'Keep shapes unchanged and return {"edits":[],"coverage":[...]} with corrected coverage.'}:{}),
                    rejectedDraft: rejected.slice(0, 48000), draftTruncated: rejected.length > 48000 };
                const fingerprint=JSON.stringify([repair.code,repair.field,repair.message,rejected]);
                if (repairAttempts >= (benchmark?(localized||solidOverlaps.length?5:4):2) || (benchmark&&fingerprint===lastFailure)) {
                    if(benchmark) error.blueprintRepair={draft:rejected.length<=48000?previous:undefined,feedback:repair,recoveredTruncation};
                    throw error;
                }
                lastFailure=fingerprint;
                repairAttempts++;
            }
        }
    };
}

export function createPlanner(model) {
    const design = createBlueprintSkill(model);
    return async options => (await design(options)).blueprint;
}
