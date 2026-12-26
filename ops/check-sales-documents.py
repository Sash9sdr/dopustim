"""Offline release checks for both legal editions. No email, credentials or provider requests."""
from hashlib import sha256
from pathlib import Path
import os
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'app'))
import payments

app = runpy.run_path(str(root / 'app/start-site.py'))
pages = app["site_templates"](selling=True)[6]
closed = app["site_templates"]()[6]
assert "Проект оферты" in closed["/oferta"].decode()
assert "Проект оферты" not in pages["/oferta"].decode()
for edition in (closed, pages):
    text = {key: value.decode() for key, value in edition.items()}
    for name in (app["ACCESS_COOKIE"], "newspaper_session", "__Host-dopustim_admin"):
        assert name in text["/cookies"]
    for literal in ("12 часов", "30 минут", "30 дней", "30 суток", "IndexedDB", "по умолчанию"):
        assert literal in text["/cookies"]
    assert app["ACCESS_LIFETIME"] == 12 * 3600 and app["ADMIN_SESSION_AGE"] == 30 * 60
    assert app["SESSION_AGE"] == app["DRAFT_LIFETIME"] == 30 * 86400
    assert "Подтверждаю, что вправе" in text["/consent"]
    for name in ("/consent", "/oferta", "/terms", "/privacy"):
        assert "без пароля" in text[name] and "PDF" in text[name]
    assert "отдельное согласие" in text["/consent"] and "неопределённому кругу лиц" in text["/consent"]
    assert "за достоверность подтверждения" in text["/oferta"] and "права потребителя" in text["/oferta"]
    assert 'id="materials"' in text["/terms"] and 'id="materials"' in text["/consent"]
    assert "общему снимку" in text["/consent"] and "не заменяет согласие героя" in text["/consent"]
    assert 'id="rights"' in text["/contacts"] and 'id="rights"' in text["/oferta"]
    assert "отозвать" in text["/account-consent"] and "30 суток" in text["/account-consent"]
for path, text in pages.items():
    if path != "/oferta":
        assert (path+"="+sha256(text).hexdigest()).encode() in pages["/oferta"]
    assert b"<!--if-sales" not in text
    assert b"<!--if-sales" not in closed[path]
    for edition in (text, closed[path]):
        assert b"<!--if-creative" not in edition
        assert b"polza.ai" not in edition.lower() and "нейросет" not in edition.decode().lower()
site = SimpleNamespace(demo=False, public_registration=True, public_site=True, creative_preview=False)
for mode, enabled in [('test',True), ('live',False), ('live',True)]:
    site.payments = SimpleNamespace(mode=mode)
    site.checkout_open = enabled
    assert app["SiteServer"].legal_pages.fget(site) == (pages if enabled and mode=='live' else closed)
settings = dict(DOPUSTIM_PAYMENT_MODE="live", DOPUSTIM_CHECKOUT_OPEN="1",
                YOOKASSA_SHOP_ID="1527627", YOOKASSA_SECRET_KEY="live_"+"fixture"*4,
                DOPUSTIM_VAT_CODE="1", DOPUSTIM_BOOK_SUBJECT="service",
                DOPUSTIM_NEWSPAPER_SUBJECT="service")
# Even approval of the preview must not make it through the sales gate.
with patch.dict(os.environ, settings, clear=True), patch.object(payments, 'YooKassa') as provider:
    for wrong in ("", "stale", sha256(closed["/oferta"]).hexdigest()):
        os.environ['DOPUSTIM_APPROVED_OFFER'] = wrong
        try:
            payments.configure(site, app)
        except payments.PaymentError as exc:
            assert exc.code == 'offer_not_published'
        else:
            raise AssertionError("unapproved offer")
        provider.assert_not_called()
    os.environ['DOPUSTIM_APPROVED_OFFER'] = sha256(pages["/oferta"]).hexdigest()
    provider.return_value.call.return_value = {"account_id":"1527627", "status":"enabled", "test":False,
                                                "fiscalization_enabled":True}
    with patch.object(payments,'Payments') as mock:
        assert payments.configure(site, app) == mock.return_value
        provider.return_value.call.assert_called_once_with("me")
print("OK: 7 policies, preview and live isolated, missing and stale approvals rejected, provider mocked")
