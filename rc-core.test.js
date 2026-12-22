/*
 * rc-core.js 的 Node 自测：
 *   node app/rc-core.test.js
 */
'use strict';

const assert = require('assert');
const Core = require('./rc-core.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok - ' + name);
  } catch (e) {
    console.error('FAIL - ' + name);
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
}

test('parseTelemetry: 旧固件 13 字段', () => {
  const d = Core.parseTelemetry(
    'B,1234,-52,321,1,100,120,-130,200,15,290,-305,44\r\n');
  assert.strictEqual(d.ms, 1234);
  assert.strictEqual(d.pitch, -5.2);
  assert.strictEqual(d.pwm, 321);
  assert.strictEqual(d.mode, 1);
  assert.strictEqual(d.count, 100);
  assert.strictEqual(d.vLeft, 120);
  assert.strictEqual(d.vRight, -130);
  assert.strictEqual(d.vRef, 200);
  assert.strictEqual(d.setpoint, 1.5);
  assert.strictEqual(d.dutyLeft, 290);
  assert.strictEqual(d.dutyRight, -305);
  assert.strictEqual(d.rx, 44);
  assert.strictEqual(d.vTarget, null);
  assert.strictEqual(d.turn, null);
  assert.strictEqual(d.rcOnline, null);
});

test('parseTelemetry: 新固件 16 字段（含 RC 状态）', () => {
  const d = Core.parseTelemetry(
    'B,5000,23,-10,1,1234,150,90,120,8,-200,180,6789,120,30,1\r\n');
  assert.strictEqual(d.ms, 5000);
  assert.strictEqual(d.pitch, 2.3);
  assert.strictEqual(d.vTarget, 120);
  assert.strictEqual(d.turn, 30);
  assert.strictEqual(d.rcOnline, true);
  const off = Core.parseTelemetry(
    'B,5000,23,-10,0,1234,0,0,0,0,0,0,0,0,0,0');
  assert.strictEqual(off.rcOnline, false);
  assert.strictEqual(off.vTarget, 0);
});

test('parseTelemetry: 非法输入返回 null', () => {
  assert.strictEqual(Core.parseTelemetry(''), null);
  assert.strictEqual(Core.parseTelemetry('# BAL ready'), null);
  assert.strictEqual(Core.parseTelemetry('B,1,2,3'), null);
  assert.strictEqual(Core.parseTelemetry('B,1,2,3,4,5,6,7,8,9,10,11,12x'), null);
  assert.strictEqual(Core.parseTelemetry('B,1,2,3,4,5,6,7,8,9,10,11,12,'), null);
  assert.strictEqual(Core.parseTelemetry(null), null);
  // 中间缺字段也必须拒绝，不能只靠 parseInt 截断
  assert.strictEqual(Core.parseTelemetry('B,1,2,3,4,5,6,7,8,9,,11,12'), null);
});

test('parseTelemetry: 末尾追加更多字段不破坏解析', () => {
  const d = Core.parseTelemetry(
    'B,1,2,3,4,5,6,7,8,9,10,11,12,13,14,1,99,100');
  assert.strictEqual(d.rx, 12);
  assert.strictEqual(d.vTarget, 13);
  assert.strictEqual(d.turn, 14);
  assert.strictEqual(d.rcOnline, true);
});

test('mapJoystick: 中心死区、满量程与限幅', () => {
  const center = Core.mapJoystick(0, 0, { maxSpeed: 150 });
  assert.deepStrictEqual(center, { v: 0, steer: 0, active: false });

  const dead = Core.mapJoystick(0.05, -0.07, { maxSpeed: 150 });
  assert.deepStrictEqual(dead, { v: 0, steer: 0, active: false });

  // 轻微推杆在死区之外平滑起步，不会突然跳满
  const small = Core.mapJoystick(0.1, 0.1, { maxSpeed: 150 });
  assert(small.v > 0 && small.v < 10, 'v small=' + small.v);
  assert(small.steer > 0 && small.steer < 60, 'steer small=' + small.steer);

  const fwd = Core.mapJoystick(0, 1, { maxSpeed: 150 });
  assert.strictEqual(fwd.v, 150);
  assert.strictEqual(fwd.steer, 0);
  assert.strictEqual(fwd.active, true);

  const backRight = Core.mapJoystick(1, -1, { maxSpeed: 200 });
  assert.strictEqual(backRight.v, -200);
  assert.strictEqual(backRight.steer, 1000);

  // App 侧 maxSpeed 超过固件硬上限也只能到 300
  const capped = Core.mapJoystick(0, 1, { maxSpeed: 9999 });
  assert.strictEqual(capped.v, 300);

  // 反转左右转向
  const inv = Core.mapJoystick(1, 0, { invertSteer: true });
  assert.strictEqual(inv.steer, -1000);
});

test('buildRcCommand: 限幅、取整和格式', () => {
  assert.strictEqual(Core.buildRcCommand(150, 0), 'RC 150 0');
  assert.strictEqual(Core.buildRcCommand(-150.4, 250.6), 'RC -150 251');
  assert.strictEqual(Core.buildRcCommand(9999, -9999), 'RC 300 -1000');
  assert.strictEqual(Core.buildRcCommand(-9999, 9999), 'RC -300 1000');
  assert.strictEqual(Core.buildRcCommand(NaN, NaN), 'RC 0 0');
});

test('describeMode 与遥测超时判断', () => {
  assert(Core.describeMode(0).includes('未上电'));
  assert(Core.describeMode(1).includes('平衡'));
  assert.strictEqual(Core.isTelemetryStale(1000, 0), true);
  assert.strictEqual(Core.isTelemetryStale(1000, 950), false);
  assert.strictEqual(Core.isTelemetryStale(3000, 950), true);
});

