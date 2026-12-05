#!/usr/bin/env node
/**
 * Waits for Metro to be ready, then runs react-native run-ios or run-android.
 * Used by yarn dev so the app launches after the packager is up.
 * iOS: --simulator "Device Name"，优先用 argv[4]（命令行传入），否则读 rn-dev.config.json "ios.simulator"。
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn, execSync } = require('child_process');

const target = process.argv[2] || 'ios'; // ios | ios:real | android | android:real
const METRO_PORT = parseInt(process.argv[3] || process.env.METRO_PORT || '8081', 10);
/** 可选：命令行传入的 iOS 模拟器名（argv[4]），覆盖 rn-dev.config.json 的 ios.simulator。 */
const SIMULATOR_OVERRIDE = (process.argv[4] || '').trim() || null;
const POLL_INTERVAL_MS = 800;
const METRO_WAIT_TIMEOUT_MS = 60000;

/**
 * 通过 adb devices 找第一个非模拟器设备（serial 不以 emulator- 开头）。
 * @returns {string|null} 设备 id 或 null
 */
function getFirstRealAndroidDevice() {
  try {
    const out = execSync('adb devices', { encoding: 'utf8' });
    const lines = out.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('List of devices')) continue;
      const serial = trimmed.split(/\s+/)[0];
      if (serial && !serial.startsWith('emulator-')) return serial;
    }
  } catch (_) {}
  return null;
}

function getIosSimulator() {
  try {
    const configPath = path.resolve(__dirname, '..', 'rn-dev.config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const conf = JSON.parse(raw);
    const name = conf.ios && conf.ios.simulator;
    if (typeof name === 'string' && name.trim()) return name.trim();
  } catch (_) {}
  return null;
}

/**
 * 把模拟器名解析成唯一 UDID。
 * 为什么不直接用 RN CLI 的 `--simulator <name>`：当系统里有多台同名模拟器（如两台 "iPhone 16 Pro"）
 * 或已有别的模拟器处于 Booted 状态时，CLI 的按名匹配会挑到已 booted 的那台（哪怕名字不符），导致装错机。
 * 改成精确匹配名字 → 拿 UDID → 传 `--udid`，CLI 必装到这台。同名多台时优先已 Booted 的，其次第一台。
 * @returns {{udid:string, booted:boolean}|null}
 */
function resolveSimulatorUdid(name) {
  try {
    const json = execSync('xcrun simctl list devices available --json', {
      encoding: 'utf8',
    });
    const data = JSON.parse(json);
    const matches = [];
    for (const runtime of Object.keys(data.devices || {})) {
      for (const dev of data.devices[runtime] || []) {
        // isAvailable 已被 --json available 过滤，这里只按名字精确匹配（避免 "16 Pro" 命中 "16 Pro Max"）
        if (dev.name === name) {
          matches.push({ udid: dev.udid, booted: dev.state === 'Booted' });
        }
      }
    }
    if (matches.length === 0) return null;
    return matches.find((m) => m.booted) || matches[0];
  } catch (_) {
    return null;
  }
}

/** devicectl 补全连接/配对信息；--quiet 保证 stdout 只有 JSON。 */
function getCoreDevices(warnings) {
  try {
    const data = JSON.parse(execSync('xcrun devicectl list devices --quiet --json-output -', {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    }));
    if (!Array.isArray(data.result?.devices)) throw new Error('缺少 result.devices');
    return data.result.devices;
  } catch (e) {
    warnings.push(`devicectl 检测失败，回退 xctrace（连接方式未知）：${e.message}`);
    return [];
  }
}

/* ── 设备占用锁（让多个 yarn dev 自动避让，各占一台真机）──
 * 一台真机同一时刻只能被一个 dev 用。系统层面没有「设备被占用」标志，所以自己用 lockfile 记：
 * 选中设备后在锁目录写 <udid>.lock（内含本进程 pid）；下一个 dev 选机时跳过「锁存在且 pid 还活着」
 * 的设备。dev 退出删锁；pid 已死的陈旧锁视为无效（自愈，不会永久占着）。 */
const DEVICE_LOCK_DIR = path.join(os.tmpdir(), 'flops-dev-device-locks');

function lockPathFor(udid) {
  return path.join(DEVICE_LOCK_DIR, `${udid.toUpperCase()}.lock`);
}

/** 某 pid 是否还活着（kill 0 探测，不真发信号）。 */
function pidAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // EPERM = 存在但无权限（仍算活着）；ESRCH = 不存在
  }
}

/** 锁主 pid = dev 会话 pid（dev.js 经 env 传入）；拿不到则退回本进程 pid（兜底）。 */
function lockOwnerPid() {
  const sid = parseInt(process.env.FLOPS_DEV_SESSION_PID || '', 10);
  return Number.isNaN(sid) ? process.pid : sid;
}

