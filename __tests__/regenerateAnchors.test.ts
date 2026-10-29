import '../test-support/flopsRefsTestSetup';
import fs from 'node:fs';
import http from 'node:http';
import {rawMessagesToLocal} from '../src/utils/chatLocalMessages';
import {createRegenerateSnapshot, confirmedRegenerate, findRegenerateTarget, resolveRegenerateAnchor} from '../src/utils/regenerateRequest';
import {streamChatV2Loop, NonLatestRegenerateConfirmError} from '../src/api';
import {fetchWithDebugLog} from '../src/utils/httpDebugLog';

const raw = (role: string, id?: string, extra = {}) => ({role, _msg_id: id, content: '', ...extra});
test('ordinary user, empty persisted reply and error rows resolve durable identity without user offsets', () => {
  const user = raw('user', 'u', {arrival: 'trigger'});
  expect(createRegenerateSnapshot('c', resolveRegenerateAnchor([user], 0)).start).toEqual({tag:'regenerate', regenerate_user_message_id:'u'});
  const rows = rawMessagesToLocal([raw('assistant','a',{run_id:'r'})] as any);
  expect(rows).toHaveLength(1);
  expect(rows[0].content).toBe('Flops未回复任何内容');
  const reply = resolveRegenerateAnchor(rows, 0);
  expect(reply).toEqual({replyMessageId:'a'});
  const snapshot = createRegenerateSnapshot('c', reply);
  expect(findRegenerateTarget(rows, snapshot)).toBe(-1); // Input is outside the 60-row window; send anyway.
  expect(resolveRegenerateAnchor([...rows, raw('error')], 1)).toEqual(reply);
  expect(resolveRegenerateAnchor([user, raw('error')], 1)).toEqual({userMessageId:'u'});
});
test('synthetic empty reply uses preceding input; injections do not become standalone targets', () => {
  const rows = [raw('user','u'),raw('user','injected',{arrival:'injection'})];
  expect(resolveRegenerateAnchor(rows,1)).toEqual({userMessageId:'u'});
  expect(resolveRegenerateAnchor([raw('task_event','event'),raw('error')],1)).toEqual({reprocessMessageId:'event'});
  const local = rawMessagesToLocal([raw('user','injected',{arrival:'injection'})] as any);
  expect(resolveRegenerateAnchor(local,0)).toBeNull();
});
test('missing identity never crosses a new unacknowledged turn or emits ordinal fallback', () => {
  for (const rows of [[],[raw('error')],[raw('assistant','old'),raw('user'),raw('error')],[raw('assistant','old'),raw('task_event')]]) {
    const anchor = resolveRegenerateAnchor(rows, rows.length-1);
    expect(anchor).toBeNull();
    expect(() => createRegenerateSnapshot('c',anchor)).toThrow('不会重答其他回合');
  }
});
test('confirmation keeps edit, refs and identity after window replacement', () => {
  const refs = [{key:'original'}];
  const snapshot = createRegenerateSnapshot('c',{userMessageId:'u'},'edited',refs);
  refs[0].key = 'changed';
  expect(confirmedRegenerate(snapshot).start).toEqual({tag:'regenerate',regenerate_user_message_id:'u',message:'edited',flops_refs:[{key:'original'}],confirm_non_latest_regenerate:true});
  expect(() => createRegenerateSnapshot('c',{replyMessageId:'a'},'edit')).toThrow('用户消息 ID');
});
test('all product entry points use one resolver, including error and synthetic empty rows', () => {
  const screen = fs.readFileSync('src/screens/ChatScreen.tsx','utf8');
  const area = fs.readFileSync('src/screens/chat/ChatMessageArea.tsx','utf8');
  expect(screen).not.toMatch(/afterUserIndex|userOrdinalIndex|afterIndex|after_user_index/);
  expect(area).not.toMatch(/noReplyAfterUserIndex|after_user_index/);
  expect(screen).toContain('const anchor = resolveRegenerateAnchor(visibleMessages, idx)');
  expect(screen).toContain('showRegenerateButton onRegenerate={regenerate}');
  expect(area).toContain('onRegenerate={() => onRegenerate(anchor)}');
});

const probe = process.env.FLOPS_REPLY_PROBE_URL;
(probe ? test : test.skip)('real isolated HTTP: mobile resolver, transport and canonical rewind', async () => {
  const exchange = (url: string, options: any = {}): Promise<any> => new Promise((resolve,reject) => {
    const req = http.request(url,{method: options.method || 'GET',headers:options.headers},res => {
      const chunks: Buffer[]=[];
      res.on('data',chunk => chunks.push(Buffer.from(chunk)));
      res.on('end',() => {
        const bytes = Buffer.concat(chunks);
        let read = false;
        resolve({ok: res.statusCode! < 400,status:res.statusCode,json:async()=>JSON.parse(bytes.toString()),text:async()=>bytes.toString(),body:{getReader:()=>({read:async()=>read ? {done:true} : (read=true,{done:false,value:new Uint8Array(bytes)})})}});
      });
    });
    req.on('error',reject); if(options.body) req.write(options.body); req.end();
  });
  const fixture = await (await exchange(probe+'/fixture/history')).json();
  let rows = rawMessagesToLocal(fixture.messages);
  const edit = fixture.mode === 'edit-user';
  // User editing captures its ID before the history window changes.
  const target = edit ? {userMessageId: fixture.expected} : (() => {
    if (fixture.mode.startsWith('error')) rows = [...rows,{role:'error',content:'fixture failure'}];
    return resolveRegenerateAnchor(rows,rows.length-1);
  })();
  const snapshot = createRegenerateSnapshot(fixture.cid,target,edit ? 'fixture edited' : undefined);
  const bodies: unknown[]=[];
  (fetchWithDebugLog as jest.Mock).mockImplementation((url,options) => {bodies.push(JSON.parse(options.body)); return exchange(url,options);});
  const session = {server_base_url:probe+'/',access_token:'fixture',user_id:'test-reply-regenerate'};
  try { await streamChatV2Loop(session,fixture.cid,snapshot.start,jest.fn()); }
  catch(e) {
    if (!(e instanceof NonLatestRegenerateConfirmError)) throw e;
    expect(e).toBeInstanceOf(NonLatestRegenerateConfirmError);
    rows=[]; // confirmation survives replacing the local window
    await streamChatV2Loop(session,fixture.cid,confirmedRegenerate(snapshot).start,jest.fn());
  }
  const stored = await (await exchange(probe+'/fixture/canonical')).json();
  expect(stored.at(-1)._msg_id).toBe(fixture.expected);
  for (const body of bodies) expect(body).not.toHaveProperty('after_user_index');
  console.log('MOBILE_HTTP_EVIDENCE',JSON.stringify({mode:fixture.mode,windowRows:fixture.messages.length,localBoundary:findRegenerateTarget(rows,snapshot),bodies,storedTail:stored.at(-1)}));
},30000);

test('equal empty-reply text must not retain an old regeneration callback', () => {
  const source = fs.readFileSync('src/components/MarkdownContent.tsx','utf8');
  const body = source.slice(source.indexOf('function markdownPropsEqual'),source.indexOf('export const MarkdownContent'))
    .replace('(a: Props, b: Props): boolean','(a, b)');
  const equal = new Function(body + '; return markdownPropsEqual;')();
  const first = {text:'Flops未回复任何内容',onRegenerate:jest.fn()};
  expect(equal(first,{...first})).toBe(true);
  expect(equal(first,{...first,onRegenerate:jest.fn()})).toBe(false);
});
