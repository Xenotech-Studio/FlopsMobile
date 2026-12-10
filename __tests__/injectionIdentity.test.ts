import type {ConversationMessage} from '../src/api';
import {injectionBlocks, injectionText, reconcileInjections, upsertInjection, withoutPersistedInjections} from '../src/utils/injectionIdentity';
import {rawMessagesToLocalWithUsageMap} from '../src/utils/chatLocalMessages';

test('identity matches despite changed text; identical text from another input stays',()=>{
 const block={_msg_id:'stored',metadata:{client_msg_id:'one'},content:'changed'};
 expect(reconcileInjections([{id:'one',text:'old'},{id:'two',text:'changed'}],[block])).toEqual([{id:'two',text:'changed'}]);
});
test('empty frames cannot produce shells; images and ciphertext have labels',()=>{
 expect(upsertInjection([],{content:null})).toEqual([]);
 expect(injectionText({content:[{type:'image_url',image_url:{url:'fixture'}}]})).toBe('图片消息');
 expect(injectionText({content_ciphertext:'opaque'})).toContain('解密');
});
test('multimodal replay and history hydrate keep one identity',()=>{
 const frame={_msg_id:'stored',metadata:{client_msg_id:'one'},content:[{type:'text',text:'fixture'},{type:'image_url',image_url:{url:'fixture'}}]};
 const blocks=upsertInjection(upsertInjection([],frame),frame);
 expect(blocks).toHaveLength(1);
 expect(blocks[0]).toMatchObject({content:'fixture',_msg_id:'stored',client_msg_id:'one'});
 const raw=[{role:'assistant',content:'answer',_msg_id:'a'}, {...frame,role:'user',arrival:'injection'}, {...frame,role:'user',arrival:'injection'}];
 const {messages}=rawMessagesToLocalWithUsageMap(raw as unknown as ConversationMessage[]);
 expect(injectionBlocks(messages)).toHaveLength(1);
 expect(withoutPersistedInjections(blocks,messages)).toHaveLength(0);
});

test('inline history and replay keep only readable safe image parts for preview', () => {
  const content = [
    {type: 'image_url', image_url: {url: 'https://example.test/photo.png'}},
    {type: 'image_url', image_url: {url: 'https://example.test/photo.png'}},
    {type: 'image_url', image_url: {url: 'javascript:alert(1)'}},
    {type: 'flops_attachment', url: 'https://example.test/report.pdf', filename: 'report.pdf'},
  ];
  const input = {role: 'user', arrival: 'injection', _msg_id: 'injected', content};
  const [streamBlock] = upsertInjection([], input);
  expect(streamBlock).toMatchObject({content: '图片消息', images: [{url: 'https://example.test/photo.png'}]});
  const {messages} = rawMessagesToLocalWithUsageMap([
    {role: 'assistant', content: 'work', _msg_id: 'work'}, input,
  ] as ConversationMessage[]);
  expect(injectionBlocks(messages)[0].images).toEqual(
    streamBlock.type === 'user_injection' ? streamBlock.images : undefined,
  );
  expect(upsertInjection([], {
    content_ciphertext: 'sealed', metadata: {flops_attachments: [{url: 'https://example.test/photo.png'}]},
  })[0]).toMatchObject({images: []});
});
