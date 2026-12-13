import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJson, saveJson } from './files.js';
import { isParkLayout, trialBounds } from './tasks.js';

export function worldSignature(world) {
    const cells = world.cells.map((c) => [
        c.pos,
        c.block,
        Object.entries(c.properties ?? {}).sort(([a], [b]) =>
            a.localeCompare(b),
        ),
    ]);
    cells.sort((a, b) => a[0].join(',').localeCompare(b[0].join(',')));
    return createHash('sha256')
        .update(JSON.stringify([world.origin, world.dimension, cells]))
        .digest('hex');
}

// Supplement frozen evidence only after verifying that physical walking used the same world.
export async function recheckWalking(observer, task, path, preset) {
    const frozen = await readJson(join(path, 'evidence.json'));
    const signature = worldSignature(frozen.world),
        origin = frozen.world.origin;
    await observer.command('/gamemode spectator @s');
    const area = isParkLayout(task.layout) ? trialBounds(task,preset) : undefined;
    await observer.moveObserver(origin,{area});
    const before = await observer.capture(origin,area);
    if (worldSignature(before) !== signature)
        throw new Error('现场已变化，不能补验冻结证据');
    const walking = await observer.walkRoutes(frozen.rules.routes, origin);
    const after = await observer.capture(origin,area);
    if (worldSignature(after) !== signature)
        throw new Error('步行期间现场发生变化，补验未写入');
    const result = {
        worldSignature: signature,
        verifiedAt: new Date().toISOString(),
        checks: walking.checks,
        details: walking.details,
    };
    await saveJson(join(path, 'walking.json'), result);
    return result;
}
