/* DenkIA Overlay — Dual Transport (Native Android Bridge + 5G EMQX WSS MQTT)
 * Zero credentials are stored in source code. User configures them strictly on-device in localStorage.
 */
(function () {
  'use strict';

  const CFG_KEY = 'denkia_pihole_cfg_v1';
  const UI_KEY = 'denkia_pihole_ui_v2';
  const DEFAULT_ORDER = ['sanca', 'spot', 'pihole', 'media'];
  const CARD_LABELS = { sanca: 'Sanca', spot: 'Spot', pihole: 'Pi-hole DNS', media: 'DenkIA & TV LG' };

  const DEFAULT_CFG = {
    s3Ip: '192.168.3.28',
    c3Ip: '192.168.3.29',
    s3User: 'admin',
    s3Pass: '',
    mqttHost: '',
    mqttPort: '8084',
    mqttPath: '/mqtt',
    mqttUser: '',
    mqttPass: '',
    s3Topic: 'tasmota_8A8594',
    c3Topic: 'tasmota_E2F028'
  };
  const DEFAULT_UI = {
    enabled: true,
    collapsed: false,
    editing: false,
    pos: 'top',     // 'top' | 'bottom'
    size: 'md',     // 'sm' | 'md' | 'lg'
    cols: 1,        // 1 | 2
    showKpis: true,
    order: DEFAULT_ORDER.slice(),
    hidden: []
  };

  let cfg = loadCfg();
  let ui = loadUi();
  let state = {
    mode: 'off', // 'lan' | 'mqtt' | 'off'
    rttMs: 0,
    lastErr: '',
    active: true,
    total: 0,
    blocked: 0,
    domains: 0,
    c3Online: false,
    c3Temp: '',
    s3Temp: '',
    c3P1: false,
    c3P2: false,
    tvOn: false,
    pcOn: false,
    pcMac: '',
    pcBcast: '255.255.255.255',
    lockUntil: 0
  };
  let toastTimer = null;
  let mqttWs = null;
  let mqttReady = false;
  let mqttPingTimer = null;

  /* ---- Intercept native window.__tasCb for dk_ callbacks ---- */
  const dkCbs = {};
  let dkCbSeq = 0;
  function hookBridgeCallback() {
    if (window.__dkCbHooked) return;
    const orig = window.__tasCb;
    window.__tasCb = function (id, ok, b64) {
      if (typeof id === 'string' && id.indexOf('dk_') === 0) {
        const entry = dkCbs[id];
        if (!entry) return;
        delete dkCbs[id];
        clearTimeout(entry.tid);
        let txt = '';
        try {
          txt = new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
        } catch (e) {
          txt = String(b64 || '');
        }
        if (ok) entry.resolve(txt);
        else entry.reject(new Error(txt || 'bridge_error'));
        return;
      }
      if (typeof orig === 'function') return orig.apply(this, arguments);
    };
    window.__dkCbHooked = true;
  }

  function syncNativeAuth() {
    try {
      if (!window.Tasmota || !window.Tasmota.setAuth) return;
      const map = {};
      const defPw = localStorage.getItem('tas_pw') || (document.getElementById('pw') ? document.getElementById('pw').value : '') || '';
      if (defPw) map['*'] = defPw;
      try {
        const devs = JSON.parse(localStorage.getItem('tas_devs') || '[]');
        if (Array.isArray(devs)) {
          devs.forEach(d => {
            if (d && d.pw && d.ip) {
              const h = String(d.ip).replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
              if (h) map[h] = d.pw;
            }
          });
        }
      } catch (e) {}
      const s3p = cfg.s3Pass || defPw;
      if (s3p && cfg.s3Ip) map[cfg.s3Ip] = s3p;
      window.Tasmota.setAuth(JSON.stringify(map));
    } catch (e) {}
  }

  function hookSyncAuth() {
    if (window.__dkAuthHooked || typeof window.syncAuth !== 'function') return;
    const orig = window.syncAuth;
    window.syncAuth = function () {
      const res = orig.apply(this, arguments);
      syncNativeAuth();
      return res;
    };
    window.__dkAuthHooked = true;
  }

  function loadCfg() {
    try { return Object.assign({}, DEFAULT_CFG, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch (e) { return Object.assign({}, DEFAULT_CFG); }
  }
  function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }
  function loadUi() {
    try {
      const raw = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
      const out = Object.assign({}, DEFAULT_UI, raw);
      if (!['top', 'bottom'].includes(out.pos)) out.pos = 'top';
      if (!['sm', 'md', 'lg'].includes(out.size)) out.size = 'md';
      out.cols = (Number(out.cols) === 2) ? 2 : 1;
      out.enabled = out.enabled !== false;
      out.showKpis = out.showKpis !== false;
      out.editing = false;
      out.order = Array.isArray(raw.order) ? raw.order.filter(id => DEFAULT_ORDER.includes(id)) : DEFAULT_ORDER.slice();
      out.hidden = Array.isArray(raw.hidden) ? raw.hidden.filter(id => DEFAULT_ORDER.includes(id)) : [];
      DEFAULT_ORDER.forEach(id => {
        if (!out.order.includes(id) && !out.hidden.includes(id)) out.order.push(id);
      });
      return out;
    } catch (e) { return Object.assign({}, DEFAULT_UI, { order: DEFAULT_ORDER.slice(), hidden: [] }); }
  }
  function saveUi() {
    const cp = Object.assign({}, ui, { editing: false });
    try { localStorage.setItem(UI_KEY, JSON.stringify(cp)); } catch (e) {}
  }

  function haptic() { try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {} }
  function toast(msg) {
    const el = document.getElementById('dkToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
  }
  function fmtK(n) {
    n = Number(n || 0);
    return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  }
  function authHdr() {
    if (!cfg.s3Pass) return {};
    try { return { Authorization: 'Basic ' + btoa((cfg.s3User || 'admin') + ':' + cfg.s3Pass) }; }
    catch (e) { return {}; }
  }

  function nativeGet(url, timeoutMs) {
    const ms = timeoutMs || 3500;
    if (window.Tasmota && typeof window.Tasmota.get === 'function') {
      hookBridgeCallback();
      return new Promise((resolve, reject) => {
        const id = 'dk_' + (++dkCbSeq);
        const tid = setTimeout(() => {
          if (dkCbs[id]) { delete dkCbs[id]; reject(new Error('timeout')); }
        }, ms);
        dkCbs[id] = { resolve, reject, tid };
        try { window.Tasmota.get(url, id); }
        catch (e) { clearTimeout(tid); delete dkCbs[id]; reject(e); }
      });
    }
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, { cache: 'no-store', headers: authHdr(), signal: ctrl.signal })
      .then(res => {
        clearTimeout(tid);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .catch(e => { clearTimeout(tid); throw e; });
  }

  function nativePost(url, jsonBody, timeoutMs) {
    const ms = timeoutMs || 3500;
    if (window.Tasmota && typeof window.Tasmota.post === 'function') {
      hookBridgeCallback();
      return new Promise((resolve, reject) => {
        const id = 'dk_' + (++dkCbSeq);
        const tid = setTimeout(() => {
          if (dkCbs[id]) { delete dkCbs[id]; reject(new Error('timeout')); }
        }, ms);
        dkCbs[id] = { resolve, reject, tid };
        try { window.Tasmota.post(url, jsonBody, id); }
        catch (e) { clearTimeout(tid); delete dkCbs[id]; reject(e); }
      });
    }
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr()),
      body: jsonBody,
      signal: ctrl.signal
    })
      .then(res => {
        clearTimeout(tid);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .catch(e => { clearTimeout(tid); throw e; });
  }

  /* ---- Minimal MQTT 3.1.1 over WSS (5G / away-from-home fallback) ---- */
  function encStr(s) {
    const b = new TextEncoder().encode(s);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xff;
    out[1] = b.length & 0xff;
    out.set(b, 2);
    return out;
  }
  function encRemLen(n) {
    const out = [];
    do {
      let d = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) d |= 0x80;
      out.push(d);
    } while (n > 0);
    return new Uint8Array(out);
  }
  function concatU8(arr) {
    let tot = 0;
    arr.forEach(a => tot += a.length);
    const out = new Uint8Array(tot);
    let off = 0;
    arr.forEach(a => { out.set(a, off); off += a.length; });
    return out;
  }
  function ensureMqtt() {
    if (!cfg.mqttHost) return false;
    if (mqttWs && (mqttWs.readyState === 0 || mqttWs.readyState === 1)) return mqttReady;
    try {
      const url = `wss://${cfg.mqttHost.trim()}:${cfg.mqttPort || '8084'}${cfg.mqttPath || '/mqtt'}`;
      mqttWs = new WebSocket(url, ['mqtt']);
      mqttWs.binaryType = 'arraybuffer';
      mqttWs.onopen = () => {
        const cid = 'denkia-' + Math.random().toString(16).slice(2, 10);
        const flags = (cfg.mqttUser ? 0x80 : 0) | (cfg.mqttPass ? 0x40 : 0) | 0x02;
        const vh = concatU8([encStr('MQTT'), new Uint8Array([4, flags, 0, 60])]);
        const plParts = [encStr(cid)];
        if (cfg.mqttUser) plParts.push(encStr(cfg.mqttUser));
        if (cfg.mqttPass) plParts.push(encStr(cfg.mqttPass));
        const body = concatU8([vh, concatU8(plParts)]);
        mqttWs.send(concatU8([new Uint8Array([0x10]), encRemLen(body.length), body]));
      };
      mqttWs.onmessage = ev => {
        const u = new Uint8Array(ev.data);
        if (u[0] === 0x20 && u[3] === 0) {
          mqttReady = true;
          clearInterval(mqttPingTimer);
          mqttPingTimer = setInterval(() => {
            if (mqttWs && mqttWs.readyState === 1) mqttWs.send(new Uint8Array([0xc0, 0x00]));
          }, 30000);
          if (state.mode === 'off') { state.mode = 'mqtt'; render(); }
        }
      };
      mqttWs.onclose = () => { mqttReady = false; clearInterval(mqttPingTimer); };
      mqttWs.onerror = () => { mqttReady = false; };
    } catch (e) { mqttReady = false; }
    return mqttReady;
  }
  function mqttPub(topic, payload) {
    if (!ensureMqtt() || !mqttWs || mqttWs.readyState !== 1) return false;
    const body = concatU8([encStr(topic), new TextEncoder().encode(payload)]);
    mqttWs.send(concatU8([new Uint8Array([0x30]), encRemLen(body.length), body]));
    return true;
  }

  /* ---- API ---- */
  async function s3Api(params, timeoutMs) {
    if (cfg.s3Pass) syncNativeAuth();
    const qs = new URLSearchParams(params || {}).toString();
    const t0 = performance.now();
    const txt = await nativeGet(`http://${cfg.s3Ip}/pihole/api?${qs}`, timeoutMs || 6000);
    state.rttMs = Math.round(performance.now() - t0);
    state.mode = 'lan';
    state.lastErr = '';
    return JSON.parse(txt);
  }

  async function pollC3() {
    try {
      const txt = await nativeGet(`http://${cfg.c3Ip}/cm?cmnd=Power0`, 1800);
      const j = JSON.parse(txt);
      if (j && typeof j === 'object') {
        state.c3Online = true;
        if (Date.now() >= state.lockUntil) {
          if ('POWER1' in j) state.c3P1 = (String(j.POWER1).toUpperCase() === 'ON');
          if ('POWER2' in j) state.c3P2 = (String(j.POWER2).toUpperCase() === 'ON');
          render();
        }
      }
    } catch (e) {
      state.c3Online = false;
    }
  }

  async function pollStats() {
    try {
      const d = await s3Api({ action: 'mini' }, 6000);
      if (d && d.ok) {
        if (Date.now() >= state.lockUntil) {
          if (!state.c3Online) {
            state.c3P1 = Boolean(d.c3_p1);
            state.c3P2 = Boolean(d.c3_p2);
          }
          state.active = Boolean(d.active);
        }
        state.total = Number(d.total || 0);
        state.blocked = Number(d.blocked || 0);
        state.domains = Number(d.domains_total || 0);
        if (d.c3_online) state.c3Online = true;
        const s3t = d.s3_temp != null ? d.s3_temp : (d.sys && d.sys.temp_c);
        const c3t = d.c3_temp != null ? d.c3_temp : (d.c3_sys && d.c3_sys.temp_c);
        state.s3Temp = s3t != null ? Number(s3t).toFixed(1) + '°C' : '';
        state.c3Temp = c3t != null ? Number(c3t).toFixed(1) + '°C' : '';
        const devs = d.wol_devices || [];
        const st = d.wol_status || {};
        const dk = devs.find(x => String(x.name || '').toUpperCase() === 'DENKIA') || devs[0];
        const tv = devs.find(x => String(x.name || '').toUpperCase() === 'TV_LG');
        state.pcOn = dk ? Boolean(st[(dk.ip || '').trim()]) : false;
        if (dk && dk.mac) { state.pcMac = dk.mac; state.pcBcast = dk.bcast || '255.255.255.255'; }
        state.tvOn = tv ? Boolean(st[(tv.ip || '').trim()]) : false;
        render();
        return true;
      }
    } catch (e) {
      const em = String((e && e.message) || e);
      state.lastErr = em.slice(0, 160);
      if (/401|unauth/i.test(em)) {
        state.mode = 'auth';
      } else if (cfg.mqttHost) {
        ensureMqtt();
        state.mode = mqttReady ? 'mqtt' : 'off';
      } else {
        state.mode = 'off';
      }
      render();
    }
    return false;
  }

  async function toggleRelay(idx) {
    haptic();
    if (idx === 1) state.c3P1 = !state.c3P1; else state.c3P2 = !state.c3P2;
    state.lockUntil = Date.now() + 1400;
    render();
    const lbl = idx === 1 ? 'Sanca' : 'Spot';
    try {
      const txt = await nativeGet(`http://${cfg.c3Ip}/cm?cmnd=Power${idx}%20Toggle`, 1500);
      const j = JSON.parse(txt);
      const k = 'POWER' + idx;
      if (j && j[k]) {
        if (idx === 1) state.c3P1 = (String(j[k]).toUpperCase() === 'ON');
        else state.c3P2 = (String(j[k]).toUpperCase() === 'ON');
      }
      state.c3Online = true;
      state.lockUntil = 0;
      render();
      try { if (typeof window.refreshAllDevs === 'function') window.refreshAllDevs(); } catch (e) {}
      toast(`${lbl}: ${(idx === 1 ? state.c3P1 : state.c3P2) ? 'ON' : 'OFF'} (LAN)`);
      return;
    } catch (e) {}
    try {
      const r2 = await s3Api({ action: 'device_cmd', target: 'c3', cmd: 'p' + idx }, 2500);
      if (r2 && typeof r2.on === 'boolean') {
        if (idx === 1) state.c3P1 = r2.on; else state.c3P2 = r2.on;
      }
      render();
      try { if (typeof window.refreshAllDevs === 'function') window.refreshAllDevs(); } catch (e) {}
      toast((r2 && r2.msg) || `${lbl} alternado`);
      return;
    } catch (e) {}
    if (mqttPub(`cmnd/${cfg.c3Topic}/POWER${idx}`, 'TOGGLE')) toast(`${lbl}: enviado via 5G MQTT`);
    else toast(`${lbl}: offline (verifique Settings › Pi-hole)`);
  }

  async function togglePihole(pauseMin) {
    haptic();
    state.active = pauseMin ? false : !state.active;
    state.lockUntil = Date.now() + 1400;
    render();
    try {
      await s3Api(pauseMin ? { action: 'toggle', pause: String(pauseMin) } : { action: 'toggle' }, 3000);
      toast(pauseMin ? `Pi-hole pausado (${pauseMin}m)` : (state.active ? 'Pi-hole ATIVO' : 'Pi-hole DESATIVADO'));
    } catch (e) {
      const ok = mqttPub(`cmnd/${cfg.s3Topic}/PiHole`, pauseMin ? `pause ${pauseMin}` : 'toggle');
      toast(ok ? 'Pi-hole: enviado via 5G MQTT' : 'ESP32-S3 offline');
    }
  }

  async function tvAct(cmd) {
    haptic();
    try {
      const r = await s3Api({ action: 'tv_cmd', cmd }, 3000);
      toast((r && r.msg) || ('TV_LG: ' + cmd));
    } catch (e) {
      const ok = mqttPub(`pc/${cfg.s3Topic}/TV_LG/power`, cmd);
      toast(ok ? `TV_LG ${cmd} (5G MQTT)` : 'Sem conexão');
    }
  }

  async function pcAct(cmd) {
    haptic();
    if (cmd === 'ON') {
      if (state.pcMac) {
        try {
          const r = await s3Api({ action: 'wol_wake', mac: state.pcMac, bcast: state.pcBcast || '255.255.255.255' }, 3000);
          toast((r && r.msg) || 'Wake-on-LAN enviado!');
          return;
        } catch (e) {}
      }
      const ok = mqttPub(`cmnd/${cfg.s3Topic}/PiHole`, 'wol DenkIA');
      toast(ok ? 'WoL enviado via 5G MQTT' : 'ESP32-S3 offline (sem MAC carregado)');
    } else {
      try { await s3Api({ action: 'wol_shutdown', name: 'DenkIA', mode: 'OFF' }, 3000); toast('Desligando DenkIA...'); }
      catch (e) { mqttPub(`pc/${cfg.s3Topic}/DenkIA/power`, 'OFF'); toast('OFF enviado via 5G MQTT'); }
    }
  }

  /* ---- Module positioning & customization ---- */
  function placeModule() {
    const root = document.getElementById('dkRoot');
    const main = document.querySelector('main') || document.body;
    if (!root || !main) return;
    if (ui.pos === 'bottom') {
      const setCard = document.getElementById('settingsCard');
      if (setCard && setCard.parentNode === main) main.insertBefore(root, setCard);
      else main.appendChild(root);
    } else {
      const topTitle = main.querySelector('.apptitle');
      if (topTitle && topTitle.parentNode === main) main.insertBefore(root, topTitle.nextSibling);
      else main.insertBefore(root, main.firstChild);
    }
  }

  function moveCard(cid, dir) {
    const i = ui.order.indexOf(cid);
    const ni = i + dir;
    if (i < 0 || ni < 0 || ni >= ui.order.length) return;
    const t = ui.order[i]; ui.order[i] = ui.order[ni]; ui.order[ni] = t;
    saveUi(); render();
  }
  function hideCard(cid) {
    ui.order = ui.order.filter(x => x !== cid);
    if (!ui.hidden.includes(cid)) ui.hidden.push(cid);
    saveUi(); render();
  }
  function restoreCard(cid) {
    ui.hidden = ui.hidden.filter(x => x !== cid);
    if (!ui.order.includes(cid)) ui.order.push(cid);
    saveUi(); render();
  }
  function resetLayout() {
    ui.pos = 'top'; ui.size = 'md'; ui.cols = 1; ui.showKpis = true;
    ui.order = DEFAULT_ORDER.slice(); ui.hidden = [];
    saveUi(); placeModule(); syncSettingsForm(); render();
    toast('Layout Pi-hole restaurado!');
  }

  const DK_UPD_API = 'https://api.github.com/repos/krs-13/denkia-tasmota-pihole/releases/latest';
  let dkLatest = null;

  async function checkDenkiaUpdate(manual) {
    const stEl = document.getElementById('dkSetStatus');
    const bar = document.getElementById('dkUpdBar');
    const txt = document.getElementById('dkUpdTxt');
    try {
      let curCode = 0;
      let curVer = '';
      if (window.Tasmota && window.Tasmota.appInfo) {
        const info = JSON.parse(window.Tasmota.appInfo() || '{}');
        curCode = Number(info.code || 0);
        curVer = info.version || '';
      }
      if (manual && stEl) stEl.textContent = 'Verificando atualizações no GitHub...';
      const raw = await nativeGet(DK_UPD_API, 10000);
      const rel = JSON.parse(raw || '{}');
      if (!rel || !rel.tag_name) throw new Error('sem release');
      const mc = String(rel.body || '').match(/versionCode:\s*(\d+)/);
      const rCode = mc ? Number(mc[1]) : 0;
      const rName = rel.name || rel.tag_name;
      const apk = (rel.assets || []).find(a => /\.apk$/i.test(a.name));
      dkLatest = { code: rCode, name: rName, apk };
      if (rCode > curCode && apk) {
        if (txt) txt.textContent = `Nova versão: ${rName}`;
        if (bar) bar.classList.add('show');
        if (stEl && manual) stEl.textContent = `Atualização disponível: ${rName} (atual: ${curVer || curCode}).`;
        if (manual) toast(`Nova versão disponível: ${rName}`);
      } else {
        if (bar) bar.classList.remove('show');
        if (stEl && manual) stEl.textContent = `Você já está na última versão (${curVer || rName}).`;
        if (manual) toast('DenkIA já está atualizado!');
      }
    } catch (e) {
      if (manual && stEl) stEl.textContent = 'Falha ao checar GitHub: ' + String((e && e.message) || e).slice(0, 60);
    }
  }

  function triggerNativeUpdate() {
    try {
      if (typeof openSheet === 'function' && typeof checkUpdate === 'function') {
        openSheet('about');
        setTimeout(() => { try { checkUpdate(); } catch (e) {} }, 250);
        return;
      }
      if (typeof checkUpdate === 'function') { checkUpdate(); return; }
    } catch (e) {}
    if (dkLatest && dkLatest.apk && dkLatest.apk.browser_download_url) {
      try {
        if (window.Tasmota && window.Tasmota.openUrl) { window.Tasmota.openUrl(dkLatest.apk.browser_download_url); return; }
      } catch (e) {}
      window.open(dkLatest.apk.browser_download_url, '_blank');
    }
  }

  function openExternalPihole() {
    const url = `http://${cfg.s3Ip}/pihole`;
    try {
      if (window.Tasmota && window.Tasmota.openBrowser) { window.Tasmota.openBrowser(url); return; }
      if (window.Tasmota && window.Tasmota.openUrl) { window.Tasmota.openUrl(url); return; }
    } catch (e) {}
    window.open(url, '_blank');
  }
  function openWeb() {
    const bg = document.getElementById('dkWebBg');
    const fr = document.getElementById('dkWebFrame');
    fr.src = `http://${cfg.s3Ip}/pihole`;
    bg.classList.add('open');
  }
  function closeWeb() { document.getElementById('dkWebBg').classList.remove('open'); }

  function openPiholeSettings() {
    try { if (typeof toggleMenu === 'function') toggleMenu(false); } catch (e) {}
    try { if (typeof openSheet === 'function') openSheet('settings'); } catch (e) {}
    setTimeout(() => {
      syncSettingsForm();
      const box = document.getElementById('dkSetBox');
      if (box) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  }

  function syncSettingsForm() {
    const g = id => document.getElementById(id);
    if (!g('dkSetEn')) return;
    g('dkSetEn').checked = ui.enabled;
    g('dkSetKpi').checked = ui.showKpis;
    g('dkSetPos').value = ui.pos;
    g('dkSetSize').value = ui.size;
    g('dkSetCols').value = String(ui.cols);
    g('dkSetS3').value = cfg.s3Ip;
    g('dkSetC3').value = cfg.c3Ip;
    g('dkSetS3User').value = cfg.s3User;
    g('dkSetS3Pass').value = cfg.s3Pass;
    g('dkSetMqHost').value = cfg.mqttHost;
    g('dkSetMqPort').value = cfg.mqttPort;
    g('dkSetMqUser').value = cfg.mqttUser;
    g('dkSetMqPass').value = cfg.mqttPass;
  }

  async function saveFromSettings(testAfter) {
    const g = id => document.getElementById(id);
    ui.enabled = g('dkSetEn').checked;
    ui.showKpis = g('dkSetKpi').checked;
    ui.pos = g('dkSetPos').value === 'bottom' ? 'bottom' : 'top';
    ui.size = ['sm', 'md', 'lg'].includes(g('dkSetSize').value) ? g('dkSetSize').value : 'md';
    ui.cols = Number(g('dkSetCols').value) === 2 ? 2 : 1;
    cfg.s3Ip = (g('dkSetS3').value || '192.168.3.28').trim();
    cfg.c3Ip = (g('dkSetC3').value || '192.168.3.29').trim();
    cfg.s3User = (g('dkSetS3User').value || 'admin').trim();
    cfg.s3Pass = g('dkSetS3Pass').value || '';
    cfg.mqttHost = (g('dkSetMqHost').value || '').trim();
    cfg.mqttPort = (g('dkSetMqPort').value || '8084').trim();
    cfg.mqttUser = (g('dkSetMqUser').value || '').trim();
    cfg.mqttPass = g('dkSetMqPass').value || '';
    saveCfg(); saveUi(); syncNativeAuth(); placeModule(); render();
    if (mqttWs) { try { mqttWs.close(); } catch (e) {} mqttWs = null; }
    const stEl = g('dkSetStatus');
    if (testAfter) {
      if (stEl) stEl.textContent = 'Testando conexão com ' + cfg.s3Ip + '...';
      const ok = await pollStats();
      if (stEl) stEl.textContent = ok
        ? `OK! Conectado em LAN (${state.rttMs} ms) • ${fmtK(state.domains)} domínios`
        : `Falhou LAN (${state.lastErr || 'sem resposta'}). ${cfg.mqttHost ? 'Usando fallback 5G MQTT.' : 'Configure EMQX ou verifique senha/Wi-Fi.'}`;
    } else {
      toast('Opções do Pi-hole salvas!');
      pollStats();
    }
  }

  function iconSvg(kind) {
    if (kind === 'bulb') return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18h6M10 22h4M12 2a7 7 0 00-4 12.7c.7.6 1 1.3 1 2.3h6c0-1 .3-1.7 1-2.3A7 7 0 0012 2z"/></svg>';
    if (kind === 'shield') return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
    return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v10M18.4 6.6a9 9 0 11-12.8 0"/></svg>';
  }

  function cardHtml(cid, idx, total) {
    const disUp = idx === 0 ? 'disabled' : '';
    const disDn = idx === total - 1 ? 'disabled' : '';
    const editCtrls = `<div class="dk-cedit">` +
      `<button type="button" class="dk-mbtn" data-dk-mv="${cid}:-1" ${disUp}>▲</button>` +
      `<button type="button" class="dk-mbtn" data-dk-mv="${cid}:1" ${disDn}>▼</button>` +
      `<button type="button" class="dk-mbtn rem" data-dk-hide="${cid}">✕</button>` +
      `</div>`;
    if (cid === 'sanca') {
      return `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Sanca</span><span class="dk-tag">C3</span></div><div class="dk-sub">${state.c3Temp ? state.c3Temp + ' • ' : ''}Relé 1</div>${editCtrls}</div><button type="button" class="dk-tgl ${state.c3P1 ? 'on' : ''}" data-dk="p1">${iconSvg('bulb')}</button></div>`;
    }
    if (cid === 'spot') {
      return `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Spot</span><span class="dk-tag">C3</span></div><div class="dk-sub">Relé 2</div>${editCtrls}</div><button type="button" class="dk-tgl ${state.c3P2 ? 'on' : ''}" data-dk="p2">${iconSvg('bulb')}</button></div>`;
    }
    if (cid === 'pihole') {
      return `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Pi-hole DNS</span><span class="dk-tag g">S3</span></div><div class="dk-sub">${state.s3Temp ? state.s3Temp + ' • ' : ''}${fmtK(state.domains)} domínios</div><div class="dk-quick"><button type="button" class="dk-q" data-dk="pause5">5m</button><button type="button" class="dk-q" data-dk="pause15">15m</button><button type="button" class="dk-q" data-dk="pause60">1h</button></div>${editCtrls}</div><button type="button" class="dk-tgl ${state.active ? 'on g' : ''}" data-dk="pih">${iconSvg('shield')}</button></div>`;
    }
    return `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">DenkIA &amp; TV LG</span><span class="dk-tag p">WoL</span></div><div class="dk-sub">PC ${state.pcOn ? 'ON' : 'OFF'} • TV ${state.tvOn ? 'ON' : 'Standby'}</div><div class="dk-quick"><button type="button" class="dk-q" data-dk="pcOn">PC ON</button><button type="button" class="dk-q" data-dk="pcOff">PC OFF</button><button type="button" class="dk-q" data-dk="tvOn">TV ON</button><button type="button" class="dk-q" data-dk="tvOff">TV OFF</button><button type="button" class="dk-q" data-dk="volDown">-</button><button type="button" class="dk-q" data-dk="mute">Mudo</button><button type="button" class="dk-q" data-dk="volUp">+</button></div>${editCtrls}</div></div>`;
  }

  function render() {
    const root = document.getElementById('dkRoot');
    if (!root) return;
    root.classList.toggle('dk-hidden', !ui.enabled);
    root.classList.toggle('collapsed', !!ui.collapsed);
    root.classList.toggle('editing', !!ui.editing);
    root.setAttribute('data-sz', ui.size);

    const badge = document.getElementById('dkBadge');
    badge.className = 'dk-badge ' + state.mode;
    badge.textContent = state.mode === 'lan'
      ? `LAN • ${state.rttMs}ms`
      : (state.mode === 'mqtt' ? '5G MQTT' : (state.mode === 'auth' ? '🔑 Senha S3' : 'Offline'));
    const errEl = document.getElementById('dkErr');
    if (errEl) {
      const showErr = (state.mode === 'off' || state.mode === 'auth') && !!state.lastErr;
      errEl.classList.toggle('show', showErr);
      errEl.textContent = showErr ? `S3 (${cfg.s3Ip}): ${state.lastErr}` : '';
    }

    const editBtn = document.getElementById('dkBtnEdit');
    if (editBtn) editBtn.classList.toggle('active', !!ui.editing);

    const kpis = document.getElementById('dkKpis');
    if (kpis) kpis.classList.toggle('dk-hide', !ui.showKpis);
    const pct = state.total > 0 ? ((state.blocked / state.total) * 100).toFixed(1) + '%' : '0%';
    document.getElementById('dkKTotal').textContent = fmtK(state.total);
    document.getElementById('dkKBlk').textContent = fmtK(state.blocked);
    document.getElementById('dkKPct').textContent = pct;
    document.getElementById('dkKDom').textContent = fmtK(state.domains);

    document.querySelectorAll('[data-dk-pos]').forEach(b => b.classList.toggle('active', b.dataset.dkPos === ui.pos));
    document.querySelectorAll('[data-dk-sz]').forEach(b => b.classList.toggle('active', b.dataset.dkSz === ui.size));
    document.querySelectorAll('[data-dk-cols]').forEach(b => b.classList.toggle('active', Number(b.dataset.dkCols) === ui.cols));
    const kb = document.getElementById('dkKpiTgl');
    if (kb) kb.classList.toggle('active', !!ui.showKpis);

    const cardsEl = document.getElementById('dkCards');
    cardsEl.setAttribute('data-cols', String(ui.cols));
    cardsEl.innerHTML = ui.order.map((cid, i) => cardHtml(cid, i, ui.order.length)).join('');

    const hWrap = document.getElementById('dkHiddenChips');
    if (hWrap) {
      hWrap.classList.toggle('has', ui.hidden.length > 0);
      hWrap.innerHTML = ui.hidden.length
        ? '<span>Ocultos:</span>' + ui.hidden.map(cid => `<button type="button" class="dk-mbtn" data-dk-rest="${cid}">+ ${CARD_LABELS[cid] || cid}</button>`).join('')
        : '';
    }
  }

  function mountSettingsSection() {
    const sb = document.getElementById('settingsBody');
    if (!sb || document.getElementById('dkSetBox')) return;
    const box = document.createElement('div');
    box.id = 'dkSetBox';
    box.className = 'dk-set-box';
    box.innerHTML =
      `<h3><span>DenkIA • Pi-hole</span><button type="button" class="dk-btn amber" id="dkSetOpenWeb">Abrir /pihole</button></h3>` +
      `<label class="dk-set-row"><span>Mostrar módulo na tela inicial</span><input type="checkbox" id="dkSetEn" style="width:20px;height:20px"></label>` +
      `<label class="dk-set-row"><span>Mostrar faixa de KPIs</span><input type="checkbox" id="dkSetKpi" style="width:20px;height:20px"></label>` +
      `<div class="dk-set-grid">` +
      `<label class="dk-field">Posição<select id="dkSetPos"><option value="top">Topo da tela</option><option value="bottom">Abaixo dos switches</option></select></label>` +
      `<label class="dk-field">Tamanho<select id="dkSetSize"><option value="sm">Pequeno (P)</option><option value="md">Médio (M)</option><option value="lg">Grande (G)</option></select></label>` +
      `</div>` +
      `<label class="dk-field">Colunas dos cards<select id="dkSetCols"><option value="1">1 coluna (lista)</option><option value="2">2 colunas (compacto)</option></select></label>` +
      `<div class="dk-set-grid">` +
      `<label class="dk-field">IP ESP32-S3 (Pi-hole)<input id="dkSetS3" placeholder="192.168.3.28"></label>` +
      `<label class="dk-field">IP ESP32-C3 (Relés)<input id="dkSetC3" placeholder="192.168.3.29"></label>` +
      `</div>` +
      `<div class="dk-set-grid">` +
      `<label class="dk-field">Usuário S3<input id="dkSetS3User" placeholder="admin"></label>` +
      `<label class="dk-field">Senha Web S3 (opcional)<input id="dkSetS3Pass" type="password" placeholder="vazio = sem senha"></label>` +
      `</div>` +
      `<div style="font-size:.72rem;color:#9ca3af;margin-top:2px">Fallback 5G (EMQX Cloud WSS — fica salvo só neste celular)</div>` +
      `<div class="dk-set-grid">` +
      `<label class="dk-field">EMQX Host<input id="dkSetMqHost" placeholder="xxxx.emqxsl.com"></label>` +
      `<label class="dk-field">Porta WSS<input id="dkSetMqPort" placeholder="8084"></label>` +
      `</div>` +
      `<div class="dk-set-grid">` +
      `<label class="dk-field">EMQX Usuário<input id="dkSetMqUser"></label>` +
      `<label class="dk-field">EMQX Senha<input id="dkSetMqPass" type="password"></label>` +
      `</div>` +
      `<div id="dkSetStatus" style="font-size:.74rem;color:#9ca3af"></div>` +
      `<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:2px">` +
      `<button type="button" class="dk-btn amber" id="dkSetSave">Salvar</button>` +
      `<button type="button" class="dk-btn" id="dkSetTest">Testar Conexão</button>` +
      `<button type="button" class="dk-btn" id="dkSetUpd">Verificar Atualização</button>` +
      `<button type="button" class="dk-btn" id="dkSetExt">Navegador</button>` +
      `</div>`;

    const closeBtn = sb.querySelector('.setclose');
    if (closeBtn) sb.insertBefore(box, closeBtn);
    else sb.appendChild(box);

    document.getElementById('dkSetSave').addEventListener('click', () => saveFromSettings(false));
    document.getElementById('dkSetTest').addEventListener('click', () => saveFromSettings(true));
    document.getElementById('dkSetUpd').addEventListener('click', () => { checkDenkiaUpdate(true); triggerNativeUpdate(); });
    document.getElementById('dkSetOpenWeb').addEventListener('click', openWeb);
    document.getElementById('dkSetExt').addEventListener('click', openExternalPihole);
    syncSettingsForm();
  }

  function mountMenuShortcut() {
    const menu = document.getElementById('menu');
    if (!menu || document.getElementById('dkMenuBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'dkMenuBtn';
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg> Pi-hole &amp; DenkIA <span style="opacity:.6;font-weight:400;font-size:.8em">ajustes</span>';
    btn.addEventListener('click', openPiholeSettings);
    const closeBtn = menu.querySelector('.mn-close');
    if (closeBtn) menu.insertBefore(btn, closeBtn);
    else menu.appendChild(btn);
  }

  function mount() {
    hookBridgeCallback();
    hookSyncAuth();
    syncNativeAuth();

    const wrap = document.createElement('section');
    wrap.id = 'dkRoot';
    wrap.className = 'dk-wrap';
    wrap.setAttribute('data-sz', ui.size);
    wrap.innerHTML =
      `<div class="dk-head" id="dkHead">` +
        `<div class="dk-title"><span>DenkIA • Pi-hole</span><span class="dk-badge off" id="dkBadge">...</span></div>` +
        `<div class="dk-hbtns">` +
          `<button type="button" class="dk-btn" id="dkBtnEdit" title="Mover e ajustar">✎ Ajustar</button>` +
          `<button type="button" class="dk-btn amber" id="dkBtnWeb">/pihole</button>` +
          `<button type="button" class="dk-btn" id="dkBtnCfg">⚙</button>` +
        `</div>` +
      `</div>` +
      `<div class="dk-upd-bar" id="dkUpdBar"><span id="dkUpdTxt">Nova versão disponível</span><button type="button" class="dk-btn amber" id="dkUpdNow">Atualizar</button></div>` +
      `<div class="dk-editbar" id="dkEditBar">` +
        `<span class="dk-seg"><button type="button" data-dk-pos="top">▲ Topo</button><button type="button" data-dk-pos="bottom">▼ Abaixo</button></span>` +
        `<span class="dk-seg"><button type="button" data-dk-sz="sm">P</button><button type="button" data-dk-sz="md">M</button><button type="button" data-dk-sz="lg">G</button></span>` +
        `<span class="dk-seg"><button type="button" data-dk-cols="1">1 col</button><button type="button" data-dk-cols="2">2 cols</button></span>` +
        `<button type="button" class="dk-btn" id="dkKpiTgl">KPIs</button>` +
        `<button type="button" class="dk-btn" id="dkResetBtn">↺ Padrão</button>` +
        `<div class="dk-hidden-chips" id="dkHiddenChips"></div>` +
      `</div>` +
      `<div class="dk-body">` +
        `<div class="dk-err" id="dkErr"></div>` +
        `<div class="dk-kpis" id="dkKpis">` +
          `<div class="dk-kpi"><div class="l">Consultas</div><div class="v" id="dkKTotal">0</div></div>` +
          `<div class="dk-kpi"><div class="l">Bloq.</div><div class="v a" id="dkKBlk">0</div></div>` +
          `<div class="dk-kpi"><div class="l">Taxa</div><div class="v g" id="dkKPct">0%</div></div>` +
          `<div class="dk-kpi"><div class="l">Lista</div><div class="v b" id="dkKDom">0</div></div>` +
        `</div>` +
        `<div class="dk-cards" id="dkCards" data-cols="1"></div>` +
      `</div>`;

    document.body.appendChild(wrap);
    placeModule();

    document.body.insertAdjacentHTML('beforeend',
      `<div class="dk-web-bg" id="dkWebBg">` +
        `<div class="dk-web-bar">` +
          `<span>DenkIA • /pihole</span>` +
          `<div style="display:flex;gap:6px">` +
            `<button type="button" class="dk-btn" id="dkWebExt">Externo</button>` +
            `<button type="button" class="dk-btn amber" id="dkWebClose">← Voltar</button>` +
          `</div>` +
        `</div>` +
        `<iframe class="dk-web-frame" id="dkWebFrame"></iframe>` +
      `</div>` +
      `<div class="dk-toast" id="dkToast"></div>`
    );

    mountSettingsSection();
    mountMenuShortcut();

    document.getElementById('dkHead').addEventListener('click', e => {
      if (e.target.closest('#dkBadge') && state.mode === 'auth') { openPiholeSettings(); return; }
      if (e.target.closest('button')) return;
      ui.collapsed = !ui.collapsed; saveUi(); render();
    });
    document.getElementById('dkBtnEdit').addEventListener('click', () => {
      ui.editing = !ui.editing;
      if (ui.editing) ui.collapsed = false;
      render();
    });
    document.getElementById('dkBtnWeb').addEventListener('click', openWeb);
    document.getElementById('dkBtnCfg').addEventListener('click', openPiholeSettings);
    document.getElementById('dkWebClose').addEventListener('click', closeWeb);
    document.getElementById('dkWebExt').addEventListener('click', openExternalPihole);
    document.getElementById('dkUpdNow').addEventListener('click', triggerNativeUpdate);

    document.getElementById('dkEditBar').addEventListener('click', e => {
      const p = e.target.closest('[data-dk-pos]');
      if (p) { ui.pos = p.dataset.dkPos; saveUi(); placeModule(); render(); return; }
      const s = e.target.closest('[data-dk-sz]');
      if (s) { ui.size = s.dataset.dkSz; saveUi(); render(); return; }
      const c = e.target.closest('[data-dk-cols]');
      if (c) { ui.cols = Number(c.dataset.dkCols); saveUi(); render(); return; }
      const r = e.target.closest('[data-dk-rest]');
      if (r) { restoreCard(r.dataset.dkRest); return; }
      if (e.target.closest('#dkKpiTgl')) { ui.showKpis = !ui.showKpis; saveUi(); render(); return; }
      if (e.target.closest('#dkResetBtn')) { resetLayout(); return; }
    });

    wrap.addEventListener('click', e => {
      const mv = e.target.closest('[data-dk-mv]');
      if (mv) {
        const parts = mv.dataset.dkMv.split(':');
        moveCard(parts[0], Number(parts[1]));
        return;
      }
      const hd = e.target.closest('[data-dk-hide]');
      if (hd) { hideCard(hd.dataset.dkHide); return; }
      const b = e.target.closest('[data-dk]');
      if (!b) return;
      const a = b.dataset.dk;
      if (a === 'p1') toggleRelay(1);
      else if (a === 'p2') toggleRelay(2);
      else if (a === 'pih') togglePihole(0);
      else if (a === 'pause5') togglePihole(5);
      else if (a === 'pause15') togglePihole(15);
      else if (a === 'pause60') togglePihole(60);
      else if (a === 'pcOn') pcAct('ON');
      else if (a === 'pcOff') pcAct('OFF');
      else if (a === 'tvOn') tvAct('ON');
      else if (a === 'tvOff') tvAct('OFF');
      else if (a === 'volDown') tvAct('VOL_DOWN');
      else if (a === 'volUp') tvAct('VOL_UP');
      else if (a === 'mute') tvAct('MUTE');
    });

    render();
    pollC3();
    pollStats();
    setInterval(pollC3, 3000);
    setInterval(pollStats, 4000);
    setTimeout(() => checkDenkiaUpdate(false), 3000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
