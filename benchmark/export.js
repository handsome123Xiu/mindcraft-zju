import { FORMULA_VERSION } from './scoring.js';
import { PRESETS, TASKS } from './tasks.js';

export const MATRICES = {
    'completion-matrix.csv': 'completionScore', 'aesthetics-matrix.csv': 'aestheticsScore',
    'score-matrix.csv': 'score', 'time-matrix.csv': 'seconds', 'token-matrix.csv': 'tokens',
    'cost-matrix.csv': 'cost', 'mvptp-matrix.csv': 'mvptp',
};
const metrics = Object.values(MATRICES);
const quote = (value) => {
    let str = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (/^[=+@\-\t\r]/.test(str)) str = "'" + str;
    return '"' + str.replaceAll('"','""') + '"';
};
export const csv = (rows) => '\uFEFF' + rows.map((row)=>row.map(quote).join(',')).join('\r\n');

function mean(jobs, key) {
    const values = jobs.map((job)=>job.metrics?.[key]).filter(Number.isFinite);
    return values.length ? [values.reduce((a,b)=>a+b,0)/values.length, values.length] : [null,0];
}
export function exportBatch(batch, file = 'runs.csv') {
    const jobs=batch.jobs;
    const taskIds=batch.catalog?.tasks ?? [...TASKS.map(({id})=>id),'T07'];
    const presets=batch.catalog?.presets ?? PRESETS.filter((preset)=>preset!=='parallel');
    if (file==='runs.json') return JSON.stringify(batch,null,2);
    if (file==='runs.csv') {
        const fields=['id','taskId','preset','freedom','repeat','index','row','column','origin','status',
            'constructionStatus','complete','model','members','judgeModel',...metrics,'cachedInput','uncachedInput',
            'output','missing','pricingMode','price','judgeSeconds','judgeTokens','scoreRange','unresolvedChecks','formulaVersion','error'];
        return csv([fields,...jobs.map((job)=>fields.map((field)=>{
            if (field==='formulaVersion') return FORMULA_VERSION;
            if (field==='judgeTokens') return job.judgeCost?.tokens ?? null;
            return job[field] ?? job.metrics?.[field] ?? job.plot?.[field];
        }))]);
    }
    const key=Object.hasOwn(MATRICES,file) ? MATRICES[file] : null;
    if (key) return csv([
        ['范式',...taskIds],
        ...presets.map((preset)=>[preset,...taskIds.map((id)=>{
            const selected=jobs.filter((job)=>job.taskId===id && job.preset===preset);
            if (!selected.length) return '未选';
            const [value,n]=mean(selected,key);
            const ranges=key==='score'?selected.filter(job=>job.status==='graded_with_gaps'&&job.metrics?.scoreRange)
                .map(job=>'['+job.metrics.scoreRange.min+'–'+job.metrics.scoreRange.max+']'):[];
            return [n?value.toFixed(6)+' / n='+n:null,...ranges].filter(Boolean).join(' / ')||'NA';
        })]),
    ]);
    if (file==='freedom-summary.csv') return csv([
        ['范式','自由度',...metrics.flatMap((key)=>[key,key+'_valid_tasks'])],
        ...presets.flatMap((preset)=>['strict','semi','free'].map((freedom)=>{
            const relevant=jobs.filter((job)=>job.preset===preset && job.freedom===freedom);
            const tasks=new Set(relevant.map((job)=>job.taskId));
            return [preset,freedom,...metrics.flatMap((key)=>{
                const values=[...tasks].map((task)=>mean(relevant.filter((job)=>job.taskId===task),key)[0]).filter(Number.isFinite);
                return values.length ? [(values.reduce((a,b)=>a+b,0)/values.length).toFixed(6),values.length] : ['NA',0];
            })];
        })),
    ]);
    throw new Error('未知导出格式');
}
