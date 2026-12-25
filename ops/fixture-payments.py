"""Loopback only. No provider, email or credentials cross the demo boundary."""
from contextlib import closing
from pathlib import Path
import os
import runpy
import sys
import time
from uuid import uuid4

# Neither the simulated merchant nor the order worker may contact a network.
def offline(event, args):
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
                assert body["receipt"]["items"][0]["payment_mode"] == "full_payment"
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
site.payments.start()
print(site.origin,flush=True)
site.serve_forever()
