import asyncio
import json

import websockets


async def main():
    a = await websockets.connect("ws://127.0.0.1:8890")
    b = await websockets.connect("ws://127.0.0.1:8890")

    await a.send(json.dumps({"t": "join", "room": "test"}))
    ra = json.loads(await a.recv())
    assert ra["t"] == "joined" and ra["peers"] == [], f"a joined: {ra}"

    await b.send(json.dumps({"t": "join", "room": "test"}))
    rb = json.loads(await b.recv())
    rja = json.loads(await a.recv())
    assert rb["t"] == "joined" and len(rb["peers"]) == 1, f"b joined: {rb}"
    assert rja["t"] == "peer-joined" and rja["id"] == rb["id"], f"a notified: {rja}"

    await a.send(json.dumps({"t": "signal", "to": rb["id"], "data": {"t": "offer", "sdp": "x"}}))
    sb = json.loads(await b.recv())
    assert sb["t"] == "signal" and sb["from"] == ra["id"] and sb["data"]["sdp"] == "x", f"relay: {sb}"

    print("ALL SIGNAL TESTS PASSED")
    await a.close()
    await b.close()


asyncio.run(main())
