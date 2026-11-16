#!/usr/bin/env node
// Installed CLI regression. --real-open opens the booted test iPad, but stops
// at the build boundary: no build/install, Metro, or user terminal interaction.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {createRequire} = require('node:module');
const cliPath = require.resolve('@react-native-community/cli-platform-apple/build/commands/runCommand/runOnSimulator');
const cliRequire = createRequire(cliPath);
const simulator = {udid: 'test-ipad', name: 'Test iPad', state: 'Booted'};

async function launch({files = [], developerDir, selected = '/Xcode.app/Contents/Developer', state = 'Booted', failOpen = false} = {}) {
  const calls = [];
  const mocks = {
    fs: {existsSync: file => files.includes(file)},
    child_process: {
      execFileSync(command, args) {
        calls.push([command, ...args]);
        if (command === 'xcode-select') return selected + '\n';
        if (failOpen) throw new Error('open failed');
      },
      spawnSync(command, args) { calls.push([command, ...args]); },
    },
    '@react-native-community/cli-tools': {logger: {info() {}}},
    './matchingDevice': {formattedDeviceName: device => device.name},
    '../buildCommand/buildProject': {buildProject: async () => {calls.push(['build']); return 'built';}},
    './installApp': () => calls.push(['install']),
  };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(cliPath, 'utf8'), {
    exports, process: {env: developerDir ? {DEVELOPER_DIR: developerDir} : {}},
    require: id => Object.hasOwn(mocks, id) ? mocks[id] : cliRequire(id),
  }, {filename: cliPath});
  await exports.runOnSimulator({}, 'ios', 'Debug', 'Test', {}, {...simulator, state});
  return calls;
}

(async () => {
  const old = '/Xcode.app/Contents/Developer/Applications/Simulator.app';
  const relocated = '/Xcode.app/Contents/Applications/Simulator.app';
  const hub = '/Xcode.app/Contents/Applications/DeviceHub.app';
  for (const app of [old, relocated]) {
    const calls = await launch({files: [app, hub]});
    assert.deepEqual(calls, [['xcode-select', '-p'], ['open', app, '--args', '-CurrentDeviceUDID', 'test-ipad'], ['build'], ['install']]);
  }
  assert.deepEqual(await launch({files: [old, relocated, hub]}), await launch({files: [old]}));
  const hubCalls = await launch({files: [hub], state: 'Shutdown'});
  assert.deepEqual(hubCalls, [['xcode-select', '-p'], ['open', '-a', hub, 'devices://device/open?id=test-ipad'], ['xcrun', 'simctl', 'boot', 'test-ipad'], ['build'], ['install']]);
  for (const developerDir of ['/Other Xcode.app', '/Other Xcode.app/', '/Other Xcode.app/Contents/Developer/']) {
    const calls = await launch({developerDir, files: ['/Other Xcode.app/Contents/Applications/DeviceHub.app']});
    assert.equal(calls[0][0], 'open');
    assert.equal(calls[0][2], '/Other Xcode.app/Contents/Applications/DeviceHub.app');
    assert.equal(calls.some(call => call[0] === 'xcode-select'), false);
  }
  await assert.rejects(launch(), /Cannot find Simulator.app or DeviceHub.app/);
  await assert.rejects(launch({files: [old], failOpen: true}), /open failed/);
  console.log('PASS: legacy/relocated Simulator, DeviceHub, DEVELOPER_DIR, boot ordering, and launch errors.');

  if (process.argv.includes('--real-open')) {
    const udid = '1B670700-9150-4B66-AB6D-CE2C4DD28A91';
    const devices = JSON.parse(require('node:child_process').execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '--json'], {encoding: 'utf8'}));
    const booted = Object.values(devices.devices).flat().find(device => device.udid === udid);
    assert.ok(booted, 'Real-open probe requires the existing booted iPad; it never boots another device.');
    const exports = {};
    const boundary = new Error('REAL_OPEN_REACHED_BUILD_BOUNDARY');
    vm.runInNewContext(fs.readFileSync(cliPath, 'utf8'), {
      exports, process,
      require: id => {
        if (id === '../buildCommand/buildProject') return {buildProject: async () => {throw boundary;}};
        if (id === './installApp') return () => {throw new Error('Probe must never install');};
        return cliRequire(id);
      },
    }, {filename: cliPath});
    await assert.rejects(exports.runOnSimulator({}, 'ios', 'Debug', 'Probe', {}, booted), error => error === boundary);
    console.log('PASS: actual selected Xcode UI opened for ' + udid + '; installed CLI reached build boundary. No build or install ran.');
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
