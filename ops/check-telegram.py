"""Loopback admin API and owner worker test. All data and both providers are fictional."""
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from uuid import uuid4
import json
import os
import runpy
import socket
import sys
import time

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "app"))
import payments as pay

def offline(event, args):
    if event == "socket.connect" and args[0].family != socket.AF_UNIX:
        assert args[1][0] == "127.0.0.1"

sys.addaudithook(offline)
app = runpy.run_path(str(root / "app/start-site.py"))
os.environ["NEWSPAPER_ADMIN_EMAIL"] = "owner@example.test"
token = "10000001:" + "t" * 36
cookie = "m" * 43
owner = 871234
updates, sent = [], []
fail = False

def telegram(key, method, **body):
    assert key == token
    if method == "getMe":
        return {"is_bot": True, "id": 10000001, "username": "FictionalOrdersBot"}
    if method == "getWebhookInfo":
        return {"url": ""}
    if method == "getUpdates":
        return [u for u in updates if u["update_id"] >= body["offset"]][-body["limit"]:]
    assert method == "sendMessage" and body["chat_id"] == owner
    assert "PRIVATE" not in str(body) and "@" not in str(body) and token not in str(body)
    if fail:
        raise pay.PaymentError("telegram_unavailable")
    sent.append(body)
    return {"chat": {"id": owner}}

def add(text, uid=owner, kind="private"):
    msg = {"text":text, "from":{"id":uid,"is_bot":False}, "chat":{"id":uid,"type":kind}}
    updates.append({"update_id":1000+len(updates), "message":msg})

class Merchant:
    receipt = "pending"
    def call(self, path):
        pid = path.split("/")[-1]
        return dict(id=pid, amount=pay.money(records[pid]), test=False, metadata=dict(order_id=pid),
                    recipient=dict(account_id="mock"), status="succeeded", paid=True, receipt_registration=self.receipt)

def api(body, expected=200, signed=True, path="/api/admin/telegram"):
    with closing(HTTPConnection("127.0.0.1",site.server_port,timeout=4)) as http:
        header = {"Content-Type":"application/json","Origin":site.origin}
        if signed:
            header["Cookie"] = "dopustim_admin=" + cookie
        http.request("POST", path, json.dumps(body).encode(), header)
        r = http.getresponse()
        data = r.read()
        assert token.encode() not in data and str(owner).encode() not in data
        assert r.status == expected, (expected, r.status, data[:100])
        return json.loads(data)

def sale(product, status="pending", mode="live"):
    k = str(uuid4())
    amount = 4980 if product == "book" else 1290
    payload = json.dumps({"answers":{"hero":"PRIVATE"},"files":[]})
    with db:
        db.execute("""INSERT INTO sales(id,email,shop,mode,product,amount,vat,subject,offer,fingerprint,
                    created,provider_id,state,payload,paid) VALUES (?,'PRIVATE@example.test','mock',?,?,?,1,
                    'service','test','hash',?,?,?,?,?)""",
                   (k,mode,product,amount,pay.now(),k,status,payload,pay.now() if status=="processing" else None))
    records[k] = {"amount": amount}
    return k

def make_sales():
    return pay.Payments(site,app,"live","mock",1,{},merchant,True)

