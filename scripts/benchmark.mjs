import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createBenchmarkRunner } from '../benchmark/runner.js';
import { createMinecraftDriver } from '../benchmark/driver.js';
import { exportBatch, MATRICES } from '../benchmark/export.js';
const root = fileURLToPath(new URL('../', import.meta.url));
const [command, file, trialId] = process.argv.slice(2);
if (!['run', 'resume', 'retry-empty', 'export'].includes(command) || !file || (command === 'retry-empty' && !trialId)) {
    console.log(
        'npm run benchmark -- run config.json\nnpm run benchmark -- resume batch-ID\nnpm run benchmark -- retry-empty batch-ID trial-ID\nnpm run benchmark -- export batch-ID',
    );
    process.exitCode = command ? 1 : 0;
} else {
    const readSettings = async () =>
        (await import(new URL('../settings.js', import.meta.url))).default;
    const runner = createBenchmarkRunner({
        directory: join(root, 'results', 'benchmark-v2'),
        driver: createMinecraftDriver({ root, readSettings, log: console.log }),
        onChange: (batch) =>
            console.log(
                batch.id,
                batch.status,
                batch.jobs.filter((j) => j.status === 'completed').length +
                    '/' +
                    batch.jobs.length,
            ),
    });
    process.once('SIGINT', () => runner.stop());
    process.once('SIGTERM', () => runner.stop());
    let batch;
    if (command === 'run')
        batch = await runner.start(
            JSON.parse(await readFile(resolve(file), 'utf8')),
        );
    if (command === 'resume') batch = await runner.resume(file);
    if (command === 'retry-empty') batch = await runner.retryEmpty(file,trialId);
    if (command === 'export') batch = await runner.get(file);
    while (runner.running())
        await new Promise((resolve) => setTimeout(resolve, 500));
    batch = await runner.get(batch.id);
    const directory = join(root, 'results', 'benchmark-v2', batch.id, 'exports');
    await mkdir(directory, { recursive: true });
    for (const name of [
        'runs.json',
        'runs.csv',
        ...Object.keys(MATRICES),
        'freedom-summary.csv',
    ])
        await writeFile(
            join(directory, name),
            exportBatch(batch, name),
            'utf8',
        );
    console.log('结果已导出', directory);
}
