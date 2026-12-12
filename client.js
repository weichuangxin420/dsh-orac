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
  id: 'dsh-minimax-code',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const ns = 'dsh-minimax-code';
    const provider = 'minimax-code';
    const fallbackModel = 'minimax/MiniMax-M3.1-Flash';

    const en = {
      newSession: 'New session',
      newSessionHint: 'Choose the kind of conversation to start',
      dialogTitle: 'Start a conversation',
      dialogLead: 'Pick which agent answers first. Both kinds appear in the sidebar and keep their own history.',
      nativeTitle: 'DSH conversation',
      nativeBody: 'Runs on the model configured in this DSH, with DSH tools and permissions.',
      minimaxTitle: 'MiniMax Code',
      minimaxBody: 'Runs MiniMax Code (mcode) in its own process, on the minimax-code model route.',
      workspace: 'Workspace',
      noWorkspace: 'No workspace yet',
      cancel: 'Cancel',
      starting: 'Starting…',
      failed: 'Could not start the conversation',
      minimaxSession: 'MiniMax Code conversation',
      choose: 'Start',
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
      workspace: '工作区',
      noWorkspace: '还没有工作区',
      cancel: '取消',
      starting: '正在创建…',
      failed: '创建会话失败',
      minimaxSession: 'MiniMax Code 会话',
      choose: '创建',
    };

    /** Sessions this page started on the MiniMax route, marked before the log is persisted. */
    const started = new Set();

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

    /** The MiniMax mark: a spark cut from a rounded square, drawn inline. */
    function Mark({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false', className: 'dshmc-mark-glyph',
      }, h('path', {
        d: 'M8 1.4 9.7 6.3 14.6 8 9.7 9.7 8 14.6 6.3 9.7 1.4 8 6.3 6.3Z',
        fill: 'currentColor',
      }));
    }

    /**
     * Start one conversation and return its Session identity.
     * Exported through the returned face so tests can drive it without React.
     */
    function createActions(ctx) {
      /** First routable model of the `minimax-code` route, else the known fallback. */
      async function resolveModel() {
        try {
          const response = await ctx.remote.session.modelCatalog();
          if (response && response.ok) {
            const group = (response.value.groups || []).find(entry => entry.id === provider);
            const model = group && group.models && group.models[0] && group.models[0].id;
            if (model) return model;
          }
        } catch { /* the fallback keeps the dialog usable while the route warms up */ }
        return fallbackModel;
      }

      /** Start a DSH-native conversation in the chosen workspace. */
      function startNative(workspaceId) {
        ctx.uiWorkspace.startSession(workspaceId);
      }

      /** Start a conversation bound to the `minimax-code` model route. */
      async function startMiniMax(workspaceId) {
        const created = await ctx.remote.session.create(workspaceId ? { workspaceId } : {});
        if (!created || !created.ok) throw new Error(describe(created));
        const sessionId = created.value.sessionId;
        const model = await resolveModel();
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

      return { resolveModel, startNative, startMiniMax };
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

    /** The kind picker, seated in the frame-wide overlay layer. */
    function PickerDialog({ t, useWorkspaces, actions }) {
      const open = useOpen();
      const workspaces = useWorkspaces(state => state.items || []);
      const [pickedId, setPickedId] = useState('');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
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
        if (first.current && typeof first.current.focus === 'function') first.current.focus();
      }, [open]);

      if (!open) return null;

      async function run(kind) {
        if (busy) return;
        setBusy(kind);
        setError('');
        try {
          if (kind === 'native') actions.startNative(workspaceId);
          else await actions.startMiniMax(workspaceId);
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
.dshmc-row-mark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-state-business-primary,#4c8dff)}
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

        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
          name: 'sidebar.session.action', id: 'minimax-new-session', locale: ns,
        }, props => h(React.Fragment, null,
          h('style', null, styles),
          h(NewSessionRow, { wide: props.wide !== false, t }))));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'minimax-picker', order: 900, locale: ns,
        }, props => h(PickerDialog, { t, useWorkspaces: props.useWorkspaces, actions })));

        ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading', id: 'minimax-mark', locale: ns,
        }, props => h(SessionMark, {
          sessionId: props.sessionId, useSessions: props.useSessions, t, refresh,
        })));
      },
    };
  },
});
