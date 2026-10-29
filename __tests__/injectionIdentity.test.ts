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
