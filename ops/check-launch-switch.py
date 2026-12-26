"""Launch rehearsal on loopback. A fake provider is restricted to shop status."""
from contextlib import closing
from hashlib import sha256
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from threading import Thread
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/"app"))
import payments
api = runpy.run_path(str(root / "app/start-site.py"))
primary = api["PUBLIC_STOREFRONT_ORIGIN"]
preview = api["PRIVATE_PREVIEW_ORIGIN"]
live_offer = api["site_templates"](selling=True)[6]["/oferta"]
approved = sha256(live_offer).hexdigest()

def merchant(endpoint, *args):
    assert endpoint == "me" and not args
    return dict(account_id="1527627",test=False,status="enabled",fiscalization_enabled=True)

def exercise(mode,checkout,origin=primary,expected="reject",**overrides):
    settings = dict(NEWSPAPER_SMTP_FROM="mail@example.test", NEWSPAPER_SMTP_HOST="mail.invalid",
        NEWSPAPER_ADMIN_EMAIL="admin@example.test", DOPUSTIM_PAYMENT_MODE="live",
        DOPUSTIM_PUBLIC_LAUNCH=mode,DOPUSTIM_CHECKOUT_OPEN=str(checkout),
        DOPUSTIM_APPROVED_OFFER=approved,YOOKASSA_SHOP_ID="1527627",YOOKASSA_SECRET_KEY="live_"+"fixture"*4,
        DOPUSTIM_VAT_CODE="1",DOPUSTIM_BOOK_SUBJECT="service",DOPUSTIM_NEWSPAPER_SUBJECT="service")
    settings.update(overrides)
    with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ,settings,clear=True), \
         patch.object(payments,"YooKassa") as provider:
        provider.return_value.call.side_effect=merchant
        try:
            site=api["SiteServer"](0,Path(directory),origin,False)
        except (ValueError,payments.PaymentError):
            if expected=="reject":
                return
            raise
        with site:
            assert expected!="reject", settings["DOPUSTIM_PUBLIC_LAUNCH"]
            thread=Thread(target=site.serve_forever,args=(.015,),daemon=True)
            thread.start()
            try:
                def get(path):
                    with closing(HTTPConnection("127.0.0.1",site.server_port,timeout=8)) as c:
                        c.request("GET",path,headers={"Host":site.host_header})
                        res=c.getresponse()
                        assert res.status==200,(path,res.status)
                        return res.read()
                result=json.loads(get("/api/session?open=1"))
                assert result["demo"] is False
                if expected=="closed":
                    assert result=={"demo":False,"locked":True}
                    assert b'action="/access"' in get("/?open=1")
                else:
                    assert not result.get("locked") and result["registration"] and result["paymentMode"]=="live"
                    assert b'action="/access"' not in get("/")
                    assert (get("/oferta")==live_offer)==(expected=="open")
                    assert bool(result.get("intake"))==(expected=="open")
                    assert result.get("checkout")==("live" if expected=="open" else None)
                    assert "formPreview" not in result and "dictation" not in result
                    if expected=="open":
                        assert result["offer"]==approved
            finally:
                site.shutdown()
                thread.join()

exercise("closed",0,expected="closed")
exercise("closed",0,expected="closed",DOPUSTIM_PAYMENT_MODE="off")
exercise("open",1,expected="open")
exercise("pause",0,expected="pause")
exercise("open",1,preview)
exercise("closed",1)
exercise("open",0)
exercise("pause",1)
exercise("open",1,DOPUSTIM_APPROVED_OFFER="different")
exercise("open",1,DOPUSTIM_PAYMENT_MODE="off")
exercise("open",1,DOPUSTIM_PUBLIC_REGISTRATION="0")
exercise("open",1,DOPUSTIM_CLIENT_ACCESS="0")
exercise("true",1)
print("OK: 13 storefront combinations, canonical host, offer binding, safe pause, checkout remains separate")