/** 该 udid 是否被「别的活着的 dev 会话」占用。陈旧锁（owner pid 死）顺手删掉。 */
function isDeviceLockedByOther(udid, readOnly = false) {
  const lp = lockPathFor(udid);
  let raw;
  try {
    raw = fs.readFileSync(lp, 'utf8');
  } catch (_) {
    return false; // 没锁文件 = 空闲
  }
  const pid = parseInt(String(raw).trim(), 10);
  if (pid === lockOwnerPid()) return false; // 自己会话的锁
  if (pidAlive(pid)) return true; // 别的活会话占着
  /* 陈旧锁（owner 会话已死）→ 清掉，视为空闲 */
  if (!readOnly) { try { fs.unlinkSync(lp); } catch (_) {} }
  return false;
}

/** 抢占某设备：写锁，owner = dev 会话 pid。
 * 不在 run-app 退出时删锁——run-app 是短命的（装完就退），锁要活到整个 dev 会话结束。
 * 释放靠 isDeviceLockedByOther 的陈旧检测：dev 会话 pid 死了，下个 dev 选机时自动清掉。 */
function acquireDeviceLock(udid) {
  try {
    fs.mkdirSync(DEVICE_LOCK_DIR, { recursive: true });
    fs.writeFileSync(lockPathFor(udid), String(lockOwnerPid()));
  } catch (_) {
    /* 锁写失败不致命：退化为不避让 */
  }
}

/* ── build 串行锁（同一时刻只允许一个 xcodebuild）──
 * 多个 yarn dev 同时 build 会撞同一个 DerivedData 的 build.db（SQLite，单写）→
 * "database is locked ... two concurrent builds" → exit 65。
 * 用一个全局锁文件串行化：要 build 先抢锁，抢不到就等前一个 build 完，避免并发撞 db。
 * 锁内写「本 run-app 的 pid + 时间戳」；陈旧锁（持有进程已死 / 超时）自动接管，防死锁。 */
const BUILD_LOCK_FILE = path.join(os.tmpdir(), 'flops-dev-xcodebuild.lock');
const BUILD_LOCK_STALE_MS = 20 * 60 * 1000; // 20 分钟没释放视为陈旧（全量 build 也够了）

function readBuildLock() {
  try {
    const raw = fs.readFileSync(BUILD_LOCK_FILE, 'utf8');
    const [pidStr, tsStr] = String(raw).trim().split(/\s+/);
    return { pid: parseInt(pidStr, 10), ts: parseInt(tsStr, 10) || 0 };
  } catch (_) {
    return null;
  }
}

