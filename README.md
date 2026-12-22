# 平衡车遥控 PWA 使用与部署

这是给手机用的网页 App（PWA）：用 **Android Chrome / Edge 的 Web Bluetooth**
连接 `JDY-33-BLE`，通过蓝牙串口向固件发送 `RC` / `BALANCE` / `DISARM`，显示
10 Hz 遥测并提供虚拟摇杆。协议与安全设计见 [`../doc/remote_control.md`](../doc/remote_control.md)。

> **当前已部署地址**：<https://baimixiaofan.github.io/blance_car/>
> （GitHub Pages，`gh-pages` 分支根目录即本目录 `app/` 的内容，HTTPS 已强制启用。）

## 目录

| 文件 | 说明 |
|---|---|
| `index.html` | 页面结构 |
| `styles.css` | 手机优先样式 |
| `rc-core.js` | 纯逻辑：遥测解析、摇杆映射、命令生成、模拟固件（浏览器 / Node 通用） |
| `app.js` | 蓝牙连接、发送队列、摇杆与界面事件 |
| `manifest.webmanifest` | PWA 清单（名称、图标、standalone） |
| `sw.js` | Service Worker，缓存外壳供离线打开 |
| `icons/` | 192 / 512 PNG 图标（512 兼作 maskable） |
| `rc-core.test.js` | `rc-core.js` 的 Node 自测：`node app/rc-core.test.js` |

## 为什么不能直接双击 HTML 给手机用

Web Bluetooth 只允许在**安全上下文**中调用。手机 Chrome 打开
`http://192.168.x.x:8080` 这类普通局域网 http 地址会直接禁用蓝牙；而
`file://` 页面虽然在部分 Chrome 上被视为安全上下文，但 manifest / Service Worker
不可用（不能安装为 PWA），也不适合作为正式入口。

## 部署方式（任选其一）

### 方式 A（推荐）：放到任意 HTTPS 静态站点

把 `app/` 目录里的**全部文件和图标目录**按原结构上传到支持 HTTPS 的静态托管，
例如 GitHub Pages、Cloudflare Pages、公司内网 HTTPS 服务器。手机 Chrome 打开
`https://<你的域名>/.../index.html`：

1. 首次会弹出「添加到主屏幕 / 安装应用」提示（或点右上角「安装」按钮）；
2. 安装后从桌面图标打开，地址栏隐藏，就是独立 App 样子；
3. 之后断网也能打开界面（蓝牙仍由手机本地提供，不依赖互联网）。

需要公开部署到公网前，请先确认是否允许把页面放到外部服务（页面本身不含密钥）。

### 方式 B：不部署，用 USB 调试 + localhost（最省事）

`localhost` 也算安全上下文，Web Bluetooth 和 Service Worker 都可用：

```powershell
# 电脑上，仓库根目录
python -m http.server 8080 --directory app

# 另一终端：手机打开 USB 调试并连接电脑后
adb reverse tcp:8080 tcp:8080
```

手机 Chrome 打开 `http://localhost:8080/`。注意：断开 USB 后 `adb reverse`
失效，页面也就打不开了；适合验证，日常驾驶用方式 A 安装到桌面更稳。

### 方式 C：电脑/手机本地预览界面（不连蓝牙）

电脑或手机浏览器直接打开 `index.html?demo=1` 进入**演示模式**，使用内置模拟固件
（不访问蓝牙），可点「启动平衡」并拖动摇杆看完整流程；`?demo=1&arm=1&drive=1`
会自动进入平衡并推杆，适合截图。也可以直接点页面里的「演示模式」按钮。

## 手机连接与驾驶步骤

1. **先给小车上电**，等约 1 秒让固件完成 `AT+ENLOG1` / `AT+BAUD8`，模块与 MCU
   统一到 115200 8N1。不要在小车断电时先连蓝牙再上电。
2. 手机打开 App，点右上角「**连接蓝牙**」，在系统弹窗里选 **`JDY-33-BLE`**。
   （Android 经典蓝牙串口 SPP 不能给网页用；App 走的是 JDY-33 的 BLE 透传入口。）
3. 连接成功后 App 自动发 `TELEM 1` 和 `RTURN <转向力度>`，等待遥测出现
   「未上电 (OFF)」等状态。若一直「等待遥测」，断开重连；仍不行则给小车断电重启。
4. 把车扶稳直立（固件要求 `|pitch| < 10°` 且角速度小），点「**启动平衡**」，
   界面变为绿色「平衡中 (ARMED)」。
5. 在摇杆区拖动驾驶：上=前进、下=后退、左右=差速转向。**松手立即发送 `RC 0 0`**，
   固件按斜坡减速；手机切后台或蓝牙断开时，固件 **400 ms** 收不到新命令会自动把
   速度和差速清零并继续原地平衡。
6. 异常时点「**紧急下电**」（`DISARM`），电机立即停止输出（车会倒下，注意扶住）。
7. 在「参数与演示」里可调油门上限（50–300 mm/s，默认 150）、转向力度 `RTURN`
   （20–300 mm/s，默认 80，写入固件运行内存）以及「反转左右转向」。设置保存在
   浏览器 localStorage。

## 首次上车前请核对

- 手机系统：Android + Chrome/Edge。微信、QQ 内置浏览器和 iOS Safari 不支持
  Web Bluetooth。
- App 只请求名字以 `JDY-33` 开头或广播 `0xFFE0` 服务的设备；连接后按特征属性
  自动挑选「可写」和「可通知」特征，不假定 FFE1/FFE2 方向。
- 固件侧只接受进入 `ARMED` 后的 `RC`，不会因遥控帧自动上电；速度硬上限 ±300 mm/s；
  转向差速不会挤占直立环的轮速目标余量。
- 轮向先用原有开环测试 `T 200`（架空空转、非 ARMED）确认；**不要**在车轮悬空时
  以 ARMED 平衡状态试驾驶（缺少真实车身反馈，平衡环会让轮子猛转）。之后落地、
  有人护车，低速小油门短推短放确认前进/转向方向和松手减速；转向反了优先用
  App 的「反转左右转向」或 `rc_cli.py --invert-steer`，不要一上来高速试车。
- 转向力度 `RTURN`、油门上限都是保守默认值，实际手感需要安全场地内低速调整。

## 固件命令速查

| 命令 | 说明 |
|---|---|
| `RC <v_mms> <steer>` | 遥控速度（-300..300，正=车头）与转向（-1000..1000，正=右转）；仅 ARMED 接受 |
| `RTURN <mm_s>` | 满转向时的左右轮差速幅值，10..300，默认 80 |
| `BALANCE` | 未上电时请求上电平衡（固件检查姿态）；已上电时保持连续平衡 |
| `DISARM` | 立即下电并清空速度、遥控状态 |
| `TELEM 1` | 打开 10 Hz 遥测 `B,...`（末尾新增速度给定/差速/RC 在线） |

更完整的协议、安全门控、遥测字段和排查步骤见
[`../doc/remote_control.md`](../doc/remote_control.md)。