test('模拟器：未 ARM 拒绝 RC，BALANCE 后接受', () => {
  const fw = Core.createMockFirmware();
  fw.tick(100, 50);
  const rj = fw.command('RC 150 0');
  assert(rj.some((l) => l.includes('RC 拒绝')), rj.join('\n'));
  assert.strictEqual(fw.state().mode, 0);

  const arm = fw.command('BALANCE');
  assert(arm.some((l) => l.startsWith('# ARMED')));
  assert.strictEqual(fw.state().mode, 1);

  const first = fw.command('RC 150 0');
  assert.strictEqual(first.length, 1);
  assert(first[0].includes('RC DRIVE'), first[0]);
  const second = fw.command('RC 150 0');
  assert.deepStrictEqual(second, []);            // 持续发送不刷屏
  assert.strictEqual(fw.state().active, true);
});

test('模拟器：斜坡、超时归零与 TELEM 输出', () => {
  const fw = Core.createMockFirmware();
  let now = 0;
  let lines = [];
  function step(ms) {
    now += ms;
    lines = lines.concat(fw.tick(now, ms).lines);
  }
  fw.command('TELEM 1');
  fw.command('BALANCE');
  now += 50;
  lines = lines.concat(fw.tick(now, 50).lines);

  // 连续 20 Hz 发送 1 秒：300 mm/s（被固件限制在 ±300）
  for (let i = 0; i < 20; i++) {
    fw.command('RC 999 1000');
    step(50);
  }
  assert.strictEqual(fw.state().vTarget, 300);
  assert.strictEqual(fw.state().turn, 80);
  // 300 mm/s 斜坡 1000 mm/s^2 需要 0.3 s；1000 ms 后稳定在 300
  const telems = lines.filter((l) => l.startsWith('B,')).map(Core.parseTelemetry);
  assert(telems.length >= 8, 'telem count=' + telems.length);
  const last = telems[telems.length - 1];
  assert.strictEqual(last.mode, 1);
  assert.strictEqual(last.vTarget, 300);
  assert.strictEqual(last.turn, 80);
  assert.strictEqual(last.rcOnline, true);
  assert(last.vLeft > 300, 'left faster than right when turning right');
  assert(last.vRight < 300, 'right slower than left when turning right');
  assert(last.vLeft - last.vRight > 150, 'differential present');
  assert(last.dutyLeft > last.dutyRight, 'left duty > right duty on right turn');

  // 最后一条 RC 在 t=950ms 发出，t=1000ms 已过 50ms。
  // 再走 349ms（共 399ms）仍在线，再 1ms（共 400ms）立即归零。
  step(349);
  assert.strictEqual(fw.state().active, true);
  step(1);
  assert.strictEqual(fw.state().active, false);
  assert.strictEqual(fw.state().vTarget, 0);
  assert.strictEqual(fw.state().turn, 0);
  assert(lines.some((l) => l.includes('RC TIMEOUT')), 'timeout log expected');

  // 斜坡从 0 重新开始不超过一个步进
  fw.command('RC 100 0');
  step(50);
  assert(fw.state().vTarget > 0 && fw.state().vTarget <= 50.001);
});

test('模拟器：松手斜坡减速、DISARM 清零、RTURN 限幅', () => {
  const fw = Core.createMockFirmware();
  let now = 0;
  function step(ms) { now += ms; return fw.tick(now, ms); }
  fw.command('BALANCE');
  for (let i = 0; i < 20; i++) {
    fw.command('RC 200 0');
    step(50);
  }
  assert.strictEqual(fw.state().vTarget, 200);
  fw.command('RC 0 0');
  step(50);
  // 减速斜坡 300 mm/s^2：50 ms 降 15 mm/s，而不是加速时的 50 mm/s
  assert(Math.abs(fw.state().vTarget - 185) <= 1,
         'release uses slower decel ramp, got ' + fw.state().vTarget);
  for (let i = 0; i < 20; i++) { fw.command('RC 0 0'); step(50); }
  assert.strictEqual(fw.state().vTarget, 0);
  assert.strictEqual(fw.state().active, true);

  // 速度环调参命令 SP / SI：修改后 ? 回读带出最新值
  const p1 = fw.command('SP 0.0300');
  assert(p1[0].includes('SP=0.0300'), p1[0]);
  const p2 = fw.command('SI 0.0030');
  assert(p2[0].includes('SP=0.0300') && p2[0].includes('SI=0.0030'), p2[0]);
  assert.strictEqual(fw.state().sp, 0.03);
  assert.strictEqual(fw.state().si, 0.003);
  assert(fw.command('?')[0].includes('SI=0.0030'));
  assert(fw.command('SI abc')[0].includes('需要一个数值'));

  const t1 = fw.command('RTURN 9999');
  assert(t1[0].includes('RTURN=300'));
  const t2 = fw.command('RTURN -5');
  assert(t2[0].includes('RTURN=10'));

  fw.command('RC 200 500');
  step(50);
  assert(fw.state().vTarget > 0);
  const d = fw.command('DISARM');
  assert(d.some((l) => l.startsWith('# DISARM')));
  assert.strictEqual(fw.state().mode, 0);
  assert.strictEqual(fw.state().active, false);
  assert.strictEqual(fw.state().vTarget, 0);
  assert.strictEqual(fw.state().turn, 0);

  const after = fw.command('RC 100 0');
  assert(after.some((l) => l.includes('RC 拒绝')));
});

if (!process.exitCode) {
  console.log('\nPASS: ' + passed + ' test group(s)');
}
