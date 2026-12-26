"""Time travel on a disposable, loopback-only site. No merchant, mail or real records."""
import base64
from contextlib import closing
from datetime import datetime
import http.client
import json
from pathlib import Path
import runpy
import sys
import tempfile
import threading
import time
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import payments
api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "app/start-site.py"))
deadline, place, notice = (api[x] for x in ("result_deadline","place_result","notify_result"))
midnight = int(datetime.fromisoformat("2026-02-01T00:00:00+03:00").timestamp())
assert deadline(midnight-1) == midnight + 365*86400
assert deadline(midnight) == midnight + 366*86400

with tempfile.TemporaryDirectory() as tmp:
    site = api["SiteServer"](0,Path(tmp),"http://127.0.0.1",True)
    site.host_header = "127.0.0.1:" + str(site.server_port)
    site.origin = "http://" + site.host_header
    owner = "customer@example.test"
    token, paper, book = "a"*43, str(uuid4()), str(uuid4())
    now = int(time.time())
    def visit(path, data=None, status=200, session=True):
        headers = {"Origin":site.origin, "Content-Type":"application/json"}
        if session:
            headers["Cookie"] = "newspaper_session=" + token
        with closing(http.client.HTTPConnection("127.0.0.1",site.server_port,timeout=5)) as client:
            client.request("GET" if data is None else "POST", "/api/"+path,
                           None if data is None else json.dumps(data), headers)
            reply = client.getresponse()
            assert reply.status == status,(path,reply.status)
            return json.loads(reply.read()) if reply.getheader("content-type").startswith("application/json") else reply.read()
    pdf = b"%PDF-1.4\nsample\n%%EOF"
    snapshot = json.dumps({"pages":[{"jpeg":"photo","alt":"Page 1"}],"pdf":base64.b64encode(pdf).decode()})
    with closing(site.connect()) as db, db:
        db.executescript(payments.SCHEMA)
        db.execute("INSERT INTO customers VALUES (?,?)", (owner,now))
        db.execute("INSERT INTO sessions VALUES (?,?,?)", (api["digest"](token),owner,now+600))
        db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)",(owner,paper,"Подарок","christmas",now,snapshot))
        db.execute("INSERT INTO book_briefs VALUES (?,?,?,?,?)",(owner,book,"Герой",now,"{}"))
        db.execute("INSERT INTO book_fulfillment VALUES (?,?,'sent',1,?,'',?)",(owner,book,now,pdf))
        db.execute("INSERT INTO newspaper_gifts(email,id,expires) VALUES (?,?,?)",(owner,paper,deadline(now)))
        for kind, key in (("book",book),("newspaper",paper)):
            db.execute("""INSERT INTO sales(id,email,shop,mode,product,amount,vat,subject,offer,fingerprint,
                          created,state) VALUES (?,?,'fixture','test',?,100,1,'service','hash','doc',?,'delivered')""",
                       (key,owner,kind,now))
            place(db,kind,owner,key,now-172800)
            notice(db,kind,owner,key,now)
            place(db,kind,owner,key,now+86400)
            notice(db,kind,owner,key,now+86400)
        assert [x[0] for x in db.execute("SELECT expires FROM result_windows")] == [deadline(now)]*2
        assert db.execute("SELECT expires FROM newspaper_gifts").fetchone()[0] == deadline(now)
    thread = threading.Thread(target=site.serve_forever,daemon=True)
    thread.start()
    try:
        gift = {"token":site.gift_url(paper).split("#")[1]}
        assert visit("gift",gift,session=False)["pages"][0]["jpeg"] == "photo"
        assert len(visit("orders")["orders"]) == len(visit("book-briefs")["briefs"]) == 1
        assert visit("orders/"+paper)["pdf"] and visit("book-briefs/"+book+"/pdf") == pdf
        visit("book-briefs/"+book+"/pdf",status=401,session=False)
        with closing(site.connect()) as db, db:
            db.execute("UPDATE result_windows SET expires=?", (now,))
        assert not visit("orders")["orders"] and not visit("book-briefs")["briefs"]
        for path in ("orders/"+paper,"book-briefs/"+book,"book-briefs/"+book+"/pdf"):
            visit(path,status=404)
        visit("gift",gift,404,False)
        with closing(site.connect()) as db:
            assert db.execute("SELECT count(*) FROM sales").fetchone()[0] == 2
            assert not api["result_valid"](db,"book",owner,book)
            assert not api["result_valid"](db,"newspaper",owner,paper)
            assert api["result_valid"](db,"book",owner,str(uuid4()))
        try:
            site.send_ready("newspaper",owner,paper)
        except OSError:
            pass
        else:
            raise AssertionError("Expired mail")
    finally:
        site.shutdown()
        thread.join()
        site.server_close()
print("OK: Moscow boundary, late notice, revision, owner, guest, PDF, list, stale mail, preserved ledger")
