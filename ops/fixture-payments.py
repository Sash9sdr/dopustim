"""Loopback only. No provider, email or credentials cross the demo boundary."""
from contextlib import closing
from pathlib import Path
import os
import runpy
import socket
import sys
import time
from uuid import uuid4

# Neither the simulated merchant nor the order worker may contact a network.
def offline(event, args):
    # For the speech integration test the only permitted peer is the local
    # recognizer explicitly started by the harness. All IP traffic stays denied.
    if (event == "socket.connect" and args[0].family == socket.AF_UNIX
            and args[1] == str(Path(sys.argv[1]) / "speech.sock")
            and os.environ.get("DOPUSTIM_DICTATION_SOCKET") == args[1]):
        return
    if event in ("socket.connect", "socket.getaddrinfo"):
        Path(sys.argv[1], "outbound-attempt").touch()
        raise AssertionError("Unexpected outgoing connection from payment fixture")


sys.addaudithook(offline)
sys.path.insert(0,"app")
import payments
app = runpy.run_path("app/start-site.py")
data = Path(sys.argv[1])
# Loopback simulation only. Never load a provider client or an external mailbox.
mode = "live" if sys.argv[2:] == ["--simulate-sales"] else "local"
os.environ["NEWSPAPER_ADMIN_EMAIL"] = "operator@example.test"
site = app["SiteServer"](0,data,"http://127.0.0.1",True)
site.host_header = "127.0.0.1:" + str(site.server_port)
site.origin = "http://" + site.host_header
with closing(site.connect()) as db, db:
    db.execute("INSERT INTO admin_sessions VALUES(?,?,?)",
               (app["digest"]("x"*43),site.admin_email,int(time.time())+600))


class Fake:
    def __init__(self):
        self.items = {}

    def call(self, endpoint, body=None, key=None):
        if body is not None:
            marker = data / key
            assert not marker.exists(), "Duplicate"
            marker.touch()
            pid = str(uuid4())
            if endpoint == "payments":
                item = body["receipt"]["items"][0]
                assert item["payment_mode"] == "full_prepayment" and item["vat_code"] == 1
                assert item["amount"] == body["amount"] and body["capture"]
                assert body["confirmation"]["return_url"] == site.origin + "/account?payment=" + key[4:]
                self.items[pid] = dict(id=pid,amount=body["amount"],metadata=body["metadata"],
                    recipient={"account_id":"demo"},status="pending",test=(mode != "live"),
                    confirmation={"confirmation_url":"https://yoomoney.ru/"+pid})
                return self.items[pid]
            original = self.items[body["payment_id"]]
            if endpoint == "receipts":
                assert body["settlements"] == [{"type":"prepayment","amount":original["amount"]}]
                assert body["items"][0]["payment_mode"] == "full_payment"
            else:
                assert endpoint == "refunds" and body["amount"] == original["amount"]
                closed = (data / ("close-" + original["metadata"]["order_id"])).exists()
                assert body["receipt"]["items"][0]["payment_mode"] == ("full_payment" if closed else "full_prepayment")
            return dict(id=pid,status="succeeded",payment_id=original["id"],amount=original["amount"],
                        receipt_registration="succeeded")
        pid = endpoint.split("/")[1]
        item = self.items[pid]
        if (data / ("cancel-"+pid)).exists():
            return dict(item,status="canceled")
        if (data / ("payok-"+pid)).exists():
            return dict(item,status="succeeded",paid=True,receipt_registration="succeeded")
        return item


site.payments = payments.Payments(site,app,mode,"demo",1,dict(book="service",newspaper="service"),Fake(),True)
# Fault injection is confined to this loopback fixture. Speed up retry delays only here.
failure = os.environ.get("TEST_NEWSPAPER_MAIL")
if failure:
    import smtplib
    assert failure in ("failed", "uncertain", "temporary", "exhausted")
    site.send_ready_local = site.send_ready
    app["deliver_newspaper"].__globals__["MAIL_RETRIES"] = (1, 2)

    def simulate_delivery(product, address, identifier):
        if product == "newspaper":
            log = data / ("attempts-" + identifier)
            with log.open("a") as output:
                print("attempt", file=output)
            count = len(log.read_text().splitlines())
            if count == 1 and failure == "failed":
                raise smtplib.SMTPDataError(554, b"Rejected")
            if count == 1 and failure == "uncertain":
                raise app["MailDeliveryUncertain"]()
            if failure == "temporary" and count == 1 or failure == "exhausted" and count <= 3:
                raise smtplib.SMTPDataError(451, b"Try later")
        site.send_ready_local(product, address, identifier)

    site.send_ready = simulate_delivery

    # Recreate an already published newspaper solely to exercise legacy mail retries.
    import base64
    import json
    from threading import Thread

    def legacy_delivery():
        with closing(site.connect()) as db:
            while not site.payments.stop.wait(0.1):
                for marker in data.glob("legacy-*"):
                    identifier = marker.name[7:]
                    row = site.payments.get(db,identifier)
                    assert row["product"] == "newspaper" and row["state"] == "processing"
                    stamp = int(time.time())
                    payload = dict(pages=[dict(alt="Тест",text="Тест",jpeg="/9j/2Q==")],
                                   pdf=base64.b64encode(b"%PDF-1.4 test").decode())
                    with db:
                        db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)",
                                   (row["email"], identifier, "Тест", "christmas", stamp, json.dumps(payload)))
                        db.execute("INSERT INTO newspaper_mail_delivery(email,id,state,updated) VALUES (?,?,'sending',?)",
                                   (row["email"], identifier, stamp))
                        site.payments.change(db,row,state="delivered",delivered=stamp,payload=None,due=stamp)
                    app["deliver_newspaper"](site, db, row["email"], identifier, paid=True)
                    site.payments.wake.set()
                    return
    Thread(target=legacy_delivery,daemon=True).start()
site.payments.start()
print(site.origin,flush=True)
site.serve_forever()
