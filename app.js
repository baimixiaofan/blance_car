/*
 * 平衡车遥控 PWA 前端：Web Bluetooth（JDY-33-BLE）+ 虚拟摇杆 + 遥测显示。
 * 纯协议逻辑在 rc-core.js；本文件只负责 DOM、蓝牙连接与发送队列。
 */
(function () {
  'use strict';

  var Core = window.RcCore;
  if (!Core) {
    console.error('rc-core.js 未加载');
    return;
  }

  function $(id) { return document.getElementById(id); }

  var els = {
    connDot: $('connDot'),
    connText: $('connText'),
    btnConnect: $('btnConnect'),
    btnInstall: $('btnInstall'),
    envWarning: $('envWarning'),
    modeBadge: $('modeBadge'),
    deviceName: $('deviceName'),
    mPitch: $('mPitch'),
    mVl: $('mVl'),
    mVr: $('mVr'),
    mDuty: $('mDuty'),
    btnArm: $('btnArm'),
    btnZero: $('btnZero'),
    btnStop: $('btnStop'),
    telemAge: $('telemAge'),
    targetReadout: $('targetReadout'),
    hint: $('hint'),
    driveBadge: $('driveBadge'),
    joystick: $('joystick'),
    joyKnob: $('joyKnob'),
    joyLock: $('joyLock'),
    rV: $('rV'),
    rS: $('rS'),
    maxSpeed: $('maxSpeed'),
    maxSpeedOut: $('maxSpeedOut'),
    turnMax: $('turnMax'),
    turnMaxOut: $('turnMaxOut'),
    spVal: $('spVal'),
    spOut: $('spOut'),
    siVal: $('siVal'),
    siOut: $('siOut'),
    invertSteer: $('invertSteer'),
    btnDemo: $('btnDemo'),
    btnClearLog: $('btnClearLog'),
    btnToggleLog: $('btnToggleLog'),
    logCard: $('logCard'),
    log: $('log'),
    toast: $('toast')
  };

  var STORAGE_KEY = 'balance_car_rc_settings_v1';

  var state = {
    connected: false,
    demo: false,
    connecting: false,
    epoch: 0,
    device: null,
    server: null,
    txChar: null,
    rxChar: null,
    decoder: null,
    rxText: '',
    mode: null,
    lastTelemAt: 0,
    telemetry: null,
    disarmPending: false,
    staleWarned: false,
    queue: [],
    sending: false,
    mock: null,
    joy: { active: false, nx: 0, ny: 0, pointerId: null },
    settings: {
      maxSpeed: Core.DEFAULT_MAX_SPEED, turnMax: Core.DEFAULT_TURN_MAX,
      invertSteer: false, sp: 0.040, si: 0.015
    },
    logLines: [],
    wakeLock: null
  };

  /* ------------------------------ 基础 UI ------------------------------ */

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function log(msg) {
    var d = new Date();
    var line = '[' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' +
               pad2(d.getSeconds()) + '] ' + msg;
    state.logLines.push(line);
    if (state.logLines.length > 160) {
      state.logLines.splice(0, state.logLines.length - 160);
    }
    els.log.textContent = state.logLines.join('\n');
    els.log.scrollTop = els.log.scrollHeight;
  }

  var toastTimer = null;
  function toast(msg, kind) {
    els.toast.textContent = msg;
    els.toast.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 2800);
  }

  function modeClass(m) {
    if (m === 1) { return 'armed'; }
    if (m === 2 || m === 3) { return 'test'; }
    if (m === 0) { return 'off'; }
    return '';
  }

  function updateConnBadge() {
    var text;
    var cls = 'dot';
    if (state.demo) {
      text = '演示模式';
      cls += ' demo';
    } else if (state.connected) {
      text = '已连接';
      cls += ' ok';
    } else if (state.connecting) {
      text = '正在连接…';
      cls += ' wait';
    } else {
      text = '未连接';
    }
    els.connText.textContent = text;
    els.connDot.className = cls;

    if (state.demo) {
      els.deviceName.textContent = '内置模拟固件';
    } else if (state.connected && state.device) {
      els.deviceName.textContent = state.device.name || 'JDY-33-BLE';
    } else {
      els.deviceName.textContent = '—';
    }
  }

  function updateButtons() {
    var c = state.connected;
    els.btnConnect.textContent = state.connecting ? '连接中…' :
      (c ? '断开' : '连接蓝牙');
    els.btnConnect.disabled = state.connecting;
    els.btnConnect.classList.toggle('primary', !c);

    els.btnArm.disabled = !(c && state.mode === 0);
    if (state.mode === 1) { els.btnArm.textContent = '平衡中'; }
    else if (state.mode === 2 || state.mode === 3) { els.btnArm.textContent = '测试中'; }
    else if (c && state.mode === null) { els.btnArm.textContent = '等待状态'; }
    else { els.btnArm.textContent = '启动平衡'; }

    els.btnZero.disabled = !(c && state.mode === 1);
    els.btnStop.disabled = !c;
    els.btnDemo.textContent = state.demo ? '退出演示' : '演示模式';
    els.btnDemo.classList.toggle('primary', state.demo);
  }

  function updateModeUi() {
    var m = state.mode;
    var label = !state.connected ? '未连接' :
      (m === null ? '等待遥测' : Core.describeMode(m));
    els.modeBadge.textContent = label;
    els.modeBadge.className = 'mode-badge ' + (state.connected ? modeClass(m) : 'off');

    els.driveBadge.textContent = label;
    els.driveBadge.className = 'pill ' + (state.connected ? modeClass(m) : '');

    var canDrive = state.connected && m === 1 && !state.disarmPending;
    els.joystick.classList.toggle('locked', !canDrive);
    if (!state.connected) { els.joyLock.textContent = '连接蓝牙后可用'; }
    else if (m === 1) { els.joyLock.textContent = '遥控就绪中…'; }
    else { els.joyLock.textContent = '启动平衡后可用'; }
  }

  function updateHint() {
    var text;
    var cls = 'hint';
    if (!state.connected) {
      text = state.connecting ? '正在连接蓝牙…' :
        '先给小车通电，再点右上角“连接蓝牙”（JDY-33-BLE）。';
    } else if (state.demo) {
      text = state.mode === 1
        ? '演示模式：拖动摇杆模拟驾驶（不会真的驱动电机）。'
        : '演示模式：点“启动平衡”体验完整的遥控流程。';
    } else if (state.mode === null) {
      text = '已连接，等待遥测… 若一直没遥测：确认小车已上电，再断开重连。';
      cls += ' warn';
    } else if (Core.isTelemetryStale(performance.now(), state.lastTelemAt)) {
      text = '遥测超时：检查蓝牙距离和小车电源；遥控失联 400 ms 固件会自动把速度归零。';
      cls += ' warn';
    } else if (state.mode === 0) {
      text = '未上电：把车扶稳直立，约 0.5 秒后会自动进入平衡；也可点“启动平衡”。';
    } else if (state.mode === 1) {
      text = '平衡中：在摇杆上拖动驾驶，松手立即回中；紧急情况点“紧急下电”。';
    } else if (state.mode === 2 || state.mode === 3) {
      text = '固件正在执行测试：结束后下电，再重新“启动平衡”才能遥控。';
      cls += ' warn';
    } else {
      text = '未知状态：' + Core.describeMode(state.mode);
      cls += ' warn';
    }
    els.hint.textContent = text;
    els.hint.className = cls;
  }

  function updateAge(now) {
    if (!state.connected) {
      els.telemAge.textContent = '遥测：--';
      els.telemAge.className = '';
      return;
    }
    if (!state.lastTelemAt) {
      els.telemAge.textContent = '遥测：等待中';
      els.telemAge.className = '';
      return;
    }
    var age = Math.max(0, Math.round(now - state.lastTelemAt));
    if (age > Core.TELEM_STALE_MS) {
      els.telemAge.textContent = '遥测超时 ' + age + ' ms';
      els.telemAge.className = 'warn';
    } else {
      els.telemAge.textContent = '遥测 ' + age + ' ms 前';
      els.telemAge.className = '';
    }
  }

  function updateTelemetryUi(d) {
    els.mPitch.textContent = d.pitch.toFixed(1) + '°';
    els.mPitch.className = Math.abs(d.pitch) > 15 ? 'warn' : '';
    els.mVl.textContent = String(d.vLeft);
    els.mVr.textContent = String(d.vRight);
    els.mDuty.textContent = d.dutyLeft + '/' + d.dutyRight;
    if (d.vTarget !== null) {
      els.targetReadout.textContent = '给定 ' + d.vTarget + ' · 差速 ' + d.turn +
        ' · RC ' + (d.rcOnline ? '在线' : '离线');
    } else {
      els.targetReadout.textContent = '给定：旧固件无 RC 字段';
    }
  }

  function rcFromJoystick() {
    var j = state.joy;
    return Core.mapJoystick(j.active ? j.nx : 0, j.active ? j.ny : 0, {
      maxSpeed: state.settings.maxSpeed,
      invertSteer: state.settings.invertSteer
    });
  }

  function updateRcReadout() {
    var c = rcFromJoystick();
    els.rV.textContent = String(c.v);
    els.rS.textContent = String(c.steer);
  }

  function updateAll() {
    updateConnBadge();
    updateButtons();
    updateModeUi();
    updateHint();
    updateAge(performance.now());
    updateRcReadout();
  }

  function applyMode(m) {
    var prev = state.mode;
    if (prev === m) { return; }
    state.mode = m;
    if (m === 1) {
      state.disarmPending = false;
      state.staleWarned = false;
      requestWakeLock();
      if (prev !== null && prev !== 1) { toast('已进入平衡模式', 'ok'); }
    } else {
      state.disarmPending = false;
      clearPendingRc();
      resetJoystick(false);
      if (prev === 1) {
        releaseWakeLock();
        if (m !== null) {
          toast('已退出平衡：' + Core.describeMode(m), m === 0 ? 'info' : 'error');
        }
      }
    }
    updateConnBadge();
    updateButtons();
    updateModeUi();
    updateHint();
  }

  /* ----------------------------- 设置存取 ------------------------------ */

  function loadSettings() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) { return; }
      var s = JSON.parse(raw) || {};
      if (Number.isFinite(s.maxSpeed)) {
        state.settings.maxSpeed = Math.round(Core.clamp(s.maxSpeed, 50, Core.V_MAX) / 10) * 10;
      }
      if (Number.isFinite(s.turnMax)) {
        state.settings.turnMax = Math.round(Core.clamp(s.turnMax, 20, Core.TURN_LIMIT) / 10) * 10;
      }
      state.settings.invertSteer = !!s.invertSteer;
    } catch (e) { /* localStorage 不可用时忽略 */ }
  }

  function saveSettings() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings)); } catch (e) {}
  }

  function applySettingsToControls() {
    els.maxSpeed.value = String(state.settings.maxSpeed);
    els.maxSpeedOut.textContent = state.settings.maxSpeed + ' mm/s';
    els.turnMax.value = String(state.settings.turnMax);
    els.turnMaxOut.textContent = state.settings.turnMax + ' mm/s';
    els.spVal.value = String(state.settings.sp);
    els.spOut.textContent = Number(state.settings.sp).toFixed(4);
    els.siVal.value = String(state.settings.si);
    els.siOut.textContent = Number(state.settings.si).toFixed(4);
    els.invertSteer.checked = state.settings.invertSteer;
    updateRcReadout();
  }

  /* ----------------------------- 遥控发送 ------------------------------ */

  function deliverMock(line) {
    var now = performance.now();
    var tickRes = state.mock.tick(now, 0);
    if (tickRes && tickRes.lines) { handleReplyLines(tickRes.lines); }
    handleReplyLines(state.mock.command(line));
  }

  function handleReplyLines(lines) {
    if (!lines) { return; }
    for (var i = 0; i < lines.length; i++) { handleLine(lines[i]); }
  }

  /* 重要命令（BALANCE / DISARM / RTURN…），按顺序排队并写入日志。 */
  function enqueueCommand(line) {
    if (!state.connected) { return false; }
    log('→ ' + line);
    if (state.demo) {
      deliverMock(line);
      return true;
    }
    state.queue.push(line);
    if (state.queue.length > 64) {
      state.queue.splice(0, state.queue.length - 64);
    }
    pumpTx();
    return true;
  }

  /*
   * 遥控帧 20 Hz：不写日志。BLE 写队列积压时只保留队尾最新一帧 RC，
   * 避免旧摇杆位置在蓝牙拥塞后补发、造成动作滞后。
   */
  function enqueueRc(line) {
    if (!state.connected) { return; }
    if (state.demo) {
      deliverMock(line);
      return;
    }
    if (!state.txChar) { return; }
    var q = state.queue;
    if (q.length && q[q.length - 1].slice(0, 3) === 'RC ') {
      q[q.length - 1] = line;
    } else {
      q.push(line);
      if (q.length > 64) {
        var idx = -1;
        for (var i = 0; i < q.length; i++) {
          if (q[i].slice(0, 3) === 'RC ') { idx = i; break; }
        }
        q.splice(idx >= 0 ? idx : 0, 1);
      }
    }
    pumpTx();
  }

  function clearPendingRc() {
    if (!state.queue.length) { return; }
    state.queue = state.queue.filter(function (line) {
      return line.slice(0, 3) !== 'RC ';
    });
  }

  function pumpTx() {
    if (state.sending || state.demo || !state.connected || !state.txChar) { return; }
    if (!state.queue.length) { return; }

    var line = state.queue.shift();
    var epoch = state.epoch;
    var ch = state.txChar;
    var props = ch.properties || {};
    var bytes = new TextEncoder().encode(line + '\r\n');
    state.sending = true;

    (function send() {
      var p = Promise.resolve();
      for (var off = 0; off < bytes.length; off += 20) {
        (function (chunk) {
          p = p.then(function () {
            if (state.epoch !== epoch || !state.connected) { return; }
            if (props.writeWithoutResponse &&
                typeof ch.writeValueWithoutResponse === 'function') {
              return ch.writeValueWithoutResponse(chunk);
            }
            if (typeof ch.writeValueWithResponse === 'function' && props.write) {
              return ch.writeValueWithResponse(chunk);
            }
            return ch.writeValue(chunk);
          });
        })(bytes.slice(off, Math.min(off + 20, bytes.length)));
      }
      p.then(function () {
        if (state.epoch === epoch) {
          state.sending = false;
          pumpTx();
        }
      }, function (err) {
        if (state.epoch === epoch) {
          state.sending = false;
          log('发送失败: ' + (err && err.message ? err.message : err));
          toast('蓝牙发送失败，请检查连接', 'error');
          pumpTx();
        }
      });
    })();
  }

  function pushRcCurrent() {
    if (!state.connected || state.mode !== 1 || state.disarmPending) { return; }
    // 遥测长时间不来（例如固件进入辨识后关闭 TELEM）时也停止发送，交给固件超时归零
    if (Core.isTelemetryStale(performance.now(), state.lastTelemAt)) { return; }
    var c = rcFromJoystick();
    enqueueRc(Core.buildRcCommand(c.v, c.steer));
  }

  /* ----------------------------- 串口接收 ------------------------------ */

  function handleLine(rawLine) {
    var text = String(rawLine || '').trim();
    if (!text) { return; }

    if (text.slice(0, 2) === 'B,') {
      var d = Core.parseTelemetry(text);
      if (!d) { return; }
      state.telemetry = d;
      state.lastTelemAt = performance.now();
      state.staleWarned = false;
      if (d.mode !== state.mode) { applyMode(d.mode); }
      updateTelemetryUi(d);
      updateAge(state.lastTelemAt);
      updateHint();
      return;
    }

    log('← ' + text);

    // 固件 ? / 参数修改回显：# KP=... SP=... SI=...，同步速度外环滑块
    if (text.indexOf('# KP=') === 0) {
      var msp = /(?:^|\s)SP=([+-]?[\d.]+)/.exec(text);
      var msi = /(?:^|\s)SI=([+-]?[\d.]+)/.exec(text);
      var psp = msp ? parseFloat(msp[1]) : NaN;
      var psi = msi ? parseFloat(msi[1]) : NaN;
      if (Number.isFinite(psp)) {
        state.settings.sp = psp;
        els.spVal.value = String(psp);
        els.spOut.textContent = psp.toFixed(4);
      }
      if (Number.isFinite(psi)) {
        state.settings.si = psi;
        els.siVal.value = String(psi);
        els.siOut.textContent = psi.toFixed(4);
      }
    }

    if (text.indexOf('# ARMED') === 0) {
      applyMode(1);
    } else if (text.indexOf('# DISARM') === 0) {
      applyMode(0);
    } else if (text.indexOf('# RC DRIVE') === 0) {
      toast('遥控已接管，可以驾驶', 'ok');
    } else if (text.indexOf('# RC TIMEOUT') === 0) {
      toast('遥控超时：固件已把速度归零', 'warn');
    } else if (text.indexOf('# ARM 拒绝') === 0 ||
               text.indexOf('# BALANCE 拒绝') === 0) {
      toast(text.replace(/^#\s*/, ''), 'error');
    } else if (text.indexOf('# RC 拒绝') === 0) {
      toast(text.replace(/^#\s*/, ''), 'warn');
    }
  }

  function onRxValue(ev) {
    var dv = ev.target.value;
    if (!dv) { return; }
    var bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    if (!state.decoder) { state.decoder = new TextDecoder('utf-8'); }
    state.rxText += state.decoder.decode(bytes, { stream: true });
    var idx;
    while ((idx = state.rxText.indexOf('\n')) >= 0) {
      var line = state.rxText.slice(0, idx).replace(/\r/g, '').trim();
      state.rxText = state.rxText.slice(idx + 1);
      if (line) { handleLine(line); }
    }
    if (state.rxText.length > 8192) {
      state.rxText = state.rxText.slice(-2048);
    }
  }

  /* ----------------------------- 蓝牙连接 ------------------------------ */

  function shortUuid(uuid) {
    if (!uuid) { return '?'; }
    var m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(uuid);
    return m ? ('0x' + m[1].toUpperCase()) : uuid;
  }

  function isPreferredService(svc) {
    var m = /^0000([0-9a-f]{4})-/i.exec((svc && svc.uuid) || '');
    return !!m && m[1].toLowerCase() === 'ffe0';
  }

  /*
   * 不假设 FFE1/FFE2 谁是写、谁是通知：按特征属性挑。
   * 优先 0xFFE0 服务；若不是标准服务，也接受任意同时具备可写和可通知特征的服务。
   */
  function discoverChars(server) {
    var p = server.getPrimaryServices().catch(function () { return []; });
    return p.then(function (services) {
      services = services || [];
      if (!services.length) {
        var uuids = [0xffe0, 0xfff0, 0xff00, 0xae00];
        var chain = Promise.resolve();
        uuids.forEach(function (u) {
          chain = chain.then(function () {
            return server.getPrimaryService(u).then(function (svc) {
              services.push(svc);
            }).catch(function () {});
          });
        });
        return chain.then(function () { return services; });
      }
      return services;
    }).then(function (services) {
      services.sort(function (a, b) {
        return (isPreferredService(a) ? 0 : 1) - (isPreferredService(b) ? 0 : 1);
      });
      var tx = null;
      var rx = null;
      var chain = Promise.resolve();
      services.forEach(function (svc) {
        chain = chain.then(function () {
          if (tx && rx) { return; }
          return svc.getCharacteristics().then(function (chars) {
            chars.forEach(function (c) {
              var pr = c.properties || {};
              if (!tx && (pr.write || pr.writeWithoutResponse)) { tx = c; }
              if (!rx && (pr.notify || pr.indicate)) { rx = c; }
            });
          }).catch(function () {});
        });
      });
      return chain.then(function () {
        return (tx && rx) ? { tx: tx, rx: rx } : null;
      });
    });
  }

  function onGattDisconnected(ev) {
    if (state.demo) { return; }
    log('蓝牙连接断开' + (ev && ev.target && ev.target.name ? '：' + ev.target.name : ''));
    closeBle(true);
    resetConnectionState();
    updateAll();
    toast('蓝牙已断开：固件 400 ms 后自动把速度归零', 'warn');
  }

  function closeBle(silent) {
    state.epoch++;
    var rx = state.rxChar;
    var dev = state.device;
    if (rx) {
      try {
        rx.removeEventListener('characteristicvaluechanged', onRxValue);
        if (rx.stopNotifications) { rx.stopNotifications().catch(function () {}); }
      } catch (e) {}
    }
    if (dev) {
      try { dev.removeEventListener('gattserverdisconnected', onGattDisconnected); } catch (e) {}
      try { if (dev.gatt && dev.gatt.connected) { dev.gatt.disconnect(); } } catch (e) {}
    }
    if (!silent && dev) { log('已断开蓝牙'); }
  }

  function resetConnectionState() {
    state.connected = false;
    state.demo = false;
    state.connecting = false;
    state.device = null;
    state.server = null;
    state.txChar = null;
    state.rxChar = null;
    state.decoder = null;
    state.rxText = '';
    state.mode = null;
    state.lastTelemAt = 0;
    state.telemetry = null;
    state.disarmPending = false;
    state.staleWarned = false;
    state.queue = [];
    state.sending = false;
    state.mock = null;
    releaseWakeLock();
    resetJoystick(false);
    els.mPitch.textContent = '--';
    els.mPitch.className = '';
    els.mVl.textContent = '--';
    els.mVr.textContent = '--';
    els.mDuty.textContent = '--';
    els.targetReadout.textContent = '给定：--';
  }

  function disconnectAll(silent) {
    if (!silent) {
      if (state.demo) { log('已退出演示模式'); }
      else if (state.connected) { /* closeBle 会打印断开日志 */ }
    }
    closeBle(silent);
    resetConnectionState();
    updateAll();
  }

  function connectDevice(device) {
    return device.gatt.connect().then(function (server) {
      return discoverChars(server).then(function (pair) {
        if (!pair) {
          throw new Error('未找到可写/可通知特征（期望 FFE0 服务的 FFE1/FFE2）');
        }
        device.addEventListener('gattserverdisconnected', onGattDisconnected);
        pair.rx.addEventListener('characteristicvaluechanged', onRxValue);
        return pair.rx.startNotifications().then(function () {
          if (!device.gatt || !device.gatt.connected) {
            throw new Error('蓝牙连接已断开');
          }
          return { server: server, pair: pair };
        }, function (err) {
          try { pair.rx.removeEventListener('characteristicvaluechanged', onRxValue); } catch (e) {}
          try { device.removeEventListener('gattserverdisconnected', onGattDisconnected); } catch (e) {}
          throw err;
        });
      }, function (err) {
        try { device.gatt.disconnect(); } catch (e) {}
        throw err;
      });
    }).then(function (res) {
      state.epoch++;
      state.device = device;
      state.server = res.server;
      state.txChar = res.pair.tx;
      state.rxChar = res.pair.rx;
      state.decoder = new TextDecoder('utf-8');
      state.rxText = '';
      state.connected = true;
      state.connecting = false;
      state.demo = false;
      state.mock = null;
      state.mode = null;
      state.lastTelemAt = 0;
      state.telemetry = null;
      state.disarmPending = false;
      state.staleWarned = false;
      state.queue = [];
      state.sending = false;

      log('已连接 ' + (device.name || 'JDY-33') +
          '：写=' + shortUuid(res.pair.tx.uuid) +
          ' 通知=' + shortUuid(res.pair.rx.uuid));
      updateAll();
      enqueueCommand('TELEM 1');
      enqueueCommand('?');
      enqueueCommand('RTURN ' + state.settings.turnMax);
      toast('已连接，等待遥测…');
    });
  }

  function connectBluetooth() {
    if (state.connecting) { return; }
    if (state.connected) {
      disconnectAll(false);
      return;
    }
    if (!navigator.bluetooth) {
      toast('此浏览器不支持 Web Bluetooth，请用 Android Chrome 并通过 HTTPS/localhost 打开', 'error');
      log('环境不支持 Web Bluetooth');
      return;
    }
    state.connecting = true;
    updateAll();

    var optional = [0xffe0, 0xffe1, 0xffe2, 0xfff0, 0xfff1, 0xfff2,
                    0xff00, 0xff01, 0xff02, 0xae00, 0xae01, 0xae02];
    navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'JDY-33' }, { services: [0xffe0] }],
      optionalServices: optional
    }).then(function (device) {
      return connectDevice(device);
    }).catch(function (err) {
      state.connecting = false;
      updateAll();
      if (err && (err.name === 'NotFoundError' || err.name === 'AbortError')) {
        return;                                   // 用户取消选择
      }
      log('蓝牙连接失败: ' + (err && err.message ? err.message : err));
      toast('连接失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    });
  }

  /* ----------------------------- 演示模式 ------------------------------ */

  function startDemo() {
    closeBle(true);
    resetConnectionState();
    state.demo = true;
    state.connected = true;
    state.mock = Core.createMockFirmware();
    state.mode = null;
    state.logLines = [];
    els.log.textContent = '';
    log('进入演示模式：内置模拟固件，不连接真实蓝牙');
    updateAll();
    enqueueCommand('TELEM 1');
    enqueueCommand('?');
    enqueueCommand('RTURN ' + state.settings.turnMax);
    toast('演示模式：点“启动平衡”体验遥控', 'info');
  }

  /* ----------------------------- 摇杆 ------------------------------ */

  function joystickGeometry() {
    var r = els.joystick.getBoundingClientRect();
    return {
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      R: Math.max(30, r.width / 2 - 28)
    };
  }

  function moveJoyFromEvent(e) {
    var g = joystickGeometry();
    var dx = e.clientX - g.cx;
    var dy = e.clientY - g.cy;
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len > g.R) {
      dx = dx / len * g.R;
      dy = dy / len * g.R;
    }
    state.joy.nx = dx / g.R;
    state.joy.ny = -dy / g.R;
    els.joyKnob.style.transform = 'translate(calc(-50% + ' + dx.toFixed(1) +
      'px), calc(-50% + ' + dy.toFixed(1) + 'px))';
    updateRcReadout();
  }

  function resetJoystick(sendZero) {
    var pid = state.joy.pointerId;
    state.joy.active = false;
    state.joy.nx = 0;
    state.joy.ny = 0;
    state.joy.pointerId = null;
    try {
      if (pid !== null && els.joystick.hasPointerCapture &&
          els.joystick.hasPointerCapture(pid)) {
        els.joystick.releasePointerCapture(pid);
      }
    } catch (e) {}
    els.joyKnob.style.transform = 'translate(-50%, -50%)';
    els.joystick.classList.remove('active');
    updateRcReadout();
    if (sendZero && state.connected && state.mode === 1 && !state.disarmPending) {
      enqueueRc('RC 0 0');
    }
  }

  function bindJoystick() {
    els.joystick.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) { return; }
      if (!state.connected) {
        toast('请先连接蓝牙', 'warn');
        return;
      }
      if (state.mode !== 1 || state.disarmPending) {
        toast(state.mode === 0 ? '先点“启动平衡”' : '当前不可遥控', 'warn');
        return;
      }
      e.preventDefault();
      state.joy.pointerId = e.pointerId;
      state.joy.active = true;
      els.joystick.classList.add('active');
      try { els.joystick.setPointerCapture(e.pointerId); } catch (err) {}
      moveJoyFromEvent(e);
    });

    els.joystick.addEventListener('pointermove', function (e) {
      if (!state.joy.active || e.pointerId !== state.joy.pointerId) { return; }
      e.preventDefault();
      moveJoyFromEvent(e);
    });

    function endJoy(e) {
      if (!state.joy.active) { return; }
      if (e && e.pointerId !== undefined && e.pointerId !== state.joy.pointerId) {
        return;
      }
      resetJoystick(true);
    }

    els.joystick.addEventListener('pointerup', endJoy);
    els.joystick.addEventListener('pointercancel', endJoy);
    els.joystick.addEventListener('lostpointercapture', endJoy);
    // 没有成功拿到 pointer capture 时，手指在摇杆外抬起也要能归零
    window.addEventListener('pointerup', endJoy);
    window.addEventListener('pointercancel', endJoy);
    els.joystick.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  /* ----------------------------- 休眠锁 ------------------------------ */

  function requestWakeLock() {
    try {
      if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') { return; }
      if (state.wakeLock) { return; }
      navigator.wakeLock.request('screen').then(function (wl) {
        state.wakeLock = wl;
        wl.addEventListener('release', function () {
          if (state.wakeLock === wl) { state.wakeLock = null; }
        });
      }).catch(function () {});
    } catch (e) {}
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) {}
      state.wakeLock = null;
    }
  }

  /* ----------------------------- 主循环 ------------------------------ */

  var lastLoopAt = performance.now();

  function loop() {
    var now = performance.now();
    var dt = Math.min(200, Math.max(0, now - lastLoopAt));
    lastLoopAt = now;

    if (state.demo && state.mock) {
      var res = state.mock.tick(now, dt);
      if (res && res.lines && res.lines.length) { handleReplyLines(res.lines); }
    }

    pushRcCurrent();
    updateAge(now);
    updateHint();

    if (state.connected && !state.demo && state.lastTelemAt &&
        !state.staleWarned && (now - state.lastTelemAt) > Core.TELEM_STALE_MS) {
      state.staleWarned = true;
      // 遥测失联：清掉摇杆和待发运动帧，恢复后必须重新拖动，不能自动续走旧动作
      clearPendingRc();
      resetJoystick(false);
      if (state.mode === 1) {
        toast('遥测超时：已停止发送遥控，固件 400 ms 后自动归零', 'warn');
      }
    }
  }

  /* ----------------------------- 事件绑定 ------------------------------ */

  function bindEvents() {
    els.btnConnect.addEventListener('click', connectBluetooth);

    els.btnArm.addEventListener('click', function () {
      if (!state.connected) { toast('请先连接蓝牙', 'warn'); return; }
      if (state.mode === 1) { return; }
      if (state.mode === 2 || state.mode === 3) {
        toast('固件正在测试中，先等结束并下电', 'warn');
        return;
      }
      state.disarmPending = false;
      enqueueCommand('BALANCE');
      toast('已发送启动平衡：请扶稳小车', 'info');
    });

    els.btnZero.addEventListener('click', function () {
      resetJoystick(false);
      if (state.connected && state.mode === 1) {
        enqueueCommand('RC 0 0');
        toast('已发送停车归零');
      }
    });

    els.btnStop.addEventListener('click', function () {
      if (!state.connected) { return; }
      resetJoystick(false);
      state.disarmPending = true;
      // 急停优先：丢弃还没发出去的所有旧命令/遥控帧，立刻只发 DISARM
      state.queue = [];
      enqueueCommand('DISARM');
      updateButtons();
      updateModeUi();
      toast('已发送紧急下电 DISARM', 'error');
    });

    els.btnDemo.addEventListener('click', function () {
      if (state.demo) {
        disconnectAll(false);
      } else {
        startDemo();
      }
    });

    els.btnClearLog.addEventListener('click', function () {
      state.logLines = [];
      els.log.textContent = '';
      log('日志已清空');
    });

    els.btnToggleLog.addEventListener('click', function () {
      var collapsed = els.logCard.classList.toggle('collapsed');
      els.btnToggleLog.textContent = collapsed ? '展开' : '收起';
    });

    els.maxSpeed.addEventListener('input', function () {
      var v = parseInt(els.maxSpeed.value, 10);
      state.settings.maxSpeed = Number.isFinite(v) ? v : Core.DEFAULT_MAX_SPEED;
      els.maxSpeedOut.textContent = state.settings.maxSpeed + ' mm/s';
      saveSettings();
      updateRcReadout();
    });

    var turnTimer = null;
    els.turnMax.addEventListener('input', function () {
      var v = parseInt(els.turnMax.value, 10);
      state.settings.turnMax = Number.isFinite(v) ? v : Core.DEFAULT_TURN_MAX;
      els.turnMaxOut.textContent = state.settings.turnMax + ' mm/s';
      saveSettings();
      clearTimeout(turnTimer);
      turnTimer = setTimeout(function () {
        if (state.connected) {
          enqueueCommand('RTURN ' + state.settings.turnMax);
        }
      }, 220);
    });

    var spTimer = null;
    els.spVal.addEventListener('input', function () {
      var v = parseFloat(els.spVal.value);
      state.settings.sp = Number.isFinite(v) ? v : 0.04;
      els.spOut.textContent = state.settings.sp.toFixed(4);
      clearTimeout(spTimer);
      spTimer = setTimeout(function () {
        if (state.connected) {
          enqueueCommand('SP ' + state.settings.sp.toFixed(4));
        }
      }, 250);
    });

    var siTimer = null;
    els.siVal.addEventListener('input', function () {
      var v = parseFloat(els.siVal.value);
      state.settings.si = Number.isFinite(v) ? v : 0.015;
      els.siOut.textContent = state.settings.si.toFixed(4);
      clearTimeout(siTimer);
      siTimer = setTimeout(function () {
        if (state.connected) {
          enqueueCommand('SI ' + state.settings.si.toFixed(4));
        }
      }, 250);
    });

    els.invertSteer.addEventListener('change', function () {
      state.settings.invertSteer = els.invertSteer.checked;
      saveSettings();
      updateRcReadout();
    });

    bindJoystick();

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        resetJoystick(false);
        clearPendingRc();
        if (state.connected && state.mode === 1 && !state.disarmPending) {
          enqueueRc('RC 0 0');       // 尽力发一帧；发不出去也有 400 ms 固件超时
        }
        releaseWakeLock();
      } else if (state.connected && state.mode === 1) {
        requestWakeLock();
      }
    });

    // 桌面浏览器切走窗口/失去焦点时同样清摇杆并归零
    window.addEventListener('blur', function () {
      if (!state.joy.active) { return; }
      resetJoystick(false);
      clearPendingRc();
      if (state.connected && state.mode === 1 && !state.disarmPending) {
        enqueueRc('RC 0 0');
      }
    });

    window.addEventListener('pagehide', function () {
      if (state.connected && state.mode === 1 && !state.disarmPending) {
        enqueueRc('RC 0 0');
      }
    });

    var deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredPrompt = e;
      els.btnInstall.hidden = false;
    });
    els.btnInstall.addEventListener('click', function () {
      if (!deferredPrompt) { return; }
      var ev = deferredPrompt;
      deferredPrompt = null;
      els.btnInstall.hidden = true;
      ev.prompt();
    });
    window.addEventListener('appinstalled', function () {
      deferredPrompt = null;
      els.btnInstall.hidden = true;
    });
  }

  function checkEnvironment() {
    var msgs = [];
    if (!window.isSecureContext) {
      msgs.push('当前不是安全上下文（需 HTTPS 或 localhost），Web Bluetooth 不可用。');
    }
    if (!navigator.bluetooth) {
      msgs.push('当前浏览器不支持 Web Bluetooth，请使用 Android Chrome / Edge。');
    }
    if (msgs.length) {
      els.envWarning.hidden = false;
      els.envWarning.textContent = msgs.join(' ');
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) { return; }
    if (location.protocol !== 'https:' &&
        location.hostname !== 'localhost' &&
        location.hostname !== '127.0.0.1') {
      return;
    }
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function (err) {
        log('Service Worker 注册失败: ' + (err && err.message ? err.message : err));
      });
    });
  }

  function init() {
    loadSettings();
    applySettingsToControls();
    checkEnvironment();
    bindEvents();
    updateAll();
    registerServiceWorker();
    log('平衡车遥控已加载：先给小车通电，再点“连接蓝牙”（JDY-33-BLE）');

    // 联调/预览用：?demo=1 自动进入演示模式；&arm=1 自动 BALANCE；&drive=1 自动推杆
    setInterval(loop, 50);
    try {
      var params = new URLSearchParams(location.search);
      if (params.get('demo') === '1') {
        startDemo();
        var demoEpoch = state.epoch;
        var demoAlive = function () {
          return state.demo && state.connected && !!state.mock &&
            state.epoch === demoEpoch;
        };
        if (params.get('arm') === '1') {
          setTimeout(function () {
            if (demoAlive() && state.mode === 0) {
              enqueueCommand('BALANCE');
            }
          }, 300);
        }
        if (params.get('drive') === '1') {
          setTimeout(function () {
            if (!demoAlive() || state.mode !== 1) { return; }
            state.joy.active = true;
            state.joy.nx = 0.35;
            state.joy.ny = 0.8;
            els.joystick.classList.add('active');
            var r = els.joystick.getBoundingClientRect();
            var g = Math.max(30, r.width / 2 - 28);
            var dx = 0.35 * g;
            var dy = -0.8 * g;
            els.joyKnob.style.transform =
              'translate(calc(-50% + ' + dx.toFixed(1) + 'px), calc(-50% + ' +
              dy.toFixed(1) + 'px))';
            updateRcReadout();
          }, 900);
        }
        return;
      }
    } catch (e) { /* 参数解析失败忽略 */ }
  }

  init();
})();
