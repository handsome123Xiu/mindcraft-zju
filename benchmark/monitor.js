import { inPlot, isSpectator } from './world.js';
import { PLOT } from './tasks.js';

export function terminalBlock(snapshot) {
    const tasks = snapshot.tasks ?? [];
    const agents = snapshot.agents ?? [];
    return (
        tasks.some((task) => task.status === 'blocked') &&
        !tasks.some((task) => task.status === 'running') &&
        agents.length > 0 &&
        agents.every((agent) =>
            [
                'blocked',
                'waiting_team',
                'waiting_user',
                'idle',
                'completed',
            ].includes(agent.status),
        )
    );
}
export function playerWarnings(
    entities,
    members,
    origin,
    now,
    previous = new Map(),
    area,
) {
    const names = new Set([...members, 'BenchObserver']);
    const messages = [];
    for (const player of entities) {
        if (names.has(player.name) || !player.position || isSpectator(player)) continue;
        if (!inPlot(player.position, origin,PLOT.height,area)) continue;
        if (now - (previous.get(player.name) ?? -Infinity) < 30000) continue;
        previous.set(player.name, now);
        messages.push({
            at: new Date(now).toISOString(),
            type: 'player_in_worksite',
            player: player.name,
            position: player.position,
            text:
                '玩家 ' +
                player.name +
                ' 已进入当前工地，可能影响移动或放置。建议到边界外观察，或飞至 Y>' +
                (origin[1] + PLOT.height + 1) +
                '。',
        });
    }
    return messages;
}
