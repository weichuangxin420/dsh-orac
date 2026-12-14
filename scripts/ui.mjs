import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<body style="background:#17171a;color:white"><div id="app"></div></body>');
  await page.evaluate(() => {
    window.__ModuleLoader__ = { load: definition => { window.definition = definition; } };
    const timers = new Set();
    const start = window.setInterval, clear = window.clearInterval;
    window.setInterval = (fn, ms) => {
      const id = start(fn, ms);
      if (ms === 1200) timers.add(id);
      return id;
    };
    window.clearInterval = id => { timers.delete(id); clear(id); };
    window.polls = () => timers.size;
    window.EventSource = undefined;
    window.counts = { details: 0, quota: 0, activity: 0, agy: 0 };
    const startedAt = Date.now() - 83000;
    const tools = Array.from({ length: 20 }, (_, i) => ({
      name: i < 3 ? 'read' : 'cmd-' + i,
      id: 't' + i, status: i === 3 ? 'failed' : 'completed',
      startedAt, finishedAt: startedAt + 5000,
    }));
    window.appendTool = () => {
      tools.push({ id: 'new-' + tools.length, name: 'follow-test', status: 'running', startedAt });
    };
    tools[5].diff = { path: 'demo.js', added: 35, removed: 30 };
    tools.push({ id: 'active', name: 'native_command', status: 'running', hasDetails: true,
      startedAt, path: 'long/'.repeat(20) + 'f.js' });
    const turns = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i + 1,
      { status: i === 39 ? 'running' : 'completed', startedAt, tools: i === 39 ? tools : [tools[1]] }]));
    const info = { alias: 'host', connectionStatus: 'connected', rateLimitsReadAt: Date.now(),
      rateLimits: { primary: { usedPercent: 93, windowDurationMins: 300, resetsAt: Date.now() + 3600000 } } };
    const vps = { ...info, alias: 'codex-vps', model: 'gpt-6.3-astra', effort: 'max', native: true,
      contextUsage: { usedTokens: 46_080, contextWindow: 128_000 },
      rateLimits: { primary: info.rateLimits.primary,
        secondary: { usedPercent: 63, windowDurationMins: 10080, resetsAt: Date.now() + 3 * 86400000 } } };
    window.modeInfo = { mode: 'default', modes: ['default', 'plan', 'accept-edits', 'auto'] };
    window.fetch = async (url, options = {}) => {
      if (url.endsWith('/session/mode')) {
        window.modeBody = JSON.parse(options.body);
        if (window.rejectMode) return Response.json({ ok: false }, { status: 400 });
        modeInfo.mode = modeBody.mode;
        return Response.json({ ok: true, mode: modeInfo.mode });
      }
      if (url.includes('history?')) {
        window.historyUrl = url;
        return Response.json({ ok: true, sessions: [
          { sessionId: 'orig', title: 'Original', preview: 'last response', imported: true },
          { sessionId: 'other', title: 'Other conversation' },
        ] });
      }
      if (url.endsWith('history/import')) {
        window.importBody = JSON.parse(options.body);
        return Response.json({ ok: true, sessionId: 'imported' });
      }
      if (url.endsWith('/codex')) return Response.json({ ok: true, profiles: [
        { id: 'a', ...info }, { id: 'b', alias: 'another' },
      ] });
      if (/\/(claude-code|antigravity|codex-cli)/u.test(url)) {
        return Response.json({ ok: true, available: true, cached: true, models: [{ id: 'some', name: 'Some' }] });
      }
      if (url.includes('activity/detail?')) {
        counts.details++;
        return Response.json({ ok: true, tool: { command: 'pwd', output: 'demo', diff: { text: '+a\n-b' } } });
      }
      if (url.includes('quota/refresh')) {
        const request = JSON.parse(options.body);
        if (request.provider === 'antigravity-cli') {
          window.quotaRequest = request;
          if (window.legacyQuota) return Response.json({ ok: false, error: '无法刷新 Codex 额度。' }, { status: 400 });
          counts.agy++;
          const now = Math.max(Date.now(), (modeInfo.quota?.readAt || 0) + 1);
          modeInfo.quota = window.failUsage
            ? { readAt: now, error: window.failUsage, groups: [] }
            : { readAt: now, groups: [
              { name: 'Gemini Models',
                primary: { remainingPercent: counts.agy === 1 ? 93 : 82, resetsAt: now + 3600000 },
                secondary: { remainingPercent: 38, resetsAt: now + 4 * 86400000 } },
              { name: 'Claude and GPT models', primary: { remainingPercent: 100 }, secondary: { remainingPercent: 8 } },
            ] };
          return Response.json({ ok: true, refreshed: !window.failUsage, quota: modeInfo.quota });
        }
        counts.quota++;
        info.rateLimits.primary.usedPercent = 82;
        return Response.json({ ok: true, refreshed: true });
      }
      if (url.includes('activity?')) {
        counts.activity++;
        if (url.includes('sessionId=second')) return Response.json({
          ok: true, sessionId: 'second', active: false, turns: {},
          meta: { codex: { ...vps, contextUsage: { usedTokens: 12_800, contextWindow: 128_000 } } },
        });
        if (window.holdModeRefresh) await new Promise(resolve => { window.releaseModeRefresh = resolve; });
        return Response.json({ ok: true, sessionId: 's', active: true, turns, currentTurn: 40,
          meta: { codex: vps, codexCli: info, antigravity: modeInfo, claudeCode: { mode: 'default', modes: modeInfo.modes },
            custom: { name: 'A custom assistant with a long name', mode: 'review', modes: ['review', 'write'] } } });
      }
      return Response.json({ ok: true });
    };
  });
  for (const name of ['react', 'react-dom']) {
    const file = path.join(path.dirname(require.resolve(name)), 'umd', name + '.production.min.js');
    await page.addScriptTag({ content: readFileSync(file, 'utf8') });
  }
  await page.addScriptTag({ content: readFileSync(new URL('../client.js', import.meta.url), 'utf8') });
  await page.evaluate(() => {
    const slots = {}, dict = {};
    definition.factory(() => React).apply({
      effect: fn => fn(), inject() {},
      locale: { register: (n, d) => { dict[n] = d; }, bind: n => k => dict[n].zh[k] },
      slots: { inject: (_, cb) => cb(), register: (o, r) => { slots[o.name] = r; } },
      uiWorkspace: { startSession() {}, openSession(id) { window.opened = id; } }, sessions: { refreshProjections: async () => {} }, remote: { session: {} },
    });
    const h = React.createElement;
    const root = ReactDOM.createRoot(document.querySelector('#app'));
    window.render = (provider, model = 'gemini-4-neon', sessionId = 's') => {
      const modelSelection = { lastUsed: { provider, model } };
      const pressure = provider !== 'codex-bridge' || window.nativeVps ? { projectedTokens: 4, contextWindow: 100 } : undefined;
      const cwd = sessionId === 'second' ? 'D:\\work\\项目' : '/Applications/dev/dsh';
      const props = {
        sessionId,
        useSessions: fn => fn({ byId: { [sessionId]: { cwd, projectionValues: { modelSelection } } } }),
        useProjection: key => ({ workingDirectory: window.liveDirectory, contextPressure: pressure })[key],
      };
      ReactDOM.flushSync(() => root.render(h(React.Fragment, null,
        slots['sidebar.footer.action']({ wide: true }),
        slots['shell.overlay']({ useWorkspaces: fn => fn({ items: [{ workspaceId: 'ws', name: 'Workspace' }] }) }),
        h('div', { hidden: true }, Array.from({ length: 40 }, (_, i) =>
          h('div', { key: i }, slots['conversation.chat.turnTail']({ ...props, turn: i + 1, seq: i + 1 })))),
        slots['conversation.input.dock'](props),
        h('div', { 'data-composer-dock': '', style: { marginTop: 300, display: 'flex', justifyContent: 'center',
          alignItems: 'center', fontFamily: 'system-ui' } },
          slots['conversation.composer.dock'](props),
          pressure && h('button', { className: 'context-meter', style: { flex: 'none', width: 60, height: 22 } }, '4%')))));
    };
    // Mirror DSH's chat rows and session-owned turn tail, including a turn
    // with no stored tool activity. Each pane can have the same turn number.
    window.fileOpens = [];
    window.showReplies = provider => {
      const pane = (id, route) => {
        const props = {
          sessionId: id,
          useSessions: fn => fn({ byId: { [id]: { projectionValues: { modelSelection: { lastUsed: { provider: route } } } } } }),
          openFile: (...args) => fileOpens.push([id, ...args]),
        };
        const row = (kind, turn, ...children) =>
          h('div', { 'data-chat-flow-kind': kind, 'data-chat-turn': turn }, ...children);
        const link = (name, href) => h('a', { href }, h('span', null, name));
        const tail = turn => row('turn-tail', turn, slots['conversation.chat.turnTail']({ ...props, turn: { turn } }));
        return h('div', { 'data-chat-flow': '', id, onClick: e => {
          window.wasHandled = e.defaultPrevented;
          e.preventDefault(); // Keep the test page in place for links outside ORAC.
        } },
        row('user', 1, link('input', 'file:///user.txt')),
        h('div', { 'data-conversation-scroll': '' }, row('assistant-step', 1, link('embedded', 'file:///nested.txt'))),
        row('assistant-step', 1, link('self-check.png', 'file:///artifacts/self-check.png'),
          link('web', 'https://example.org'), link('remote', 'file://server/share/file.png'),
          link('unc', 'file:////server/share/file.png'), link('encoded', 'file:///%2Fshare/x'),
          link('malformed', 'file:///%FF'), link('control', 'file:///x%00')),
        tail(1),
        row('assistant-step', 55,
          link('preview', 'file:///artifacts/%E5%9B%BE%20%E7%89%87/self-check-preview.png'),
          link('json', 'file://localhost/C:/work/self-check.json#L7')),
        tail(55));
      };
      ReactDOM.flushSync(() => root.render(h(React.Fragment, null, pane('s', provider), pane('other', 'codex-cli'))));
    };
    window.render('codex-bridge');
    window.stopTest = () => root.unmount();
  });
  await page.waitForSelector('.dshmc-live-bar');
  assert.equal(await page.locator('.dshmc-tools').count(), 40);
  assert.equal(await page.evaluate(() => polls()), 1);
  // A side panel can narrow the composer independently of the desktop viewport.
  const dock = page.locator('[data-composer-dock]');
  const vps = dock.locator('[data-agent="codex"]');
  assert.equal(await vps.locator('.dshmc-vps-host .is-connected').count(), 1);
  assert.equal(await vps.locator('.dshmc-quota .dshmc-connection').count(), 0);
  assert.equal(await vps.locator('.dshmc-vps-host').innerText(), 'codex-vps');
  assert.doesNotMatch(await vps.innerText(), /gpt-6|\bmax\b|桌面执行/);
  const directory = vps.locator('.dshmc-vps-directory');
  const meter = vps.getByRole('meter', { name: 'Codex 上下文已用' });
  assert.equal(await directory.innerText(), '/Applications/dev/dsh');
  assert.equal(await meter.innerText(), '36%');
  assert.equal(await meter.getAttribute('aria-valuenow'), '36');
  assert.match(await meter.getAttribute('title'), /46,080 \/ 128,000 tokens/);
  const longPath = '/Users/sample/' + 'a-long-directory/'.repeat(8) + '中文 工作区';
  await page.evaluate(path => { window.liveDirectory = path; render('codex-bridge'); }, longPath);
  assert.equal(await directory.getAttribute('title'), longPath);
  assert.equal(await directory.innerText(), longPath);
  assert.deepEqual(await vps.locator('.dshmc-quota > .dshmc-quota-chip').allTextContents(), ['5h 7%', '周 37%']);
  for (const width of [680, 465, 410, 320, 248]) {
    await dock.evaluate((node, px) => { node.style.width = px + 'px'; }, width);
    assert.equal(await directory.isVisible(), width >= 410);
    assert.equal(await meter.isVisible(), true);
    assert.equal(await vps.locator('.dshmc-vps-host .dshmc-pill-name').isVisible(), width >= 320);
    assert.ok(await dock.evaluate(node => {
      const row = node.querySelector('.dshmc-pill');
      const style = getComputedStyle(row);
      const quota = row.querySelector('.dshmc-quota').getBoundingClientRect();
      const meter = node.querySelector('.dshmc-vps-context').getBoundingClientRect();
      return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderTopWidth === '0px'
        && [...row.querySelectorAll('.dshmc-pill-name')].every(el => el.scrollWidth <= el.clientWidth)
        && row.getBoundingClientRect().left >= node.getBoundingClientRect().left
        && quota.right <= meter.left && meter.right <= node.getBoundingClientRect().right
        && Math.abs((quota.top + quota.bottom - meter.top - meter.bottom) / 2) < 1;
    }), 'VPS Codex dock at ' + width);
  }
  await dock.evaluate(node => { node.style.width = ''; });
  await page.evaluate(() => { window.nativeVps = true; render('codex-bridge'); });
  assert.equal(await meter.count(), 0);
  assert.equal(await dock.locator('.context-meter').innerText(), '4%');
  await page.evaluate(() => { window.nativeVps = false; window.liveDirectory = undefined; render('codex-bridge'); });
  assert.equal(await meter.innerText(), '36%');
  await page.evaluate(() => render('codex-bridge', undefined, 'second'));
  await meter.filter({ hasText: /^10%$/ }).waitFor();
  assert.equal(await directory.innerText(), 'D:\\work\\项目');
  await page.evaluate(() => render('codex-bridge'));
  await meter.filter({ hasText: /^36%$/ }).waitFor();
  assert.equal(await directory.innerText(), '/Applications/dev/dsh');
  const before = await page.evaluate(() => counts.activity);
  await page.waitForFunction(n => counts.activity > n, before);
  assert.equal(await page.evaluate(() => counts.activity), before + 1);
  const live = page.locator('.dshmc-live');
  for (const width of [1300, 380, 320]) {
    await page.setViewportSize({ width, height: 840 });
    const fits = await live.evaluate(node => {
      const bar = node.querySelector('button');
      const right = name => node.querySelector(name).getBoundingClientRect().right;
      return bar.scrollWidth <= bar.clientWidth && bar.getBoundingClientRect().right - right('.dshmc-tools-chev') < 16
        && right('.dshmc-tools-chev') - right('.dshmc-diff-stats') < 30;
    });
    assert.ok(fits, 'right alignment at ' + width);
  }
  await live.locator('.dshmc-live-bar').click();
  const list = live.locator('.dshmc-tools-list');
  await page.waitForFunction(() => document.querySelector('.dshmc-live .dshmc-tools-list')?.scrollTop > 0);
  assert.equal(await live.locator('.dshmc-tool-group').count(), 1);
  assert.equal(await page.evaluate(() => counts.details), 0);
  await live.locator('.dshmc-tool-out summary').click();
  await live.locator('.dshmc-tool-cmd').waitFor();
  assert.equal(await page.evaluate(() => counts.details), 1);
  await list.evaluate(el => { el.scrollTop = 0; });
  await page.evaluate(() => appendTool());
  const start = await page.evaluate(() => counts.activity);
  await page.waitForFunction(n => counts.activity > n, start);
  assert.equal(await list.evaluate(el => el.scrollTop), 0);
  await live.getByText('失败或停止', { exact: true }).click();
  assert.equal(await live.locator('.dshmc-tool-row').count(), 1);
  await live.getByText('改动文件', { exact: false }).click();
  assert.match(await list.innerText(), /demo.js/);
  await page.locator('.dshmc-quota').hover();
  await page.locator('[role=tooltip]').waitFor();
  assert.match(await vps.locator('.dshmc-vps-summary').innerText(), /codex-vps · gpt-6\.3-astra · max · 桌面执行/);
  assert.ok(await vps.locator('[role=tooltip]').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0;
  }), 'the narrow VPS tooltip keeps the hidden host details on screen');
  assert.match(await page.locator('[role=tooltip]').innerText(), /重置于/);
  assert.match(await page.locator('[role=tooltip]').innerText(), /10%/);
  await page.locator('.dshmc-quota').click();
  await page.waitForFunction(() => document.querySelector('.dshmc-quota-chip').textContent.includes('18%'));
  assert.equal(await page.evaluate(() => counts.quota), 1);
  await page.evaluate(() => render('codex-cli'));
  await page.locator('[data-agent="codex-cli"] .dshmc-quota').waitFor();
  // The host owns the context meter. The agent mode picker must fit beside
  // it even in a narrow dock and must never switch the native permission preset.
  await page.evaluate(() => { window.legacyQuota = true; render('antigravity-cli'); });
  const mode = page.getByRole('combobox', { name: 'Antigravity 模式' });
  assert.equal(await mode.inputValue(), 'default');
  assert.equal(await mode.locator('option:checked').innerText(), '默认模式');
  const agyQuota = page.locator('[data-agy-quota]');
  const agyTip = agyQuota.getByRole('tooltip');
  const chips = agyQuota.locator(':scope > .dshmc-quota-chip');
  await agyQuota.getByText('额度 · 需重启').waitFor();
  await agyQuota.hover();
  await agyTip.getByText(/ORAC 后端插件尚未重载/).waitFor();
  assert.doesNotMatch(await agyTip.innerText(), /账户|登录/);
  await page.evaluate(() => { window.legacyQuota = false; render('deepseek-account'); render('antigravity-cli'); });
  await agyQuota.getByText('5h 93%', { exact: true }).waitFor();
  assert.deepEqual(await chips.allTextContents(), ['5h 93%', '周 38%']);
  assert.deepEqual(await page.evaluate(() => quotaRequest), { sessionId: 's', provider: 'antigravity-cli', automatic: true });
  await agyQuota.hover();
  await agyTip.waitFor();
  assert.match(await agyTip.innerText(), /Antigravity 额度/);
  assert.match(await agyTip.innerText(), /Claude and GPT models/);
  assert.equal(await agyTip.getByText(/重置于/).count(), 2);
  assert.equal(await agyTip.locator('.dshmc-quota-tip-row').count(), 4);
  const tooltipBox = () => agyTip.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return {
      fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0,
      left: Math.round(rect.left), right: Math.round(rect.right),
      top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height),
      innerWidth, innerHeight,
    };
  });
  const box = await tooltipBox();
  assert.ok(box.fits, 'the entire quota tooltip is visible at 320px ' + JSON.stringify(box));
  await agyQuota.click();
  await agyQuota.getByText('5h 82%', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => quotaRequest), { sessionId: 's', provider: 'antigravity-cli' });
  await page.evaluate(() => render('antigravity-cli', 'claude-sonnet-5-5-high'));
  assert.deepEqual(await chips.allTextContents(), ['5h 100%', '周 8%']);
  assert.match(await agyTip.innerText(), /10%/);
  await page.evaluate(() => render('antigravity-cli', 'agy-default'));
  assert.deepEqual(await chips.allTextContents(), ['额度 ↻']);
  const unresolvedBox = await tooltipBox();
  assert.ok(unresolvedBox.fits,
    'all groups remain visible when the default model is unresolved ' + JSON.stringify(unresolvedBox));
  assert.equal(await page.evaluate(() => counts.agy), 2);
  await page.evaluate(() => { window.failUsage = 'timeout'; });
  await agyQuota.click();
  await agyTip.getByText(/额度查询超时/).waitFor();
  await page.evaluate(() => { window.failUsage = 'login'; });
  await agyQuota.click();
  await agyTip.getByText(/agy login/).waitFor();
  assert.equal(await agyTip.locator('.dshmc-quota-tip-row').count(), 0);
  await page.evaluate(() => { window.failUsage = false; render('antigravity-cli'); });
  await agyQuota.click();
  await agyQuota.getByText('5h 82%', { exact: true }).waitFor();
  for (const provider of ['antigravity-cli', 'claude-code-cli', 'codex-cli', 'acp:demo']) {
    await page.evaluate(name => render(name), provider);
    assert.ok(await page.locator('[data-composer-dock]').evaluate(dock => {
      const select = dock.querySelector('select');
      const mode = select.getBoundingClientRect();
      const meter = dock.querySelector('.context-meter').getBoundingClientRect();
      // Even a fractional width loss can turn the last character into an ellipsis.
      const sample = select.cloneNode(true);
      sample.value = select.value;
      sample.style.cssText = 'position:absolute;visibility:hidden;max-width:none;width:max-content';
      select.after(sample);
      const naturalWidth = sample.getBoundingClientRect().width;
      sample.remove();
      return dock.scrollWidth <= dock.clientWidth && mode.width >= naturalWidth && mode.right <= meter.left
        && Math.abs((mode.top + mode.bottom - meter.top - meter.bottom) / 2) < 1;
    }), provider + ' narrow dock');
  }
  await page.evaluate(() => { render('antigravity-cli'); window.holdModeRefresh = true; });
  await mode.selectOption('plan');
  await page.waitForFunction(() => modeInfo.mode === 'plan' && typeof window.releaseModeRefresh === 'function');
  assert.deepEqual(await page.evaluate(() => modeBody), { sessionId: 's', mode: 'plan' });
  assert.equal(await mode.inputValue(), 'plan');
  assert.equal(await mode.isDisabled(), true);
  await page.evaluate(() => { window.holdModeRefresh = false; window.releaseModeRefresh(); });
  await page.waitForFunction(() => document.querySelector('.dshmc-pill-select')?.disabled === false);
  assert.equal(await mode.inputValue(), 'plan');
  await page.evaluate(() => { window.rejectMode = true; });
  await mode.selectOption('auto');
  await page.locator('.dshmc-mode-error').waitFor();
  assert.equal(await mode.inputValue(), 'plan');
  await page.evaluate(() => { modeInfo.busy = true; });
  await page.waitForFunction(() => document.querySelector('.dshmc-pill-select')?.disabled);
  await page.evaluate(() => render('deepseek-account'));
  assert.equal(await page.locator('.dshmc-pill').count(), 0);
  assert.equal(await agyQuota.count(), 0);
  assert.equal(await page.evaluate(() => counts.quota), 1);
  assert.equal(await page.locator('.context-meter').count(), 1);
  await page.setViewportSize({ width: 1200, height: 900 });
  for (const agent of ['claude-code', 'codex-cli']) {
    await page.locator('.dshmc-foot').click();
    await page.locator('.dshmc-option:has([data-agent="' + agent + '"]) .dshmc-link').click();
    await page.locator('.dshmc-history-row').first().waitFor();
    assert.ok((await page.evaluate(() => historyUrl)).includes('agent=' + agent + '&workspaceId=ws'));
    await page.locator('.dshmc-history input').fill('last response');
    assert.equal(await page.locator('.dshmc-history-row').count(), 1);
    await page.locator('.dshmc-history-btn').click();
    await page.locator('.dshmc-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => opened), 'imported');
    assert.equal(await page.evaluate(() => importBody.externalId), 'orig');
    assert.equal(await page.evaluate(() => importBody.agent), agent);
  }
  await page.evaluate(() => {
    render('deepseek-account');
    window.EventSource = class {
      addEventListener(name, callback) { window.send = frame => callback({ data: JSON.stringify(frame) }); }
      close() {}
    };
    render('codex-bridge');
  });
  await page.waitForFunction(() => typeof window.send === 'function');
  await page.evaluate(() => {
    const header = { ok: true, sessionId: 's', activityEpoch: 'sse', active: true, currentTurn: 1 };
    const old = { id: 'old', status: 'completed', name: 'edit', diff: { added: 3, removed: 1 } };
    const next = { id: 'new', status: 'running', name: 'test-runner' };
    send({ ...header, revision: 1, turns: { 1: { tools: [old] } }, meta: {} });
    send({ ...header, revision: 2, baseRevision: 1, turnKeys: ['1'], turns: { 1: { tools: [next] } }, meta: {} });
  });
  await live.getByText('正在执行 · test-runner').waitFor();
  assert.match(await live.locator('.dshmc-live-count').innerText(), /2/);
  assert.match(await live.locator('.dshmc-diff-stats').innerText(), /\+3/);
  assert.equal(await page.evaluate(() => polls()), 0);
  await page.evaluate(() => showReplies('antigravity-cli'));
  const reply = page.locator('#s');
  await reply.locator('.dshmc-tools').waitFor();
  await reply.getByText('self-check.png').click();
  assert.equal(await page.evaluate(() => window.wasHandled), true);
  await reply.getByText('preview').click();
  await reply.getByRole('link', { name: 'json' }).press('Enter');
  await page.locator('#other').getByText('self-check.png').click();
  assert.deepEqual(await page.evaluate(() => fileOpens), [
    ['s', '/artifacts/self-check.png'], ['s', '/artifacts/图 片/self-check-preview.png'],
    ['s', 'C:/work/self-check.json', { line: 7 }], ['other', '/artifacts/self-check.png'],
  ]);
  for (const text of ['input', 'embedded', 'web', 'remote', 'unc', 'encoded', 'malformed', 'control']) {
    await reply.getByText(text, { exact: true }).click();
    assert.equal(await page.evaluate(() => window.wasHandled), false, text);
  }
  await page.evaluate(() => showReplies('deepseek-account'));
  await reply.getByText('self-check.png').click();
  assert.equal(await page.evaluate(() => window.wasHandled), false);
  assert.equal(await page.evaluate(() => fileOpens.length), 4);
  await page.evaluate(() => stopTest());
  assert.equal(await page.evaluate(() => polls()), 0);
  assert.deepEqual(errors, []);
  console.log('Chromium UI passed, including 40 turn tails, narrow widths, session directories, context, quota and file links.');
} finally {
  await browser.close();
}