/** 尝试原子抢锁：成功返回 true。用 'wx'（O_EXCL）保证只有一个进程能创建成功。 */
function tryAcquireBuildLock() {
  try {
    const fd = fs.openSync(BUILD_LOCK_FILE, 'wx'); // wx = 文件已存在则抛错
    fs.writeSync(fd, `${process.pid} ${Date.now()}`);
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') return false;
    /* 锁已存在：检查是否陈旧（持有进程死了 / 超时）→ 接管 */
    const cur = readBuildLock();
    const stale =
      !cur || !pidAlive(cur.pid) || Date.now() - cur.ts > BUILD_LOCK_STALE_MS;
    if (stale) {
      try {
        fs.writeFileSync(BUILD_LOCK_FILE, `${process.pid} ${Date.now()}`);
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }
}

function releaseBuildLock() {
  try {
    const cur = readBuildLock();
    if (cur && cur.pid === process.pid) fs.unlinkSync(BUILD_LOCK_FILE);
  } catch (_) {}
}

/** 等到能 build 为止（串行）。第一次等待时打印提示。 */
async function waitForBuildLock() {
  let waited = false;
  while (!tryAcquireBuildLock()) {
    if (!waited) {
      waited = true;
      const cur = readBuildLock();
      console.log(
        `[build] 另一个 build 正在进行${cur ? `（pid ${cur.pid}）` : ''}，等它完成再开始（避免 build.db 锁冲突）…`
      );
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  /* 进程异常退出也要释放锁，否则别的 dev 会一直等到陈旧超时 */
  process.on('exit', releaseBuildLock);
  process.on('SIGINT', () => { releaseBuildLock(); process.exit(130); });
  process.on('SIGTERM', () => { releaseBuildLock(); process.exit(143); });
  process.on('SIGHUP', () => { releaseBuildLock(); process.exit(129); });
}

/** 共用检测快照：保留 xctrace 顺序，合并 CoreDevice 的真机状态。无需构建产物。 */
function inspectIosDevices(kind = null, nameFilter = null) {
  const warnings = [];
  const devices = new Map();
  const coreDevices = getCoreDevices(warnings);
  try {
    const out = execSync('xcrun xctrace list devices', {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    });
    let section = '';
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('== ')) { section = line.trim(); continue; }
      if (!['== Devices ==', '== Devices Offline =='].includes(section)) continue;
      const m = line.match(/^(.+?) \(([\d.]+)\) \(([0-9A-Fa-f-]+)\)\s*$/);
      if (!m) continue;
      const [, name, version, udid] = m;
      devices.set(udid.toUpperCase(), {
        name: name.trim(), version, udid, available: section === '== Devices ==',
        source: 'xctrace', transport: '未知',
      });
    }
  } catch (e) {
    warnings.push(`xctrace 检测失败：${e.message}`);
  }
  for (const d of coreDevices) {
    const h = d.properties?.hardware || d.hardwareProperties || {};
    const c = d.properties?.connection || d.connectionProperties || {};
    const p = d.deviceProperties || {};
    if (!h.udid || h.reality === 'simulated' || c.transportType === 'sameMachine') continue;
    if (!/^(iPhone|iPad)$/i.test(h.deviceType || '')) continue;
    const key = h.udid.toUpperCase();
    const dev = devices.get(key) || { udid: h.udid, available: false, transport: '未知' };
    dev.name = d.properties?.state?.name || p.name || dev.name || h.udid;
    dev.version = d.properties?.software?.osVersionNumber?.stringValue || p.osVersionNumber || dev.version;
    dev.deviceType = h.deviceType;
    dev.pairing = c.pairingState;
    dev.state = c.state || c.tunnelState;
    dev.transport = c.transportType === 'wired' ? 'USB' : c.transportType === 'localNetwork' ? '网络' : '未知';
    dev.source = dev.source ? 'xctrace + devicectl' : 'devicectl';
    // 只用明确 connected 纠正 xctrace 离线；paired 本身不代表在线。
    if (dev.state === 'connected' && dev.pairing === 'paired') dev.available = true;
    if (dev.pairing && dev.pairing !== 'paired') {
      dev.available = false;
      dev.reason = `未配对/未信任（${dev.pairing}），请解锁设备并信任此电脑，在 Xcode 中完成配对`;
    }
    if (p.developerModeStatus === 'disabled' || d.properties?.state?.developerModeStatus?.disabled) {
      dev.available = false;
      dev.reason = '开发者模式未启用，请在设备设置 → 隐私与安全性中开启';
    }
    devices.set(key, dev);
  }
  const nf = nameFilter?.toLowerCase();
  const rows = [...devices.values()].filter((d) => /iPhone|iPad/i.test(d.deviceType || d.name));
  for (const d of rows) {
    d.isIphone = /iPhone/i.test(d.deviceType || d.name);
    d.isIpad = /iPad/i.test(d.deviceType || d.name);
    d.wired = d.transport === 'USB';
    d.locked = isDeviceLockedByOther(d.udid, true);
    d.matches = !(kind === 'ipad' && !d.isIpad) && !(kind === 'iphone' && !d.isIphone) &&
      (!nf || d.name.toLowerCase().includes(nf));
    if (!d.available && !d.reason) d.reason = '离线/未连接，请接上 USB、解锁设备并检查 Xcode Devices；仅凭列表不能确定是否未信任';
  }
  const candidates = rows.filter((d) => d.available && d.matches);
  // 保持原规则：空闲 > iPhone > USB > 列出顺序；全占用时仍允许复用。
  candidates.sort((a, b) => {
    if (a.locked !== b.locked) return a.locked ? 1 : -1;
    if (kind == null && a.isIphone !== b.isIphone) return a.isIphone ? -1 : 1;
    if (a.wired !== b.wired) return a.wired ? -1 : 1;
    return 0;
  });
  return { rows, warnings, device: candidates[0] || null };
}

function printIosDevices(snapshot, kind, nameFilter) {
  console.log('[ios:real] 设备检测（不启动 Metro / 构建）');
  console.log(`[ios:real] 偏好来源：类型=${kind || 'iPhone 优先'}（命令行 / FLOPS_IOS_DEVICE_KIND）；名字=${nameFilter || '不限'}（命令行）`);
  console.log(`[ios:real] 无上次设备记忆；rn-dev.config.json 的 ios.simulator 仅用于模拟器。占用来源：${DEVICE_LOCK_DIR}`);
  console.log('[ios:real] 选择顺序：空闲 > iPhone（未指定类型时）> USB > 列出顺序；全占用时允许复用。');
  for (const d of snapshot.rows) {
    console.log(`  ${d.name} | ${d.udid} | iOS ${d.version || '未知'} | ${d.transport} | ${d.available ? '可用' : '不可用'}${d.locked ? '（其他 dev 会话占用）' : ''}${d.matches ? '' : '（不匹配筛选）'}`);
    console.log(`    来源：${d.source}；配对：${d.pairing || '未知'}；连接状态：${d.state || '未知'}${d.reason ? `；${d.reason}` : ''}`);
  }
  for (const warning of snapshot.warnings) console.warn(`[ios:real] ${warning}`);
  if (!snapshot.rows.length) console.log('[ios:real] 未发现 iOS 真机：请用 USB 连接、解锁并信任此电脑，再检查 Xcode Devices。');
  if (snapshot.device) console.log(`[ios:real] 本次会使用：${snapshot.device.name} (${snapshot.device.udid})`);
  else console.log('[ios:real] 无可用的匹配真机；请检查上方原因及类型/名字筛选。');
}

/** 由 dev.js 在 Metro 前调用；直接运行 run-app.js 时也在等待 Metro 前调用。 */
function prepareIosRealTarget(nameFilter = null, devicesOnly = false) {
  const kind = (process.env.FLOPS_IOS_DEVICE_KIND || '').toLowerCase() || null;
  const snapshot = inspectIosDevices(kind, nameFilter);
  if (devicesOnly || !snapshot.device) printIosDevices(snapshot, kind, nameFilter);
  if (snapshot.device) {
    if (!devicesOnly) {
      // 使用本次 devicectl 快照；xctrace 的配对记录不能证明设备当前可达。
      // devicectl 缺少该设备/连接状态时也拒绝启动，避免 RN CLI 静默回退模拟器。
      if (snapshot.device.state !== 'connected') {
        console.error(`[ios:real] 「${snapshot.device.name}」当前不可达（无线连接可能因锁屏/休眠断开）。`);
        console.error('[ios:real] 解锁设备或改用 USB 连接后重试；可用 `yarn dev ios real devices` 查看实时状态。');
        return null;
      }
      acquireDeviceLock(snapshot.device.udid);
    }
    return { device: snapshot.device };
  }
  // 保留 ipad real 原有的模拟器回退；查询只枚举真机，但报告实际目标。
  if (kind) {
    const sim = getFirstSimulatorOfKind(kind, nameFilter);
    if (sim) {
      if (devicesOnly) console.log(`[ios:real] 本次会使用（回退模拟器）：${sim.name} (${sim.udid})`);
      return { sim };
    }
  }
  console.error('[ios:real] 未检测到可用目标。用 `yarn dev ios real devices` 查看详情。');
  return null;
}

/**
 * 按设备类型（iPad/iPhone）在「可用模拟器」里挑一台。`yarn dev ipad`（默认 / real 没真机回退）用。
 * 选择优先级：已 Booted（省一次冷启动）> iOS runtime 版本更新 > 列出顺序。
 * @param {'ipad'|'iphone'} kind 设备类型。
 * @param {string|null} nameFilter 模拟器名子串（大小写无关），非空时只保留名字含它的。
 * @returns {{ udid: string, name: string, booted: boolean } | null}
 */
function getFirstSimulatorOfKind(kind, nameFilter = null) {
  try {
    const json = execSync('xcrun simctl list devices available --json', {
      encoding: 'utf8',
    });
    const data = JSON.parse(json);
    const nf = nameFilter ? nameFilter.toLowerCase() : null;
    const re = kind === 'ipad' ? /iPad/i : /iPhone/i;
    const candidates = [];
    for (const runtime of Object.keys(data.devices || {})) {
      /* 只看 iOS runtime（排除 watchOS/tvOS/visionOS）；顺带解析版本号用于排序。 */
      const m = runtime.match(/iOS-(\d+)-(\d+)/i);
      if (!m) continue;
      const rv = parseInt(m[1], 10) * 1000 + parseInt(m[2], 10);
      for (const dev of data.devices[runtime] || []) {
        if (!re.test(dev.name)) continue;
        if (nf && !dev.name.toLowerCase().includes(nf)) continue;
        candidates.push({
          udid: dev.udid,
          name: dev.name,
          booted: dev.state === 'Booted',
          rv,
        });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.booted !== b.booted) return a.booted ? -1 : 1;
      if (a.rv !== b.rv) return b.rv - a.rv;
      return 0;
    });
    const c = candidates[0];
    return { udid: c.udid, name: c.name, booted: c.booted };
  } catch (_) {
    return null;
  }
}

/**
 * iOS 防御性清理：删 ios/ 目录下所有 .DS_Store。
 *
 * 缘起：RN 0.84 的 prebuilt RNDeps 用 [CP-User] script phase 在 Debug/Release
 * variant 之间 swap xcframework，用 `rmdir` 清空中间目录。任何残留的 .DS_Store
 * （Finder 偷塞 / 别的工具留下的）都会让"空目录"实际不空，rmdir 失败，整次
 * xcodebuild 挂掉（典型报错 `ENOTEMPTY: directory not empty, rmdir
 * 'ReactNativeDependencies.xcframework/Headers'`）。
 *
 * 最常见场景：跑过一次 Release archive（如 yarn build ios testflight）之后再
 * 切回 Debug 用 yarn dev ios。下次 swap variant 时 stale .DS_Store 就会绊脚。
 *
 * 用 macOS 自带的 find 一行删干净，零依赖、毫秒级。失败也只是 warn，不阻断 build。
 */
function cleanupIosDSStore() {
  try {
    const iosDir = path.resolve(__dirname, '..', 'ios');
    if (!fs.existsSync(iosDir)) return;
    execSync(`find "${iosDir}" -name .DS_Store -type f -delete`, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (e) {
    console.warn(`[ios] 清理 .DS_Store 失败（继续 build）：${e.message}`);
  }
}

/**
 * iOS 防御性清理 #2：如果 Podfile.lock 比上次 build 输出还新（说明 pod install 在
 * 上次 build 之后跑过），强制 nuke 整个 DerivedData。
 *
 * 缘起：增量加 native Fabric pod（如 BouncyGlassCard）后，CocoaPods 复用缓存的
 * React-Fabric prebuilt 库，但新 pod 的 codegen 引入了 vtable 引用 debug-only symbol
 * （getDebugName / getDebugProps / Sealable::ensureUnsealed 等），被缓存的 React-Fabric
 * 不暴露 → linker 报"Undefined symbols for architecture arm64"几十个，看不懂。
 * 手动 nuke DerivedData + Pods 重建一次就好。
 *
 * 判断逻辑：比较 Podfile.lock 的 mtime 跟 DerivedData 里 Build/Products 目录的 mtime——
 * 后者代表上次构建产物时间。lock 比它新 = pod install 之后没成功 build 过 = 应该 nuke。
 * 第一次 build（DerivedData 不存在）也不 nuke，让首次 build 正常跑。
 */
function maybeNukeDerivedDataAfterPodInstall() {
  const lockPath = path.resolve(__dirname, '..', 'ios', 'Podfile.lock');
  if (!fs.existsSync(lockPath)) return;

  const dd = path.join(os.homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData');
  if (!fs.existsSync(dd)) return;

  let flopsBuildDirs;
  try {
    flopsBuildDirs = fs.readdirSync(dd).filter((n) => n.startsWith('FlopsMobile-'));
  } catch {
    return;
  }
  if (flopsBuildDirs.length === 0) return; // 首次构建，没 DerivedData

  const lockMtime = fs.statSync(lockPath).mtimeMs;
  let latestBuildMtime = 0;
  for (const e of flopsBuildDirs) {
    const productsPath = path.join(dd, e, 'Build', 'Products');
    if (fs.existsSync(productsPath)) {
      const m = fs.statSync(productsPath).mtimeMs;
      if (m > latestBuildMtime) latestBuildMtime = m;
    }
  }

  if (latestBuildMtime === 0) return; // 有 DerivedData 但没 Build/Products，也算首次
  if (lockMtime <= latestBuildMtime) return; // lock 比构建产物老，没 pod install 过，跳过

  console.log(
    '[ios] Podfile.lock 比上次构建产物新（pod install 之后没成功 build 过），nuke DerivedData 防 Fabric 缓存 symbol 错乱…'
  );
  for (const e of flopsBuildDirs) {
    const p = path.join(dd, e);
    try {
      execSync(`rm -rf "${p}"`);
      console.log(`[ios]   deleted ${p}`);
    } catch (err) {
      console.warn(`[ios]   delete ${p} failed: ${err.message}`);
    }
  }
}

/**
 * iOS 防御性清理 #3：如果 React-Core-prebuilt 的 React.xcframework 缺失或某个 slice 被切空，
 * 自动跑 `pod install` 重新拉回来。
 *
 * 缘起（两类残留，本函数都覆盖）：
 *  1. RNDeps 的 variant swap 脚本（Debug/Release 切换）在 build 中断 / 上次构建报错时会把某个
 *     slice 切空（如 `ios-arm64_x86_64-simulator/*` 目录被清掉）但没复原。
 *  2. 一次 Release/app-store 归档（yarn build ios testflight）后，整个 React.xcframework 可能被
 *     清掉只剩 `.last_build_configuration` 标记文件。之后跑模拟器没事（用不到 device slice），
 *     第一次跑真机才暴露缺 `ios-arm64`（device）slice。
 *  两种都表现为 build 报 `React.xcframework/<slice>/*: No such file or directory`,
 *  看起来很吓人实则只需要 pod install 一下就好。
 *
 * 检测策略：xcframework 根目录必须存在，且 device(ios-arm64) + simulator(ios-arm64_x86_64-simulator)
 * 两个关键 slice 都存在且非空。健康的 pod install 这两个 slice 一定都在，所以缺任一即判定要修。
 * （maccatalyst slice 不参与判定——我们不构建 Catalyst。）
 */
function maybeRepairReactXcframework() {
  // 当前 Pods 若从源码构建 RN Core，缺少预编译 xcframework 是正常状态。
  const manifestPath = path.resolve(__dirname, '..', 'ios', 'Pods', 'Manifest.lock');
  if (fs.existsSync(manifestPath) &&
      !/^  - React-Core-prebuilt(?:[ /(:]|$)/m.test(fs.readFileSync(manifestPath, 'utf8'))) return;
  const xcframeworkDir = path.resolve(
    __dirname,
    '..',
    'ios',
    'Pods',
    'React-Core-prebuilt',
    'React.xcframework',
  );
  /** 非空目录检查：目录存在且至少有一个条目。缺失 / 读不了 / 空都算「坏」。 */
  const isNonEmptyDir = (dir) => {
    try {
      return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  };

  /** 必须健在的 slice：device + simulator。任一缺失/空 → 需要修。 */
  const requiredSlices = ['ios-arm64', 'ios-arm64_x86_64-simulator'];
  let reason = null;
  if (!fs.existsSync(xcframeworkDir)) {
    reason = 'React.xcframework 整个目录缺失（多见于上次 Release/TestFlight 归档后）';
  } else {
    const missing = requiredSlices.filter(
      (slice) => !isNonEmptyDir(path.join(xcframeworkDir, slice))
    );
    if (missing.length > 0) {
      reason = `React.xcframework slice 缺失/为空：${missing.join(', ')}（上次 build 被 RNDeps variant swap 切空了没复原）`;
    }
  }
  if (!reason) return;

  console.log(`[ios] ${reason}，自动 pod install 修复…`);
  const iosDir = path.resolve(__dirname, '..', 'ios');
  try {
    execSync('pod install', { cwd: iosDir, stdio: 'inherit' });
    console.log('[ios] pod install 完成，React.xcframework 已恢复');
  } catch (err) {
    console.error(
      `[ios] pod install 失败：${err.message}\n` +
        '请手动 `cd ios && pod install` 后重试。'
    );
    process.exit(1);
  }
}

async function waitForMetro(port = METRO_PORT, timeoutMs = METRO_WAIT_TIMEOUT_MS) {
  const url = `http://127.0.0.1:${port}/status`;
  const root = fs.realpathSync(path.resolve(__dirname, '..'));
  const deadline = Date.now() + timeoutMs;
  do {
    let reportedRoot = null;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.min(1000, timeoutMs)) });
      if (response.ok && (await response.text()).trim() === 'packager-status:running') {
        const header = response.headers.get('x-react-native-project-root');
        if (header) reportedRoot = fs.realpathSync(decodeURIComponent(header));
      }
    } catch {
      // Metro is still starting or the listener has not reported a valid project.
    }
    if (reportedRoot === root) return true;
    if (reportedRoot !== null) {
      throw new Error(`端口 ${port} 的 Metro 来自另一个工作目录，请核对当前 dev 会话。`);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, remaining)));
  } while (Date.now() < deadline);
  return false;
}

