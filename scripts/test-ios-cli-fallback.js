#!/usr/bin/env node
// Exercise the installed CLI dispatcher; no Xcode build or device mutation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const cliPath = require.resolve('@react-native-community/cli-platform-apple/build/commands/runCommand/createRun');
const cliRequire = createRequire(cliPath);
const physical = { name: 'Test iPad', udid: 'physical-ipad', type: 'device' };
const simulator = { name: 'iPhone 99', udid: 'simulator', type: 'simulator', state: 'Booted' };

async function dispatch(args, devices, selected = physical) {
  const calls = [];
  const mocks = {
    '@react-native-community/cli-tools': {
      link: { setPlatform() {} }, cacheManager: { get() {}, set() {} },
      logger: { info() {}, warn() {}, error(message) { calls.push(['error', message]); } },
    },
    '@react-native-community/cli-config-apple': { supportedPlatforms: { ios: {} } },
    '../../tools/listDevices': async () => [...devices],
    '../../tools/prompts': { promptForDeviceSelection: async () => selected },
    '../buildCommand/getConfiguration': { getConfiguration: async () => ({ mode: 'Debug', scheme: 'Test' }) },
    '../buildCommand/getXcodeProjectAndDir': { getXcodeProjectAndDir: () => ({ sourceDir: '/', xcodeProject: {} }) },
    './getPlatformInfo': { getPlatformInfo: () => ({ sdkNames: ['iphoneos'], readableName: 'iOS' }) },
    './getFallbackSimulator': { getFallbackSimulator() { throw new Error('No simulator available'); } },
    './runOnDevice': { runOnDevice: async (device) => calls.push(['device', device.udid]) },
    './runOnSimulator': { runOnSimulator: async (...params) => calls.push(['simulator', params[5].udid]) },
    '/package.json': { name: 'cli-fallback-regression' },
  };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(cliPath, 'utf8'), {
    exports, process: { chdir() {} },
    require: (id) => Object.hasOwn(mocks, id) ? mocks[id] : cliRequire(id),
  }, { filename: cliPath });
  await exports.default({ platformName: 'ios' })([], {
    root: '/', project: { ios: {} }, reactNativeVersion: 'unknown',
  }, args);
  return calls;
}

(async () => {
  for (const args of [{ device: physical.udid }, { udid: physical.udid }, { listDevices: true }, { interactive: true }, {}]) {
    assert.deepEqual(await dispatch(args, [physical]), [['device', physical.udid]]);
  }
  assert.deepEqual(await dispatch({ listDevices: true }, [simulator], simulator), [['simulator', simulator.udid]]);
  assert.deepEqual(await dispatch({}, [simulator, physical]), [['simulator', simulator.udid], ['device', physical.udid]]);
  assert.equal((await dispatch({ device: physical.udid, udid: physical.udid }, [physical]))[0][0], 'error');
  // Simulator-only requests still validate simulator availability and fail clearly.
  await assert.rejects(dispatch({ simulator: 'missing' }, [physical]), /No simulator available/);
  await assert.rejects(dispatch({ udid: simulator.udid }, [simulator]), /No simulator available/);
  await assert.rejects(dispatch({}, [{ ...simulator, state: 'Shutdown' }]), /No simulator available/);
  const findMatching = cliRequire('../../tools/findMatchingSimulator').default;
  assert.equal(findMatching({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [{ ...simulator, isAvailable: true }] } }, {}).udid, simulator.udid);
  console.log('PASS: physical, interactive, automatic and simulator CLI dispatch; new simulator names supported.');
})().catch((error) => { console.error(error); process.exitCode = 1; });
