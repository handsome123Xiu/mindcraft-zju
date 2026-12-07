import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const browserDir = await mkdtemp(join(tmpdir(), 'mindcraft-benchmark-ui-'));
const child = spawn(
    process.env.BROWSER_BIN ??
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--remote-debugging-port=0',
        '--user-data-dir=' + browserDir,
        'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' },
);
let socket;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(test) {
    for (let i = 0; i < 120; i++) {
        const result = await test();
        if (result) return result;
        await sleep(100);
    }
    throw new Error('UI等待超时');
}
try {
    const endpoint = await until(async () => {
        try {
            const [port, path] = (
                await readFile(join(browserDir, 'DevToolsActivePort'), 'utf8')
            )
                .trim()
                .split(/\r?\n/);
            return 'ws://127.0.0.1:' + port + path;
        } catch {
            return null;
        }
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
    });
    let id = 0,
        sessionId;
    const pending = new Map(),
        errors = [];
    socket.addEventListener('message', (event) => {
        const m = JSON.parse(event.data);
        if (m.id) {
            const p = pending.get(m.id);
            pending.delete(m.id);
            m.error
                ? p?.reject(new Error(m.error.message))
                : p?.resolve(m.result);
        } else if (m.method === 'Runtime.exceptionThrown')
            errors.push(m.params.exceptionDetails.text);
    });
    const call = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const i = ++id;
            pending.set(i, { resolve, reject });
            socket.send(
                JSON.stringify({
                    id: i,
                    method,
                    params,
                    ...(sessionId ? { sessionId } : {}),
                }),
            );
        });
    const target = await call('Target.createTarget', { url: 'about:blank' });
    sessionId = (
        await call('Target.attachToTarget', {
            targetId: target.targetId,
            flatten: true,
        })
    ).sessionId;
    await call('Page.enable');
    await call('Runtime.enable');
    const evaluate = async (expression) => {
        const r = await call('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
        return r.result.value;
    };
    await call('Page.navigate', {
        url:
            (process.env.BENCHMARK_URL ?? 'http://127.0.0.1:8788') +
            '/benchmark',
    });
    await until(() =>
        evaluate("document.querySelectorAll('#tasks input').length===6"),
    );
    assert.equal(
        await evaluate("document.querySelectorAll('#presets input').length"),
        10,
    );
    assert.ok(
        await evaluate("document.querySelector('#profile').options.length>0"),
    );
    assert.ok(await evaluate("document.querySelector('#judge').options.length>0"));
    assert.equal(await evaluate("document.querySelector('#x').value"), '128');
    assert.equal(await evaluate("document.querySelector('#z').value"), '128');
    assert.equal(await evaluate("document.querySelector('#nearSpawn').checked && ['x','y','z'].every(id=>document.getElementById(id).disabled)"),true);
    assert.equal(await evaluate("document.querySelector('#nearSpawn').click(); ['x','y','z'].every(id=>!document.getElementById(id).disabled)"),true);
    assert.equal(await evaluate("document.querySelector('#allTasks').click(); document.querySelector('#allPresets').click(); document.querySelector('#selectionCount').textContent.endsWith('60 次')"),true);
    assert.equal(await evaluate("document.querySelector('#clearTasks').click(); document.querySelector('#start').disabled"),true);
    assert.equal(await evaluate("document.querySelector('#clearPresets').click(); document.querySelector('#tasks input[value=T05]').click(); document.querySelector('#presets input[value=parallel]').click(); document.querySelector('#selectionCount').textContent.endsWith('1 次')"),true);
    assert.equal(await evaluate("document.querySelector('#start').disabled"),false);
    for (const [width, height, name] of [
        [1440, 1100, 'desktop'],
        [390, 844, 'mobile'],
    ]) {
        await call('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: width < 500,
        });
        await sleep(300);
        assert.ok(
            await evaluate(
                'document.documentElement.scrollWidth<=window.innerWidth+1',
            ),
            '页面不应横向溢出',
        );
        const picture = await call('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: true,
        });
        await writeFile(
            join(browserDir, name + '.png'),
            Buffer.from(picture.data, 'base64'),
        );
    }
    assert.equal(errors.length, 0, errors.join('\n'));
    console.log(
        'Benchmark UI passed: six tasks, ten presets, full and sparse selections, desktop/mobile rendering.',
    );
    console.log('Screenshots', browserDir);
} finally {
    socket?.close();
    child.kill();
    // Screenshots remain available for visual review. Browser owns only this new temporary profile.
}
