import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Antigravity Gemini Bridge', version: '2.1.0' }, {});
const $ = (id) => document.getElementById(id);

let toastTimer = null;
let secretsVisible = false;
let mcpConfigExpanded = false;
let currentSecrets = null;
let selectedPublicMode = 'external';
let modeTouchedByUser = false;
let relayPollTimer = null;
let dismissedUpdateVersion = null;
let latestUpdateInfo = null;
let lastRelayLoginUrl = '';

function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, 2600);
}

function fallbackExecCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = Boolean(document.execCommand('copy'));
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

async function copyText(text, label) {
  const value = String(text || '').trim();
  if (!value || value === '—' || value === '服务未启动') {
    toast(`暂无可复制的${label}`, true);
    return;
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      toast(`已复制${label}`);
      return;
    } catch {
      // Sandboxed iframe may block async Clipboard API; fall through.
    }
  }
  if (fallbackExecCopy(value)) {
    toast(`已复制${label}`);
    return;
  }
  try {
    const res = await callTool('bridge_copy_to_clipboard', { text: value });
    if (res?.ok) {
      toast(`已复制${label}`);
      return;
    }
  } catch {
    // Fall through to failure toast.
  }
  toast(`复制失败，请手动选中${label}`, true);
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  return res?.structuredContent || null;
}

function makePolicySelect(value) {
  const sel = document.createElement('select');
  for (const optVal of ['allow', 'ask', 'deny']) {
    const opt = document.createElement('option');
    opt.value = optVal;
    opt.textContent = optVal === 'allow' ? '允许 (allow)' : optVal === 'ask' ? '询问 (ask)' : '禁止 (deny)';
    if (optVal === value) opt.selected = true;
    sel.appendChild(opt);
  }
  return sel;
}

function renderModeUI() {
  const isRelay = selectedPublicMode === 'relay';
  $('mode-external').className = `mode-tab${isRelay ? '' : ' active'}`;
  $('mode-relay').className = `mode-tab${isRelay ? ' active' : ''}`;
  $('panel-mode-external').style.display = isRelay ? 'none' : 'block';
  $('panel-mode-relay').style.display = isRelay ? 'block' : 'none';
}

function stopRelayPoll() {
  if (relayPollTimer) {
    clearInterval(relayPollTimer);
    relayPollTimer = null;
  }
}

function renderUpdateBanner(info) {
  latestUpdateInfo = info;
  const banner = $('update-banner');
  if (!info?.ok || !info?.hasUpdate || (dismissedUpdateVersion && dismissedUpdateVersion === info.latestVersion)) {
    banner.style.display = 'none';
    return;
  }
  $('update-version-badge').textContent = `v${info.latestVersion}`;
  $('update-notes').textContent = info.releaseNotes || `发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），点击立即更新即可自动完成。`;
  $('update-status-hint').textContent = '更新会自动备份当前插件目录并保留你的本地凭据与工作区配置。';
  $('btn-apply-update').disabled = false;
  $('btn-apply-update').textContent = '立即更新';
  banner.style.display = 'block';
}

async function checkUpdate(force = false) {
  const btn = $('btn-check-update');
  if (force) {
    btn.disabled = true;
    btn.textContent = '检查中…';
  }
  try {
    const info = await callTool('bridge_check_update', { force });
    if (force) dismissedUpdateVersion = null;
    renderUpdateBanner(info);
    if (force) {
      if (!info?.ok) {
        toast(info?.error || '检查更新失败', true);
      } else if (info.hasUpdate) {
        toast(`发现新版本 v${info.latestVersion}`);
      } else if (info.noReleaseYet) {
        toast('仓库暂未发布 Release 更新包');
      } else {
        toast(`当前已是最新版本 (v${info.currentVersion})`);
      }
    }
  } catch (err) {
    if (force) toast(`检查更新失败：${err.message}`, true);
  } finally {
    if (force) {
      btn.disabled = false;
      btn.textContent = '检查更新';
    }
  }
}