records, merchant = {}, Merchant()
with TemporaryDirectory() as tmp, patch.object(pay.OwnerTelegram, "call", staticmethod(telegram)):
    site=app["SiteServer"](0,Path(tmp),"http://127.0.0.1",True)
    site.host_header = "127.0.0.1:" + str(site.server_port)
    site.origin = "http://" + site.host_header
    assert make_sales().telegram is None
    # Model the live role using local data, loopback only, and the stub transport above.
    site.demo=False
    site.public_site=True
    sales=site.payments=make_sales()
    bot=sales.telegram
    assert pay.Payments(site,app,"test","mock",1,{},merchant,True).telegram is None
    server=Thread(target=site.serve_forever,daemon=True)
    server.start()
    try:
        with closing(site.connect()) as db:
            with db:
                db.execute("INSERT INTO admin_sessions VALUES(?,?,?)",(app["digest"](cookie),site.admin_email,pay.now()+600))
                db.execute("INSERT INTO customers VALUES('PRIVATE@example.test',?)",(pay.now(),))
            api({"action":"status"},404,False)
            assert not api({"action":"status"})["connected"]
            api({"action":"begin","token":"invalid"},400)
            sale("book","processing","test")
            sale("newspaper","processing","live")
            assert not db.execute("SELECT 1 FROM owner_alerts").fetchone()
            begin=api({"action":"begin","token":token})
            assert begin["link"]==api({"action":"status"})["link"]
            assert "link" not in bot.status(db,"another administrator session")
            code=begin["link"].split("=")[-1]
            add("/start bad-code")
            add("/start "+code,owner,"group")
            assert api({"action":"confirm"},409)["error"]=="telegram_wait"
            add("/start "+code)
            assert api({"action":"confirm"})["connected"]
            assert bot.secret.stat().st_mode & 0o777==0o600
            assert len(sent)==1
            assert not any(token in line for line in db.iterdump())
            print("PASS private owner sign-in, callback pairing, private file, no historical push")
            for product in ("newspaper","book"):
                merchant.receipt="pending"
                k=sale(product)
                sales.step(db,k)
                sales.step(db,k)
                assert sales.get(db,k)["state"]=="paid"
                assert not db.execute("SELECT 1 FROM owner_alerts WHERE sale=?",(k,)).fetchone()
                merchant.receipt="succeeded"
                sales.change(db,sales.get(db,k),due=0)
                sales.step(db,k)
                assert sales.get(db,k)["state"]=="processing"
                sales.notify(db,dict(event="payment.succeeded",object=dict(id=k)))
                sales.step(db,k)
                assert db.execute("SELECT count(*) FROM owner_alerts WHERE sale=?",(k,)).fetchone()[0]==1
                fail=True
                assert not bot.deliver_one(db,bot.config)
                assert api({"action":"status"})["failed"]
                fail=False
                with db:
                    db.execute("UPDATE owner_alerts SET due=0 WHERE sent IS NULL")
                sales=site.payments=make_sales()
                bot=sales.telegram
                assert bot.config and bot.deliver_one(db,bot.config)
                assert k[:8] in sent[-1]["text"] and "МСК" in sent[-1]["text"]
                assert not bot.deliver_one(db,bot.config)
                assert api({"action":"status"})["pending"]==0
            assert len(sent)==3
            print("PASS both products, wait for receipt, duplicate webhook, retry and restart")
            add("/orders",owner+1)
            add("/status",owner,"group")
            for q in ["Сколько у нас заказов?", "Сводка", "/orders", "/today", "/urgent", "/help"]:
                add(q)
            bot.receive(db,bot.config)
            bot.receive(db,bot.config)
            assert len(sent)==9 and "В работе · 3" in sent[3]["text"] and "Книги · 1" in sent[4]["text"]
            assert k[:8] in sent[5]["text"] and "7 560 ₽" in sent[6]["text"]
            assert k[:8] not in sent[7]["text"] and "/status" in sent[8]["text"]
            site.admin_email="other@example.test"
            assert make_sales().telegram.config is None
            site.admin_email="owner@example.test"
            sales.change(db,sales.get(db,k),state="refunded",refunded=pay.now())
            assert "2 580 ₽" in pay.telegram_report(db,"mock","сегодня",pay.now())
            extra=sale("newspaper")
            sales.step(db,extra)
            sales.step(db,extra)
            sales.change(db,sales.get(db,extra),refund_started=pay.now())
            bot.deliver_one(db,bot.config)
            assert len(sent)==9
            assert not api({"action":"disconnect"})["connected"]
            assert not bot.secret.exists() and not make_sales().telegram.config
            print("PASS reports, ignored third parties, avoided refund alert, disconnect, owner change")
    finally:
        site.shutdown()
        site.payments=None
        site.server_close()
