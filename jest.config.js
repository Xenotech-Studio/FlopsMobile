module.exports = {
  preset: 'react-native',
  transform: {'^.+\\.[jt]sx?$': 'babel-jest'},
  /* react-native preset 默认只转译 react-native 系的包，其余 node_modules 原样 require。
     slate / @slate-yjs/core / immer 发的是 ESM（immer 的 legacy-esm 里直接 `export {}`），
     不转译就会在 require 时抛 SyntaxError —— flowdoc 解码链路（yjsToDocument 用
     @slate-yjs/core 的 yTextToSlateElement）要能进单测，就得把这几个放进转译范围。
     @noble/hashes 同为 ESM，真实 srp 解密测试需要转译它。
     react-native-fetch-api 用于原生/流式 Headers 兼容的真实请求链测试。
     其余部分保持 preset 原样（见 react-native/jest-preset）。 */
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|react-native-markdown-display|react-native-fetch-api|slate|slate-hyperscript|@slate-yjs|immer|@noble/hashes)/)',
  ],
};
