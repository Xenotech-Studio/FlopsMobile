# Flops Ref 加密读取：Mobile 阶段 2

本次补齐 React Native 读取链路，不启用服务端 Ref 加密写入，不迁移数据。
工作区主契约为 `../../docs/FLOPS-REFS.md` 第 16 节；其中 Mobile 因工作树保护而尚未实施的
进度说明已由本次实现补齐。主契约的存储格式、快照和加密边界保持不变。

## 实现与密钥链路

1. 登录态已有的 `K_user` 由 `src/lib/kUserStorage.ts` 从 AsyncStorage 读取。
   `api.getConversation` 优先使用内存中的 `K_conv`；未命中时用 `K_user` 解开
   `k_conv_blob`。加密子对话继续沿现有父对话密钥链解析。没有新增密钥存储位置。
2. `src/lib/srp.ts::decryptMessageLocal` 对 `metadata.flops_refs_ciphertext`
   独立解密。优先走已有 `FlopsCrypto.decryptAesGcmUtf8` 同步原生桥，桥不可用或返回
   失败时使用已有 forge 实现。信封仍是 Base64 编码的 `nonce(12) || ciphertext || tag(16)`，
   明文必须为 UTF-8 JSON 数组。
3. 成功时读取视图恢复 `metadata.flops_refs` 并移除 Ref 密文及错误标记；输入消息不变。
   缺钥或认证/格式失败时保留原密文，移除同时存在的不可信 refs，分别标记
   `flops_refs_decryption_error="missing_key"` / `"decrypt_failed"`。
   单个 Ref 字段损坏不阻止正文解密；可以拿原密文在重新解锁后重试。
4. 完整 GET、历史分页和待发队列都经过此入口。`getConversation` 在密钥解析前先建立
   缺钥状态，因此登录密钥缺失或 blob 无法解开时，仍有可见错误。分页和队列复用缓存密钥。
   旧明文 refs 原样兼容；明文对话继续保持明文语义。
   待发触发/穿插的 SSE 帧在解开外层传输信封后也复用消息解密，兼容内层 Ref 密文及旧明文。
5. `api.getSendQueue` 返回完整消息字段；ChatScreen 队列状态、乐观入队和入队确认均保留
   metadata。此前 API 和界面两处只取 id/content/text、丢失 metadata 的问题都已修复。

## 展示与交互

- `src/chat/flopsRefsState.ts` 统一解释可读/不可读状态。`chatLocalMessages` 把状态传给
  历史用户气泡及 `user_injection`，不会把失败规整成空数组。
- `UserMessageContent` 继续通过 `mention_text` 重建 pill。不可读时显示
  “引用尚未解锁或解密失败，请重新解锁后重试。”，不显示 Base64 密文或旧 refs。
  历史、队列及穿插消息使用相同组件。
- ChatScreen 在复制/编辑菜单、重生成和队列穿插前检查状态。不可读时先提示并返回，
  不截断历史、不移出队列、不发送替换值；穿插条也不允许选择复制残缺文本。
- 正常编辑沿用完整 Ref 快照。替换提交顶层 `flops_refs`；显式移除全部引用提交 `[]`，
  不再被 ChatScreen/API 的非空数组判断省略。不编辑的重生成继续省略 refs。
  客户端不回写整个解密消息；原存储密文由阶段 1 的服务端替换/清空/保存规则处理。
  文本复制保持原有行为，不增加 Ref 快照剪贴板协议。

## 改动文件清单

| 文件 | 用途 |
| --- | --- |
| `src/lib/srp.ts` | Ref 独立解密、失败保留、原生桥/JS 兜底 |
| `src/api.ts` | GET/分页/队列/SSE 解密与 metadata 透传、编辑清空请求 |
| `src/chat/flopsRefsState.ts` | 共用状态转换、提示及操作守卫 |
| `src/utils/chatLocalMessages.ts` | 历史及穿插消息的 refs/密文/错误状态保留 |
| `src/chat/UserMessageContent.tsx` | 历史 pill 和错误提示 |
| `src/screens/ChatScreen.tsx` | 队列状态、流式消息、复制/编辑/重生成/穿插保护 |
| `src/screens/chat/ChatMessageArea.tsx`、`TaskEventCardView.tsx` | 穿插消息的 pill 与不可读提示 |
| `src/screens/chat-cards/SubagentCard.tsx`、`SubagentMetaCard.tsx` | 统一既有授权请求类型 |
| `src/screens/TaskDetailScreen.tsx`、`src/screens/docs/DocPreviewScreen.tsx`、`src/screens/shell/DrawerShell.tsx` | 既有按钮/导航/手势参数类型修正 |
| `src/utils/androidUpdate.ts`、`src/utils/toolCardParsers.ts`、`src/types/react-native-event-capture.d.ts` | 既有数值转换/对象收窄/RN 事件类型修正 |
| `jest.config.js`、下列测试和 `test-support/` | 真实密码实现测试所需 ESM 转译及合成向量 |
| 本文档 | 实现、验证记录和发布前提 |