function run() {
  const env = { ...process.env };
  if (target === 'ios' || target === 'ios:real') {
    env.RCT_NO_LAUNCH_PACKAGER = '1';
    /* Metro 端口经下面 run-ios 的 --extra-params FLOPS_METRO_PORT=N（xcodebuild build setting）注入，
       Info.plist $(FLOPS_METRO_PORT) 展开 → AppDelegate 运行时设 RCT_jsLocation。详见 args 处注释。 */
  }

  const runTarget =
    target === 'android:real' ? 'android' : target === 'ios:real' ? 'ios' : target;
  const args = ['react-native', `run-${runTarget}`];
  if (target === 'ios' || target === 'ios:real') {
    cleanupIosDSStore();
    maybeRepairReactXcframework();
    maybeNukeDerivedDataAfterPodInstall();
    args.push('--mode', 'Debug');
    /* --no-packager：我们用外层 concurrently 起的 Metro，不让 run-ios 自己再起一个。
       --port：用于 run-ios 的 launch 阶段；真正决定 app 连哪个端口的是下面的 FLOPS_METRO_PORT。
       --extra-params FLOPS_METRO_PORT=N：作为 xcodebuild build setting 覆盖传入，Info.plist 的
       $(FLOPS_METRO_PORT) 展开成本端口，AppDelegate(DEBUG) 据此设 RCT_jsLocation=localhost:N，
       让 app 连自己那个 Metro。这是 prebuilt React-Core 下唯一可行的「每实例独立端口」机制
       （RCT_METRO_PORT C 宏写死在 prebuilt 里，env/--port 都改不动）。 */
    args.push('--port', String(METRO_PORT), '--no-packager');
    args.push('--extra-params', `FLOPS_METRO_PORT=${METRO_PORT}`);
    if (target === 'ios:real') {
      const { device, sim } = preparedIosTarget;
      if (device) {
        // 使用 --device UDID，避免 RN CLI 将 --udid 当作模拟器筛选。
        args.push('--device', device.udid);
        // Workaround：绕过 RN CLI 早期 fallback 的硬编码 iPhone 14/13/12/11 列表。
        // CLI 的 --device 分支优先于 --simulator，不影响真机选择；未来升级若两者
        // 变为互斥参数，需重审此 workaround。没有 available iPhone 时维持原行为。
        const fallbackSimulator = getFirstSimulatorOfKind('iphone');
        if (fallbackSimulator) {
          args.push('--simulator', fallbackSimulator.name);
          console.log(`[ios:real] CLI fallback 模拟器: ${fallbackSimulator.name}（仍安装到真机）`);
        }
        console.log(`[ios:real] 使用真机: ${device.name} (${device.udid})`);
      } else {
        const kind = process.env.FLOPS_IOS_DEVICE_KIND;
        const kindLabel = kind === 'ipad' ? ' iPad' : kind === 'iphone' ? ' iPhone' : '';
        const nameLabel = SIMULATOR_OVERRIDE ? `（名字含 "${SIMULATOR_OVERRIDE}"）` : '';
        args.push('--udid', sim.udid);
        console.log(`[ios:real] 未连接${kindLabel}真机${nameLabel}，回退模拟器: ${sim.name} (${sim.udid})${sim.booted ? ' (已 Booted)' : ''}`);
      }
    } else if ((process.env.FLOPS_IOS_DEVICE_KIND || '').toLowerCase()) {
      /* yarn dev ipad（不带 real）：按设备类型挑一台模拟器，不优先真机。
       *  引号位置参数当「模拟器名子串」过滤（如 yarn dev ipad "Pro"）。 */
      const deviceKind = process.env.FLOPS_IOS_DEVICE_KIND.toLowerCase();
      const kindLabel = deviceKind === 'ipad' ? 'iPad' : 'iPhone';
      const nameFilter = SIMULATOR_OVERRIDE;
      const nameLabel = nameFilter ? `（名字含 "${nameFilter}"）` : '';
      const sim = getFirstSimulatorOfKind(deviceKind, nameFilter);
      if (!sim) {
        console.error(
          `\n[ios] 没找到可用的 ${kindLabel} 模拟器${nameLabel}。请确认：\n` +
            `  1) Xcode / \`xcrun simctl list devices available\` 里有一台 ${kindLabel} 模拟器\n` +
            (nameFilter ? `  2) 名字确实含 "${nameFilter}"（大小写无关）\n` : '') +
            `或用 \`yarn dev ${deviceKind} real\` 跑真机。`
        );
        process.exit(1);
      }
      args.push('--udid', sim.udid);
      console.log(
        `[ios] 使用 ${kindLabel} 模拟器: ${sim.name} (${sim.udid})${
          sim.booted ? ' (已 Booted)' : ''
        }`
      );
    } else {
      const simulator = SIMULATOR_OVERRIDE || getIosSimulator();
      if (simulator) {
        const src = SIMULATOR_OVERRIDE ? '命令行' : 'rn-dev.config.json';
        const resolved = resolveSimulatorUdid(simulator);
        if (resolved) {
          // 用 UDID 而非名字：避免同名多台 / 已 booted 别的机时 CLI 装错机
          args.push('--udid', resolved.udid);
          console.log(
            `[ios] 使用模拟器(${src}): ${simulator} → ${resolved.udid}${
              resolved.booted ? ' (已 Booted)' : ''
            }`
          );
        } else {
          // 没在可用模拟器里精确匹配到名字：退回按名传给 CLI，并提示
          console.warn(
            `[ios] 未找到名为 "${simulator}" 的可用模拟器（来源：${src}）。\n` +
              '       退回 --simulator 按名匹配（可能装到已 booted 的其它机）。\n' +
              '       可用 `xcrun simctl list devices available` 查看确切名字。'
          );
          args.push('--simulator', simulator);
        }
      }
    }
  }
  if (runTarget === 'android') {
    // build.gradle debug 使用 applicationIdSuffix ".dev"；CLI 不会自动合并，需与 Gradle 一致否则 am start 包名错误
    args.push('--no-packager', '--port', String(METRO_PORT), '--appIdSuffix', 'dev');
    if (target === 'android:real') {
      const deviceId = getFirstRealAndroidDevice();
      if (!deviceId) {
        console.error('\n[android:real] 未检测到真机。请连接设备并开启 USB 调试，或使用 yarn dev android 跑模拟器。');
        process.exit(1);
      }
      args.push('--device', deviceId);
      console.log(`[android:real] 使用真机: ${deviceId}`);
    }
  }

  /* iOS：build 前抢全局 build 锁（串行化 xcodebuild，避免多 dev 撞 build.db）。
     Android 不需要（Gradle 自己有 build 锁、且各 dev 可并行）。 */
  const needsBuildLock = target === 'ios' || target === 'ios:real';
  const spawnBuild = () => {
    // 流式保留 stdout + stderr，避免海量编译输出占满内存；close 后才退出，确保尾部错误写完。
    const logPath = target === 'ios:real' ? path.join(os.tmpdir(), 'flops-ios-run-last.log') : null;
    let logFd = null;
    if (logPath) {
      try {
        logFd = fs.openSync(logPath, 'w');
        fs.writeSync(logFd, `${new Date().toISOString()}\nnpx ${args.map((arg) => JSON.stringify(arg)).join(' ')}\n`);
        console.log(`[ios:real] 完整构建日志: ${logPath}`);
      } catch (error) {
        console.error(`[ios:real] 无法创建构建日志 ${logPath}: ${error.message}`);
        releaseBuildLock();
        process.exit(1);
      }
    }
    const child = spawn('npx', args, {
      stdio: logFd === null ? 'inherit' : ['inherit', 'pipe', 'pipe'],
      env,
      // macOS 直接传 argv，保留带空格的模拟器名；Windows 的 npx.cmd 需要 shell。
      shell: process.platform === 'win32',
    });
    const forward = (output) => (chunk) => {
      fs.writeSync(logFd, chunk);
      output.write(chunk);
    };
    if (logFd !== null) {
      child.stdout.on('data', forward(process.stdout));
      child.stderr.on('data', forward(process.stderr));
    }
    child.on('error', (error) => {
      const message = `[${target}] CLI 启动失败: ${error.message}\n`;
      if (logFd !== null) fs.writeSync(logFd, message);
      process.stderr.write(message);
    });
    child.on('close', (code, signal) => {
      const exitCode = code !== null ? code : signal ? 1 : 0;
      if (logFd !== null) {
        fs.writeSync(logFd, `\n[${target}] CLI exit code=${exitCode}, signal=${signal || 'none'}\n`);
        fs.closeSync(logFd);
        if (exitCode !== 0) console.error(`[ios:real] 完整构建日志已保存到 ${logPath}`);
      }
      if (needsBuildLock) releaseBuildLock(); // build/install/launch 完成，放锁让下一个 dev build
      process.exit(exitCode);
    });
  };

  if (needsBuildLock) {
    waitForBuildLock().then(spawnBuild);
  } else {
    spawnBuild();
  }
}

let preparedIosTarget;
module.exports = { prepareIosRealTarget, waitForMetro };

if (require.main === module) (async () => {
  if (target === 'ios:real') {
    if (process.argv[3] === 'devices') {
      const selected = prepareIosRealTarget(SIMULATOR_OVERRIDE, true);
      process.exit(selected ? 0 : 1);
    }
    preparedIosTarget = process.env.FLOPS_IOS_TARGET
      ? JSON.parse(process.env.FLOPS_IOS_TARGET)
      : prepareIosRealTarget(SIMULATOR_OVERRIDE);
    if (!preparedIosTarget) process.exit(1);
  }
  process.stdout.write(`[${target}] 等待 Metro 就绪 (${METRO_PORT})...`);
  let ready;
  try {
    ready = await waitForMetro();
  } catch (error) {
    console.error(`\n[${target}] ${error.message}`);
    process.exit(1);
  }
  if (!ready) {
    console.error(`\n[${target}] 超时：Metro 未在 ${METRO_WAIT_TIMEOUT_MS / 1000} 秒内响应，请确认 dev server 已启动。`);
    process.exit(1);
  }
  console.log(' 就绪');
  run();
})();
