import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import settings from '../settings.js';
import { readJson } from '../benchmark/files.js';
import { connectObserver } from '../benchmark/world.js';
import { acquireBatchLock } from '../benchmark/lock.js';
import { recheckWalking } from '../benchmark/walking-evidence.js';

const [batchId, jobId] = process.argv.slice(2);
if (!/^[a-zA-Z0-9_-]+$/.test(batchId ?? '')) throw new Error('请指定批次ID');
const directory = join(
    fileURLToPath(new URL('../', import.meta.url)),
    'results',
    'benchmark-v2',
);
const release = await acquireBatchLock(directory);
let observer;
try {
    const batch = await readJson(join(directory, batchId, 'batch.json'));
    const jobs = batch.jobs.filter(
        (job) =>
            job.metrics &&
            (jobId ? job.id === jobId : job.status === 'judge_pending' ||
                (job.status === 'graded_with_gaps' &&
                 job.calculation?.criteria?.some(c=>c.source==='rules' && c.rating==null))),
    );
    if (!jobs.length) throw new Error('没有可补验的冻结现场');
    observer = await connectObserver(settings, batch.config.port);
    for (const job of jobs) {
        const path = join(directory, batchId, job.id);
        const task = await readJson(join(path, 'task.json'));
        const result = await recheckWalking(observer, task, path, job.preset);
        console.log(job.taskId, job.preset, job.id, JSON.stringify(result));
    }
} finally {
    observer?.close();
    await release();
}
