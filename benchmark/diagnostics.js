import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { readJson } from './files.js';

export async function diagnoseTrial(path) {
    const root = join(path, 'workspace', 'bots'),
        issues = [];
    const agents = await readdir(root, { withFileTypes: true }).catch(
        (error) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        },
    );
    for (const agent of agents.filter((a) => a.isDirectory())) {
        const directory = join(root, agent.name, 'builds');
        const files = await readdir(directory).catch((error) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        for (const file of files.filter((name) =>
            name.endsWith('.state.json'),
        )) {
            const state = await readJson(join(directory, file));
            if (!['failed', 'blocked', 'paused', 'waiting_user'].includes(state.status))
                continue;
            const events = (state.events ?? []).filter(
                (e) => e.kind === 'feedback',
            );
            const last = events.at(-1),
                placement = state.lastPlacement;
            const designIssue=events.filter(e=>e.output?.status==='error'&&e.name==='design_blueprint').at(-1);
            const unsupported = placement?.differences?.find(
                (d) => d.reason === 'missing_reference',
            );
            const unreachable = placement?.unreachable ??
                placement?.differences?.find(d => d.reason === 'unreachable')?.pos;
            const inspections = events.slice(-3).map(e => e.output);
            const dependencies = inspections.find(output => output?.outsideSupport?.length)?.outsideSupport;
            let code, reason;
            if (dependencies) {
                code = 'cross_assignment_support';
                reason = '相邻蓝图支撑尚未建造，涉及其他委托范围内的部件 ' + dependencies.map(d=>d.partId).join('、');
            } else if (unreachable) {
                code = 'unreachable';
                reason = '放置站位不可达，目标坐标 ' + unreachable.join(',');
            } else if (unsupported) {
                code = 'missing_reference';
                reason =
                    '缺少相邻实体放置面，坐标 ' + unsupported.pos.join(',');
            } else if (designIssue && !state.assignment) {
                code=designIssue.output.code??'blueprint_rejected';
                reason=designIssue.output.message;
            } else if (
                events.slice(-3).length === 3 &&
                events
                    .slice(-3)
                    .every((e) =>
                        [
                            'inspect_part',
                            'inspect_build',
                            'get_build_checklist',
                        ].includes(e.name),
                    )
            ) {
                code = 'inspection_loop';
                reason = inspections.some(output => output?.suggestions?.actions?.length)
                    ? '重复检查未完成部件，未执行检查返回的建议'
                    : '重复检查未完成部件，未找到当前可执行的放置建议';
            } else if (last?.output?.code) {
                code = last.output.code;
                reason = last.output.message;
            } else {
                code = 'stalled';
                reason = state.result?.reason ?? '施工回合停止，见原始状态';
            }
            issues.push({
                agent: agent.name,
                runId: state.id,
                code,
                reason,
                position: unreachable ?? unsupported?.pos,
                lastAction: last
                    ? {
                          name: last.name,
                          input: last.input,
                          status: last.output?.status,
                      }
                    : null,
            });
        }
    }
    const unique = [...new Set(issues.map((i) => i.agent + ': ' + i.reason))];
    return {
        version: 'benchmark-diagnostics-v1',
        issues,
        summary: unique.join('；').slice(0, 1800),
    };
}
