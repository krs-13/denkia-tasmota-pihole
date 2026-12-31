/* DenkIA Overlay — Dual Transport (Fast LAN HTTP + 5G EMQX WSS MQTT Fallback)
 * Zero credentials are stored in source code. User configures them strictly on-device in localStorage.
 */
(function () {
  'use strict';

  const CFG_KEY = 'denkia_pihole_cfg_v1';
  const UI_KEY = 'denkia_pihole_ui_v1';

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

  let cfg = loadCfg();
  let ui = loadUi();
  let state = {
    mode: 'off', // 'lan' | 'mqtt' | 'off'
    rttMs: 0,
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
    presEn: true,
    presState: 'unknown',
    lockUntil: 0
  };
  let toastTimer = null;
  let mqttWs = null;
  let mqttReady = false;
  let mqttPingTimer = null;

  function loadCfg() {
    try { return Object.assign({}, DEFAULT_CFG, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch (e) { return Object.assign({}, DEFAULT_CFG); }
  }
  function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }
  function loadUi() {
    try { return Object.assign({ collapsed: false }, JSON.parse(localStorage.getItem(UI_KEY) || '{}')); }
    catch (e) { return { collapsed: false }; }
  }
  function saveUi() { try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) {} }

  function haptic() { try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {} }
  function toast(msg) {
    let el = document.getElementById('dkToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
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
  async function fetchTimeout(url, opts, ms) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), ms || 1400);
    try {
      const res = await fetch(url, Object.assign({ cache: 'no-store' }, opts || {}, { signal: ctrl.signal }));
      return res;
    } finally { clearTimeout(tid); }
  }

  /* ---- Minimal MQTT 3.1.1 over WSS (for 5G / away-from-home fallback) ---- */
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
    const tb = encStr(topic);
    const pb = new TextEncoder().encode(payload);
    const body = concatU8([tb, pb]);
    mqttWs.send(concatU8([new Uint8Array([0x30]), encRemLen(body.length), body]));
    return true;
  }

  /* ---- API helpers ---- */
  async function s3Api(params) {
    const qs = new URLSearchParams(params).toString();
    const t0 = performance.now();
    const res = await fetchTimeout(`http://${cfg.s3Ip}/pihole?${qs}`, { headers: authHdr() }, 1500);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    state.rttMs = Math.round(performance.now() - t0);
    state.mode = 'lan';
    return res.json();
  }

  async function pollStats() {
    try {
      const d = await s3Api({ action: 'stats' });
      if (d && d.ok) {
        if (Date.now() >= state.lockUntil) {
          state.c3P1 = Boolean(d.c3_p1);
          state.c3P2 = Boolean(d.c3_p2);
          state.active = Boolean(d.active);
        }
        state.total = Number(d.total || 0);
        state.blocked = Number(d.blocked || 0);
        state.domains = Number(d.domains_total || 0);
        state.c3Online = Boolean(d.c3_online);
        state.s3Temp = d.sys && d.sys.temp_c != null ? Number(d.sys.temp_c).toFixed(1) + '°C' : '';
        state.c3Temp = d.c3_sys && d.c3_sys.temp_c != null ? Number(d.c3_sys.temp_c).toFixed(1) + '°C' : '';
        state.presEn = !(d.cfg && d.cfg.pres_enabled === false);
        state.presState = d.pres_state || 'unknown';
        const devs = d.wol_devices || [];
        const st = d.wol_status || {};
        const dk = devs.find(x => String(x.name || '').toUpperCase() === 'DENKIA') || devs[0];
        const tv = devs.find(x => String(x.name || '').toUpperCase() === 'TV_LG');
        state.pcOn = dk ? Boolean(st[(dk.ip || '').trim()]) : false;
        state.tvOn = tv ? Boolean(st[(tv.ip || '').trim()]) : false;
        render();
        return;
      }
    } catch (e) {
      if (cfg.mqttHost) {
        ensureMqtt();
        state.mode = mqttReady ? 'mqtt' : 'off';
      } else {
        state.mode = 'off';
      }
      render();
    }
  }

  async function toggleRelay(idx) {
    haptic();
    if (idx === 1) state.c3P1 = !state.c3P1; else state.c3P2 = !state.c3P2;
    state.lockUntil = Date.now() + 1400;
    render();
    const lbl = idx === 1 ? 'Sanca' : 'Spot';
    try {
      const r = await fetchTimeout(`http://${cfg.c3Ip}/cm?cmnd=Power${idx}%20Toggle`, {}, 1100);
      if (r.ok) {
        const j = await r.json();
        const k = 'POWER' + idx;
        if (j && j[k]) {
          if (idx === 1) state.c3P1 = (j[k] === 'ON'); else state.c3P2 = (j[k] === 'ON');
        }
        state.lockUntil = 0;
        render();
        toast(`${lbl}: ${(idx === 1 ? state.c3P1 : state.c3P2) ? 'ON' : 'OFF'} (LAN)`);
        return;
      }
    } catch (e) {}
    try {
      const r2 = await s3Api({ action: 'device_cmd', target: 'c3', cmd: 'p' + idx });
      if (r2 && typeof r2.on === 'boolean') {
        if (idx === 1) state.c3P1 = r2.on; else state.c3P2 = r2.on;
      }
      toast((r2 && r2.msg) || `${lbl} alternado`);
      render();
      return;
    } catch (e) {}
    if (mqttPub(`cmnd/${cfg.c3Topic}/POWER${idx}`, 'TOGGLE')) {
      toast(`${lbl}: enviado via 5G MQTT`);
    } else {
      toast(`${lbl}: offline (configure EMQX para 5G)`);
    }
  }

  async function togglePihole(pauseMin) {
    haptic();
    state.active = pauseMin ? false : !state.active;
    state.lockUntil = Date.now() + 1400;
    render();
    try {
      await s3Api(pauseMin ? { action: 'toggle', pause: String(pauseMin) } : { action: 'toggle' });
      toast(pauseMin ? `Pi-hole pausado (${pauseMin}m)` : (state.active ? 'Pi-hole ATIVO' : 'Pi-hole DESATIVADO'));
    } catch (e) {
      const ok = mqttPub(`cmnd/${cfg.s3Topic}/PiHole`, pauseMin ? `pause ${pauseMin}` : 'toggle');
      toast(ok ? 'Pi-hole: enviado via 5G MQTT' : 'ESP32-S3 offline');
    }
  }

  async function tvAct(cmd) {
    haptic();
    try {
      const r = await s3Api({ action: 'tv_cmd', cmd });
      toast((r && r.msg) || ('TV_LG: ' + cmd));
    } catch (e) {
      const ok = mqttPub(`pc/${cfg.s3Topic}/TV_LG/power`, cmd);
      toast(ok ? `TV_LG ${cmd} (5G MQTT)` : 'Sem conexão');
    }
  }

  async function pcAct(cmd) {
    haptic();
    if (cmd === 'ON') {
      try { await s3Api({ action: 'wol_send', name: 'DenkIA' }); toast('Wake-on-LAN enviado!'); }
      catch (e) { mqttPub(`cmnd/${cfg.s3Topic}/PiHole`, 'wol DenkIA'); toast('WoL enviado via 5G MQTT'); }
    } else {
      try { await s3Api({ action: 'wol_shutdown', name: 'DenkIA', mode: 'OFF' }); toast('Desligando DenkIA...'); }
      catch (e) { mqttPub(`pc/${cfg.s3Topic}/DenkIA/power`, 'OFF'); toast('OFF enviado via 5G MQTT'); }
    }
  }

  function openWeb() {
    const bg = document.getElementById('dkWebBg');
    const fr = document.getElementById('dkWebFrame');
    fr.src = `http://${cfg.s3Ip}/pihole`;
    bg.classList.add('open');
  }
  function closeWeb() {
    document.getElementById('dkWebBg').classList.remove('open');
  }
  function openCfg() {
    document.getElementById('dkCfgS3').value = cfg.s3Ip;
    document.getElementById('dkCfgC3').value = cfg.c3Ip;
    document.getElementById('dkCfgS3User').value = cfg.s3User;
    document.getElementById('dkCfgS3Pass').value = cfg.s3Pass;
    document.getElementById('dkCfgMqHost').value = cfg.mqttHost;
    document.getElementById('dkCfgMqPort').value = cfg.mqttPort;
    document.getElementById('dkCfgMqUser').value = cfg.mqttUser;
    document.getElementById('dkCfgMqPass').value = cfg.mqttPass;
    document.getElementById('dkCfgBg').classList.add('open');
  }
  function closeCfg() { document.getElementById('dkCfgBg').classList.remove('open'); }
  function submitCfg() {
    cfg.s3Ip = (document.getElementById('dkCfgS3').value || '192.168.3.28').trim();
    cfg.c3Ip = (document.getElementById('dkCfgC3').value || '192.168.3.29').trim();
    cfg.s3User = (document.getElementById('dkCfgS3User').value || 'admin').trim();
    cfg.s3Pass = document.getElementById('dkCfgS3Pass').value || '';
    cfg.mqttHost = (document.getElementById('dkCfgMqHost').value || '').trim();
    cfg.mqttPort = (document.getElementById('dkCfgMqPort').value || '8084').trim();
    cfg.mqttUser = (document.getElementById('dkCfgMqUser').value || '').trim();
    cfg.mqttPass = document.getElementById('dkCfgMqPass').value || '';
    saveCfg();
    closeCfg();
    toast('Configuração salva no celular!');
    if (mqttWs) { try { mqttWs.close(); } catch (e) {} mqttWs = null; }
    pollStats();
  }

  function iconSvg(kind) {
    if (kind === 'bulb') return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18h6M10 22h4M12 2a7 7 0 00-4 12.7c.7.6 1 1.3 1 2.3h6c0-1 .3-1.7 1-2.3A7 7 0 0012 2z"/></svg>';
    if (kind === 'shield') return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v10M18.4 6.6a9 9 0 11-12.8 0"/></svg>';
  }

  function render() {
    const root = document.getElementById('dkRoot');
    if (!root) return;
    root.classList.toggle('collapsed', !!ui.collapsed);
    const badge = document.getElementById('dkBadge');
    badge.className = 'dk-badge ' + state.mode;
    badge.textContent = state.mode === 'lan' ? `LAN • ${state.rttMs}ms` : (state.mode === 'mqtt' ? '5G MQTT' : 'Offline');

    const pct = state.total > 0 ? ((state.blocked / state.total) * 100).toFixed(1) + '%' : '0%';
    document.getElementById('dkKTotal').textContent = fmtK(state.total);
    document.getElementById('dkKBlk').textContent = fmtK(state.blocked);
    document.getElementById('dkKPct').textContent = pct;
    document.getElementById('dkKDom').textContent = fmtK(state.domains);

    const body = document.getElementById('dkCards');
    body.innerHTML =
      `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Sanca</span><span class="dk-tag">C3</span></div><div class="dk-sub">${state.c3Temp ? state.c3Temp + ' • ' : ''}Relé 1</div></div><button class="dk-tgl ${state.c3P1 ? 'on' : ''}" data-dk="p1">${iconSvg('bulb')}</button></div>` +
      `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Spot</span><span class="dk-tag">C3</span></div><div class="dk-sub">Relé 2</div></div><button class="dk-tgl ${state.c3P2 ? 'on' : ''}" data-dk="p2">${iconSvg('bulb')}</button></div>` +
      `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">Pi-hole DNS</span><span class="dk-tag g">S3</span></div><div class="dk-sub">${state.s3Temp ? state.s3Temp + ' • ' : ''}${fmtK(state.domains)} domínios</div><div class="dk-quick"><button class="dk-q" data-dk="pause5">5m</button><button class="dk-q" data-dk="pause15">15m</button><button class="dk-q" data-dk="pause60">1h</button></div></div><button class="dk-tgl ${state.active ? 'on g' : ''}" data-dk="pih">${iconSvg('shield')}</button></div>` +
      `<div class="dk-card"><div class="dk-cmain"><div class="dk-ctop"><span class="dk-cname">DenkIA &amp; TV LG</span><span class="dk-tag p">WoL</span></div><div class="dk-sub">PC ${state.pcOn ? 'ON' : 'OFF'} • TV ${state.tvOn ? 'ON' : 'Standby'}</div><div class="dk-quick"><button class="dk-q" data-dk="pcOn">PC ON</button><button class="dk-q" data-dk="pcOff">PC OFF</button><button class="dk-q" data-dk="tvOn">TV ON</button><button class="dk-q" data-dk="tvOff">TV OFF</button><button class="dk-q" data-dk="volDown">-</button><button class="dk-q" data-dk="mute">Mudo</button><button class="dk-q" data-dk="volUp">+</button></div></div></div>`;
  }

  function mount() {
    const main = document.querySelector('main') || document.body;
    const wrap = document.createElement('section');
    wrap.id = 'dkRoot';
    wrap.className = 'dk-wrap';
    wrap.innerHTML =
      `<div class="dk-head" id="dkHead"><div class="dk-title"><span>DenkIA • Pi-hole</span><span class="dk-badge off" id="dkBadge">...</span></div><div class="dk-hbtns"><button type="button" class="dk-btn amber" id="dkBtnWeb">/pihole</button><button type="button" class="dk-btn" id="dkBtnCfg">Config</button></div></div>` +
      `<div class="dk-body"><div class="dk-kpis"><div class="dk-kpi"><div class="l">Consultas</div><div class="v" id="dkKTotal">0</div></div><div class="dk-kpi"><div class="l">Bloq.</div><div class="v a" id="dkKBlk">0</div></div><div class="dk-kpi"><div class="l">Taxa</div><div class="v g" id="dkKPct">0%</div></div><div class="dk-kpi"><div class="l">Lista</div><div class="v b" id="dkKDom">0</div></div></div><div id="dkCards" style="display:flex;flex-direction:column;gap:7px"></div></div>`;
    main.insertBefore(wrap, main.firstChild);

    document.body.insertAdjacentHTML('beforeend',
      `<div class="dk-web-bg" id="dkWebBg"><div class="dk-web-bar"><span>DenkIA • Painel /pihole</span><button type="button" class="dk-btn" id="dkWebClose">← Voltar</button></div><iframe class="dk-web-frame" id="dkWebFrame"></iframe></div>` +
      `<div class="dk-modal-bg" id="dkCfgBg"><div class="dk-modal"><h3>Configuração DenkIA (local no celular)</h3>` +
      `<label class="dk-field">IP ESP32-S3 (Pi-hole)<input id="dkCfgS3"></label>` +
      `<label class="dk-field">IP ESP32-C3 (Relés)<input id="dkCfgC3"></label>` +
      `<label class="dk-field">Usuário S3 (se tiver senha)<input id="dkCfgS3User"></label>` +
      `<label class="dk-field">Senha Web S3 (opcional)<input id="dkCfgS3Pass" type="password"></label>` +
      `<label class="dk-field">EMQX Cloud Host (5G fallback)<input id="dkCfgMqHost" placeholder="xxxx.emqxsl.com"></label>` +
      `<label class="dk-field">EMQX WSS Port<input id="dkCfgMqPort" value="8084"></label>` +
      `<label class="dk-field">EMQX Usuário<input id="dkCfgMqUser"></label>` +
      `<label class="dk-field">EMQX Senha<input id="dkCfgMqPass" type="password"></label>` +
      `<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px"><button type="button" class="dk-btn" id="dkCfgCancel">Cancelar</button><button type="button" class="dk-btn amber" id="dkCfgSave">Salvar</button></div>` +
      `</div></div><div class="dk-toast" id="dkToast"></div>`
    );

    document.getElementById('dkHead').addEventListener('click', e => {
      if (e.target.closest('button')) return;
      ui.collapsed = !ui.collapsed; saveUi(); render();
    });
    document.getElementById('dkBtnWeb').addEventListener('click', openWeb);
    document.getElementById('dkWebClose').addEventListener('click', closeWeb);
    document.getElementById('dkBtnCfg').addEventListener('click', openCfg);
    document.getElementById('dkCfgCancel').addEventListener('click', closeCfg);
    document.getElementById('dkCfgSave').addEventListener('click', submitCfg);

    wrap.addEventListener('click', e => {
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
    pollStats();
    setInterval(pollStats, 4000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
