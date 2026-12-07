import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const retryableRenameCodes=new Set(['EPERM','EACCES','EBUSY']);
const retryDelays=[25,50,100,200,400,800];

export async function saveJson(path, data) {
    await mkdir(dirname(path), { recursive: true });
    const pending = path + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(pending, JSON.stringify(data, null, 2) + '\n');
        for (let retry=0;;retry++) {
            try {
                await rename(pending,path);
                return;
            } catch (error) {
                if (retry===retryDelays.length || !retryableRenameCodes.has(error.code)) throw error;
                await delay(retryDelays[retry]);
            }
        }
    } catch (error) {
        await unlink(pending).catch(()=>{});
        throw error;
    }
}
export async function readJson(path) {
    return JSON.parse(await readFile(path, 'utf8'));
}
export async function readUsage(path) {
    let source;
    try {
        source = await readFile(path, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    return source
        .split('\n')
        .filter(Boolean)
        .map((line) => {
            try {
                return JSON.parse(line);
            } catch {
                return { corrupt: true };
            }
        });
}
