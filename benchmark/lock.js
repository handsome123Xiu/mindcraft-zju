import { open, mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
export async function acquireBatchLock(directory) {
    await mkdir(directory, { recursive: true });
    const path = join(directory, '.active.lock');
    let file;
    try {
        file = await open(path, 'wx');
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let owner;
        try {
            owner = JSON.parse(await readFile(path, 'utf8'));
        } catch {
            throw new Error('评测锁正在初始化或已损坏，请检查 ' + path);
        }
        let alive = true;
        try {
            process.kill(owner.pid, 0);
        } catch (e) {
            if (e.code === 'ESRCH') alive = false;
        }
        if (alive)
            throw new Error('另一个评测进程正在使用测试世界，PID=' + owner.pid);
        await unlink(path);
        file = await open(path, 'wx');
    }
    await file.writeFile(JSON.stringify({ pid: process.pid }));
    await file.close();
    return async () => {
        await unlink(path).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
        });
    };
}
