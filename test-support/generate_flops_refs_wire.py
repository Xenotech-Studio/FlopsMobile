"""在完整 Flops 工作区生成合成信封测试向量；不访问数据库、网络或生产密钥。"""
import base64
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / "backend"), str(root / "backend/flops_agent/src")]
from agent.conversation_system.message_crypto import encrypt_message_for_storage
from flops_agent.crypto.aes import aes_gcm_encrypt

key = b"r" * 32
user_key = b"u" * 32
plain = {
    "role": "user", "content": "请读 @标题[1] 🙂",
    "metadata": {"device_id": "test-device", "flops_refs": [{
        "key": "test-ref", "kind": "flowdoc_selection", "title": "标题[1]",
        "mention_text": "@标题[1]", "content_md": "合成快照\n第二行🙂",
        "source": {"doc_id": "test-doc", "path": "/synthetic/test.md"},
        "char_count": 11, "captured_at": 123,
    }]},
}
fixture = {
    "key_base64": base64.b64encode(key).decode(),
    "user_key_base64": base64.b64encode(user_key).decode(),
    "k_conv_blob": base64.b64encode(aes_gcm_encrypt(key, user_key)).decode(),
    "plain": plain,
    "stored": encrypt_message_for_storage(plain, key, encrypt_refs=True),
    "empty": encrypt_message_for_storage({"metadata": {"flops_refs": []}}, key, encrypt_refs=True),
}
Path(__file__).with_name("flops-refs-wire.json").write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n")
