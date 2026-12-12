/**
 * MiniMax Code client seat.
 *
 * Two surfaces, both borrowed from the shipped sidebar:
 * - `sidebar.session.action` is the HOC layer around the New-session row. The
 *   shell hands it the Tooltip and button it would render; this seat replaces
 *   them with one button that asks which kind of conversation to start.
 * - `sidebar.session.row.leading` is the 16px cell before a Session title. It
 *   draws the MiniMax mark for a Session whose durable model selection points
 *   at the `minimax-code` route, which covers both conversations started here
 *   and conversations mirrored from `mcode`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-orac',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const ns = 'dsh-orac';
    const provider = 'minimax-code';
    const fallbackModel = 'minimax/MiniMax-M3.1-Flash';
    /** The official MiniMax mark, white on transparent (extracted from minimax.io). */
    const ICON = 'data:image/png;base64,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';

    const en = {
      newSession: 'New session',
      newSessionHint: 'Choose the kind of conversation to start',
      dialogTitle: 'Start a conversation',
      dialogLead: 'Pick which agent answers first. Both kinds appear in the sidebar and keep their own history.',
      nativeTitle: 'DSH conversation',
      nativeBody: 'Runs on the model configured in this DSH, with DSH tools and permissions.',
      minimaxTitle: 'MiniMax Code',
      minimaxBody: 'Runs MiniMax Code (mcode) in its own process, on the minimax-code model route.',
      modelLabel: 'MiniMax model',
      modelLoading: 'Loading models…',
      workspace: 'Workspace',
      noWorkspace: 'No workspace yet',
      cancel: 'Cancel',
      starting: 'Starting…',
      failed: 'Could not start the conversation',
      minimaxSession: 'MiniMax Code conversation',
      choose: 'Start',
      statusTitle: 'MiniMax Code bridge',
      statusLead: 'Read-only state of the mirror pass and the model route.',
      statusVersion: 'Plugin version',
      statusRoot: 'Session store',
      statusMirrors: 'Mirrored conversations',
      statusModels: 'Advertised models',
      statusWatch: 'Live watch',
      statusWatchOn: 'watching',
      statusWatchOff: 'interval only',
      statusLastSync: 'Last sync',
      statusNever: 'not yet',
      statusRefresh: 'Refresh',
      statusFailed: 'Could not read the bridge status',
      statusError: 'Last error',
    };
    const zh = {
      newSession: '新建会话',
      newSessionHint: '选择要创建哪种会话',
      dialogTitle: '新建会话',
      dialogLead: '选择由哪个 agent 回答。两种会话都会出现在左侧列表，各自保留历史。',
      nativeTitle: 'DSH 原生会话',
      nativeBody: '使用 DSH 里配置的模型，工具与权限都由 DSH 提供。',
      minimaxTitle: 'MiniMax Code',
      minimaxBody: '由 MiniMax Code（mcode）在自己的进程里运行，走 minimax-code 模型路由。',
      modelLabel: 'MiniMax 模型',
      modelLoading: '正在读取模型…',
      workspace: '工作区',
      noWorkspace: '还没有工作区',
      cancel: '取消',
      starting: '正在创建…',
      failed: '创建会话失败',
      minimaxSession: 'MiniMax Code 会话',
      choose: '创建',
      statusTitle: 'MiniMax Code 桥接',
      statusLead: '镜像同步与模型路由的只读状态。',
      statusVersion: '插件版本',
      statusRoot: '会话目录',
      statusMirrors: '已镜像会话',
      statusModels: '可用模型',
      statusWatch: '实时监听',
      statusWatchOn: '监听中',
      statusWatchOff: '仅定时同步',
      statusLastSync: '上次同步',
      statusNever: '还没同步过',
      statusRefresh: '刷新',
      statusFailed: '读取桥接状态失败',
      statusError: '上次错误',
    };

    /** Sessions this page started on the MiniMax route, marked before the log is persisted. */
    const started = new Set();
    /** Workspace the shipped "+" asked for, read by the dialog when it opens. */
    let pendingWorkspaceId;
    /** True while the dialog itself continues into the shipped new-session flow. */
    let nativeCall = false;

    /** Two-way state shared by the row button and the overlay dialog. */
    const picker = { open: false, listeners: new Set() };
    function setOpen(next) {
      picker.open = next;
      for (const listener of picker.listeners) listener();
    }
    function useOpen() {
      const [open, set] = useState(picker.open);
      useEffect(() => {
        const listener = () => set(picker.open);
        picker.listeners.add(listener);
        listener();
        return () => { picker.listeners.delete(listener); };
      }, []);
      return open;
    }

    /** The official MiniMax mark, at whatever size the seat needs. */
    function Mark({ size = 14 }) {
      return h('img', {
        src: ICON,
        width: size,
        height: size,
        className: 'dshmc-minimax-icon',
        style: { width: size + 'px', height: size + 'px' },
        alt: '',
        'aria-hidden': 'true',
        draggable: 'false',
      });
    }

    /**
     * Start one conversation and return its Session identity.
     * Exported through the returned face so tests can drive it without React.
     */
    function createActions(ctx) {
      /** First routable model of the `minimax-code` route, else the known fallback. */
      /** Models the `minimax-code` route advertises, in catalog order. */
      async function listModels() {
        try {
          const response = await ctx.remote.session.modelCatalog();
          if (response && response.ok) {
            const group = (response.value.groups || []).find(entry => entry.id === provider);
            const models = (group && group.models ? group.models : [])
              .filter(entry => entry && typeof entry.id === 'string' && entry.id.length > 0)
              .map(entry => ({ id: entry.id, label: entry.label || entry.name || entry.id }));
            if (models.length > 0) return models;
          }
        } catch { /* the fallback keeps the dialog usable while the route warms up */ }
        return [{ id: fallbackModel, label: fallbackModel }];
      }

      async function resolveModel(preferred) {
        const models = await listModels();
        const wanted = typeof preferred === 'string' ? preferred : '';
        if (wanted && models.some(entry => entry.id === wanted)) return wanted;
        return models[0].id;
      }

      /** Start a DSH-native conversation in the chosen workspace. */
      function startNative(workspaceId) {
        nativeCall = true;
        try { ctx.uiWorkspace.startSession(workspaceId); } finally { nativeCall = false; }
      }

      /** Start a conversation bound to the `minimax-code` model route. */
      async function startMiniMax(workspaceId, preferredModel) {
        const created = await ctx.remote.session.create(workspaceId ? { workspaceId } : {});
        if (!created || !created.ok) throw new Error(describe(created));
        const sessionId = created.value.sessionId;
        const model = await resolveModel(preferredModel);
        const selected = await ctx.remote.session.selectModel({ sessionId, provider, model });
        if (!selected || !selected.ok) {
          // A Session that cannot take the route would be a dead row in the
          // sidebar, so drop it before reporting the failure.
          try { await ctx.uiWorkspace.archiveSession(sessionId, { stopActivity: true }); } catch { /* best effort */ }
          throw new Error(describe(selected));
        }
        started.add(sessionId);
        ctx.uiWorkspace.openSession(sessionId);
        return sessionId;
      }

      return { listModels, resolveModel, startNative, startMiniMax };
    }

    /** One camel-case failure line for the dialog's error row. */
    function describe(result) {
      const error = result && result.error;
      if (!error) return 'session/unavailable';
      return error.message ? `${error.code}: ${error.message}` : String(error.code);
    }

    /** The New-session row: one button that opens the kind picker. */
    function NewSessionRow({ wide, t }) {
      const open = useOpen();
      return h('button', {
        type: 'button',
        className: wide ? 'dshmc-new dshmc-new-wide' : 'dshmc-new dshmc-new-compact',
        title: t('newSessionHint'),
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => setOpen(true),
      },
        h('span', { className: 'dshmc-new-icon' },
          h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
            h('path', { d: 'M8 3.2v9.6M3.2 8h9.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))),
        wide ? h('span', { className: 'dshmc-new-label' }, t('newSession')) : null,
        wide ? h('span', { className: 'dshmc-new-hint' }, h(Mark, { size: 12 })) : null);
    }

    /** Sidebar-foot entry, always visible, so the picker is reachable without the row. */
    function FooterAction({ wide, t }) {
      const open = useOpen();
      return h('button', {
        type: 'button',
        className: wide ? 'dshmc-foot dshmc-foot-wide' : 'dshmc-foot',
        title: t('newSessionHint'),
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => setOpen(true),
      },
      h(Mark, { size: 16 }),
      wide ? h('span', { className: 'dshmc-foot-label' }, 'MiniMax') : null);
    }

    /** The kind picker, seated in the frame-wide overlay layer. */
    function PickerDialog({ t, useWorkspaces, actions }) {
      const open = useOpen();
      const workspaces = useWorkspaces(state => state.items || []);
      const [pickedId, setPickedId] = useState('');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [models, setModels] = useState(null);
      const [modelId, setModelId] = useState(readStoredModel);
      const first = useRef(null);

      const ordered = workspaces.slice().sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
      const current = ordered.find(entry => entry.workspaceId === pickedId) || ordered[0];
      const workspaceId = current ? current.workspaceId : undefined;

      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) { setOpen(false); }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, busy]);

      useEffect(() => {
        if (!open) return;
        setError('');
        setBusy('');
        if (pendingWorkspaceId) setPickedId(pendingWorkspaceId);
        if (first.current && typeof first.current.focus === 'function') first.current.focus();
        let alive = true;
        actions.listModels()
          .then((list) => {
            if (!alive) return;
            setModels(list);
            setModelId(current => (list.some(entry => entry.id === current) ? current : list[0].id));
          })
          .catch(() => { if (alive) setModels([]); });
        return () => { alive = false; };
      }, [open]);

      if (!open) return null;

      async function run(kind) {
        if (busy) return;
        setBusy(kind);
        setError('');
        try {
          if (kind === 'native') actions.startNative(workspaceId);
          else await actions.startMiniMax(workspaceId, modelId);
          setOpen(false);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy('');
        }
      }

      const card = (kind, title, body, mark) => h('button', {
        type: 'button',
        className: 'dshmc-card' + (busy === kind ? ' is-busy' : ''),
        disabled: busy !== '',
        ref: kind === 'native' ? first : undefined,
        onClick: () => { void run(kind); },
      },
      h('span', { className: 'dshmc-card-top' },
        h('span', { className: 'dshmc-card-mark' }, mark),
        h('span', { className: 'dshmc-card-title' }, title)),
      h('span', { className: 'dshmc-card-body' }, body),
      h('span', { className: 'dshmc-card-go' }, busy === kind ? t('starting') : t('choose')));

      return h('div', {
        className: 'dshmc-scrim',
        role: 'presentation',
        onMouseDown: event => { if (event.target === event.currentTarget && !busy) setOpen(false); },
      },
      h('div', { className: 'dshmc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dialogTitle') },
        h('div', { className: 'dshmc-dialog-head' },
          h('div', { className: 'dshmc-dialog-title' }, t('dialogTitle')),
          h('button', {
            type: 'button', className: 'dshmc-close', 'aria-label': t('cancel'),
            onClick: () => setOpen(false),
          }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
            h('path', { d: 'M4 4l8 8M12 4l-8 8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
        h('div', { className: 'dshmc-dialog-lead' }, t('dialogLead')),
        ordered.length > 0 ? h('label', { className: 'dshmc-field' },
          h('span', { className: 'dshmc-field-label' }, t('workspace')),
          h('select', {
            className: 'dshmc-select',
            value: current ? current.workspaceId : '',
            onChange: event => setPickedId(event.target.value),
            disabled: busy !== '',
          }, ordered.map(entry => h('option', { key: entry.workspaceId, value: entry.workspaceId },
            entry.title && entry.title !== entry.path ? `${entry.title} — ${entry.path}` : entry.path)))) : h('div', { className: 'dshmc-note' }, t('noWorkspace')),
        h('div', { className: 'dshmc-cards' },
          card('native', t('nativeTitle'), t('nativeBody'),
            h('svg', { width: 18, height: 18, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
              h('path', { d: 'M3 6.5 8 3.5l5 3v6h-3.2v-3.4H6.2V12.5H3z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }))),
          card('minimax', t('minimaxTitle'), t('minimaxBody'), h(Mark, { size: 18 }))),
        models !== null && models.length > 1 ? h('label', { className: 'dshmc-field dshmc-field-model' },
          h('span', { className: 'dshmc-field-label' }, t('modelLabel')),
          h('select', {
            className: 'dshmc-select',
            value: modelId,
            disabled: busy !== '',
            onChange: (event) => { setModelId(event.target.value); storeModel(event.target.value); },
          }, models.map(entry => h('option', { key: entry.id, value: entry.id }, entry.label)))) : null,
        models === null ? h('div', { className: 'dshmc-note' }, t('modelLoading')) : null,
        error ? h('div', { className: 'dshmc-error', role: 'alert' }, `${t('failed')} — ${error}`) : null,
        h('div', { className: 'dshmc-dialog-foot' },
          h('button', { type: 'button', className: 'dshmc-secondary', onClick: () => setOpen(false) }, t('cancel')))));
    }

    /**
     * Durable selection this row's Session carries, or undefined while the
     * projection has not been read. A list row does not activate the Session,
     * so the seat reads the projection and asks for it once per Session.
     */
    function selectionOf(state, sessionId) {
      const listed = state.byId ? state.byId[sessionId] : undefined;
      const fromSummary = listed && listed.projectionValues ? listed.projectionValues.modelSelection : undefined;
      const snapshot = state.projectionsBySession ? state.projectionsBySession[sessionId] : undefined;
      const fromSnapshot = snapshot && snapshot.values ? snapshot.values.modelSelection : undefined;
      return fromSummary || fromSnapshot;
    }

    /** Plugin page card: what the mirror pass and the route are doing right now. */
    function StatusCard({ t }) {
      const [tick, setTick] = useState(0);
      const [data, setData] = useState(null);
      const [error, setError] = useState('');

      useEffect(() => {
        let alive = true;
        setError('');
        fetch('api/dsh-orac/status')
          .then(response => response.json())
          .then((body) => { if (alive) setData(body); })
          .catch((failure) => { if (alive) setError(failure instanceof Error ? failure.message : String(failure)); });
        return () => { alive = false; };
      }, [tick]);

      // The mirror pass runs on its own clock, so the card follows it.
      useEffect(() => {
        const timer = setInterval(() => setTick(value => value + 1), 5000);
        return () => clearInterval(timer);
      }, []);

      const row = (label, value) => h('div', { className: 'dshmc-status-row' },
        h('span', { className: 'dshmc-status-label' }, label),
        h('span', { className: 'dshmc-status-value' }, value));

      const sync = data && data.lastSync;
      const when = sync ? new Date(sync.at).toLocaleString() : t('statusNever');
      return h('section', { className: 'dshmc-status' },
        h('div', { className: 'dshmc-status-head' },
          h('div', null,
            h('div', { className: 'dshmc-status-title' }, t('statusTitle')),
            h('div', { className: 'dshmc-status-lead' }, t('statusLead'))),
          h('button', {
            type: 'button', className: 'dshmc-secondary', onClick: () => setTick(tick + 1),
          }, t('statusRefresh'))),
        error ? h('div', { className: 'dshmc-error', role: 'alert' }, `${t('statusFailed')} — ${error}`) : null,
        data ? h('div', { className: 'dshmc-status-grid' },
          row(t('statusVersion'), String(data.version ?? '—')),
          row(t('statusRoot'), String(data.sessionRoot ?? '—')),
          row(t('statusMirrors'), String(data.mirrors ?? 0)),
          row(t('statusModels'), String(data.models ?? 0)),
          row(t('statusWatch'), data.watching ? t('statusWatchOn') : t('statusWatchOff')),
          row(t('statusLastSync'), sync
            ? `${when} · +${String(sync.imported)} / ~${String(sync.updated)} / ${String(sync.failed)} failed`
            : when),
          data.error ? row(t('statusError'), String(data.error)) : null) : null);
    }

    const MODEL_KEY = 'dsh-orac:model';

    /** Last MiniMax model the operator picked, if any. */
    function readStoredModel() {
      try { return window.localStorage.getItem(MODEL_KEY) || ''; } catch { return ''; }
    }

    function storeModel(modelId) {
      try { window.localStorage.setItem(MODEL_KEY, modelId); } catch { /* private mode */ }
    }

    /** The row mark for one Session whose durable selection is the MiniMax route. */
    function SessionMark({ sessionId, useSessions, t, refresh }) {
      const isMiniMax = useSessions((state) => {
        if (started.has(sessionId)) return true;
        const selection = selectionOf(state, sessionId);
        const chosen = selection ? (selection.next || selection.lastUsed) : undefined;
        return chosen ? chosen.provider === provider : undefined;
      });
      useEffect(() => {
        if (isMiniMax === undefined) refresh(sessionId);
      }, [sessionId, isMiniMax, refresh]);
      if (isMiniMax !== true) return null;
      return h('span', {
        className: 'dshmc-row-mark',
        title: t('minimaxSession'),
        'aria-label': t('minimaxSession'),
        onClick: event => event.stopPropagation(),
      }, h(Mark, { size: 13 }));
    }

    const styles = `
.dshmc-new{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:30px;padding:0 8px;margin:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:13px;cursor:pointer}
.dshmc-new:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07))}
.dshmc-new:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c8dff);outline-offset:1px}
.dshmc-new-wide{justify-content:flex-start}
.dshmc-new-compact{width:32px;height:32px;padding:0;margin:0 auto}
.dshmc-new-icon{display:inline-flex;width:16px;height:16px;flex:0 0 16px;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-new-label{flex:1;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmc-new-hint{display:inline-flex;align-items:center;color:var(--dsw-alias-label-tertiary,#7a7a7a)}
.dshmc-foot{display:flex;align-items:center;justify-content:center;gap:8px;height:32px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#a8a8a8);font:inherit;font-size:12.5px;cursor:pointer}
.dshmc-foot:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-foot-wide{justify-content:flex-start}
.dshmc-minimax-icon{display:block;object-fit:contain}
.dshmc-row-mark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-state-business-primary,#4c8dff)}
.dshmc-status{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426)}
.dshmc-status-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.dshmc-status-title{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-status-lead{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-status-grid{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;font-size:12.5px}
.dshmc-status-label{color:var(--dsw-alias-label-tertiary,#8a8a8a);white-space:nowrap}
.dshmc-status-value{color:var(--dsw-alias-label-primary,#e6e6e6);word-break:break-all}
.dshmc-scrim{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.55));backdrop-filter:blur(3px)}
.dshmc-dialog{width:min(520px,100%);max-height:calc(100vh - 48px);overflow:auto;padding:20px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));background:var(--dsw-alias-bg-layer-1,#1c1c1e);color:var(--dsw-alias-label-primary,#f2f2f2);box-shadow:0 24px 64px rgba(0,0,0,.5)}
.dshmc-dialog-head{display:flex;align-items:center;gap:12px}
.dshmc-dialog-title{flex:1;font-size:16px;font-weight:600;letter-spacing:-.01em}
.dshmc-close{display:inline-flex;width:26px;height:26px;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8a);cursor:pointer}
.dshmc-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-dialog-lead{margin:8px 0 16px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.dshmc-field-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.dshmc-select{height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426);color:var(--dsw-alias-label-primary,#f2f2f2);font:inherit;font-size:13px}
.dshmc-cards{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media (max-width:520px){.dshmc-cards{grid-template-columns:1fr}}
.dshmc-card{display:flex;flex-direction:column;gap:8px;padding:14px;text-align:left;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426);color:inherit;font:inherit;cursor:pointer;transition:border-color .14s,background .14s}
.dshmc-card:hover:not(:disabled){border-color:var(--dsw-alias-accent,#4c8dff);background:var(--dsw-alias-interactive-bg-hover,rgba(76,141,255,.1))}
.dshmc-card:disabled{opacity:.6;cursor:default}
.dshmc-card-top{display:flex;align-items:center;gap:8px}
.dshmc-card-mark{display:inline-flex;width:20px;height:20px;align-items:center;justify-content:center;color:var(--dsw-alias-state-business-primary,#4c8dff)}
.dshmc-card-title{font-size:13.5px;font-weight:600}
.dshmc-card-body{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-card-go{margin-top:auto;font-size:12px;font-weight:600;color:var(--dsw-alias-accent,#4c8dff)}
.dshmc-note{font-size:12.5px;color:var(--dsw-alias-state-warn-primary,#e0a400);margin-bottom:12px}
.dshmc-error{margin-top:12px;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#ff6b6b)}
.dshmc-dialog-foot{display:flex;justify-content:flex-end;margin-top:16px}
.dshmc-secondary{height:32px;padding:0 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:transparent;color:var(--dsw-alias-label-secondary,#c8c8c8);font:inherit;font-size:13px;cursor:pointer}
.dshmc-secondary:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
`;

    return {
      // The picker talks to the session controller and the workspace navigator,
      // both of which the Client exposes as services.
      inject: ['slots', 'locale', 'uiWorkspace', 'remote', 'sessions'],
      createActions,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { en, zh }));
        const t = ctx.locale.bind(ns);
        const asked = new Map();
        const refresh = (sessionId) => {
          const attempts = asked.get(sessionId) ?? 0;
          if (!sessionId || attempts >= 2) return;
          asked.set(sessionId, attempts + 1);
          void ctx.sessions.refreshProjections(sessionId).catch(() => {});
        };
        const actions = createActions(ctx);
        // The workspace row's "+" is shipped markup with no slot of its own, so
        // the seat intercepts the navigator call it makes and asks first. Calls
        // that carry draft options (and the dialog's own native branch) pass through.
        ctx.effect(() => {
          const target = ctx.uiWorkspace;
          const original = target.startSession;
          if (typeof original !== 'function') return () => {};
          try {
            target.startSession = function startSession(workspaceId, options) {
              if (nativeCall || options !== undefined) return original.call(target, workspaceId, options);
              pendingWorkspaceId = workspaceId;
              setOpen(true);
              return undefined;
            };
          } catch { return () => {}; }
          return () => { target.startSession = original; };
        });

        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
          name: 'sidebar.session.action', id: 'minimax-new-session', locale: ns,
        }, props => h(React.Fragment, null,
          h('style', null, styles),
          h(NewSessionRow, { wide: props.wide !== false, t }))));

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'minimax-new', order: 20, locale: ns,
        }, props => h(React.Fragment, null,
          h('style', null, styles),
          h(FooterAction, { wide: props.wide !== false, t }))));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'minimax-picker', order: 900, locale: ns,
        }, props => h(PickerDialog, { t, useWorkspaces: props.useWorkspaces, actions })));

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-orac', locale: ns,
        }, props => (props.view === 'page' ? h(React.Fragment, null, h('style', null, styles), h(StatusCard, { t })) : null)));

        ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading', id: 'minimax-mark', locale: ns,
        }, props => h(SessionMark, {
          sessionId: props.sessionId, useSessions: props.useSessions, t, refresh,
        })));
      },
    };
  },
});
