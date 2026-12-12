// 本地控制台：启动/停止建筑 Agent、编辑配置、浏览动作/工具/skill、实时日志。
// 仅监听 127.0.0.1；通过子进程运行 main.js，进程退出即清理。
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFile, writeFile, readdir, mkdir, rename } from 'node:fs/promises';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createTeamSupervisor } from './team-supervisor.js';
import { createBenchmarkRunner } from '../benchmark/runner.js';
import { createMinecraftDriver } from '../benchmark/driver.js';
import { TASKS, PRESETS } from '../benchmark/tasks.js';
import { exportBatch } from '../benchmark/export.js';
import { scoreBreakdown } from '../benchmark/scoring.js';
import { preserveTaskDependencies } from './team-config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = join(dirname(fileURLToPath(import.meta.url)), 'index.html');
const moduleUrl = path => pathToFileURL(join(root, path)).href;
function profileFile(name) {
    if (typeof name !== 'string') throw new Error('缺少 profile 文件名');
    const path = resolve(root, 'profiles', name.replace(/^profiles[\\/]/, ''));
    const rel = relative(join(root, 'profiles'), path);
    if (rel.startsWith('..') || isAbsolute(rel) || !path.endsWith('.json')) throw new Error('Profile 路径无效');
    return path;
}

// ---- 反射动作清单（与 agent 实际使用的同一套源码，避免文档漂移） ----
async function loadCatalog() {
    const { TOOL_CATALOG } = await import(moduleUrl('src/building/tools.js'));
    const { ACTION_SCHEMAS, describeSchema } = await import(moduleUrl('src/building/action-protocol.js'));
    const { BLUEPRINT_SKILL } = await import(moduleUrl('src/building/planner.js'));
    return {
        tools: TOOL_CATALOG.map(({ name, args, description, parameters }) => ({
            name, args, description, schema: describeSchema(parameters)
        })),
        actions: Object.keys(ACTION_SCHEMAS).map(name => ({ name })),
        skills: [{ name: BLUEPRINT_SKILL.name, description: BLUEPRINT_SKILL.description }]
    };
}

// ---- 配置读写：settings.js 是 ESM 导出，直接 import 缓存的实例 ----
let cachedSettingsText = '';
async function readSettings() {
    cachedSettingsText = await readFile(join(root, 'settings.js'), 'utf8');
    return (await import(moduleUrl('settings.js') + '?revision=' + encodeURIComponent(cachedSettingsText))).default;
}

// 简单的顶层字段替换：保留注释与格式，只改 "key": value 的值部分。
function patchSettingsText(text, key, value) {
    const serialized = typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
    const pattern = new RegExp(`^(\\s*)"${key}"\\s*:\\s*(` +
        `(?:"[^"]*")|true|false|null|-?\\d+(?:\\.\\d+)?|\\[[^\\]]*\\])`, 'm');
    const match = text.match(pattern);
    if (!match) throw new Error('字段未找到或格式不支持：' + key);
    return text.slice(0, match.index) + match[1] + `"${key}": ${serialized}` + text.slice(match.index + match[0].length);
}

async function listProfiles() {
    const entries = await readdir(join(root, 'profiles'));
    const files = entries.filter(name => name.endsWith('.json'));
    const current = (await readSettings()).profiles ?? [];
    const loaded = await Promise.all(files.map(async name => {
        try { return { name, config: JSON.parse(await readFile(join(root, 'profiles', name), 'utf8')) }; }
        catch { return { name, config: null }; }
    }));
    return { files: loaded, enabled: current };
}

// Add the model name to a Router preset's existing relationship notes.
async function withRouterModels(spec, profile) {
    const edges = (spec.edges ?? []).filter(edge => edge.label === '模型路由' && spec.agents[edge.from]?.role === 'router');
    if (!edges.length) return spec;
    const fallback = profile || (await readSettings()).profiles?.[0] || 'andy.json';
    const perProfile = new Map();
    const modelNote = file => {
        if (!perProfile.has(file)) perProfile.set(file, (async () => {
            try {
                const path = resolve(root, file);
                const rel = relative(root, path);
                if (rel.startsWith('..') || isAbsolute(rel) || !path.endsWith('.json')) throw new Error('profile');
                const { model } = JSON.parse(await readFile(path, 'utf8'));
                if (!['course_responses', 'deepseek_responses'].includes(model?.api) ||
                    typeof model.model !== 'string' || !/^[\w./:-]{1,100}$/.test(model.model)) throw new Error('model');
                return '模型档案：' + model.model + '（' + model.api + '）';
            } catch { return '模型档案：未识别，请检查该成员的伙伴档案'; }
        })());
        return perProfile.get(file);
    };
    const notes = new Map(await Promise.all(edges.map(async edge =>
        [edge, await modelNote(spec.agents[edge.to]?.profile || fallback)])));
    return { ...spec, edges: spec.edges.map(edge => notes.has(edge) ? { ...edge, note: notes.get(edge) } : edge) };
}