function render(data) {
  if (!data) return;
  if (data.version && $('app-version')) {
    $('app-version').textContent = `v${data.version}`;
  }
  const running = Boolean(data.localMcp?.running);
  const st = data.localMcp?.status;
  const pendingCount = Number(st?.pendingCount || 0);

  const mcpBadge = $('mcp-badge');
  mcpBadge.textContent = running ? `MCP 运行中 (:${st?.port || data.localMcp?.health?.port || ''})` : 'MCP 未启动';
  mcpBadge.className = `badge ${running ? 'badge-ok' : 'badge-warn'}`;

  $('btn-mcp-start').style.display = running ? 'none' : 'inline-flex';
  $('btn-mcp-restart').style.display = running ? 'inline-flex' : 'none';
  $('btn-mcp-stop').style.display = running ? 'inline-flex' : 'none';

  const aprBadge = $('apr-badge');
  aprBadge.textContent = `待审批 ${pendingCount}`;
  aprBadge.className = `badge ${pendingCount > 0 ? 'badge-warn' : ''}`;
  $('apr-count').textContent = String(pendingCount);

  const cfg = data.localMcp?.config || {};
  const serverMode = st?.publicMode || cfg.publicMode || 'external';
  if (!modeTouchedByUser) {
    selectedPublicMode = serverMode === 'relay' ? 'relay' : 'external';
  }
  renderModeUI();

  const displayPublicUrl = st?.externalPublicUrl || cfg.publicUrl || '';
  const displayPort = st?.port || cfg.port || '';
  if (document.activeElement !== $('inp-public-url')) {
    $('inp-public-url').value = displayPublicUrl;
  }
  if (document.activeElement !== $('inp-port') && displayPort) {
    $('inp-port').value = String(displayPort);
  }
  if (document.activeElement !== $('inp-port-relay') && displayPort) {
    $('inp-port-relay').value = String(displayPort);
  }

  const relayInfo = st?.relay || cfg.relay || {};
  const relayServerVal = relayInfo.serverUrl || cfg.relay?.serverUrl || 'https://relay.gemini-bridge.bar';
  if (document.activeElement !== $('inp-relay-server')) {
    $('inp-relay-server').value = relayServerVal;
  }
  const relayOrigin = relayInfo.origin || cfg.relay?.origin || '';
  $('relay-origin-box').textContent = relayOrigin || '尚未获取固定地址';
  const hasRelayToken = Boolean(relayInfo.hasToken ?? cfg.relay?.hasToken);
  const relayState = relayInfo.state || (hasRelayToken ? 'idle' : 'unauthenticated');
  const relayBadge = $('relay-status-badge');
  if (relayState === 'connected') {
    relayBadge.textContent = '已连接中转';
    relayBadge.className = 'badge badge-ok';
    stopRelayPoll();
    $('relay-login-hint').style.display = 'none';
  } else if (relayState === 'connecting' || relayState === 'reconnecting') {
    relayBadge.textContent = relayState === 'reconnecting' ? '重连中…' : '连接中…';
    relayBadge.className = 'badge badge-warn';
  } else if (relayState === 'error') {
    relayBadge.textContent = `中转异常${relayInfo.lastError ? `: ${relayInfo.lastError}` : ''}`;
    relayBadge.className = 'badge badge-danger';
  } else if (hasRelayToken) {
    relayBadge.textContent = relayOrigin ? '已登录（待启动）' : '已登录';
    relayBadge.className = 'badge badge-ok';
    stopRelayPoll();
    $('relay-login-hint').style.display = 'none';
  } else {
    relayBadge.textContent = '未登录';
    relayBadge.className = 'badge badge-warn';
  }

  $('oauth-url').textContent = st?.oauthMcpUrl || cfg.oauthMcpUrl || '服务未启动';
  $('secret-url').textContent = st?.secretMcpUrl || cfg.secretMcpUrl || '服务未启动';

  const web = data.geminiWeb || {};
  const webReady = Boolean(web.running && web.hasComposer);
  const webBadge = $('web-badge');
  webBadge.textContent = webReady ? 'Web 已就绪' : web.running ? 'Web 缺少输入框' : 'Web 未连接';
  webBadge.className = `badge ${webReady ? 'badge-ok' : 'badge-warn'}`;
  $('web-detail').textContent = webReady
    ? `窗口：${web.windowTitle || 'Gemini'}${web.threadTitle ? ` · 当前对话：${web.threadTitle}` : ''}${web.browserExe ? ` · 驱动：${web.browserExe}` : ''}`
    : (web.error || '请打开浏览器并登录 Gemini 网页端，然后点击「探测窗口」。');

  // Workspaces & Policies
  const wsList = $('ws-list');
  const projects = st?.workspaces?.projects || [];

  // 3-step onboarding bar
  const setStep = (id, done, text) => {
    const el = $(id);
    if (!el) return;
    el.textContent = `${done ? '✅ ' : '⏳ '}${text}`;
    el.className = `badge ${done ? 'badge-ok' : 'badge-warn'}`;
  };
  setStep('step-1', running, '1. 启动本地 MCP 服务');
  setStep('step-2', projects.length > 0, '2. 添加项目文件夹');
  setStep('step-3', webReady, '3. 打开并登录网页端 Gemini');
  const policyMap = new Map((st?.policies || []).map((rec) => [rec.projectId, rec.policy]));
  if (projects.length === 0) {
    wsList.innerHTML = '暂无工作区';
  } else {
    wsList.innerHTML = '';
    for (const p of projects) {
      const div = document.createElement('div');
      div.className = 'ws-item';
      const head = document.createElement('div');
      head.className = 'row between';
      const info = document.createElement('div');
      info.innerHTML = `<strong>${p.id}</strong> ${p.isDefault ? '<span class="badge badge-ok">默认</span>' : ''}<div class="hint">${p.path}</div>`;
      const actions = document.createElement('div');
      actions.className = 'row';
      if (!p.isDefault) {
        const btnDef = document.createElement('button');
        btnDef.className = 'btn';
        btnDef.textContent = '设为默认';
        btnDef.onclick = async () => {
          await callTool('bridge_manage_workspaces', { action: 'set_default', projectId: p.id });
          toast(`已将 ${p.id} 设为默认工作区`);
          await refresh();
        };
        actions.appendChild(btnDef);
      }
      const btnRm = document.createElement('button');
      btnRm.className = 'btn';
      btnRm.textContent = '移除';
      btnRm.onclick = async () => {
        await callTool('bridge_manage_workspaces', { action: 'remove', projectId: p.id });
        toast(`已移除工作区 ${p.id}（不会删除磁盘文件）`);
        await refresh();
      };
      actions.appendChild(btnRm);
      head.append(info, actions);
      div.appendChild(head);

      const pol = policyMap.get(p.id) || {
        read: 'allow',
        write: 'allow',
        delete: 'allow',
        git_write: 'allow',
        git_push: 'ask',
        command: 'allow',
      };
      const grid = document.createElement('div');
      grid.className = 'policy-grid';
      const selectors = {};
      const labels = [
        ['read', '读取'],
        ['write', '写入/补丁'],
        ['delete', '删除(回收站)'],
        ['git_write', 'Git 写'],
        ['git_push', 'Git 推送'],
        ['command', '命令执行'],
      ];
      for (const [key, label] of labels) {
        const f = document.createElement('div');
        f.className = 'field';
        const l = document.createElement('label');
        l.textContent = label;
        const s = makePolicySelect(pol[key] || 'ask');
        selectors[key] = s;
        f.append(l, s);
        grid.appendChild(f);
      }
      div.appendChild(grid);

      const saveRow = document.createElement('div');
      saveRow.className = 'row';
      saveRow.style.marginTop = '8px';
      const btnSavePol = document.createElement('button');
      btnSavePol.className = 'btn';
      btnSavePol.textContent = '保存此工作区策略';
      btnSavePol.onclick = async () => {
        const nextPolicy = {};
        for (const [k, s] of Object.entries(selectors)) nextPolicy[k] = s.value;
        await callTool('bridge_manage_workspaces', { action: 'set_policy', projectId: p.id, policy: nextPolicy });
        toast(`已更新 ${p.id} 的权限策略`);
        await refresh();
      };
      saveRow.appendChild(btnSavePol);
      div.appendChild(saveRow);
      wsList.appendChild(div);
    }
  }

  // Pending Approvals
  const pending = (st?.approvals || []).filter((a) => a.status === 'pending');
  const aprList = $('apr-list');
  if (pending.length === 0) {
    aprList.innerHTML = '当前无待审批请求';
  } else {
    aprList.innerHTML = '';
    for (const apr of pending) {
      const div = document.createElement('div');
      div.className = 'apr-item';
      const head = document.createElement('div');
      head.innerHTML = `<strong>${apr.action}</strong> · ${apr.projectId} ${apr.risk === 'high' ? '<span class="badge badge-danger">高危</span>' : ''}<div class="hint">${apr.summary || ''}</div>`;
      div.appendChild(head);
      if (apr.diff || apr.command) {
        const pre = document.createElement('pre');
        pre.textContent = apr.diff || apr.command;
        div.appendChild(pre);
      }
      const btns = document.createElement('div');
      btns.className = 'row';
      const makeBtn = (label, decision, cls = 'btn') => {
        const b = document.createElement('button');
        b.className = cls;
        b.textContent = label;
        b.onclick = async () => {
          await callTool('bridge_manage_approvals', { action: 'decide', id: apr.id, decision });
          toast(`已处理审批: ${decision}`);
          await refresh();
        };
        return b;
      };
      btns.appendChild(makeBtn('允许一次', 'allow_once', 'btn btn-primary'));
      for (const opt of apr.allowOptions || []) {
        btns.appendChild(makeBtn(opt.label, opt.decision, 'btn'));
      }
      btns.appendChild(makeBtn('拒绝', 'deny', 'btn btn-danger'));
      div.appendChild(btns);
      aprList.appendChild(div);
    }
  }

  // Subagent Jobs
  const jobList = $('job-list');
  const jobs = data.subagentJobs || [];
  if (jobs.length === 0) {
    jobList.innerHTML = '暂无任务记录';
  } else {
    jobList.innerHTML = '';
    for (const j of jobs.slice(0, 8)) {
      const div = document.createElement('div');
      div.className = 'job-item';
      const badgeCls = j.status === 'completed' ? 'badge-ok' : 'badge-warn';
      div.innerHTML = `<div class="row between"><strong>${j.jobId}</strong><span class="badge ${badgeCls}">${j.status}</span></div><div class="hint">${j.threadTitle || j.sessionId} · 凭证 ${j.sessionTicket || '-'}</div>`;
      if (j.status === 'running' || j.status === 'awaiting_approval' || j.status === 'awaiting_takeover') {
        const ctrl = document.createElement('div');
        ctrl.className = 'row';
        ctrl.style.marginTop = '6px';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.placeholder = '输入中途引导指令...';
        inp.style.flex = '1';
        const btnSteer = document.createElement('button');
        btnSteer.className = 'btn';
        btnSteer.textContent = '引导';
        btnSteer.onclick = async () => {
          const text = inp.value.trim();
          if (!text) return;
          await callTool('gemini_subagent_steer', { jobId: j.jobId, text });
          inp.value = '';
          toast('已下发中途引导指令');
        };
        const btnCancel = document.createElement('button');
        btnCancel.className = 'btn btn-danger';
        btnCancel.textContent = '取消';
        btnCancel.onclick = async () => {
          await callTool('gemini_subagent_cancel', { jobId: j.jobId });
          toast(`已取消 ${j.jobId}`);
          await refresh();
        };
        ctrl.append(inp, btnSteer, btnCancel);
        div.appendChild(ctrl);
      }
      jobList.appendChild(div);
    }
  }
}

