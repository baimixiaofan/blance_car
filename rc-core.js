/*
 * 平衡车遥控 PWA 的核心纯逻辑：遥测解析、摇杆映射、命令生成，
 * 以及一个与固件协议一致的演示/测试用模拟器（不涉及 DOM 和蓝牙）。
 *
 * 浏览器：作为 <script src="rc-core.js"> 加载后挂到 window.RcCore
 * Node  ：const Core = require('./rc-core.js')（用于自测）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RcCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var V_MAX = 300;                 // 与固件 RC_CONTROL_V_MAX_MMS 一致
  var STEER_MAX = 1000;            // 与固件 RC_CONTROL_STEER_MAX 一致
  var RC_TIMEOUT_MS = 400;         // 与固件 RC_CONTROL_TIMEOUT_US 一致
  var DEFAULT_MAX_SPEED = 150;     // App 默认油门上限（低于固件硬上限 300）
  var DEFAULT_TURN_MAX = 80;       // 固件 RTURN 默认值
  var TURN_MIN = 10;
  var TURN_LIMIT = 300;
  var TELEM_STALE_MS = 1200;

  var INT_RE = /^[+-]?\d+$/;

  function clamp(x, lo, hi) {
    if (!(x > lo)) { return lo; }   // NaN 也落到 lo
    if (x > hi) { return hi; }
    return x;
  }

  function toInt(s) {
    if (typeof s !== 'string' || !INT_RE.test(s)) { return null; }
    var n = parseInt(s, 10);
    return Number.isFinite(n) ? n : null;
  }

  function roundHalfAway(x) {
    if (!Number.isFinite(x)) { return 0; }
    return x >= 0 ? Math.round(x) : -Math.round(-x);
  }

  /*
   * 解析遥测行：
   *   B,ms,pitch10,pwm,mode,cnt,vL,vR,vw_ref,sp10,dutyL,dutyR,rxn[,v_tgt,turn,rc]
   * 旧固件只有前 13 项，新固件多 3 项；多出的字段以后继续追加也不应破坏解析。
   */
  function parseTelemetry(line) {
    if (typeof line !== 'string') { return null; }
    var text = line.trim();
    if (text.slice(0, 2) !== 'B,') { return null; }
    var f = text.split(',');
    if (f.length < 13) { return null; }
    var nums = [];
    for (var i = 1; i < f.length; i++) {
      var n = toInt(f[i]);
      if (n === null) { return null; }
      nums.push(n);
    }
    var d = {
      ms: nums[0],
      pitch: nums[1] / 10,
      pwm: nums[2],
      mode: nums[3],
      count: nums[4],
      vLeft: nums[5],
      vRight: nums[6],
      vRef: nums[7],
      setpoint: nums[8] / 10,
      dutyLeft: nums[9],
      dutyRight: nums[10],
      rx: nums[11],
      vTarget: null,
      turn: null,
      rcOnline: null
    };
    if (nums.length >= 14) { d.vTarget = nums[12]; }
    if (nums.length >= 15) { d.turn = nums[13]; }
    if (nums.length >= 15) { d.rcOnline = nums[14] !== 0; }
    return d;
  }

  /* 摇杆映射：nx 向右为正，ny 向上（前进）为正，范围 [-1, 1]。 */
  function mapJoystick(nx, ny, opts) {
    var o = opts || {};
    var dead = (o.deadzone === undefined) ? 0.08 : o.deadzone;
    var maxSpeed = (o.maxSpeed === undefined) ? DEFAULT_MAX_SPEED : o.maxSpeed;
    var invert = !!o.invertSteer;

    maxSpeed = clamp(maxSpeed, 0, V_MAX);

    function applyDeadzone(v) {
      var a = Math.abs(v);
      if (!(a > dead)) { return 0; }
      var s = (a - dead) / (1 - dead);
      return (v < 0 ? -1 : 1) * clamp(s, 0, 1);
    }

    var x = applyDeadzone(clamp(nx, -1, 1));
    var y = applyDeadzone(clamp(ny, -1, 1));
    var v = clamp(roundHalfAway(y * maxSpeed), -V_MAX, V_MAX);
    var steer = clamp(roundHalfAway(x * STEER_MAX), -STEER_MAX, STEER_MAX);
    if (invert) { steer = -steer; }
    return { v: v, steer: steer, active: (v !== 0 || steer !== 0) };
  }

  function buildRcCommand(v, steer) {
    var cv = clamp(roundHalfAway(v), -V_MAX, V_MAX);
    var cs = clamp(roundHalfAway(steer), -STEER_MAX, STEER_MAX);
    return 'RC ' + cv + ' ' + cs;
  }

  function describeMode(mode) {
    switch (mode) {
      case 0: return '未上电 (OFF)';
      case 1: return '平衡中 (ARMED)';
      case 2: return '开环测试中';
      case 3: return '轮速测试中';
      default: return '未知模式 (' + mode + ')';
    }
  }

  function isTelemetryStale(nowMs, lastTelemAt, limitMs) {
    var lim = limitMs || TELEM_STALE_MS;
    return lastTelemAt <= 0 || (nowMs - lastTelemAt) > lim;
  }

  /*
   * 演示 / 自动化测试用固件模拟器。行为对齐 balance.c 的遥控部分：
   *   - 只有 MODE_ARMED(1) 接受 RC；
   *   - 400 ms 没有新 RC 立即把速度/差速归零并输出一次超时日志；
   *   - 正常松手（持续收到 RC 0 0）按 1000 mm/s^2、800 mm/s^2 斜坡减速；
   *   - DISARM 立即回 OFF 并清空速度；TELEM 1 后 10 Hz 输出 B 行。
   */
  function createMockFirmware() {
    var st = {
      nowMs: 0,
      mode: 0,
      telemOn: false,
      telemAccum: 0,
      vCmd: 0,
      steerCmd: 0,
      active: false,
      lastCmdAt: 0,
      vTarget: 0,
      turn: 0,
      turnMax: DEFAULT_TURN_MAX,
      sp: 0.040,
      si: 0.015,
      vLeft: 0,
      vRight: 0,
      dutyLeft: 0,
      dutyRight: 0,
      count: 0,
      rxBytes: 0
    };

    function paramsLine() {
      return '# KP=36.000 KI=1.200 KD=3.500 NULL=0.00 SP=' + st.sp.toFixed(4) +
        ' SI=' + st.si.toFixed(4) + ' V=' + st.vTarget.toFixed(1) +
        ' DIR=+1 WKP=1.000 WKI=8.000 RTURN=' + Math.round(st.turnMax);
    }

    function command(line) {
      var raw = String(line || '').trim();
      if (!raw) { return []; }
      st.rxBytes += raw.length + 2;
      var parts = raw.split(/\s+/);
      var cmd = parts[0].toUpperCase();
      var arg1 = parts[1];
      var out = [];

      if (cmd === 'TELEM') {
        var tv = parseFloat(arg1);
        st.telemOn = Number.isFinite(tv) && tv >= 0.5;
        return out;
      }
      if (cmd === 'RC') {
        if (st.mode !== 1) {
          out.push('# RC 拒绝: 先 BALANCE 进入平衡');
          return out;
        }
        var v = parseFloat(arg1);
        var s = parseFloat(parts[2]);
        if (!Number.isFinite(v) || !Number.isFinite(s)) {
          out.push('# RC 拒绝: 用法 RC <速度mm/s> <转向-1000..1000>');
          return out;
        }
        var wasActive = st.active;
        st.vCmd = clamp(v, -V_MAX, V_MAX);
        st.steerCmd = clamp(roundHalfAway(s), -STEER_MAX, STEER_MAX);
        st.active = true;
        st.lastCmdAt = st.nowMs;
        if (!wasActive) {
          out.push('# RC DRIVE: 速度±' + V_MAX + ' mm/s 转向±' + STEER_MAX +
                   ' 差速±' + Math.round(st.turnMax) + ' mm/s，超时 ' +
                   RC_TIMEOUT_MS + 'ms 归零');
        }
        return out;
      }
      if (cmd === 'SP' || cmd === 'SI') {
        var pv = parseFloat(arg1);
        if (!Number.isFinite(pv)) {
          out.push('# ' + cmd + ' 需要一个数值');
          return out;
        }
        if (cmd === 'SP') { st.sp = pv; } else { st.si = pv; }
        out.push(paramsLine());
        return out;
      }
      if (cmd === 'RTURN') {
        var t = parseFloat(arg1);
        if (!Number.isFinite(t)) {
          out.push('# RTURN 拒绝: 用法 RTURN <10..300 mm/s>');
          return out;
        }
        st.turnMax = clamp(t, TURN_MIN, TURN_LIMIT);
        out.push('# RTURN=' + Math.round(st.turnMax) + ' mm/s');
        return out;
      }
      if (cmd === 'BALANCE' || cmd === 'ARM') {
        if (st.mode === 1) {
          out.push('# ARMED CONTINUOUS (no timeout)');
          return out;
        }
        if (st.mode !== 0) {
          out.push('# BALANCE 拒绝: 先等当前测试结束或 DISARM');
          return out;
        }
        st.mode = 1;
        st.vCmd = 0;
        st.steerCmd = 0;
        st.active = false;
        st.vTarget = 0;
        st.turn = 0;
        out.push('# ARMED（先跑 0 ms 上电自检）');
        return out;
      }
      if (cmd === 'DISARM') {
        st.mode = 0;
        st.vCmd = 0;
        st.steerCmd = 0;
        st.active = false;
        st.vTarget = 0;
        st.turn = 0;
        st.dutyLeft = 0;
        st.dutyRight = 0;
        out.push('# DISARM: 命令');
        return out;
      }
      if (cmd === 'RESET') {
        st.vTarget = 0;
        st.turn = 0;
        st.vLeft = 0;
        st.vRight = 0;
        st.count = 0;
        out.push('# RESET ok');
        return out;
      }
      if (cmd === '?') {
        out.push(paramsLine());
        return out;
      }
      if (cmd === 'V') {
        var vv = parseFloat(arg1);
        if (Number.isFinite(vv) && st.mode === 1) {
          st.active = false;
          st.vTarget = clamp(vv, -800, 800);
          st.turn = 0;
          out.push('# V=' + st.vTarget.toFixed(1) + ' (演示)');
        }
        return out;
      }
      out.push('# 未知命令: ' + parts[0]);
      return out;
    }

    function slew(cur, target, maxStep) {
      var err = target - cur;
      if (err > maxStep) { return cur + maxStep; }
      if (err < -maxStep) { return cur - maxStep; }
      return target;
    }

    function tick(nowMs, dtMs) {
      var out = [];
      st.nowMs = nowMs;

      if (st.active && (nowMs - st.lastCmdAt) >= RC_TIMEOUT_MS) {
        st.active = false;
        st.vCmd = 0;
        st.steerCmd = 0;
        st.vTarget = 0;
        st.turn = 0;
        out.push('# RC TIMEOUT: ' + RC_TIMEOUT_MS +
                 'ms 无遥控命令，速度/转向归零（保持平衡）');
      }

      var targetV = st.active ? st.vCmd : 0;
      var targetTurn = st.active ? (st.steerCmd / STEER_MAX) * st.turnMax : 0;
      // 与平台固件一致：加速 1000 mm/s²，朝 0 / 更小速度回退用 300 mm/s²
      var vRate = Math.abs(targetV) < Math.abs(st.vTarget) ? 300 : 1000;
      st.vTarget = clamp(slew(st.vTarget, targetV, vRate * dtMs / 1000),
                         -V_MAX, V_MAX);
      st.turn = clamp(slew(st.turn, targetTurn, 800 * dtMs / 1000),
                      -st.turnMax, st.turnMax);

      var appliedTurn = st.mode === 1 ? st.turn : 0;
      var targetL = st.vTarget + appliedTurn;
      var targetR = st.vTarget - appliedTurn;
      var alpha = 1 - Math.exp(-dtMs / 60);
      st.vLeft += (targetL - st.vLeft) * alpha;
      st.vRight += (targetR - st.vRight) * alpha;
      st.dutyLeft = clamp(roundHalfAway(targetL * 1.4 + (st.vLeft - targetL) * 2.5),
                          -1000, 1000);
      st.dutyRight = clamp(roundHalfAway(targetR * 1.4 + (st.vRight - targetR) * 2.5),
                           -1000, 1000);
      if (st.mode !== 1) {
        st.vLeft *= 0.7;
        st.vRight *= 0.7;
      }
      // 65 mm 轮径、1560 count/rev：每计数约 0.1309 mm
      st.count += ((st.vLeft + st.vRight) / 2) * dtMs / 1000 / 0.1309;

      st.telemAccum += dtMs;
      if (st.telemOn && st.telemAccum >= 100) {
        st.telemAccum -= 100;
        var pitch = st.mode === 1
          ? 1.4 * Math.sin(nowMs / 280) + 0.6 * Math.sin(nowMs / 97)
          : 0;
        var pwm = Math.round((st.dutyLeft + st.dutyRight) / 2);
        out.push(
          'B,' + Math.round(nowMs) + ',' + roundHalfAway(pitch * 10) + ',' + pwm +
          ',' + st.mode + ',' + Math.round(st.count) + ',' +
          Math.round(st.vLeft) + ',' + Math.round(st.vRight) + ',' +
          Math.round(st.vTarget) + ',0,' + st.dutyLeft + ',' + st.dutyRight +
          ',' + st.rxBytes + ',' + Math.round(st.vTarget) + ',' +
          Math.round(appliedTurn) + ',' + (st.active ? 1 : 0)
        );
      }
      return { lines: out, state: st };
    }

    function state() {
      return {
        mode: st.mode, active: st.active, vTarget: st.vTarget,
        turn: st.turn, turnMax: st.turnMax, sp: st.sp, si: st.si,
        telemOn: st.telemOn
      };
    }

    return { command: command, tick: tick, state: state };
  }

  return {
    V_MAX: V_MAX,
    STEER_MAX: STEER_MAX,
    RC_TIMEOUT_MS: RC_TIMEOUT_MS,
    DEFAULT_MAX_SPEED: DEFAULT_MAX_SPEED,
    DEFAULT_TURN_MAX: DEFAULT_TURN_MAX,
    TURN_MIN: TURN_MIN,
    TURN_LIMIT: TURN_LIMIT,
    TELEM_STALE_MS: TELEM_STALE_MS,
    clamp: clamp,
    parseTelemetry: parseTelemetry,
    mapJoystick: mapJoystick,
    buildRcCommand: buildRcCommand,
    describeMode: describeMode,
    isTelemetryStale: isTelemetryStale,
    createMockFirmware: createMockFirmware
  };
});
