"""Invoke from product root conftest: pytest FlopsMobile/test-support/test_mobile_durable_http.py.
Real Mobile API HTTP, copied isolated SQLite, no agent execution.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid


def test_mobile_durable_http(request, monkeypatch, tmp_path):
    assert hasattr(request.config, '_flops_test_redis_socket'), 'Requires product root database isolation'
    import redis
    import uvicorn
    from fastapi import FastAPI
    from fastapi.responses import JSONResponse
    import server
    import infra.sqlite as db
    from agent.conversation_system.data import conversation
    mobile=Path(__file__).resolve().parents[1]
    uid='test-mobile-'+uuid.uuid4().hex
    cids={mode:uuid.uuid4().hex for mode in ('idle','busy','failure','cancel','delivered')}
    for cid in cids.values():conversation.save_conversation({'id':cid,'user_id':uid,'title':'fixture'})
    with sqlite3.connect(tmp_path/'copy.sqlite') as copy:db.get_conn().backup(copy)
    monkeypatch.setattr(db,'DB_PATH',tmp_path/'copy.sqlite');monkeypatch.setattr(db,'_local',threading.local())
    redis_client=redis.Redis(unix_socket_path=request.config._flops_test_redis_socket,decode_responses=True)
    for cid in cids.values():redis_client.set(f'conversation:{uid}:{cid}',json.dumps({'id':cid,'user_id':uid,'encrypted':False}))
    monkeypatch.setattr(server,'redis_client_user',redis_client)
    monkeypatch.setattr(server,'runtime',SimpleNamespace(active_run=lambda *args,**kwargs:None))
    monkeypatch.setattr(server,'_spawn_send_queue_drain_run',AsyncMock())
    app=FastAPI();refused=set()
    @app.middleware('http')
    async def reject_first(req,call_next):
        if req.method=='POST' and req.url.path.endswith('/chat_v2'):
            body=await req.json();mid=body.get('client_msg_id')
            if mid=='failure' and mid not in refused:
                refused.add(mid);return JSONResponse({'detail':'fixture admission refusal'},status_code=503)
        return await call_next(req)
    for route in server.app.routes:
        if getattr(route,'name','') in {'chat_stream','enqueue_send_message','get_send_queue','get_input_receipt','cancel_durable_input'}:
            app.add_api_route(route.path,route.endpoint,methods=list(route.methods))
    app.dependency_overrides[server.get_current_user_id]=lambda:uid
    @app.get('/api/conversations/{cid}/meta')
    async def meta(cid:str):
        assert cid in cids.values()
        return {'id':cid,'encrypted':False}
    @app.post('/fixture/deliver')
    async def delivered():
        # Fixture-only transition, no agent or external tool executes.
        conn=db.get_conn()
        conn.execute("UPDATE conversation_inbound SET state='delivered', message_id='fixture-message' WHERE conversation_id=?",(cids['delivered'],));conn.commit()
        return {'ok':True}
    sock=socket.socket();sock.bind(('127.0.0.1',0));sock.listen(128);port=sock.getsockname()[1]
    probe=uvicorn.Server(uvicorn.Config(app,log_level='error',lifespan='off'))
    thread=threading.Thread(target=probe.run,kwargs={'sockets':[sock]},daemon=True);thread.start()
    try:
        deadline=time.time()+10
        while not probe.started and time.time()<deadline:time.sleep(.01)
        assert probe.started
        env={**os.environ,'FLOPS_MOBILE_PROBE_URL':f'http://127.0.0.1:{port}/',
             'FLOPS_MOBILE_PROBE_CIDS':json.dumps(cids),'FLOPS_MOBILE_PROBE_EVIDENCE':str(tmp_path/'traces.json')}
        result=subprocess.run(['yarn','test','--runInBand','__tests__/durableInputHttp.test.ts'],cwd=mobile,env=env,capture_output=True,text=True,timeout=90)
        assert result.returncode==0,result.stdout+result.stderr
        for mode,cid in cids.items():
            rows=db.get_conn().execute('SELECT payload,state FROM conversation_inbound WHERE conversation_id=?',(cid,)).fetchall()
            assert len(rows)==1,(mode,rows)
            stored=json.loads(rows[0][0]);assert len(stored['metadata']['flops_attachments'])==2
            assert stored['metadata']['flops_refs'][0]['key']=='test-ref'
            assert rows[0][1]==('cancelled' if mode=='cancel' else 'delivered' if mode=='delivered' else 'pending')
        traces=json.loads((tmp_path/'traces.json').read_text());print('MOBILE_HTTP',port,json.dumps(traces))
        artifact=os.environ.get('FLOPS_MOBILE_ARTIFACT_DIR')
        if artifact:
            dest=Path(artifact);dest.mkdir(parents=True,exist_ok=True);shutil.copy2(tmp_path/'traces.json',dest/'traces.json')
        print(result.stdout,result.stderr)
    finally:
        probe.should_exit=True;thread.join(timeout=10);sock.close();assert not thread.is_alive()
