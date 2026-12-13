/**
 * ORAC session picker, agent marks, tool/diff cards, approval diff preview,
 * and composer agent status/mode controls.
 */
window.__ModuleLoader__.load({
  id: 'dsh-orac',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const ns = 'dsh-orac';
    const provider = 'minimax-code';
    const codex = 'codex-bridge';
    const agy = 'antigravity-cli';
    const agyDefault = 'agy-default';
    const claude = 'claude-code-cli';
    const claudeDefault = 'claude-default';
    const codexCli = 'codex-cli';
    const codexCliDefault = 'codex-cli-default';
    const endpoint = 'api/dsh-orac/';
    const ORAC_PROVIDERS = new Set([provider, codex, agy, claude, codexCli]);
    const isOracProvider = route => ORAC_PROVIDERS.has(route) || (typeof route === 'string' && route.startsWith('acp:'));

    /** The official MiniMax mark, white on transparent (extracted from minimax.io). */
    const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAANTElEQVR42u1d6XMUxxX/vdkRKwmJSxwCY+OYALZJOIyxK06qkpRTqcrfmT8hVfmQL/mQAycxOFzhMGAdgBAgCZ1Iuzv78mF+DU9Nz+yllVbyvKotSTszPd3vdb/j9163gIIKKqigggoqqKCCCiqooIIKKqigggoqqKAfA0mvdkxVxfQxq58KQEVEG7TTsA0AyGunWxT3+AQpAYgyGKgA6gASx8AM5kemnRDjXTv1Yj0W1HPqp9n7I/uMqkqrbWwVRTvENpUCz5TaEKQU07/wgrZE3YiI1L3vywAOADjMz34AAzS6qwBmAEwCmBSRtZz2DwH4EMB7AHYZx2MRwByAl2xrXkQqvmpr5GXtBC9IqEJ8L2QfgE8BXOTP9/ldFcAygIcA/k5hPM5gfhnAKQBfA/gFgDI/ADAFYAzAXQC3AXxPQfgqup7lZe0kNzS0EkcBXADwawBnARwCMGSu/5TMeeILgKuqBOADAOfZxm89mzfNlTHCv18FBCA7Ng5QVTFLW71rw2TOBQDnOPPnADyjEEZ5/RKAMVV9Roa+oirbA+AYgM8AXAZw2jD/lTHcH/D7BQDjqjohIis7PhDzvA2lXrc0AuAjqp5RzvK/Uu28B+B3ZOopAF9Rj/+ber1O23GJs/4ShTYH4D6AB3zn+wA+4XtmAdwAcAvASihK9ibMjlBBYgycGuH0UQDHAByl4RwH8BcAV6h6hoxhPksVNAngEW2Esx+fA/gJbcZtAP8E8F++7yu+4xSFMQpgmKvsTXe6DU/EvaT3VbVET2cfgL0A+gHUOMMficiEqq7SYE7zvoNUJSMA+tjUABl6nEx9CuAOV8l1Y2OW+PtefgZVNTIemWW+qL79c6ME02tYUMzZPUhm1qgS1gwz1qhOZjizIz4zzNXivJd+ejwJgHkKYQzAc96zwLbce8t83npkGlq1Vo12Koi4B8G3fjJCAbymEGr8HhTMKo3pghmDY54F6qr8fZ5Cm3Uxg6pWADi/PzGCi3Jm+YarpLibwVWOKydc0nVvoGKQSyXjHYMiVY15T42zt2Laj7x3WeNe4f02YKvxemJm/DuoK4Mx932SM862IO24i8yPcqDkdZCyqiLgkvpt1EWk5oRmrkUZ6sLeU/Jnd8Y74DkEkX/dvF+8d2t6WVsSwoYLwHg19QZCikQkycD4LZN9LF/Y7z6jcuqBiNX1IzI6vpyRa1jncpqxvOlLBiyRbEsjzEHkdV69leBUVmh1aYh53ndOkCV6WshhvmT0uf5jgKNDaUj1Uo/+p1HK0V9ZdrWEmC4bAU03+/xWRsJZKqipJpq4N0+IqbIOCz9oTFV1PwO/Qd6zwsh7BUBFRGqbqoKy/GAvmDrCgOeg0ddVBlbPVHUKwJyBk5NGqiDDW9EOEUvbXt3DpA5xHCcYme/jvUt0hScBTHIsiz6k3e0VIIGBD7CjpwiknefvsQmk7hES+A7APVV9ISJV4xZmMTmkLrTBCtImx+G7viDzPyOe9KkRQMQYZZH40beMsMdUdVZEqnZietH1hglADF4OD8c/RRTyEoCfEY/xwbZBPl+lUGbI/NoWrACLTdnxHEGaj/gawBn22efZfgOBKMcz67edBebFG+DrIwPHv0yMpsoZv8rrB9jh0+zwKjs8IyLKCFW3KFvng4KH2c8zhLhdBm2NjHfq6ZyZPPMBAURZkyTuwLJnCcDh8OfJ3Ktcoq5TZ3j9E6KVyxTQ/0zU6s/ybggjaKTN9bJBZfcQ9rjCsSwgzUec5+o+wUm1Qsj8XkAASccqyNNrWUv+ADH240jTfVcB/FFEpvncBXb2LAfxlEYaxkhv9goIzc5dBPn28O8nSFOgf+JkOsPZPkBBDBIWH2lCZW6IDcgSQL/pdB3AtGM+6QaZXjM2Y8Bc93EZ2SIB+NHzAoAJEbnFifSak+xzenh9pnCge4GYKXqKTHSKnAxXKRBRrnKmt+PTYxNrpkqm/z4YN2/igGoITe2KAERkXUQasOxVumhuNvdnzDhnlF97rp9sMeN9F9e6xX3eGBwqu2rGnmxWHJBV0Fo3GH6dMLIFzta8e2o9XBirPtDnKi4MMpsYaLvlEpZWvaASnxEDZlU8H/cdGNkyma6mDxX3akmgeKBdnf1PvOulAKzdvgBy0m17aOX7udwWACx7972DoQfQz6jJfEEvgoRuErnJGLfD+EYrIJgBYpB1jkJ4BeCuqk6LSJ0d0gBGv66ko4kNE70shMjlBQL5BGw0GBcKHo4hLef4iH7xGoWwSgNVN22+0Z2h3Cq6WO63GfkM6tGOxxE30H0+HQLwcwYeY4z6hllNtsoZXjNtx347xgZsd+qqALLC/wHiIwfMitjDGh2YgMV5NYOe61ZQh3FA1ZTuuQq2o949y8avjzcp65ZnU6RLM77rhVmhF8wSaDrAZ0cAXFTVZyJyX1V3E9dxTF/ySkG6xfjNMughe9YVI6xeZsh5MU+JCCY0xIcB/AHAflWdoHt6jj+fAvghAM1uROrRr7zYKqOugXyzbrgATFj+mIjgIo3urwD8Bilm7qrUXFbrJoBrFEQ7Ashjqpr3aGCrqmyiABIvou9cAPRUfAFARF6q6gzxmyGklcpnsT7j9QNh6GtIU47PMuCKVleBH+y52qAoYGt0E21ojBS63tWOzYubwf7tgCicMaSw8lG2McgO1JHW399EmiN9gDSL1IkA/BUpfNduemARf9+VV2TVQqDl1w3lraY+jt3B77tb9fridrB/Eamq6vdcfreRYuYxmTTDWT9NtVTrwAZITpVyyYOMpU0Vpx6mExvelBqoxMi7p5SxAqQjAYSSySLyHGmp9zcNwLu+Nut6EKhsA4W+SAE/4ffT/C4JMEKb8KCcLq961dM1rw++mltxVdcmZ7zayoRrFQ11jKg1U4AqIgkrmjup0SkZPQukOePHSFOd87z+CGl9TsWkE+MG6s6+x+1DWMD6hMsy26y7SWA8QqXg7yDN6g0hzWvPtKJy43asfosl2Npiwt+HspX97Df5hAdk2G0K4CWACTP7ykZgda/awd8c6LyYqhGgCzqrXpIl8mqRJpDuupmlLZjiqgwJABuVlNcW8wdRK2qOWLut23dGt8z7Kkj3jI2r6hAF8NqrSCubsWmGOlWDag4wnzvKtkEHY8TAKeuQT7Yzraq36Grvonf4vJsroJVjYOo5XoTmgFkVs/nCQhp9AaEt5UysqAFcYTdmHEZa+fYVo/kE6W7McwZqiTOY+AIpNO9g6kqTEXT7AjBxguYw2BYk5QVS8Nw/ew5QEqhk7gSysEJ5bTbpCVHeGtJykwohlUvcewaqt7VAP5JG9aB5KjvegI0Y7ZRoRwaudrtfEj7j1E0/P3GgZtMWz0YBFVTD+mQ6Akn1eaqbCaQVfIcAfAHgYzK6zJXhEN5xFhL7Y+7jrphkO23Si71qCeu6DZrtp/vNrsU1UzI4ShVx1BlhYlFTbKvi1Zg6pu1S1TJdzReM1gfxtsJtP9/tVOES0s3dD+luT1lDTq9wW25T9fdX1by053HOviF6O8tGXZQBnER6+MZpjmEc6SbseWNDqmb2O6yoTIO7RmN5hUHjY7Z3zsz6ObO3+DuiwJOeUJWxQ7LdBLBmGNoH4KiqfsiBXUZaUX3QnITy2JzxMMTZepkMiwmPj7NcJGGKtGr2iCHgTc0DmOfKccVVq2xbqJq+BfA3ANdE5GUAG/Mxs54UQMhOzJFhR6gCvjRZtos0fgMMsP5F3GnW7Go/gjQbd4zMeGI2dsN4UYlxH6MAvAARWVbVO3x+katPuDJuA7jlMT+EjdmIemt3STYpgCkydZh6/AsAv8TbmvwhMv8bAH+mKnCg3jDth7MLwp9+gZfztEqet1bPmBC3qZaGzQ6YFwzyGmFjb/LcW75PuEFeAeasnutk5AWkGzpOeIHLfQrgH94M7KO6mOenbCCLsrETZW/3fGIiW58SAFMi8rQDbEx7UQVpzoy7i7c55DnONuefr1D33gws/ypVxYI5GWXEnZ6iqsumrHzYrIw1tl3xDnWSRvAKPS/n89e322kpoYEt06NY4s+rtAFqtixNIi198WmBwpolM4eRHjdzkgZU6dPv42qpUKCumrnqG9AmmFrL2A/X2wLImlXc0ulUyFgO8hrys93JJ+NUZSe5Aj6mLTnI30fMapumLl+yKsgxvtHhfK1iYDvi6GJ3TIA5oEMpuCV6PbcYjB1Hmho9BeD3NPAjDKpeIj1b6CG/XzERt2W6mHNGJVQZ3a2Dm3r97GgYVzIyLuZzzmS3UW6QLumXFFCN+v4egP/Qw5nySmR8RmtGFm7HH1vZbB2mGPW1AGBBVW9Q5ew2UfRu2odxBlJXATwUkbmsPc7dVDE9fVSBV38vgZmfNKhEmyCeI1Q3xzmmGbqx15FmqZ53kJfemSfnNnGo05stUDmn65a4AkYZwO2lQFcokGkKYzHwbLQZh/IVhOLs6K6dyNXKCSW9OuOj7bg5otGJXC0U1hZUqCBs+/+0Efo/M+r59/Venf2yQ/7VSdY/+SlUT0EFFVRQQQUVVFBBBRVUUEEFFVTQW/o/zYEBzBKyex8AAAAASUVORK5CYII=';

    const en = {
      newSession: 'New session',
      newSessionHint: 'Choose the kind of conversation to start',
      dialogTitle: 'Start a conversation',
      dialogLead: 'Choose a workspace and an agent. Each conversation keeps its own history.',
      nativeTitle: 'DSH conversation',
      nativeBody: 'Runs on the model configured in this DSH, with DSH tools and permissions.',
      minimaxTitle: 'MiniMax Code',
      minimaxBody: 'Use MiniMax Code and its tools in this workspace.',
      codexBody: 'Use VPS Codex over SSH with tools in this workspace.',
      codexHost: 'VPS Codex connection',
      codexSession: 'VPS Codex conversation',
      codexMissing: 'Enable or update the VPS Codex plugin to get started.',
      codexSetup: 'Connect to a host once in VPS Codex.',
      codexLoading: 'Reading saved connections…',
      codexNative: 'Desktop',
      codexTools: 'Bridge tools',
      codexUnavailable: 'Unavailable',
      codexQuotaTitle: 'Codex quota',
      codexQuotaPrimary: '5h',
      codexQuotaPrimaryLong: '5-hour window',
      codexQuotaSecondary: '7d',
      codexQuotaSecondaryLong: 'Weekly window',
      codexQuotaLeft: 'Remaining',
      codexQuotaReset: 'Resets',
      codexQuotaUnlimited: 'Unlimited',
      codexQuotaCredits: 'Credits',
      agySession: 'Antigravity CLI conversation',
      agyBody: 'Use your local Antigravity CLI and its workspace tools.',
      agyMissing: 'Install agy or set antigravityCommand in ORAC.',
      agyLogin: 'Sign in with agy login, then reopen the picker.',
      agyChecking: 'Checking Antigravity CLI…',
      agyDefault: 'CLI default',
      agyModel: 'Antigravity model',
      agyEffort: 'Reasoning effort',
      agyCatalog: 'Model list unavailable. You can use the CLI default.',
      agyHistory: 'Continue existing session',
      agyHistoryHide: 'Hide existing sessions',
      agyHistoryLoading: 'Loading workspace sessions…',
      agyHistoryEmpty: 'No saved Antigravity sessions in this workspace.',
      agyHistoryImport: 'Import',
      agyModeLabel: 'Antigravity mode',
      claudeSession: 'Claude Code CLI conversation',
      claudeBody: 'Use your local Claude Code CLI and its workspace tools.',
      claudeMissing: 'Install claude or set claudeCodeCommand in ORAC.',
      claudeLogin: 'Sign in with claude login, then retry.',
      claudeChecking: 'Checking Claude Code CLI…',
      claudeDefault: 'CLI default',
      claudeModel: 'Claude Code model',
      claudeCatalog: 'Model list unavailable. You can use the CLI default.',
      claudeModeLabel: 'Claude Code mode',
      codexCliSession: 'Codex CLI conversation',
      codexCliBody: 'Use your local Codex CLI and its workspace tools.',
      codexCliMissing: 'Install codex or set codexCliCommand in ORAC.',
      codexCliLogin: 'Sign in with codex login, then retry.',
      codexCliChecking: 'Checking Codex CLI…',
      codexCliDefault: 'CLI default',
      codexCliModel: 'Codex CLI model',
      codexCliCatalog: 'Model list unavailable. You can use the CLI default.',
      codexCliModeLabel: 'Codex CLI mode',
      modeDefault: 'Default',
      modePlan: 'Plan',
      modeAcceptEdits: 'Accept edits',
      modeAuto: 'Auto',
      minimaxMissing: 'Install mcode or set command in ORAC.',
      minimaxLogin: 'Sign in to MiniMax Code in your terminal, then retry.',
      minimaxFailed: 'Could not load MiniMax models. Check mcode or retry.',
      hostRestart: 'ORAC host has not reloaded yet. Quit (⌘Q) and reopen DSH Desktop.',
      unavailable: 'Unavailable',
      retry: 'Retry',
      modelLabel: 'MiniMax model',
      modelLoading: 'Loading models…',
      workspace: 'Workspace',
      noWorkspace: 'No workspace yet',
      cancel: 'Cancel',
      starting: 'Starting…',
      failed: 'Could not start the conversation',
      minimaxSession: 'MiniMax Code conversation',
      choose: 'Start',
      statusTitle: 'ORAC agents',
      statusLead: 'Agent availability and MiniMax conversation sync.',
      installed: 'Detected',
      absent: 'Not detected',
      connections: 'Saved connections',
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
      toolsSummary: 'tool calls',
      toolRunning: 'Running',
      toolCompleted: 'Done',
      toolFailed: 'Failed',
      toolDeclined: 'Declined',
      toolStopped: 'Stopped',
      toolApproval: 'Waiting approval',
      toolOutput: 'Output',
      openInSidebar: 'Open file',
      liveWorking: 'Running tool',
      customAcpSession: 'Custom ACP conversation',
      customAcpMissing: 'Executable not found. Check acpAgents in ORAC config.',
      customAcpLogin: 'Sign in with this CLI in your terminal, then retry.',
      customAcpDefault: 'Agent default',
    };
    const zh = {
      newSession: '新建会话',
      newSessionHint: '选择要创建哪种会话',
      dialogTitle: '新建会话',
      dialogLead: '选择工作区和助手，稍后可从左侧列表继续对话。',
      nativeTitle: 'DSH 原生会话',
      nativeBody: '使用 DSH 配置的模型、工具和权限。',
      minimaxTitle: 'MiniMax Code',
      minimaxBody: '由 MiniMax Code 回答并调用 mcode 工具。',
      codexBody: '通过 SSH 连接 VPS Codex，在所选工作区调用工具。',
      codexHost: 'VPS Codex 连接',
      codexSession: 'VPS Codex 会话',
      codexMissing: '请先启用或更新 VPS Codex 插件。',
      codexSetup: '请先在 VPS Codex 面板里连接一次主机。',
      codexLoading: '正在读取已保存的连接…',
      codexNative: '桌面执行',
      codexTools: '桥接工具',
      codexUnavailable: '暂不可用',
      codexQuotaTitle: 'Codex 额度',
      codexQuotaPrimary: '5h',
      codexQuotaPrimaryLong: '5 小时额度',
      codexQuotaSecondary: '周',
      codexQuotaSecondaryLong: '周额度',
      codexQuotaLeft: '剩余',
      codexQuotaReset: '重置于',
      codexQuotaUnlimited: '无限额度',
      codexQuotaCredits: '积分余额',
      agySession: 'Antigravity CLI 会话',
      agyBody: '使用本机 Antigravity CLI，在当前工作区调用工具。',
      agyMissing: '请安装 agy，或在 ORAC 中设置 antigravityCommand。',
      agyLogin: '请在终端运行 agy login 登录后重试。',
      agyChecking: '正在检查 Antigravity CLI…',
      agyDefault: '跟随 CLI 默认模型',
      agyModel: 'Antigravity 模型',
      agyEffort: '推理档位',
      agyCatalog: '暂时无法读取模型列表，可以使用 CLI 默认模型。',
      agyHistory: '继续已有会话',
      agyHistoryHide: '收起已有会话',
      agyHistoryLoading: '正在读取该工作区的会话…',
      agyHistoryEmpty: '当前工作区暂无可继续的 Antigravity 会话。',
      agyHistoryImport: '继续',
      agyModeLabel: 'Antigravity 模式',
      claudeSession: 'Claude Code CLI 会话',
      claudeBody: '使用本机 Claude Code CLI，在当前工作区调用工具。',
      claudeMissing: '请安装 claude，或在 ORAC 中设置 claudeCodeCommand。',
      claudeLogin: '请在终端运行 claude login 登录后重试。',
      claudeChecking: '正在检查 Claude Code CLI…',
      claudeDefault: '跟随 CLI 默认模型',
      claudeModel: 'Claude Code 模型',
      claudeCatalog: '暂时无法读取模型列表，可以使用 CLI 默认模型。',
      claudeModeLabel: 'Claude Code 模式',
      codexCliSession: 'Codex CLI 会话',
      codexCliBody: '使用本机 Codex CLI，在当前工作区调用工具。',
      codexCliMissing: '请安装 codex，或在 ORAC 中设置 codexCliCommand。',
      codexCliLogin: '请在终端运行 codex login 登录后重试。',
      codexCliChecking: '正在检查 Codex CLI…',
      codexCliDefault: '跟随 CLI 默认模型',
      codexCliModel: 'Codex CLI 模型',
      codexCliCatalog: '暂时无法读取模型列表，可以使用 CLI 默认模型。',
      codexCliModeLabel: 'Codex CLI 模式',
      modeDefault: '默认审批',
      modePlan: '规划模式',
      modeAcceptEdits: '自动编辑',
      modeAuto: '自动执行',
      minimaxMissing: '未检测到 mcode，请先安装或在 ORAC 中配置 command。',
      minimaxLogin: '请先在终端登录 MiniMax Code，然后重试。',
      minimaxFailed: '暂时无法读取 MiniMax 模型，请检查 mcode 或重试。',
      hostRestart: 'ORAC 后端插件尚未重载，请完全退出（⌘Q）并重新打开 DSH Desktop。',
      unavailable: '暂不可用',
      retry: '重试',
      modelLabel: 'MiniMax 模型',
      modelLoading: '正在读取模型…',
      workspace: '工作区',
      noWorkspace: '还没有工作区',
      cancel: '取消',
      starting: '正在创建…',
      failed: '创建会话失败',
      minimaxSession: 'MiniMax Code 会话',
      choose: '创建',
      statusTitle: 'ORAC 助手',
      statusLead: '查看各助手的可用状态及 MiniMax 会话同步情况。',
      installed: '已检测到',
      absent: '未检测到',
      connections: '已保存的连接',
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
      toolsSummary: '次工具调用',
      toolRunning: '运行中',
      toolCompleted: '已完成',
      toolFailed: '失败',
      toolDeclined: '已拒绝',
      toolStopped: '已停止',
      toolApproval: '等待审批',
      toolOutput: '输出',
      openInSidebar: '打开文件',
      liveWorking: '正在执行',
      customAcpSession: '自定义 ACP 会话',
      customAcpMissing: '未检测到可执行文件，请检查 ORAC 的 acpAgents 配置。',
      customAcpLogin: '请先在终端完成该 CLI 登录认证后重试。',
      customAcpDefault: '跟随默认模型',
    };

    const EFFORT_LABELS = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
    const MODE_KEYS = { default: 'modeDefault', plan: 'modePlan', 'accept-edits': 'modeAcceptEdits', auto: 'modeAuto' };
    const STATUS_KEYS = {
      running: 'toolRunning', completed: 'toolCompleted', failed: 'toolFailed',
      declined: 'toolDeclined', stopped: 'toolStopped', approval: 'toolApproval',
    };

    /** Fallback while the durable selection is being projected. */
    const started = new Map();
    /** Workspace the shipped "+" asked for, read by the dialog when it opens. */
    let pendingWorkspaceId;
    /** True while the dialog itself continues into the shipped new-session flow. */
    let nativeCall = false;

    /** Two-way state shared by the row button and the overlay dialog. */
    const picker = { open: false, listeners: new Set() };
    function setOpen(next) {
      picker.open = next;
      if (!next) pendingWorkspaceId = undefined;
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

    /** Shared per-session activity & metadata store backed by SSE with fetch fallback. */
    const activityStore = {
      data: new Map(),
      listeners: new Map(),
      observers: new Map(),
      inflight: new Map(),
      sources: new Map(),
      fallback: new Set(),
      subscribe(sessionId, listener) {
        let set = this.listeners.get(sessionId);
        if (!set) { set = new Set(); this.listeners.set(sessionId, set); }
        set.add(listener);
        this.ensureStream(sessionId);
        return () => {
          set.delete(listener);
          if (set.size === 0) {
            this.listeners.delete(sessionId);
            this.fallback.delete(sessionId);
            this.closeStream(sessionId);
          }
        };
      },
      /** Passive observer that reacts to metadata updates without opening an SSE stream. */
      observe(sessionId, listener) {
        if (!sessionId || typeof listener !== 'function') return () => {};
        let set = this.observers.get(sessionId);
        if (!set) { set = new Set(); this.observers.set(sessionId, set); }
        set.add(listener);
        return () => {
          set.delete(listener);
          if (set.size === 0) this.observers.delete(sessionId);
        };
      },
      ensureStream(sessionId) {
        if (!sessionId || this.sources.has(sessionId) || this.fallback.has(sessionId)) return;
        const ES = typeof window !== 'undefined' ? window.EventSource : undefined;
        if (typeof ES !== 'function') return;
        try {
          const source = new ES(endpoint + 'events?sessionId=' + encodeURIComponent(sessionId));
          let received = false;
          let failures = 0;
          source.addEventListener('activity', event => {
            received = true;
            failures = 0;
            try {
              const body = JSON.parse(event.data);
              if (body && body.ok) {
                this.data.set(sessionId, body);
                this.notify(sessionId);
              }
            } catch { /* ignore malformed SSE payload */ }
          });
          source.onerror = () => {
            failures += 1;
            if (source.readyState === 2 || (!received && failures >= 3)) {
              this.fallback.add(sessionId);
              this.closeStream(sessionId);
              this.notify(sessionId);
              void this.load(sessionId);
            }
          };
          this.sources.set(sessionId, source);
        } catch {
          // Environments without working EventSource fall back to fetch().
        }
      },
      closeStream(sessionId) {
        const source = this.sources.get(sessionId);
        if (!source) return;
        this.sources.delete(sessionId);
        try { source.close(); } catch { /* ignore */ }
      },
      dispose() {
        for (const sessionId of Array.from(this.sources.keys())) this.closeStream(sessionId);
        this.fallback.clear();
      },
      notify(sessionId) {
        const set = this.listeners.get(sessionId);
        if (set) for (const fn of set) fn();
        const obs = this.observers.get(sessionId);
        if (obs) for (const fn of obs) fn();
      },
      async load(sessionId) {
        if (!sessionId || typeof fetch !== 'function') return null;
        if (this.inflight.has(sessionId)) return this.inflight.get(sessionId);
        const task = fetch(endpoint + 'activity?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then(res => res.json())
          .then(body => {
            if (body && body.ok) {
              this.data.set(sessionId, body);
              this.notify(sessionId);
              return body;
            }
            return null;
          })
          .catch(() => null)
          .finally(() => { this.inflight.delete(sessionId); });
        this.inflight.set(sessionId, task);
        return task;
      },
    };

    function useOracActivity(sessionId, enabled, triggerKey) {
      const [state, setState] = useState(() => ({
        snap: sessionId ? activityStore.data.get(sessionId) ?? null : null,
        streaming: sessionId ? activityStore.sources.has(sessionId) : false,
      }));
      useEffect(() => {
        if (!sessionId || !enabled) return undefined;
        let alive = true;
        const sync = () => {
          if (!alive) return;
          const nextSnap = activityStore.data.get(sessionId) ?? null;
          const nextStreaming = activityStore.sources.has(sessionId);
          setState(prev => (prev.snap === nextSnap && prev.streaming === nextStreaming
            ? prev
            : { snap: nextSnap, streaming: nextStreaming }));
        };
        const unsub = activityStore.subscribe(sessionId, sync);
        sync();
        if (!activityStore.sources.has(sessionId) || !activityStore.data.has(sessionId)) {
          void activityStore.load(sessionId);
        }
        return () => { alive = false; unsub(); };
      }, [sessionId, enabled, triggerKey]);

      useEffect(() => {
        if (!sessionId || !enabled || !state.snap?.active || state.streaming) return undefined;
        const timer = setInterval(() => { void activityStore.load(sessionId); }, 1200);
        return () => clearInterval(timer);
      }, [sessionId, enabled, state.snap?.active, state.streaming]);

      return state.snap;
    }

    const DSH_MARK = 'M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z';

    function DshMark({ size = 20 }) {
      return h('svg', {
        width: size,
        height: Number(((size * 17.04) / 23.16).toFixed(2)),
        viewBox: '0 0 23.16 17.04',
        fill: 'none',
        'aria-hidden': 'true',
      }, h('path', { d: DSH_MARK, fill: '#ffffff' }));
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

    const OPENAI_MARK = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';

    function CodexMark({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: '#ffffff', 'aria-hidden': 'true',
      }, h('path', { d: OPENAI_MARK }));
    }

    function AntigravityMark({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: '#ffffff', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M3 19C8.2 17.8 7.8 5 12 5C16.2 5 15.8 17.8 21 19' }),
      h('path', { d: 'M3 19Q12 11.4 21 19' }));
    }

    function ClaudeMark({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
      },
      h('circle', { cx: 12, cy: 12, r: 2.3, fill: '#ffffff' }),
      h('g', { stroke: '#ffffff', strokeWidth: 1.85, strokeLinecap: 'round' },
        h('line', { x1: 12, y1: 12, x2: 12, y2: 2.4 }),
        h('line', { x1: 12, y1: 12, x2: 16.5, y2: 4.1 }),
        h('line', { x1: 12, y1: 12, x2: 20.3, y2: 7.2 }),
        h('line', { x1: 12, y1: 12, x2: 21.6, y2: 12 }),
        h('line', { x1: 12, y1: 12, x2: 20.1, y2: 16.7 }),
        h('line', { x1: 12, y1: 12, x2: 16.6, y2: 20.2 }),
        h('line', { x1: 12, y1: 12, x2: 12, y2: 21.6 }),
        h('line', { x1: 12, y1: 12, x2: 7.4, y2: 20.1 }),
        h('line', { x1: 12, y1: 12, x2: 3.8, y2: 16.6 }),
        h('line', { x1: 12, y1: 12, x2: 2.4, y2: 12 }),
        h('line', { x1: 12, y1: 12, x2: 3.9, y2: 7.3 }),
        h('line', { x1: 12, y1: 12, x2: 7.5, y2: 4.0 })));
    }

    function AcpMark({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
        stroke: '#ffffff', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('circle', { cx: 10, cy: 10, r: 7.4 }),
      h('path', { d: 'M6.8 12.6 10 6.4l3.2 6.2M7.8 11h4.4' }));
    }

    /** Color-coded unified diff renderer shared by tool cards and approval detail. */
    function DiffBlock({ diff }) {
      if (!diff || typeof diff.text !== 'string' || !diff.text) return null;
      const lines = diff.text.split('\n');
      return h('div', { className: 'dshmc-diff' },
        h('div', { className: 'dshmc-diff-head' },
          h('span', { className: 'dshmc-diff-path' }, diff.path || 'diff'),
          (diff.added > 0 || diff.removed > 0) ? h('span', { className: 'dshmc-diff-stats' },
            diff.added > 0 ? h('span', { className: 'is-add' }, '+' + String(diff.added)) : null,
            diff.removed > 0 ? h('span', { className: 'is-del' }, '-' + String(diff.removed)) : null) : null),
        h('pre', { className: 'dshmc-diff-body' }, lines.map((line, idx) => {
          const cls = line.startsWith('@@') ? 'dshmc-diff-line is-hunk'
            : (line.startsWith('+++') || line.startsWith('---')) ? 'dshmc-diff-line is-meta'
              : line.startsWith('+') ? 'dshmc-diff-line is-add'
                : line.startsWith('-') ? 'dshmc-diff-line is-del'
                  : 'dshmc-diff-line';
          return h('div', { key: idx, className: cls }, line || ' ');
        })));
    }

    /**
     * Start one conversation and return its Session identity.
     * Exported through the returned face so tests can drive it without React.
     */
    function createActions(ctx) {
      let miniModels = [];
      async function api(path, body) {
        const response = await fetch(endpoint + path, body === undefined ? { cache: 'no-store' } : {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        let result;
        try { result = await response.json(); } catch { result = null; }
        if (!response.ok || !result || !result.ok) {
          const error = new Error(result?.error || 'ORAC unavailable');
          error.status = response.status;
          if (result?.code) error.code = result.code;
          throw error;
        }
        return result;
      }

      async function listModels(refresh = false) {
        const data = await api('minimax' + (refresh ? '?refresh=1' : ''));
        const list = Array.isArray(data.models) ? data.models : [];
        miniModels = list.map(m => ({ id: m.id, label: m.name || m.id }));
        if (!miniModels.length) {
          const error = new Error(data.errorMessage || 'MiniMax Code unavailable');
          error.code = data.error || (data.available === false ? 'missing' : 'models');
          throw error;
        }
        return miniModels;
      }

      async function resolveModel(preferred) {
        const models = miniModels.length ? miniModels : await listModels();
        return models.some(m => m.id === preferred) ? preferred : models[0].id;
      }

      /** Start a DSH-native conversation in the chosen workspace. */
      function startNative(workspaceId) {
        nativeCall = true;
        try { ctx.uiWorkspace.startSession(workspaceId); } finally { nativeCall = false; }
      }

      async function startAgent(workspaceId, route, select) {
        const created = await ctx.remote.session.create(workspaceId ? { workspaceId } : {});
        if (!created || !created.ok) throw new Error(describe(created));
        const sessionId = created.value.sessionId;
        try {
          await select(sessionId);
        } catch (error) {
          try { await ctx.uiWorkspace.archiveSession(sessionId, { stopActivity: true }); } catch { /* best effort */ }
          throw error;
        }
        started.set(sessionId, route);
        ctx.uiWorkspace.openSession(sessionId);
        return sessionId;
      }

      async function startMiniMax(workspaceId, preferredModel) {
        const model = await resolveModel(preferredModel);
        return startAgent(workspaceId, provider, sessionId => api('minimax', { sessionId, workspaceId, model }));
      }

      async function listCodex() {
        const data = await api('codex');
        if (!Array.isArray(data.profiles)) throw new Error('Codex Bridge unavailable');
        return data.profiles;
      }

      async function startCodex(workspaceId, profileId) {
        if (!workspaceId || !profileId) throw new Error('Codex requires a workspace and a host.');
        return startAgent(workspaceId, codex, sessionId => api('codex', { sessionId, workspaceId, profileId }));
      }

      async function listAntigravity(models = false, refresh = false) {
        const query = models ? (refresh ? '?models=1&refresh=1' : '?models=1') : '';
        return api('antigravity' + query);
      }

      async function startAntigravity(workspaceId, model = agyDefault, effort) {
        if (!workspaceId) throw new Error('Antigravity CLI requires a workspace.');
        const payload = { sessionId: undefined, workspaceId, model, ...(effort ? { effort } : {}) };
        return startAgent(workspaceId, agy, sessionId => api('antigravity', { ...payload, sessionId }));
      }

      async function listClaudeCode(models = false, refresh = false) {
        const query = models ? (refresh ? '?models=1&refresh=1' : '?models=1') : '';
        return api('claude-code' + query);
      }

      async function startClaudeCode(workspaceId, model = claudeDefault, effort) {
        if (!workspaceId) throw new Error('Claude Code CLI requires a workspace.');
        const payload = { workspaceId, model, ...(effort ? { effort } : {}) };
        return startAgent(workspaceId, claude, sessionId => api('claude-code', { ...payload, sessionId }));
      }

      async function listCodexCli(models = false, refresh = false) {
        const query = models ? (refresh ? '?models=1&refresh=1' : '?models=1') : '';
        return api('codex-cli' + query);
      }

      async function startCodexCli(workspaceId, model = codexCliDefault, effort) {
        if (!workspaceId) throw new Error('Codex CLI requires a workspace.');
        const payload = { workspaceId, model, ...(effort ? { effort } : {}) };
        return startAgent(workspaceId, codexCli, sessionId => api('codex-cli', { ...payload, sessionId }));
      }

      async function listAntigravityHistory(workspaceId) {
        if (!workspaceId) return [];
        const data = await api('history?agent=antigravity&workspaceId=' + encodeURIComponent(workspaceId));
        return Array.isArray(data.sessions) ? data.sessions : [];
      }

      async function importAntigravity(workspaceId, agySessionId, title) {
        if (!workspaceId || !agySessionId) throw new Error('Missing workspace or Antigravity session.');
        const data = await api('history/import', { agent: 'antigravity', workspaceId, agySessionId, title });
        started.set(data.sessionId, agy);
        ctx.uiWorkspace.openSession(data.sessionId);
        return data.sessionId;
      }

      async function setAntigravityMode(sessionId, mode) {
        const result = await api('session/mode', { sessionId, mode });
        void activityStore.load(sessionId);
        return result;
      }

      async function selectSessionModel(sessionId, selection) {
        const payload = {
          sessionId,
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
        };
        const result = await api('session/model', payload);
        void ctx.sessions?.refreshProjections?.(sessionId)?.catch?.(() => {});
        return result.selected ?? payload;
      }

      async function listCustomAgents(refresh = false) {
        try {
          const data = await api('custom' + (refresh ? '?models=1&refresh=1' : ''));
          return Array.isArray(data.agents) ? data.agents : [];
        } catch {
          return [];
        }
      }

      async function startCustomAgent(id, workspaceId, model = 'acp-default', effort) {
        if (!workspaceId) throw new Error('ACP agent requires a workspace.');
        const route = 'acp:' + id;
        const payload = { workspaceId, model, ...(effort ? { effort } : {}) };
        return startAgent(workspaceId, route, sessionId => api('custom/' + encodeURIComponent(id), { ...payload, sessionId }));
      }

      return {
        listModels, resolveModel, startNative, startMiniMax,
        listCodex, startCodex,
        listAntigravity, startAntigravity, listAntigravityHistory, importAntigravity, setAntigravityMode,
        setSessionMode: setAntigravityMode,
        listClaudeCode, startClaudeCode,
        listCodexCli, startCodexCli,
        selectSessionModel,
        listCustomAgents, startCustomAgent,
      };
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
        wide ? h('span', { className: 'dshmc-new-hint', 'aria-hidden': 'true' }, '⌄') : null);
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
      h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'm1.5 5 6.5-3 6.5 3L8 8zM1.5 8l6.5 3 6.5-3m-13 3 6.5 3 6.5-3',
          stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      wide ? h('span', { className: 'dshmc-foot-label' }, 'ORAC') : null);
    }

    /** The kind picker, seated in the frame-wide overlay layer. */
    function PickerDialog({ t, useWorkspaces, actions }) {
      const open = useOpen();
      const workspaces = useWorkspaces(state => state.items || []);
      const [pickedId, setPickedId] = useState('');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [models, setModels] = useState(null);
      const [miniError, setMiniError] = useState('');
      const [modelId, setModelId] = useState(() => readStoredModel(MODEL_KEY));
      const [profiles, setProfiles] = useState(null);
      const [profileId, setProfileId] = useState('');
      const [gravity, setGravity] = useState(null);
      const [gravityLoading, setGravityLoading] = useState(false);
      const [gravityModel, setGravityModel] = useState(() => readStoredModel(AGY_MODEL_KEY));
      const [gravityEffort, setGravityEffort] = useState(() => readStoredModel(AGY_EFFORT_KEY));
      const [claudeState, setClaudeState] = useState(null);
      const [claudeLoading, setClaudeLoading] = useState(false);
      const [claudeModel, setClaudeModel] = useState(() => readStoredModel(CLAUDE_MODEL_KEY));
      const [claudeEffort, setClaudeEffort] = useState(() => readStoredModel(CLAUDE_EFFORT_KEY));
      const [codexCliState, setCodexCliState] = useState(null);
      const [codexCliLoading, setCodexCliLoading] = useState(false);
      const [codexCliModel, setCodexCliModel] = useState(() => readStoredModel(CODEX_CLI_MODEL_KEY));
      const [codexCliEffort, setCodexCliEffort] = useState(() => readStoredModel(CODEX_CLI_EFFORT_KEY));
      const [showHistory, setShowHistory] = useState(false);
      const [historyItems, setHistoryItems] = useState(null);
      const [historyError, setHistoryError] = useState('');
      const [customAgents, setCustomAgents] = useState([]);
      const [customModels, setCustomModels] = useState({});
      const [refresh, setRefresh] = useState(0);
      const lastRefresh = useRef(0);
      const first = useRef(null);
      const creating = useRef(false);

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
        const force = refresh !== lastRefresh.current;
        lastRefresh.current = refresh;
        setError('');
        setBusy('');
        setMiniError('');
        setShowHistory(false);
        setHistoryItems(null);
        setHistoryError('');
        setPickedId(pendingWorkspaceId || '');
        if (first.current && typeof first.current.focus === 'function') first.current.focus();
        let alive = true;
        setProfiles(null);
        setModels(null);
        setGravity(null);
        setGravityLoading(false);
        setClaudeState(null);
        setClaudeLoading(false);
        setCodexCliState(null);
        setCodexCliLoading(false);
        const loadCli = (fetcher, setState, setLoading) => {
          (force ? fetcher(true, true) : fetcher()).then(async status => {
            if (!alive) return;
            setState(status);
            if (force || !status.available || status.cached || (status.models?.length ?? 0) > 1) return;
            setLoading(true);
            try {
              const catalog = await fetcher(true);
              if (alive) setState(catalog);
            } catch {
              if (alive) setState({ ...status, error: 'models' });
            } finally {
              if (alive) setLoading(false);
            }
          }).catch(cause => {
            if (alive) setState({ available: false, error: cause?.status === 404 ? 'restart' : undefined });
          });
        };
        loadCli(actions.listAntigravity, setGravity, setGravityLoading);
        loadCli(actions.listClaudeCode, setClaudeState, setClaudeLoading);
        loadCli(actions.listCodexCli, setCodexCliState, setCodexCliLoading);
        actions.listCodex()
          .then(list => { if (alive) setProfiles(list); })
          .catch(() => { if (alive) setProfiles(false); });
        actions.listModels(force)
          .then((list) => {
            if (!alive) return;
            setModels(list);
            setModelId(current => (list.some(entry => entry.id === current) ? current : list[0].id));
          })
          .catch((cause) => {
            if (!alive) return;
            setMiniError(cause?.status === 404 ? 'restart' : (cause?.code || 'models'));
            setModels([]);
          });
        actions.listCustomAgents(force)
          .then(list => { if (alive) setCustomAgents(list); })
          .catch(() => { if (alive) setCustomAgents([]); });
        return () => { alive = false; };
      }, [open, refresh]);

      useEffect(() => {
        if (!open || !showHistory || !workspaceId) return undefined;
        let alive = true;
        setHistoryItems(null);
        setHistoryError('');
        actions.listAntigravityHistory(workspaceId)
          .then(items => { if (alive) setHistoryItems(items); })
          .catch(cause => { if (alive) { setHistoryError(cause instanceof Error ? cause.message : String(cause)); setHistoryItems([]); } });
        return () => { alive = false; };
      }, [open, showHistory, workspaceId]);

      if (!open) return null;

      const profile = profiles && (profiles.find(entry => entry.id === profileId) || profiles[0]);
      const label = entry => [entry.alias, entry.model, entry.effort, t(entry.native ? 'codexNative' : 'codexTools')]
        .filter(Boolean).join(' · ');
      const codexHint = !workspaceId ? t('noWorkspace') : profiles === null ? t('codexLoading')
        : profiles === false ? t('codexMissing') : !profile ? t('codexSetup') : '';

      const miniHint = models === null ? t('modelLoading') : !models.length
        ? t(miniError === 'restart' ? 'hostRestart' : miniError === 'missing' ? 'minimaxMissing' : miniError === 'login' ? 'minimaxLogin' : 'minimaxFailed') : '';
      const gravityHint = !workspaceId ? t('noWorkspace') : !gravity ? t('agyChecking')
        : gravity.error === 'restart' ? t('hostRestart')
          : !gravity.available ? t('agyMissing') : gravityLoading ? t('modelLoading')
            : gravity.error === 'login' ? t('agyLogin') : '';
      const gravityModels = gravity?.models || [];
      const selectedModelEntry = gravityModels.find(m => m.id === gravityModel) || gravityModels[0];
      const selected = selectedModelEntry ? selectedModelEntry.id : agyDefault;
      const effortChoices = Array.isArray(selectedModelEntry?.efforts) ? selectedModelEntry.efforts : [];
      const selectedEffort = effortChoices.length
        ? (effortChoices.includes(gravityEffort) ? gravityEffort : (selectedModelEntry.defaultEffort || effortChoices[0]))
        : undefined;

      const claudeHint = !workspaceId ? t('noWorkspace') : !claudeState ? t('claudeChecking')
        : claudeState.error === 'restart' ? t('hostRestart')
          : !claudeState.available ? t('claudeMissing') : claudeLoading ? t('modelLoading')
            : claudeState.error === 'login' ? t('claudeLogin') : '';
      const claudeModels = claudeState?.models || [];
      const selectedClaudeEntry = claudeModels.find(m => m.id === claudeModel) || claudeModels[0];
      const selectedClaude = selectedClaudeEntry ? selectedClaudeEntry.id : claudeDefault;
      const claudeEffortChoices = Array.isArray(selectedClaudeEntry?.efforts) ? selectedClaudeEntry.efforts : [];
      const selectedClaudeEffort = claudeEffortChoices.length
        ? (claudeEffortChoices.includes(claudeEffort) ? claudeEffort : (selectedClaudeEntry.defaultEffort || claudeEffortChoices[0]))
        : undefined;

      const codexCliHint = !workspaceId ? t('noWorkspace') : !codexCliState ? t('codexCliChecking')
        : codexCliState.error === 'restart' ? t('hostRestart')
          : !codexCliState.available ? t('codexCliMissing') : codexCliLoading ? t('modelLoading')
            : codexCliState.error === 'login' ? t('codexCliLogin') : '';
      const codexCliModels = codexCliState?.models || [];
      const selectedCodexCliEntry = codexCliModels.find(m => m.id === codexCliModel)
        || codexCliModels.find(m => m.isDefault)
        || codexCliModels.find(m => m.id === 'gpt-6.3-astra')
        || codexCliModels[0];
      const selectedCodexCli = selectedCodexCliEntry ? selectedCodexCliEntry.id : codexCliDefault;
      const codexCliEffortChoices = Array.isArray(selectedCodexCliEntry?.efforts) ? selectedCodexCliEntry.efforts : [];
      const selectedCodexCliEffort = codexCliEffortChoices.length
        ? (codexCliEffortChoices.includes(codexCliEffort) ? codexCliEffort : (selectedCodexCliEntry.defaultEffort || codexCliEffortChoices[0]))
        : undefined;

      const retry = profiles === false || profiles?.length === 0 || models?.length === 0 || gravity?.error || gravity?.available === false
        || claudeState?.error || claudeState?.available === false
        || codexCliState?.error || codexCliState?.available === false
        || customAgents.some(item => !item.available || item.error);

      async function run(kind, extra) {
        if (busy || creating.current) return;
        creating.current = true;
        setBusy(kind);
        setError('');
        try {
          if (kind === 'native') actions.startNative(workspaceId);
          else if (kind === 'codex') await actions.startCodex(workspaceId, profile.id);
          else if (kind === 'antigravity') await actions.startAntigravity(workspaceId, selected, selectedEffort);
          else if (kind === 'claude-code') await actions.startClaudeCode(workspaceId, selectedClaude, selectedClaudeEffort);
          else if (kind === 'codex-cli') await actions.startCodexCli(workspaceId, selectedCodexCli, selectedCodexCliEffort);
          else if (kind === 'antigravity-import') await actions.importAntigravity(workspaceId, extra.sessionId, extra.title);
          else if (kind.startsWith('custom:')) await actions.startCustomAgent(extra.id, workspaceId, extra.model);
          else await actions.startMiniMax(workspaceId, modelId);
          setOpen(false);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          creating.current = false;
          setBusy('');
        }
      }

      function select(title, value, entries, change, extraClass = '') {
        return h('select', {
          className: 'dshmc-select' + (extraClass ? ' ' + extraClass : ''),
          value, disabled: !!busy, 'aria-label': title, title,
          onChange: event => change(event.target.value),
        }, entries.map(entry => h('option', { key: entry.id, value: entry.id }, entry.label)));
      }

      function card(kind, title, body, mark, hint, control, extra) {
        return h('div', { key: kind, className: 'dshmc-option' + (hint ? ' is-unavailable' : '') },
          h('button', {
            type: 'button', 'data-agent': kind, className: 'dshmc-card',
            disabled: !!busy || !!hint, ref: kind === 'native' ? first : undefined,
            onClick: () => { void run(kind, extra); },
          },
          h('span', { className: 'dshmc-card-top' },
            h('span', { className: 'dshmc-card-mark' }, mark),
            h('span', { className: 'dshmc-card-title' }, title),
            hint ? null : h('span', { className: 'dshmc-card-go' }, busy === kind ? t('starting') : t('choose') + ' →')),
          h('span', { className: 'dshmc-card-body' }, hint || body)),
          !hint && control ? h('div', { className: 'dshmc-control' }, control) : null);
      }

      return h('div', {
        className: 'dshmc-scrim',
        role: 'presentation',
        onMouseDown: event => { if (event.target === event.currentTarget && !busy) setOpen(false); },
      },
      h('div', { className: 'dshmc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dialogTitle') },
        h('div', { className: 'dshmc-dialog-head' },
          h('div', { className: 'dshmc-dialog-title' }, t('dialogTitle')),
          h('button', {
            type: 'button', className: 'dshmc-close', disabled: !!busy, 'aria-label': t('cancel'),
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
          card('native', t('nativeTitle'), t('nativeBody'), h(DshMark, { size: 20 })),
          card('minimax', t('minimaxTitle'), t('minimaxBody'), h(Mark, { size: 18 }), miniHint,
            !miniHint && select(t('modelLabel'), modelId, models, value => {
              setModelId(value);
              storeModel(value, MODEL_KEY);
            })),
          card('codex', 'VPS Codex', t('codexBody'), h(CodexMark, { size: 19 }), codexHint,
            profile && (profiles.length === 1 ? h('span', { className: 'dshmc-host' }, label(profile))
              : select(t('codexHost'), profile.id, profiles.map(p => ({ id: p.id, label: label(p) })), setProfileId))),
          card('antigravity', 'Antigravity CLI', gravity?.error ? t('agyCatalog') : t('agyBody'),
            h(AntigravityMark, { size: 20 }), gravityHint,
            gravityModels.length > 0 && h(React.Fragment, null,
              h('div', { className: 'dshmc-control-row' },
                select(t('agyModel'), selected, gravityModels.map(m => ({
                  id: m.id, label: m.id === agyDefault ? t('agyDefault') : m.name,
                })), value => {
                  setGravityModel(value);
                  storeModel(value, AGY_MODEL_KEY);
                }, 'dshmc-select-grow'),
                effortChoices.length > 0 ? select(t('agyEffort'), selectedEffort, effortChoices.map(e => ({
                  id: e, label: EFFORT_LABELS[e] || e,
                })), value => {
                  setGravityEffort(value);
                  storeModel(value, AGY_EFFORT_KEY);
                }, 'dshmc-select-effort') : null),
              h('button', {
                type: 'button',
                className: 'dshmc-link',
                disabled: !!busy,
                onClick: () => setShowHistory(v => !v),
              }, showHistory ? t('agyHistoryHide') : t('agyHistory')))),
          card('claude-code', 'Claude Code CLI', claudeState?.error ? t('claudeCatalog') : t('claudeBody'),
            h(ClaudeMark, { size: 19 }), claudeHint,
            claudeModels.length > 0 && h('div', { className: 'dshmc-control-row' },
              select(t('claudeModel'), selectedClaude, claudeModels.map(m => ({
                id: m.id, label: m.id === claudeDefault ? t('claudeDefault') : m.name,
              })), value => {
                setClaudeModel(value);
                storeModel(value, CLAUDE_MODEL_KEY);
              }, 'dshmc-select-grow'),
              claudeEffortChoices.length > 0 ? select(t('agyEffort'), selectedClaudeEffort, claudeEffortChoices.map(e => ({
                id: e, label: EFFORT_LABELS[e] || e,
              })), value => {
                setClaudeEffort(value);
                storeModel(value, CLAUDE_EFFORT_KEY);
              }, 'dshmc-select-effort') : null)),
          card('codex-cli', 'Codex CLI', codexCliState?.error ? t('codexCliCatalog') : t('codexCliBody'),
            h(CodexMark, { size: 19 }), codexCliHint,
            codexCliModels.length > 0 && h('div', { className: 'dshmc-control-row' },
              select(t('codexCliModel'), selectedCodexCli, codexCliModels.map(m => ({
                id: m.id, label: m.id === codexCliDefault ? t('codexCliDefault') : m.name,
              })), value => {
                setCodexCliModel(value);
                storeModel(value, CODEX_CLI_MODEL_KEY);
              }, 'dshmc-select-grow'),
              codexCliEffortChoices.length > 0 ? select(t('agyEffort'), selectedCodexCliEffort, codexCliEffortChoices.map(e => ({
                id: e, label: EFFORT_LABELS[e] || e,
              })), value => {
                setCodexCliEffort(value);
                storeModel(value, CODEX_CLI_EFFORT_KEY);
              }, 'dshmc-select-effort') : null)),
          ...customAgents.map(agent => {
            const cHint = !workspaceId ? t('noWorkspace') : !agent.available ? t('customAcpMissing')
              : agent.error === 'login' ? t('customAcpLogin') : '';
            const cModels = Array.isArray(agent.models) ? agent.models : [];
            const chosen = cModels.some(m => m.id === customModels[agent.id])
              ? customModels[agent.id]
              : (cModels[0]?.id || 'acp-default');
            return card('custom:' + agent.id, agent.name, agent.description, h(AcpMark, { size: 19 }), cHint,
              cModels.length > 1 && select(agent.name, chosen, cModels.map(m => ({
                id: m.id, label: m.id === 'acp-default' ? t('customAcpDefault') : m.name,
              })), value => setCustomModels(prev => ({ ...prev, [agent.id]: value }))),
              { id: agent.id, model: chosen });
          })),
        showHistory && !gravityHint ? h('div', { className: 'dshmc-history' },
          historyItems === null
            ? h('div', { className: 'dshmc-history-note' }, t('agyHistoryLoading'))
            : historyError
              ? h('div', { className: 'dshmc-history-err' }, historyError)
              : historyItems.length === 0
                ? h('div', { className: 'dshmc-history-note' }, t('agyHistoryEmpty'))
                : historyItems.slice(0, 8).map(item => h('div', { key: item.sessionId, className: 'dshmc-history-row' },
                  h('span', { className: 'dshmc-history-title', title: item.title }, item.title),
                  h('button', {
                    type: 'button',
                    className: 'dshmc-history-btn',
                    disabled: !!busy,
                    onClick: () => { void run('antigravity-import', item); },
                  }, busy === 'antigravity-import' ? t('starting') : t('agyHistoryImport'))))) : null,
        error ? h('div', { className: 'dshmc-error', role: 'alert' }, `${t('failed')} — ${error}`) : null,
        h('div', { className: 'dshmc-dialog-foot' },
          retry || error ? h('button', {
            type: 'button', className: 'dshmc-secondary', disabled: !!busy,
            onClick: () => setRefresh(value => value + 1),
          }, t('retry')) : null,
          h('button', { type: 'button', className: 'dshmc-secondary', disabled: !!busy, onClick: () => setOpen(false) }, t('cancel')))));
    }

    /**
     * Durable selection this row's Session carries, or undefined while the
     * projection has not been read.
     */
    function selectionOf(state, sessionId) {
      const listed = state.byId ? state.byId[sessionId] : undefined;
      const fromSummary = listed && listed.projectionValues ? listed.projectionValues.modelSelection : undefined;
      const snapshot = state.projectionsBySession ? state.projectionsBySession[sessionId] : undefined;
      const fromSnapshot = snapshot && snapshot.values ? snapshot.values.modelSelection : undefined;
      return fromSummary || fromSnapshot;
    }

    function providerOf(useSessions, sessionId) {
      if (typeof useSessions !== 'function' || !sessionId) return started.get(sessionId);
      return useSessions((state) => {
        const selection = selectionOf(state, sessionId);
        const chosen = selection ? (selection.next || selection.lastUsed) : undefined;
        return chosen?.provider || started.get(sessionId);
      });
    }

    function agentMarkFor(route, size = 13) {
      if (route === codex || route === codexCli) return h(CodexMark, { size });
      if (route === agy) return h(AntigravityMark, { size });
      if (route === claude) return h(ClaudeMark, { size });
      if (typeof route === 'string' && route.startsWith('acp:')) return h(AcpMark, { size });
      return h(Mark, { size: Math.max(12, size - 1) });
    }

    /** Real-time running tool progress dock above the composer while an ORAC turn is active. */
    function LiveActivityDock({ sessionId, useSessions, openFile, t }) {
      const route = providerOf(useSessions, sessionId);
      const isOrac = isOracProvider(route);
      const activity = useOracActivity(sessionId, isOrac, route);
      const [expanded, setExpanded] = useState(false);
      useEffect(() => { setExpanded(false); }, [sessionId]);

      if (!isOrac || !activity?.active) return null;
      const turnKey = activity.currentTurn != null
        ? String(activity.currentTurn)
        : Object.keys(activity.turns || {}).sort((a, b) => Number(a) - Number(b)).pop();
      const bucket = turnKey ? activity.turns?.[turnKey] : null;
      const tools = Array.isArray(bucket?.tools) ? bucket.tools : [];
      if (!tools.length) return null;

      const current = tools.findLast(tool => tool.status === 'running' || tool.status === 'approval') || tools[tools.length - 1];
      let totalAdd = 0;
      let totalDel = 0;
      for (const tool of tools) {
        if (tool.diff) { totalAdd += tool.diff.added || 0; totalDel += tool.diff.removed || 0; }
      }

      return h('div', { className: 'dshmc-live' },
        h('button', {
          type: 'button',
          className: 'dshmc-live-bar',
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: () => setExpanded(v => !v),
        },
        h('span', { className: 'dshmc-tool-dot is-running dshmc-pulse' }),
        h('span', { className: 'dshmc-tools-icon' }, agentMarkFor(route, 13)),
        h('span', { className: 'dshmc-live-title' }, `${t('liveWorking')}: ${current.name}`),
        current.path ? h('span', { className: 'dshmc-live-path' }, current.path) : null,
        h('span', { className: 'dshmc-live-count' }, `${tools.length} ${t('toolsSummary')}`),
        (totalAdd > 0 || totalDel > 0) ? h('span', { className: 'dshmc-diff-stats' },
          totalAdd > 0 ? h('span', { className: 'is-add' }, '+' + String(totalAdd)) : null,
          totalDel > 0 ? h('span', { className: 'is-del' }, '-' + String(totalDel)) : null) : null,
        h('span', { className: 'dshmc-tools-chev', 'aria-hidden': 'true' }, expanded ? '▴' : '▾')),
        expanded ? h('div', { className: 'dshmc-tools-list' }, tools.map(tool => {
          const statusKey = STATUS_KEYS[tool.status] || 'toolRunning';
          return h('div', { key: tool.id, className: 'dshmc-tool-row' },
            h('div', { className: 'dshmc-tool-head' },
              h('span', { className: 'dshmc-tool-dot is-' + (tool.status || 'running') }),
              h('span', { className: 'dshmc-tool-name' }, tool.name),
              tool.path ? (typeof openFile === 'function' ? h('button', {
                type: 'button',
                className: 'dshmc-tool-path',
                title: t('openInSidebar') + ': ' + tool.path,
                onClick: () => { void openFile(tool.path); },
              }, tool.path) : h('span', {
                className: 'dshmc-tool-path is-static',
                title: tool.path,
              }, tool.path)) : null,
              h('span', { className: 'dshmc-tool-state' }, t(statusKey))),
            tool.command ? h('code', { className: 'dshmc-tool-cmd' }, tool.command) : null,
            tool.diff ? h(DiffBlock, { diff: tool.diff }) : null);
        })) : null);
    }

    /** Non-executable tool cards + unified diff preview rendered at each turn tail. */
    function TurnToolCards({ turn, seq, openFile, sessionId, useSessions, t }) {
      const route = providerOf(useSessions, sessionId);
      const isOrac = isOracProvider(route);
      const turnNumber = typeof turn === 'number' ? turn : turn?.turn;
      const activity = useOracActivity(sessionId, isOrac, `${String(turnNumber ?? '')}:${String(seq ?? '')}`);
      const [expanded, setExpanded] = useState(null);

      if (!isOrac || !turnNumber) return null;
      const bucket = activity?.turns?.[String(turnNumber)];
      const tools = Array.isArray(bucket?.tools) ? bucket.tools : [];
      if (!tools.length) return null;

      let totalAdd = 0;
      let totalDel = 0;
      let runningCount = 0;
      for (const tool of tools) {
        if (tool.status === 'running' || tool.status === 'approval') runningCount += 1;
        if (tool.diff) {
          totalAdd += tool.diff.added || 0;
          totalDel += tool.diff.removed || 0;
        }
      }
      const open = expanded === null ? runningCount > 0 : expanded;
      const mark = agentMarkFor(route, 13);

      return h('div', { className: 'dshmc-tools', 'data-orac-turn': turnNumber },
        h('button', {
          type: 'button',
          className: 'dshmc-tools-toggle',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setExpanded(!open),
        },
        h('span', { className: 'dshmc-tools-icon' }, mark),
        h('span', { className: 'dshmc-tools-summary' }, `${tools.length} ${t('toolsSummary')}`),
        (totalAdd > 0 || totalDel > 0) ? h('span', { className: 'dshmc-diff-stats' },
          totalAdd > 0 ? h('span', { className: 'is-add' }, '+' + String(totalAdd)) : null,
          totalDel > 0 ? h('span', { className: 'is-del' }, '-' + String(totalDel)) : null) : null,
        h('span', { className: 'dshmc-tools-chev', 'aria-hidden': 'true' }, open ? '▴' : '▾')),
        open ? h('div', { className: 'dshmc-tools-list' }, tools.map(tool => {
          const statusKey = STATUS_KEYS[tool.status] || 'toolRunning';
          return h('div', { key: tool.id, className: 'dshmc-tool-row' },
            h('div', { className: 'dshmc-tool-head' },
              h('span', { className: 'dshmc-tool-dot is-' + (tool.status || 'running') }),
              h('span', { className: 'dshmc-tool-name' }, tool.name),
              tool.path ? (typeof openFile === 'function' ? h('button', {
                type: 'button',
                className: 'dshmc-tool-path',
                title: t('openInSidebar') + ': ' + tool.path,
                onClick: () => { void openFile(tool.path); },
              }, tool.path) : h('span', {
                className: 'dshmc-tool-path is-static',
                title: tool.path,
              }, tool.path)) : null,
              h('span', { className: 'dshmc-tool-state' }, t(statusKey))),
            tool.command ? h('code', { className: 'dshmc-tool-cmd' }, tool.command) : null,
            tool.diff ? h(DiffBlock, { diff: tool.diff }) : null,
            tool.output ? h('details', { className: 'dshmc-tool-out' },
              h('summary', null, t('toolOutput')),
              h('pre', null, tool.output)) : null);
        })) : null);
    }

    /** Rich diff + command detail inside DSH's native approval panel (with native fallback). */
    function ApprovalDetail({ callId, sessionId, useChat, useSessions }) {
      const route = providerOf(useSessions, sessionId);
      const isOrac = isOracProvider(route);
      const activity = useOracActivity(sessionId, isOrac, callId);
      const nativeCommand = typeof useChat === 'function' ? useChat((snapshot) => {
        if (isOrac) return undefined;
        for (const node of snapshot.nodes.values()) {
          const root = node.kind === 'tool-call' ? node.data?.root : undefined;
          if (root && root.callId === callId && !('kind' in root) && root.phase === 'start') {
            try {
              const args = JSON.parse(root.argsRaw);
              return typeof args.command === 'string' ? args.command : undefined;
            } catch {
              return undefined;
            }
          }
        }
        return undefined;
      }) : undefined;

      const detail = isOrac ? activity?.approvals?.[callId] : undefined;
      if (!detail) return nativeCommand ?? null;

      return h('div', { className: 'dshmc-approval' },
        detail.workdir ? h('div', { className: 'dshmc-approval-meta' }, detail.workdir) : null,
        detail.command ? h('pre', { className: 'dshmc-approval-cmd' }, detail.command) : null,
        detail.diff ? h(DiffBlock, { diff: detail.diff }) : null);
    }

    function formatQuotaDuration(mins, isZh, fallbackShort, fallbackLong) {
      if (!Number.isFinite(mins) || mins <= 0) return { shortLabel: fallbackShort, longLabel: fallbackLong };
      if (mins >= 10000 && mins <= 10200) return { shortLabel: isZh ? '周' : '7d', longLabel: isZh ? '周额度' : 'Weekly window' };
      if (mins >= 1440 && mins % 1440 === 0) {
        const d = Math.round(mins / 1440);
        return { shortLabel: `${d}d`, longLabel: isZh ? `${d} 天额度` : `${d}-day window` };
      }
      if (mins >= 60) {
        const h = Math.round(mins / 60);
        return { shortLabel: `${h}h`, longLabel: isZh ? `${h} 小时额度` : `${h}-hour window` };
      }
      return { shortLabel: `${Math.round(mins)}m`, longLabel: isZh ? `${Math.round(mins)} 分钟额度` : `${Math.round(mins)}-min window` };
    }

    function formatQuotaReset(resetsAt, isZh, nowMs = Date.now()) {
      const num = Number(resetsAt);
      if (!Number.isFinite(num) || num <= 0) return '';
      const targetMs = num > 1e12 ? num : num * 1000;
      const dt = new Date(targetMs);
      if (Number.isNaN(dt.getTime())) return '';
      const now = new Date(nowMs);
      const pad = n => String(n).padStart(2, '0');
      const hhmm = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
      const sameDay = dt.getFullYear() === now.getFullYear()
        && dt.getMonth() === now.getMonth()
        && dt.getDate() === now.getDate();
      const clock = sameDay ? hhmm : `${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${hhmm}`;
      const diffMins = Math.round((targetMs - nowMs) / 60_000);
      if (diffMins <= 0) return clock;
      if (diffMins < 60) return isZh ? `${clock}（${diffMins}分钟后）` : `${clock} (${diffMins}m)`;
      const hours = Math.floor(diffMins / 60);
      const mins = diffMins % 60;
      if (hours < 24) {
        const rel = mins > 0
          ? (isZh ? `${hours}小时${mins}分后` : `${hours}h ${mins}m`)
          : (isZh ? `${hours}小时后` : `${hours}h`);
        return isZh ? `${clock}（${rel}）` : `${clock} (${rel})`;
      }
      const days = Math.floor(hours / 24);
      const remHours = hours % 24;
      const rel = remHours > 0
        ? (isZh ? `${days}天${remHours}小时后` : `${days}d ${remHours}h`)
        : (isZh ? `${days}天后` : `${days}d`);
      return isZh ? `${clock}（${rel}）` : `${clock} (${rel})`;
    }

    function buildCodexQuota(limits, t) {
      if (!limits || typeof limits !== 'object') return null;
      const isZh = t('codexQuotaReset') === '重置于';
      const items = [];
      const add = (key, entry, fallbackShort, fallbackLong) => {
        if (!entry || typeof entry !== 'object') return;
        const used = Number(entry.usedPercent);
        if (!Number.isFinite(used)) return;
        const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));
        const tone = remaining <= 10 ? 'high' : remaining <= 30 ? 'warn' : '';
        const labels = formatQuotaDuration(entry.windowDurationMins, isZh, fallbackShort, fallbackLong);
        const resetText = formatQuotaReset(entry.resetsAt, isZh);
        items.push({ key, remaining, tone, shortLabel: labels.shortLabel, longLabel: labels.longLabel, resetText });
      };
      add('primary', limits.primary, t('codexQuotaPrimary'), t('codexQuotaPrimaryLong'));
      add('secondary', limits.secondary, t('codexQuotaSecondary'), t('codexQuotaSecondaryLong'));
      const unlimited = limits.credits?.unlimited === true;
      const balance = limits.credits?.hasCredits && typeof limits.credits.balance === 'string' && limits.credits.balance
        ? limits.credits.balance
        : null;
      if (!items.length && !unlimited && !balance) return null;
      return { items, unlimited, balance };
    }

    /** Subtle composer dock pill showing ORAC agent identity, Codex connection & quota, or mode switch. */
    function AgentDockPill({ sessionId, useSessions, actions, t }) {
      const route = providerOf(useSessions, sessionId);
      const isOrac = isOracProvider(route);
      const activity = useOracActivity(sessionId, isOrac, route);
      const [saving, setSaving] = useState(false);

      if (!isOrac) return null;

      if (route === agy || route === claude || route === codexCli) {
        const isClaude = route === claude;
        const isCodexCli = route === codexCli;
        const info = isClaude ? activity?.meta?.claudeCode
          : isCodexCli ? activity?.meta?.codexCli : activity?.meta?.antigravity;
        const mode = info?.mode || 'default';
        const modes = Array.isArray(info?.modes) && info.modes.length ? info.modes : ['default', 'plan', 'accept-edits', 'auto'];
        const modeLabel = isClaude ? t('claudeModeLabel') : isCodexCli ? t('codexCliModeLabel') : t('agyModeLabel');
        const pillName = isClaude ? 'Claude Code' : isCodexCli ? 'Codex CLI' : 'Antigravity';
        const agentKey = isClaude ? 'claude-code' : isCodexCli ? 'codex-cli' : 'antigravity';
        const markEl = isClaude ? h(ClaudeMark, { size: 13 }) : isCodexCli ? h(CodexMark, { size: 13 }) : h(AntigravityMark, { size: 13 });
        return h('span', { className: 'dshmc-pill', 'data-agent': agentKey },
          markEl,
          h('span', { className: 'dshmc-pill-name' }, pillName),
          h('select', {
            className: 'dshmc-pill-select',
            'aria-label': modeLabel,
            title: modeLabel,
            value: mode,
            disabled: saving || info?.busy === true,
            onChange: async event => {
              const nextMode = event.target.value;
              setSaving(true);
              try { await actions.setAntigravityMode(sessionId, nextMode); } finally { setSaving(false); }
            },
          }, modes.map(m => h('option', { key: m, value: m }, t(MODE_KEYS[m] || 'modeDefault')))));
      }

      if (typeof route === 'string' && route.startsWith('acp:')) {
        const info = activity?.meta?.custom;
        const label = info?.name || route.slice(4);
        const modes = Array.isArray(info?.modes) ? info.modes : [];
        return h('span', { className: 'dshmc-pill', 'data-agent': route, title: label },
          h(AcpMark, { size: 13 }),
          h('span', { className: 'dshmc-pill-name' }, label),
          modes.length > 1 ? h('select', {
            className: 'dshmc-pill-select',
            value: info?.mode || modes[0],
            disabled: saving || info?.busy === true,
            onChange: async event => {
              const nextMode = event.target.value;
              setSaving(true);
              try { await actions.setAntigravityMode(sessionId, nextMode); } finally { setSaving(false); }
            },
          }, modes.map(m => h('option', { key: m, value: m }, MODE_KEYS[m] ? t(MODE_KEYS[m]) : m))) : null);
      }

      if (route === codex) {
        const info = activity?.meta?.codex;
        const text = info
          ? [info.alias, info.model, info.effort, t(info.native ? 'codexNative' : 'codexTools')].filter(Boolean).join(' · ')
          : 'VPS Codex';
        const quota = buildCodexQuota(info?.rateLimits, t);
        const quotaTitle = quota
          ? [
            ...quota.items.map(q => `${q.longLabel}: ${t('codexQuotaLeft')} ${q.remaining}%${q.resetText ? ` · ${t('codexQuotaReset')} ${q.resetText}` : ''}`),
            quota.unlimited ? t('codexQuotaUnlimited') : null,
            quota.balance ? `${t('codexQuotaCredits')}: ${quota.balance}` : null,
          ].filter(Boolean).join('\n')
          : '';
        return h('span', { className: 'dshmc-pill', 'data-agent': 'codex' },
          h(CodexMark, { size: 13 }),
          h('span', { className: 'dshmc-pill-name', title: text }, text),
          quota ? h('span', {
            className: 'dshmc-quota',
            'data-codex-quota': '1',
            tabIndex: 0,
            'aria-label': quotaTitle,
            title: quotaTitle,
          },
          h('span', { className: 'dshmc-quota-sep', 'aria-hidden': 'true' }, '·'),
          quota.items.length > 0
            ? quota.items.map((q, idx) => h(React.Fragment, { key: q.key },
              idx > 0 ? h('span', { className: 'dshmc-quota-sep', 'aria-hidden': 'true' }, '·') : null,
              h('span', { className: 'dshmc-quota-chip' + (q.tone ? ' is-' + q.tone : '') }, `${q.shortLabel} ${q.remaining}%`)))
            : h('span', { className: 'dshmc-quota-chip' }, quota.unlimited ? t('codexQuotaUnlimited') : quota.balance),
          h('span', { className: 'dshmc-quota-tip', role: 'tooltip' },
            h('span', { className: 'dshmc-quota-tip-head' }, t('codexQuotaTitle')),
            ...quota.items.map(q => h('span', { key: q.key, className: 'dshmc-quota-tip-row' },
              h('span', { className: 'dshmc-quota-tip-top' },
                h('span', { className: 'dshmc-quota-tip-label' }, q.longLabel),
                h('span', { className: 'dshmc-quota-tip-val' + (q.tone ? ' is-' + q.tone : '') }, `${t('codexQuotaLeft')} ${q.remaining}%`)),
              h('span', { className: 'dshmc-quota-tip-bar' },
                h('span', { className: 'dshmc-quota-tip-fill' + (q.tone ? ' is-' + q.tone : ''), style: { width: q.remaining + '%' } })),
              q.resetText ? h('span', { className: 'dshmc-quota-tip-reset' }, `${t('codexQuotaReset')}: ${q.resetText}`) : null)),
            quota.unlimited ? h('span', { className: 'dshmc-quota-tip-reset' }, t('codexQuotaUnlimited')) : null,
            quota.balance ? h('span', { className: 'dshmc-quota-tip-reset' }, `${t('codexQuotaCredits')}: ${quota.balance}`) : null)) : null);
      }

      return h('span', { className: 'dshmc-pill', 'data-agent': 'minimax' },
        h(Mark, { size: 12 }),
        h('span', { className: 'dshmc-pill-name' }, t('minimaxTitle')));
    }

    /** Plugin page card: what the mirror pass and the route are doing right now. */
    function StatusCard({ t }) {
      const [tick, setTick] = useState(0);
      const [data, setData] = useState(null);
      const [error, setError] = useState('');

      useEffect(() => {
        let alive = true;
        setError('');
        fetch('api/dsh-orac/status', { cache: 'no-store' })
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
      const miniInfo = data && data.agents && data.agents.minimax;
      const codexInfo = data && data.agents && data.agents.codex;
      const agyInfo = data && data.agents && data.agents.antigravity;
      const claudeInfo = data && data.agents && data.agents.claudeCode;
      const codexCliInfo = data && data.agents && data.agents.codexCli;
      const fmtAgent = info => (info?.available
        ? ((info.models ?? 0) > 0 ? `${t('installed')} · ${t('statusModels')}: ${String(info.models)}` : t('installed'))
        : t('absent'));
      const miniText = fmtAgent(miniInfo);
      const codexText = codexInfo?.available
        ? `${t('installed')} · ${t('connections')}: ${String(codexInfo.connections ?? 0)}`
        : t('absent');
      const agyText = fmtAgent(agyInfo);
      const claudeText = fmtAgent(claudeInfo);
      const codexCliText = fmtAgent(codexCliInfo);
      const customList = Array.isArray(data?.agents?.custom) ? data.agents.custom : [];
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
          miniInfo ? row(t('minimaxTitle'), miniText) : null,
          row('VPS Codex', codexText),
          row('Antigravity CLI', agyText),
          row('Claude Code CLI', claudeText),
          row('Codex CLI', codexCliText),
          ...customList.map(item => row(item.name, item.available
            ? ((item.models ?? 0) > 0 ? `${t('installed')} · ${t('statusModels')}: ${String(item.models)}` : t('installed'))
            : t('absent'))),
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
    const AGY_MODEL_KEY = 'dsh-orac:antigravity-model';
    const AGY_EFFORT_KEY = 'dsh-orac:antigravity-effort';
    const CLAUDE_MODEL_KEY = 'dsh-orac:claude-model';
    const CLAUDE_EFFORT_KEY = 'dsh-orac:claude-effort';
    const CODEX_CLI_MODEL_KEY = 'dsh-orac:codex-cli-model';
    const CODEX_CLI_EFFORT_KEY = 'dsh-orac:codex-cli-effort';

    /** Last model or effort preference the operator picked for an agent, if any. */
    function readStoredModel(key = MODEL_KEY) {
      try { return window.localStorage.getItem(key) || ''; } catch { return ''; }
    }

    function storeModel(modelId, key = MODEL_KEY) {
      try { window.localStorage.setItem(key, modelId); } catch { /* private mode */ }
    }

    /** A manual model change takes precedence over the initial mark. */
    function SessionMark({ sessionId, useSessions, t, refresh }) {
      const route = providerOf(useSessions, sessionId);
      useEffect(() => {
        if (route === undefined) refresh(sessionId);
      }, [sessionId, route, refresh]);
      const isOrac = isOracProvider(route);
      const title = isOrac
        ? (route === codex ? t('codexSession')
          : route === agy ? t('agySession')
            : route === claude ? t('claudeSession')
              : route === codexCli ? t('codexCliSession')
                : typeof route === 'string' && route.startsWith('acp:') ? `${t('customAcpSession')} (${route.slice(4)})`
                  : t('minimaxSession'))
        : t('nativeTitle');
      const mark = isOrac ? agentMarkFor(route, 14) : h(DshMark, { size: 15 });
      return h('span', {
        className: 'dshmc-row-mark',
        'data-agent': isOrac ? route : 'dsh',
        title, 'aria-label': title,
      }, mark);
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
.dshmc-minimax-icon{display:block;object-fit:contain;filter:brightness(0) invert(1)}
.dshmc-row-mark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:#ffffff;background:transparent}
:has(> [data-session-schedule-mark]) > .dshmc-row-mark{display:none}
.dshmc-status{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426)}
.dshmc-status-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.dshmc-status-title{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-status-lead{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-status-grid{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;font-size:12.5px}
.dshmc-status-row{display:contents}
.dshmc-status-label{color:var(--dsw-alias-label-tertiary,#8a8a8a);white-space:nowrap}
.dshmc-status-value{color:var(--dsw-alias-label-primary,#e6e6e6);word-break:break-all}
.dshmc-scrim{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.55));backdrop-filter:blur(3px)}
.dshmc-dialog{box-sizing:border-box;width:min(680px,100%);max-height:calc(100vh - 48px);overflow:auto;padding:20px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));background:var(--dsw-alias-bg-layer-1,#1c1c1e);color:var(--dsw-alias-label-primary,#f2f2f2);box-shadow:0 24px 64px rgba(0,0,0,.5)}
.dshmc-dialog-head{display:flex;align-items:center;gap:12px}
.dshmc-dialog-title{flex:1;font-size:16px;font-weight:600;letter-spacing:-.01em}
.dshmc-close{display:inline-flex;width:26px;height:26px;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8a);cursor:pointer}
.dshmc-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-dialog-lead{margin:8px 0 16px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.dshmc-field-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.dshmc-select{min-width:0;max-width:100%;height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426);color:var(--dsw-alias-label-primary,#f2f2f2);font:inherit;font-size:13px}
.dshmc-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px}
.dshmc-option{display:flex;flex-direction:column;min-width:0;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,#242426);transition:border-color .14s,background .14s}
.dshmc-option:not(.is-unavailable):hover{border-color:var(--dsw-alias-accent,#4c8dff)}
.dshmc-option.is-unavailable{opacity:.62}
.dshmc-card{display:flex;flex-direction:column;gap:8px;flex:1;width:100%;padding:14px;text-align:left;border:0;border-radius:11px;background:transparent;color:inherit;font:inherit;cursor:pointer;transition:background .14s}
.dshmc-card:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(76,141,255,.08))}
.dshmc-card:disabled{cursor:default}
.dshmc-card:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c8dff);outline-offset:-2px}
.dshmc-card-top{display:flex;align-items:center;gap:8px;min-width:0}
.dshmc-card-mark{display:inline-flex;width:24px;height:24px;flex:0 0 24px;align-items:center;justify-content:center;color:#ffffff;background:transparent}
.dshmc-card-title{font-size:13.5px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshmc-card-body{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-card-go{margin-left:auto;flex-shrink:0;white-space:nowrap;font-size:12px;font-weight:600;color:var(--dsw-alias-accent,#4c8dff)}
.dshmc-control{display:flex;flex-direction:column;gap:6px;padding:0 14px 12px}
.dshmc-control-row{display:flex;gap:6px;min-width:0}
.dshmc-control .dshmc-select{width:100%;height:30px;padding:0 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#1c1c1e);font-size:12.5px}
.dshmc-control .dshmc-select-grow{flex:1;min-width:0}
.dshmc-control .dshmc-select-effort{width:auto;flex:0 0 84px}
.dshmc-link{align-self:flex-start;padding:0;border:0;background:transparent;color:var(--dsw-alias-accent,#4c8dff);font:inherit;font-size:11.5px;cursor:pointer}
.dshmc-link:hover{text-decoration:underline}
.dshmc-history{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));background:var(--dsw-alias-bg-layer-2,#242426)}
.dshmc-history-note{font-size:12px;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-history-err{font-size:12px;color:var(--dsw-alias-state-error-primary,#ff6b6b)}
.dshmc-history-row{display:flex;align-items:center;gap:8px;min-width:0}
.dshmc-history-title{flex:1;min-width:0;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmc-history-btn{height:26px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:transparent;color:var(--dsw-alias-accent,#4c8dff);font:inherit;font-size:12px;cursor:pointer;flex-shrink:0}
.dshmc-history-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(76,141,255,.12))}
.dshmc-host{overflow-wrap:anywhere;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary,#a8a8a8)}
@media (max-width:620px){
  .dshmc-scrim{padding:12px}
  .dshmc-dialog{padding:16px}
  .dshmc-cards{grid-template-columns:minmax(0,1fr)}
  .dshmc-card{padding:12px}
  .dshmc-control{padding:0 12px 10px}
}
.dshmc-note{font-size:12.5px;color:var(--dsw-alias-state-warn-primary,#e0a400);margin-bottom:12px}
.dshmc-error{margin-top:12px;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#ff6b6b)}
.dshmc-dialog-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.dshmc-secondary{height:32px;padding:0 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:transparent;color:var(--dsw-alias-label-secondary,#c8c8c8);font:inherit;font-size:13px;cursor:pointer}
.dshmc-secondary:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dshmc-tools{box-sizing:border-box;display:flex;flex-direction:column;width:100%;max-width:var(--dsh-chat-content-width,100%);margin:6px auto 8px;border-radius:var(--dsw-radius-lg,10px);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.03));overflow:hidden}
.dshmc-tools-toggle{box-sizing:border-box;flex:none;display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:7px 10px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#c8c8c8);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.dshmc-tools-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.05))}
.dshmc-tools-icon{display:inline-flex;align-items:center;justify-content:center;color:#ffffff;background:transparent}
.dshmc-tools-summary{font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dshmc-tools-chev{margin-left:auto;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.dshmc-tools-list{display:flex;flex-direction:column;gap:6px;padding:0 10px 10px;max-height:min(420px,55vh);overflow-y:auto;overscroll-behavior:contain}
.dshmc-tool-row{flex-shrink:0;display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08));background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.18))}
.dshmc-tool-head{display:flex;align-items:center;gap:7px;min-width:0;font-size:12px}
.dshmc-tool-dot{width:7px;height:7px;border-radius:50%;flex:0 0 7px;background:#4c8dff}
.dshmc-tool-dot.is-completed{background:#36b891}
.dshmc-tool-dot.is-failed,.dshmc-tool-dot.is-declined{background:#ef6957}
.dshmc-tool-dot.is-stopped,.dshmc-tool-dot.is-approval{background:#f6bc3b}
.dshmc-tool-name{font-weight:600;color:var(--dsw-alias-label-primary,#f2f2f2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmc-tool-path{border:0;padding:1px 6px;border-radius:5px;background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));color:var(--dsw-alias-accent,#6ea8ff);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;cursor:pointer;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshmc-tool-path:hover{text-decoration:underline}
.dshmc-tool-path.is-static{cursor:default;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-tool-path.is-static:hover{text-decoration:none}
.dshmc-tool-state{margin-left:auto;flex-shrink:0;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.dshmc-tool-cmd{display:block;padding:5px 8px;border-radius:6px;background:rgba(0,0,0,.22);color:var(--dsw-alias-label-secondary,#d0d0d0);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;white-space:pre-wrap;word-break:break-all}
.dshmc-tool-out{font-size:11.5px;color:var(--dsw-alias-label-secondary,#a8a8a8)}
.dshmc-tool-out summary{cursor:pointer;user-select:none}
.dshmc-tool-out pre{margin:4px 0 0;padding:6px 8px;max-height:180px;overflow:auto;border-radius:6px;background:rgba(0,0,0,.22);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;white-space:pre-wrap;word-break:break-word}
.dshmc-diff{border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));overflow:hidden;background:rgba(0,0,0,.24)}
.dshmc-diff-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08));font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshmc-diff-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshmc-diff-stats{display:inline-flex;gap:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600;flex-shrink:0}
.dshmc-diff-stats .is-add{color:#36b891}
.dshmc-diff-stats .is-del{color:#ef6957}
.dshmc-diff-body{margin:0;padding:4px 0;max-height:220px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.45}
.dshmc-diff-line{padding:0 8px;white-space:pre}
.dshmc-diff-line.is-add{background:rgba(54,184,145,.16);color:#8be8cb}
.dshmc-diff-line.is-del{background:rgba(239,105,87,.16);color:#ffb3a8}
.dshmc-diff-line.is-hunk{background:rgba(82,137,252,.12);color:#90b4ff}
.dshmc-diff-line.is-meta{color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.dshmc-approval{display:flex;flex-direction:column;gap:6px;margin-top:4px}
.dshmc-approval-meta{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.dshmc-approval-cmd{margin:0;padding:6px 8px;border-radius:7px;background:rgba(0,0,0,.24);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;white-space:pre-wrap;word-break:break-all}
.dshmc-pill{position:relative;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05));color:var(--dsw-alias-label-secondary,#d0d0d0);font-size:11.5px;max-width:min(560px,100%);overflow:visible}
.dshmc-pill-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshmc-pill-select{height:20px;padding:0 4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#f2f2f2);font:inherit;font-size:11.5px;cursor:pointer}
.dshmc-quota{position:relative;display:inline-flex;align-items:center;gap:5px;flex-shrink:0;cursor:default;outline:none}
.dshmc-quota-sep{color:var(--dsw-alias-label-tertiary,#7a7a7a)}
.dshmc-quota-chip{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#e6e6e6);white-space:nowrap}
.dshmc-quota-chip.is-warn,.dshmc-quota-tip-val.is-warn{color:#f6bc3b}
.dshmc-quota-chip.is-high,.dshmc-quota-tip-val.is-high{color:#ef6957}
.dshmc-quota-tip{position:absolute;bottom:calc(100% + 8px);right:0;min-width:224px;max-width:300px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-specific-menu,#1f2024);color:var(--dsw-alias-label-primary,#f2f2f2);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.45));opacity:0;visibility:hidden;transform:translateY(4px);transition:opacity .12s ease,transform .12s ease,visibility .12s ease;pointer-events:none;z-index:200;display:flex;flex-direction:column;gap:8px;text-align:left;white-space:normal}
.dshmc-quota:hover .dshmc-quota-tip,.dshmc-quota:focus-within .dshmc-quota-tip{opacity:1;visibility:visible;transform:translateY(0)}
.dshmc-quota-tip-head{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#f2f2f2)}
.dshmc-quota-tip-row{display:flex;flex-direction:column;gap:4px}
.dshmc-quota-tip-top{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11.5px}
.dshmc-quota-tip-label{color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshmc-quota-tip-val{font-variant-numeric:tabular-nums;font-weight:600;color:#36b891}
.dshmc-quota-tip-bar{display:block;width:100%;height:4px;border-radius:999px;background:rgba(255,255,255,.1);overflow:hidden}
.dshmc-quota-tip-fill{display:block;height:100%;border-radius:999px;background:#36b891}
.dshmc-quota-tip-fill.is-warn{background:#f6bc3b}
.dshmc-quota-tip-fill.is-high{background:#ef6957}
.dshmc-quota-tip-reset{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#969696)}
.dshmc-live{box-sizing:border-box;flex:none;display:flex;flex-direction:column;width:calc(100% - 2 * var(--dsh-composer-side-clearance,0px));max-width:var(--dsh-composer-card-max-width,100%);max-height:min(340px,45vh);margin:0 auto;border-radius:var(--dsw-radius-lg,10px);border:1px solid var(--dsw-alias-accent,rgba(76,141,255,.35));background:var(--dsw-alias-bg-layer-2,rgba(76,141,255,.07));overflow:hidden}
.dshmc-live .dshmc-tools-list{flex:1 1 auto;min-height:0;max-height:none;overflow-y:auto;overscroll-behavior:contain}
.dshmc-live-bar{box-sizing:border-box;flex:none;display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:7px 10px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#f2f2f2);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.dshmc-live-bar:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.05))}
.dshmc-live-title{min-width:0;flex:0 1 auto;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmc-live-path{min-width:0;flex:0 1 auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-secondary,#a8a8a8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:35%}
.dshmc-live-count{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a);flex-shrink:0}
@keyframes dshmcPulse{0%,100%{opacity:1}50%{opacity:.35}}
.dshmc-pulse{animation:dshmcPulse 1.2s ease-in-out infinite}
`;

    /**
     * Wrap a per-session ModelDirectory so both the composer dropdown and `/model`
     * show only the models valid for this session's agent (and hide ORAC agents on
     * native DSH sessions), while routing ORAC model changes through session-scoped
     * binding so DSH's global default model is never overwritten.
     */
    function wrapModelDirectory(raw, sessionId, actions) {
      if (!raw || !raw.store || typeof raw.store.getSnapshot !== 'function') return raw;
      const localListeners = new Set();
      let local = { status: null, pending: null, error: null, optimistic: null, beforeCurrent: null };
      let selectGen = 0;

      let lastRaw;
      let lastProvider = '';
      let lastAllowedKey = '';
      let lastLocalKey = '';
      let cached = null;

      const emitLocal = () => {
        for (const fn of localListeners) fn();
      };

      const computeSnapshot = () => {
        const rawState = raw.store.getSnapshot();
        const effectiveCurrent = local.optimistic ?? rawState.current;
        const agentProvider = effectiveCurrent?.provider || started.get(sessionId) || '';
        const allowedCodex = agentProvider === codex
          ? activityStore.data.get(sessionId)?.meta?.codex?.availableModels
          : null;
        const allowedKey = Array.isArray(allowedCodex) ? allowedCodex.join(',') : '';
        const localKey = JSON.stringify([local.status, local.pending, local.error, local.optimistic]);
        if (cached !== null
          && rawState === lastRaw
          && agentProvider === lastProvider
          && allowedKey === lastAllowedKey
          && localKey === lastLocalKey) {
          return cached;
        }
        lastRaw = rawState;
        lastProvider = agentProvider;
        lastAllowedKey = allowedKey;
        lastLocalKey = localKey;

        const rawGroups = Array.isArray(rawState.groups) ? rawState.groups : [];
        const rawFailures = Array.isArray(rawState.failures) ? rawState.failures : [];
        let groups;
        let failures;
        if (isOracProvider(agentProvider)) {
          groups = rawGroups.filter(g => g && g.id === agentProvider);
          failures = rawFailures.filter(f => f && f.id === agentProvider);
          if (agentProvider === codex && Array.isArray(allowedCodex) && allowedCodex.length > 0) {
            const currentModel = effectiveCurrent?.model;
            groups = groups.map(group => {
              const list = Array.isArray(group.models) ? group.models : [];
              const narrowed = list.filter(m =>
                allowedCodex.includes(m.id) || (currentModel && m.id === currentModel),
              );
              return narrowed.length > 0 ? { ...group, models: narrowed } : group;
            });
          }
        } else {
          groups = rawGroups.filter(g => g && !isOracProvider(g.id));
          failures = rawFailures.filter(f => f && !isOracProvider(f.id));
        }

        const routable = effectiveCurrent && groups.length > 0
          ? groups.some(g => g.id === effectiveCurrent.provider
            && Array.isArray(g.models)
            && g.models.some(m => m.id === effectiveCurrent.model))
          : rawState.routable;

        cached = {
          ...rawState,
          current: effectiveCurrent,
          groups,
          failures,
          routable,
          ...(local.status !== null ? { status: local.status } : {}),
          ...(local.pending !== null ? { pending: local.pending } : {}),
          ...(local.error !== null ? { error: local.error } : {}),
        };
        return cached;
      };

      const sameSelection = (a, b) => a?.provider === b?.provider
        && a?.model === b?.model
        && a?.reasoningEffort === b?.reasoningEffort;

      const filteredStore = {
        getSnapshot: computeSnapshot,
        subscribe(fn) {
          localListeners.add(fn);
          const unsubRaw = raw.store.subscribe(() => {
            if (local.optimistic !== null && !sameSelection(raw.store.getSnapshot().current, local.beforeCurrent)) {
              local = { ...local, optimistic: null, beforeCurrent: null };
            }
            fn();
          });
          let prevAllowed = lastAllowedKey;
          const unsubMeta = activityStore.observe(sessionId, () => {
            const nextList = activityStore.data.get(sessionId)?.meta?.codex?.availableModels;
            const nextKey = Array.isArray(nextList) ? nextList.join(',') : '';
            if (nextKey !== prevAllowed) {
              prevAllowed = nextKey;
              fn();
            }
          });
          return () => {
            localListeners.delete(fn);
            unsubRaw();
            unsubMeta();
          };
        },
      };

      return {
        store: filteredStore,
        async load() {
          if (local.status === 'error' || local.error !== null) {
            local = { ...local, status: null, error: null };
            emitLocal();
          }
          await raw.load();
          return filteredStore.getSnapshot();
        },
        async select(selection) {
          const snap = raw.store.getSnapshot();
          const owner = (local.optimistic ?? snap.current)?.provider || started.get(sessionId) || '';
          if (!isOracProvider(owner)) {
            if (isOracProvider(selection?.provider)) {
              return { ok: false, error: { code: 'session/model-unavailable', message: '请从新建会话入口创建该助手会话。' } };
            }
            return raw.select(selection);
          }
          if (!selection || selection.provider !== owner) {
            return { ok: false, error: { code: 'session/model-unavailable', message: '该会话只能切换到所属助手支持的模型。' } };
          }
          const gen = ++selectGen;
          const beforeCurrent = snap.current;
          local = { status: 'selecting', pending: selection, error: null, optimistic: local.optimistic, beforeCurrent };
          emitLocal();
          try {
            const selected = await actions.selectSessionModel(sessionId, selection);
            if (gen === selectGen) {
              const latest = raw.store.getSnapshot().current;
              const projected = !sameSelection(latest, beforeCurrent);
              local = {
                status: null, pending: null, error: null,
                optimistic: projected ? null : selected,
                beforeCurrent: projected ? null : beforeCurrent,
              };
              emitLocal();
            }
            return { ok: true, value: undefined };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (gen === selectGen) {
              local = { status: 'error', pending: null, error: message, optimistic: null, beforeCurrent: null };
              emitLocal();
            }
            return { ok: false, error: { code: 'session/model-unavailable', message } };
          }
        },
        resetConnected() {
          selectGen += 1;
          local = { status: null, pending: null, error: null, optimistic: null, beforeCurrent: null };
          emitLocal();
          return raw.resetConnected?.();
        },
        dispose() {
          selectGen += 1;
          localListeners.clear();
          return raw.dispose?.();
        },
      };
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'remote', 'remote.session', 'sessions'],
      createActions,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { en, zh }));
        ctx.effect(() => () => activityStore.dispose());
        const t = ctx.locale.bind(ns);
        const asked = new Map();
        const refresh = (sessionId) => {
          const attempts = asked.get(sessionId) ?? 0;
          if (!sessionId || attempts >= 2) return;
          asked.set(sessionId, attempts + 1);
          void ctx.sessions.refreshProjections(sessionId).catch(() => {});
        };
        const actions = createActions(ctx);

        // Adapt the composer model dropdown & `/model` popup to each session's agent.
        const installModelFilter = (scope, resolver) => {
          const original = resolver?.directoryFor;
          if (typeof original !== 'function') return;
          const wrapped = new WeakMap();
          scope.effect(() => {
            try {
              resolver.directoryFor = function directoryFor(sessionId) {
                const raw = original.call(this, sessionId);
                if (!raw) return raw;
                let proxy = wrapped.get(raw);
                if (!proxy) {
                  proxy = wrapModelDirectory(raw, sessionId, actions);
                  wrapped.set(raw, proxy);
                }
                return proxy;
              };
            } catch { return () => {}; }
            return () => { resolver.directoryFor = original; };
          });
        };
        if (typeof ctx.inject === 'function') {
          ctx.inject(['modelDirectories'], scope => installModelFilter(scope, scope.modelDirectories));
        } else if (ctx.modelDirectories) {
          installModelFilter(ctx, ctx.modelDirectories);
        }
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

        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail', id: 'dsh-orac-tools', order: 15, locale: ns,
        }, props => h(TurnToolCards, {
          turn: props.turn, seq: props.seq, openFile: props.openFile,
          sessionId: props.sessionId, useSessions: props.useSessions, t,
        })));

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-orac-live', order: 25, locale: ns,
        }, props => h(LiveActivityDock, {
          sessionId: props.sessionId, useSessions: props.useSessions, openFile: props.openFile, t,
        })));

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'dsh-orac-agent', order: 20, locale: ns,
        }, props => h(AgentDockPill, {
          sessionId: props.sessionId, useSessions: props.useSessions, actions, t,
        })));

        ctx.slots.inject('conversation.approval.detail', () => ctx.slots.register({
          name: 'conversation.approval.detail', priority: -10, locale: ns,
        }, props => h(ApprovalDetail, {
          callId: props.callId, sessionId: props.sessionId,
          useChat: props.useChat, useSessions: props.useSessions,
        })));
      },
    };
  },
});
