/**
 * @format
 * 仅在需要 response.body 流式时使用 polyfill fetch，其余用 RN 原生 fetch，避免 blob 报错。
 */
require('./saveFetch');
require('react-native-polyfill-globals/auto');
const polyfillFetch = global.fetch;
const originalFetch = global.__rnOriginalFetch;
const {withDeviceAttribution} = require('./src/utils/deviceAttribution');

global.fetch = async function fetchWithStreamingSupport(input, init) {
  init = await withDeviceAttribution(input, init);
  if (init?.reactNative?.textStreaming) return polyfillFetch(input, init);
  return originalFetch(input, init);
};

import { AppRegistry, LogBox } from 'react-native';
import App from './App';
import { name as appName } from './app.json';

// 依赖（如 @react-navigation/stack）内部仍使用 InteractionManager，RN 0.82+ 会打弃用警告，暂时屏蔽
LogBox.ignoreLogs(['InteractionManager has been deprecated']);

AppRegistry.registerComponent(appName, () => App);
