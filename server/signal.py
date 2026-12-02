#!/usr/bin/env python3
"""Air Chat signaling relay — WebSocket, in-memory only, no logs, no storage.

Relays SDP offers/answers and ICE candidates between peers that share a room
code. Knows nothing about identities or message content; once the WebRTC data
channel is up, traffic is peer-to-peer and this relay is out of the loop.

Protocol (JSON over WebSocket):
  client -> server:  {"t":"join","room":"<code>"}
  server -> joiner:  {"t":"joined","id":"<peerId>","peers":["<id>",...]}
  server -> others:  {"t":"peer-joined","id":"<peerId>"}   (existing peers offer)
  client -> server:  {"t":"signal","to":"<peerId>","data":{offer|answer|ice}}
  server -> target:  {"t":"signal","from":"<peerId>","data":{...}}
  on leave:          {"t":"peer-left","id":"<peerId>"}     (to others)

Glare-free rule: only a peer already in the room at join time creates the offer;
the newcomer waits for offers and answers.
"""
import asyncio
import json
import secrets

import websockets

HOST = "127.0.0.1"
PORT = 8890

rooms = {}  # room -> {peer_id: websocket}


async def send(ws, obj):
    try:
        await ws.send(json.dumps(obj))
    except Exception:
        pass


async def handler(ws):
    peer_id = secrets.token_hex(8)
    room = None
    try:
        async for raw in ws:
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            t = msg.get("t")
            if t == "join":
                room = msg.get("room")
                if not isinstance(room, str) or not (1 <= len(room) <= 64):
                    room = None
                    continue
                bucket = rooms.setdefault(room, {})
                for pid in list(bucket.keys()):
                    await send(bucket[pid], {"t": "peer-joined", "id": peer_id})
                bucket[peer_id] = ws
                await send(ws, {
                    "t": "joined",
                    "id": peer_id,
                    "peers": [p for p in bucket.keys() if p != peer_id],
                })
            elif t == "signal":
                target = msg.get("to")
                if room and isinstance(target, str):
                    tws = rooms.get(room, {}).get(target)
                    if tws is not None:
                        await send(tws, {
                            "t": "signal",
                            "from": peer_id,
                            "data": msg.get("data"),
                        })
    except Exception:
        pass
    finally:
        if room and peer_id in rooms.get(room, {}):
            bucket = rooms[room]
            del bucket[peer_id]
            for pid in list(bucket.keys()):
                await send(bucket[pid], {"t": "peer-left", "id": peer_id})
            if not bucket:
                del rooms[room]


async def main():
    async with websockets.serve(handler, HOST, PORT):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