async function refresh() {
  document.body.classList.add('is-busy');
  try {
    const data = await callTool('bridge_get_panel_state');
    render(data);
    if (secretsVisible) {
      currentSecrets = await callTool('bridge_get_panel_secrets');
      renderSecrets();
    }
  } catch (err) {
    toast(`刷新失败：${err.message}`, true);
  } finally {
    document.body.classList.remove('is-busy');
  }
}

function renderSecrets() {
  $('secrets-box').style.display = secretsVisible ? 'flex' : 'none';
  $('btn-toggle-secrets').textContent = secretsVisible ? '隐藏连接凭据' : '显示连接凭据';
  if (!secretsVisible || !currentSecrets) return;
  $('sec-password').textContent = currentSecrets.loginPassword || '—';
  $('sec-cid').textContent = currentSecrets.clientId || '—';
  $('sec-csecret').textContent = currentSecrets.clientSecret || '—';
}

function renderMcpSectionVisibility() {
  $('mcp-config-body').style.display = mcpConfigExpanded ? 'block' : 'none';
  $('mcp-collapsed-hint').style.display = mcpConfigExpanded ? 'none' : 'block';
  $('btn-mcp-toggle').textContent = mcpConfigExpanded ? '收起配置' : '展开配置';
}

$('btn-mcp-toggle').onclick = () => {
  mcpConfigExpanded = !mcpConfigExpanded;
  if (!mcpConfigExpanded && secretsVisible) {
    secretsVisible = false;
    renderSecrets();
  }
  renderMcpSectionVisibility();
};