// ---- agent 子进程管理（单实例） ----
let agent = null;
const logSubscribers = new Set();
let logHistory = [];

function broadcast(line) {
    const entry = { at: new Date().toISOString(), line };
    logHistory.push(entry);
    if (logHistory.length > 2000) logHistory.splice(0, logHistory.length - 2000);
    for (const response of logSubscribers) response.write(`data: ${JSON.stringify(entry)}\n\n`);
}
const teamSupervisor = createTeamSupervisor({ root, log: broadcast });

const benchmarkRunner = createBenchmarkRunner({
    directory: join(root, 'results', 'benchmark-v2'),
    driver: createMinecraftDriver({ root, readSettings, busy: () => teamSupervisor.running() || !!(agent && agent.exitCode == null), log: broadcast })
});

function startAgent({ profile, name, port }) {
    if (benchmarkRunner.running()) throw new Error('评测正在运行');
    if (teamSupervisor.running()) throw new Error('团队正在运行，请先停止团队');
    if (agent && !agent.killed && agent.exitCode == null) throw new Error('Agent 已在运行，先停止当前实例');
    const args = [join(root, 'main.js')];
    if (profile) args.push('--profile', profile);
    if (name) args.push('--name', name);
    const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, env: { ...process.env, ...(port != null ? { MINECRAFT_PORT: String(port) } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    agent = child;
    logHistory = [];
    broadcast(`[console] 启动 agent 进程 pid=${child.pid} profile=${profile ?? '(settings 默认)'} name=${name ?? '(profile 默认)'}`);
    createInterface({ input: child.stdout }).on('line', broadcast);
    createInterface({ input: child.stderr }).on('line', broadcast);
    child.on('exit', (code, signal) => {
        broadcast(`[console] agent 进程退出 code=${code ?? ''} signal=${signal ?? ''}`);
        if (agent === child) agent = null;
    });
    return { pid: child.pid };
}

function stopAgent() {
    if (!agent) return { stopped: false };
    broadcast('[console] 发送停止信号（SIGTERM）');
    agent.kill('SIGTERM');
    return { stopped: true, pid: agent.pid };
}

// ---- HTTP 服务 ----
const json = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
};
async function readBody(request) {
    let data = '';
    for await (const chunk of request) data += chunk;
    return data ? JSON.parse(data) : {};
}

const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
        if (path.startsWith('/api/benchmark')) {
            const parts = path.split('/').filter(Boolean);
            if (request.method === 'GET' && path === '/api/benchmark/catalog') return json(response, 200, { tasks: TASKS, presets: PRESETS, profiles: (await listProfiles()).files.filter(({ config }) => config?.model?.api).map(({ name, config }) => ({ path: 'profiles/' + name, api: config.model.api, model: config.model.model })), port: (await readSettings()).port });
            if (request.method === 'GET' && path === '/api/benchmark/batches') return json(response, 200, await benchmarkRunner.list());
            if (request.method === 'GET' && parts.length === 4 && parts[2] === 'batch') return json(response, 200, await benchmarkRunner.get(parts[3]));
            if (request.method === 'GET' && path === '/api/benchmark/status') return json(response, 200, { running: benchmarkRunner.running(), batch: benchmarkRunner.snapshot() });
            if (request.method === 'POST' && path === '/api/benchmark/start') return json(response, 200, await benchmarkRunner.start(await readBody(request)));
            if (request.method === 'POST' && path === '/api/benchmark/stop') return json(response, 200, await benchmarkRunner.stop());
            if (request.method === 'POST' && path === '/api/benchmark/resume') { const {id,port}=await readBody(request); return json(response, 200, await benchmarkRunner.resume(id,{port})); }
            if (request.method === 'POST' && path === '/api/benchmark/retry-empty') { const {id,jobId}=await readBody(request); return json(response, 200, await benchmarkRunner.retryEmpty(id,jobId)); }
            if (request.method === 'POST' && path === '/api/benchmark/rejudge') {
                const { id, jobId, judgeProfile, onlyMissing } = await readBody(request);
                return json(response, 200, await benchmarkRunner.rejudge(id, jobId, judgeProfile, {onlyMissing:onlyMissing===true}));
            }
            if (request.method === 'GET' && parts.length === 5 && parts[2] === 'calculation') {
                const batch = await benchmarkRunner.get(parts[3]);
                const job = batch.jobs.find(j => j.id === parts[4]);
                if (!job?.judgment) throw new Error('该样本尚未评分');
                const task = JSON.parse(await readFile(join(root, 'results', 'benchmark-v2', batch.id, job.id, 'task.json'), 'utf8'));
                return json(response, 200, scoreBreakdown(task, job.judgment, job.metrics));
            }
            if (request.method === 'GET' && parts.length === 6 && parts[2] === 'evidence') {
                const batch = await benchmarkRunner.get(parts[3]);
                const job = batch.jobs.find(j => j.id === parts[4]);
                const allowed = ['task.json','spec.json','baseline.json','config.json','clearance.json','runtime.json','agent-blueprints.json','architecture.json','evidence.json','walking.json','judge.json','judge-error.json','diagnostics.json','result.json','view_01.png','view_02.png','view_03.png','view_04.png'];
                if (!job || !allowed.includes(parts[5])) throw new Error('证据路径无效');
                const content = await readFile(join(root, 'results', 'benchmark-v2', batch.id, job.id, parts[5]));
                response.writeHead(200, { 'content-type': parts[5].endsWith('.png') ? 'image/png' : 'application/json; charset=utf-8' });
                return response.end(content);
            }
            if (request.method === 'GET' && parts.length === 5 && parts[2] === 'export') {
                const batch = await benchmarkRunner.get(parts[3]);
                const content = parts[4]==='park.json' && batch.catalog
                    ? await readFile(join(root,'results','benchmark-v2',batch.id,'park.json'),'utf8')
                    : exportBatch(batch, parts[4]);
                response.writeHead(200, { 'content-type': parts[4].endsWith('.json') ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="' + parts[4] + '"' });
                return response.end(content);
            }
            return json(response, 404, { error: '未知评测接口' });
        }
        if (benchmarkRunner.running() && request.method === 'POST') throw new Error('评测期间请在Benchmark页面操作，避免干扰当前运行');
        if (request.method === 'GET' && path === '/benchmark') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            return response.end(await readFile(join(root, 'console', 'benchmark.html'), 'utf8'));
        }
        if (request.method === 'GET' && path === '/') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return response.end(await readFile(indexHtml, 'utf8'));
        }
        if (request.method === 'GET' && path === '/styles.css') {
            response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
            return response.end(await readFile(join(root, 'console', 'styles.css'), 'utf8'));
        }
        if (request.method === 'GET' && path === '/api/status') {
            return json(response, 200, { running: !!(agent && agent.exitCode == null) || teamSupervisor.running(), pid: agent?.pid ?? null, team: teamSupervisor.running() });
        }
        if (request.method === 'GET' && path === '/api/catalog') {
            return json(response, 200, await loadCatalog());
        }
        if (request.method === 'GET' && path === '/api/settings') {
            return json(response, 200, await readSettings());
        }
        if (request.method === 'POST' && path === '/api/settings') {
            const body = await readBody(request);
            let text = cachedSettingsText || await readFile(join(root, 'settings.js'), 'utf8');
            for (const [key, value] of Object.entries(body)) text = patchSettingsText(text, key, value);
            await writeFile(join(root, 'settings.js'), text, 'utf8');
            return json(response, 200, { saved: Object.keys(body) });
        }
        if (request.method === 'GET' && path === '/api/profiles') {
            return json(response, 200, await listProfiles());
        }
        if (request.method === 'GET' && path === '/api/profile') {
            const name = url.searchParams.get('name');
            return json(response, 200, JSON.parse(await readFile(profileFile(name), 'utf8')));
        }
        if (request.method === 'POST' && path === '/api/profile') {
            const { name, config } = await readBody(request);
            await writeFile(profileFile(name), JSON.stringify(config, null, 2) + '\n', 'utf8');
            return json(response, 200, { saved: name });
        }
        if (request.method === 'POST' && path === '/api/agent/start') {
            return json(response, 200, startAgent(await readBody(request)));
        }
        if (request.method === 'POST' && path === '/api/agent/stop') {
            if (teamSupervisor.running()) return json(response, 200, await teamSupervisor.stop());
            return json(response, 200, stopAgent());
        }
        if (request.method === 'GET' && path === '/api/team/runtime') return json(response, 200, teamSupervisor.snapshot());
        if (request.method === 'POST' && path === '/api/team/start') {
            if (agent && agent.exitCode == null) throw new Error('请先停止单 agent 实例');
            const { readTeamSpec } = await import(moduleUrl('src/building/team-state.js'));
            const options = await readBody(request);
            return json(response, 200, await teamSupervisor.start({ ...options, spec: await readTeamSpec(join(root, 'bots')), settings: await readSettings() }));
        }
        if (request.method === 'POST' && path === '/api/team/stop') return json(response, 200, await teamSupervisor.stop());
        const presetRequest = path.match(/^\/api\/team\/presets\/([a-z_]+)$/);
        if (request.method === 'GET' && presetRequest) {
            const { TEAM_PRESETS, validateTeamSpec } = await import(moduleUrl('src/building/team-state.js'));
            const [, key] = presetRequest;
            if (!Object.hasOwn(TEAM_PRESETS, key)) return json(response, 404, { error: '未知协作范式：' + key });
            const names = url.searchParams.getAll('name');
            const preset = TEAM_PRESETS[key];
            const spec = preset(names.length ? names : undefined);
            if (preset === TEAM_PRESETS.router) {
                for (const [name, agent] of Object.entries(spec.agents)) {
                    const nodeProfile = url.searchParams.get('profile.' + name);
                    if (nodeProfile) agent.profile = nodeProfile;
                }
            }
            const validation = validateTeamSpec(spec);
            if (!validation.ok) return json(response, 400, { error: validation.errors.join('；') });
            return json(response, 200, { spec: await withRouterModels(spec, url.searchParams.get('profile')) });
        }
        if (request.method === 'GET' && path === '/api/team') {
            const { readTeamSpec, readClaims, validateTeamSpec } = await import(moduleUrl('src/building/team-state.js'));
            const spec = await readTeamSpec(join(root, 'bots'));
            const claims = teamSupervisor.running() ? { claims: teamSupervisor.snapshot().claims } : await readClaims(join(root, 'bots'));
            return json(response, 200, { spec, validation: spec ? validateTeamSpec(spec) : { ok: true, errors: [] }, claims });
        }
        if (request.method === 'POST' && path === '/api/team/migrate') {
            const { migrateTeamSpec } = await import(moduleUrl('src/building/team-migration.js'));
            const { validateTeamSpec } = await import(moduleUrl('src/building/team-state.js'));
            const spec = migrateTeamSpec((await readBody(request)).spec);
            return json(response, 200, { spec, validation: validateTeamSpec(spec) });
        }
        if (request.method === 'POST' && path === '/api/team') {
            const { validateTeamSpec, TEAM_PRESETS, readTeamSpec } = await import(moduleUrl('src/building/team-state.js'));
            const { spec, preset, names, profile } = await readBody(request);
            if (preset && !Object.hasOwn(TEAM_PRESETS, preset)) return json(response, 400, { error: '未知协作范式：' + preset });
            const candidate = preset ? TEAM_PRESETS[preset](names) : spec;
            if (!candidate) throw new Error('缺少 spec 或 preset');
            const reconciled = preset ? { spec: candidate, preserved: [] } :
                preserveTaskDependencies(candidate, await readTeamSpec(join(root, 'bots')));
            const validation = validateTeamSpec(reconciled.spec);
            if (!validation.ok) return json(response, 400, { error: validation.errors.join('；'), validation });
            const savedSpec = await withRouterModels(reconciled.spec, profile);
            await mkdir(join(root, 'bots'), { recursive: true });
            const pending = join(root, 'bots', 'team.' + randomUUID() + '.tmp');
            await writeFile(pending, JSON.stringify(savedSpec, null, 2) + '\n', 'utf8');
            await rename(pending, join(root, 'bots', 'team.json'));
            return json(response, 200, { saved: true, validation, spec: savedSpec, preservedTaskDependencies: reconciled.preserved });
        }
        if (request.method === 'GET' && path === '/api/team/claims') {
            const { queryClaims } = await import(moduleUrl('src/building/team-state.js'));
            return json(response, 200, await queryClaims(join(root, 'bots')));
        }
        if (request.method === 'GET' && path === '/api/logs') {
            response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
                connection: 'keep-alive' });
            response.write(`data: ${JSON.stringify({ history: logHistory })}\n\n`);
            logSubscribers.add(response);
            request.on('close', () => logSubscribers.delete(response));
            return;
        }
        json(response, 404, { error: 'not found' });
    } catch (error) {
        json(response, 400, { error: error.message });
    }
});

const port = Number(process.env.CONSOLE_PORT ?? 8787);
server.listen(port, '127.0.0.1', () => {
    console.log(`[console] 控制台已启动：http://127.0.0.1:${port}`);
    console.log('[console] 该服务只监听本机，不要暴露到外网。');
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    try { await benchmarkRunner.stop(); await teamSupervisor.stop(); stopAgent(); teamSupervisor.close(); }
    finally { server.close(); process.exit(0); }
});