## 验证

使用 Node 22.23.3、Yarn 1.22.22 和现有锁定依赖；没有修改 package.json 或锁文件。

| 检查 | 结果 |
| --- | --- |
| Ref、图片、历史窗口、恢复缓存、交互卡片和用量回归 | 9 个套件、73 项通过 |
| 全量 Jest | 28 个套件、293 项通过；App.test.tsx 在启动时失败 |
| `yarn tsc --noEmit --pretty false` | 通过，0 error |
| Android / iOS Metro，`--dev false` | 均通过 |
| 两个平台生产包的 Hermes `-O -emit-binary` | 均通过；有 RN 全局变量相关编译 warning |
| `git diff --check` | 通过 |

`App.test.tsx` 的失败是 Jest 环境缺少 `RNGestureHandlerModule`，已在未修改的 Mobile HEAD、
相同依赖下复现。本次未扩展整个 App 的原生模块 mock，也没有跳过该测试。

为达到完整 tsc 通过，一并修正了已有的类型问题：事件联合漏项/重复的不可达事件分支、
消息角色收窄、授权卡片共享请求类型、Alert 按钮类型、导航参数、手势构造器冗余参数、
下载进度字符串转数值、工具参数收窄，以及 RN 已实现但类型遗漏的触摸捕获事件。
没有关闭类型检查或放宽 tsconfig。

新增测试与向量：

- `__tests__/flopsRefsCrypto.test.ts`：往返、空数组、Unicode、新旧共存、缺钥/错钥重试、
  损坏/非数组信封、原生桥返回失败或抛错时的 JS 兜底。
- `__tests__/flopsRefsApi.test.ts`：K_user 解包到 GET/分页/队列、metadata 保留、失败状态、
  替换与显式清空请求，以及 SSE 外层解密后的内层 Ref 新旧格式、失败状态和回放游标。
- `__tests__/flopsRefsUi.test.tsx`：两种格式得到相同历史 pill、编辑快照、错误提示、操作保护、
  穿插状态和密文不进入展示。
- `test-support/flops-refs-wire.json` 由真实服务端 `encrypt_message_for_storage` 生成，
  全部使用合成测试内容和固定测试密钥；`test-support/generate_flops_refs_wire.py` 可重新生成。
  原生桥契约用独立 Node AES 实现验证，JS 兜底使用实际 Mobile forge 实现。

复现主要检查（在 FlopsMobile 目录）：

```sh
yarn test --runInBand flopsRefs userMessageImages userMessageMedia chatMessageWindow chatResumeCache interactionCards usageRunEqual
yarn tsc --noEmit --pretty false
yarn test --runInBand
yarn react-native bundle --platform android --dev false --entry-file index.js --bundle-output /tmp/flops-mobile-android.bundle --max-workers 2
yarn react-native bundle --platform ios --dev false --entry-file index.js --bundle-output /tmp/flops-mobile-ios.bundle --max-workers 2
node_modules/hermes-compiler/hermesc/linux64-bin/hermesc -O -emit-binary -out /tmp/flops-mobile-android.hbc /tmp/flops-mobile-android.bundle
node_modules/hermes-compiler/hermesc/linux64-bin/hermesc -O -emit-binary -out /tmp/flops-mobile-ios.hbc /tmp/flops-mobile-ios.bundle
```

## 阶段 2 完成范围与启用条件

结合此前 Core、Web 和 Desktop 的改动，阶段 2 的客户端读取代码已补齐。
服务端 `FLOPS_REFS_ENCRYPTION_WRITES_ENABLED` 仍为 False，本次未改服务端、Core、Web、
Desktop 或主契约文件，未提交或暂存，未修改 Mobile 的 commit_msg_check.sh。

以上构建结果覆盖生产 JS 包及 Hermes 字节码，不代表 APK/IPA 构建或真机验收：当前环境
没有配置 Android SDK，且 Linux 无法运行 Xcode。启用写入前仍须在 Android/iOS 设备验收
真实原生桥、解锁、历史分页、队列、编辑/清空及损坏信封的提示与保护；发布并升级各读端，
同步 Web/Desktop 共享模块版本，并落实旧客户端门禁。存量迁移及明文对话升级写入链路的
检查属于后续阶段，不能仅凭本次代码完成就打开加密写入。