$('btn-refresh').onclick = refresh;
$('btn-check-update').onclick = () => checkUpdate(true);
$('btn-dismiss-update').onclick = () => {
  if (latestUpdateInfo?.latestVersion) {
    dismissedUpdateVersion = latestUpdateInfo.latestVersion;
  }
  $('update-banner').style.display = 'none';
};
$('btn-apply-update').onclick = async () => {
  const btn = $('btn-apply-update');
  btn.disabled = true;
  btn.textContent = '更新中…';
  $('update-status-hint').textContent = '正在下载校验更新包并备份当前目录，请稍候…';
  try {
    const res = await callTool('bridge_apply_update', { forceCheck: true });
    if (res?.ok) {
      $('update-status-hint').textContent = `已从 v${res.updatedFrom} 更新到 v${res.updatedTo}，请重启 Antigravity 使新版本生效。`;
      btn.textContent = '更新完成';
      toast(`已更新至 v${res.updatedTo}，请重启 Antigravity`);
    } else {
      $('update-status-hint').textContent = res?.error || '更新失败，已保留原版本';
      btn.disabled = false;
      btn.textContent = '重试更新';
      toast(res?.error || '更新失败', true);
    }
  } catch (err) {
    $('update-status-hint').textContent = `更新失败：${err.message}`;
    btn.disabled = false;
    btn.textContent = '重试更新';
    toast(`更新失败：${err.message}`, true);
  }
};
$('mode-external').onclick = () => {
  modeTouchedByUser = true;
  selectedPublicMode = 'external';
  renderModeUI();
};
$('mode-relay').onclick = () => {
  modeTouchedByUser = true;
  selectedPublicMode = 'relay';
  renderModeUI();
};
$('btn-relay-reset-server').onclick = () => {
  $('inp-relay-server').value = 'https://relay.gemini-bridge.bar';
  toast('已还原默认中转服务器地址，点击「保存并应用」生效');
};
$('btn-relay-login').onclick = async () => {
  const relayServerUrl = $('inp-relay-server').value.trim() || 'https://relay.gemini-bridge.bar';
  try {
    const res = await callTool('bridge_relay_login', { relayServerUrl });
    if (!res?.ok) {
      toast('启动中转登录失败', true);
      return;
    }
    lastRelayLoginUrl = res.loginUrl || '';
    const hint = $('relay-login-hint');
    hint.textContent = `已在浏览器打开登录页；若未自动弹出，请手动访问：${lastRelayLoginUrl}`;
    hint.style.display = 'block';
    toast('请在浏览器完成登录，完成后这里会自动刷新');
    stopRelayPoll();
    let polls = 0;
    relayPollTimer = setInterval(async () => {
      polls += 1;
      if (polls > 40) {
        stopRelayPoll();
        return;
      }
      await refresh();
    }, 3000);
  } catch (err) {
    toast(`登录失败：${err.message}`, true);
  }
};
$('btn-relay-logout').onclick = async () => {
  try {
    stopRelayPoll();
    await callTool('bridge_relay_logout');
    toast('已清除中转登录凭证');
    await refresh();
  } catch (err) {
    toast(`退出失败：${err.message}`, true);
  }
};
$('btn-mcp-start').onclick = async () => {
  const publicUrl = $('inp-public-url').value.trim();
  const relayServerUrl = $('inp-relay-server').value.trim() || 'https://relay.gemini-bridge.bar';
  const portRaw = selectedPublicMode === 'relay' ? $('inp-port-relay').value : $('inp-port').value;
  const port = Number(portRaw) || undefined;
  const args = { action: 'start', publicMode: selectedPublicMode, relayServerUrl };
  if (publicUrl) args.publicUrl = publicUrl;
  if (port) args.port = port;
  await callTool('bridge_local_mcp_control', args);
  modeTouchedByUser = false;
  toast('本地 MCP 已启动');
  await refresh();
};
$('btn-mcp-restart').onclick = async () => {
  await callTool('bridge_local_mcp_control', { action: 'restart' });
  toast('本地 MCP 已重启');
  await refresh();
};
$('btn-mcp-stop').onclick = async () => {
  await callTool('bridge_local_mcp_control', { action: 'stop' });
  toast('本地 MCP 已停止');
  await refresh();
};
$('btn-mcp-save').onclick = async () => {
  const publicUrl = $('inp-public-url').value.trim();
  const relayServerUrl = $('inp-relay-server').value.trim() || 'https://relay.gemini-bridge.bar';
  const portRaw = selectedPublicMode === 'relay' ? $('inp-port-relay').value : $('inp-port').value;
  const port = Number(portRaw) || 8787;
  await callTool('bridge_local_mcp_control', {
    action: 'configure',
    publicMode: selectedPublicMode,
    publicUrl,
    relayServerUrl,
    port,
  });
  modeTouchedByUser = false;
  toast('已保存配置并应用');
  await refresh();
};
$('btn-toggle-secrets').onclick = async () => {
  secretsVisible = !secretsVisible;
  if (secretsVisible) {
    currentSecrets = await callTool('bridge_get_panel_secrets');
  }
  renderSecrets();
};
$('btn-copy-oauth').onclick = () => copyText($('oauth-url').textContent, 'OAuth 端点');
$('btn-copy-secret').onclick = () => copyText($('secret-url').textContent, 'Secret-URL');
$('btn-copy-pwd').onclick = () => copyText(currentSecrets?.loginPassword, 'LOGIN_PASSWORD');
$('btn-copy-cid').onclick = () => copyText(currentSecrets?.clientId, 'CLIENT_ID');
$('btn-copy-csecret').onclick = () => copyText(currentSecrets?.clientSecret, 'CLIENT_SECRET');
$('btn-web-probe').onclick = async () => {
  await callTool('gemini_web_probe', { autoLaunch: false });
  await refresh();
};
$('btn-web-launch').onclick = async () => {
  await callTool('gemini_web_probe', { autoLaunch: true });
  toast('已尝试启动浏览器打开 Gemini 网页端');
  await refresh();
};
$('btn-ws-pick').onclick = async () => {
  try {
    const res = await callTool('bridge_pick_workspace_folder');
    if (res?.cancelled || !res?.path) return;
    $('inp-ws-path').value = res.path;
    await callTool('bridge_manage_workspaces', { action: 'add', path: res.path });
    toast(`已添加工作区：${res.path}`);
    await refresh();
  } catch (err) {
    toast(`选择文件夹失败：${err.message}`, true);
  }
};
$('btn-ws-add').onclick = async () => {
  const val = $('inp-ws-path').value.trim();
  if (!val) return;
  try {
    await callTool('bridge_manage_workspaces', { action: 'add', path: val });
    $('inp-ws-path').value = '';
    toast('已添加工作区');
    await refresh();
  } catch (err) {
    toast(`添加失败：${err.message}`, true);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};
app.ontoolresult = (res) => {
  if (res?.structuredContent) render(res.structuredContent);
};

renderMcpSectionVisibility();
await app.connect();
const initCtx = app.getHostContext?.();
if (initCtx?.theme) applyDocumentTheme(initCtx.theme);
if (initCtx?.styles?.variables) applyHostStyleVariables(initCtx.styles.variables);
await refresh();
checkUpdate(false);
