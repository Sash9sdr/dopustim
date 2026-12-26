"""Verify reconciliation without a network, customer, charge or provider credential."""
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from payments import Payments, PaymentError, capture_time
from unittest.mock import patch

row = dict(id="order-local", amount=1290, provider_id="test-payment")
gateway = SimpleNamespace(mode="live", shop="demo")
valid = dict(id="test-payment", paid=True, status="succeeded", test=False,
             metadata={"order_id":row["id"]}, recipient={"account_id":"demo"},
             amount={"value":"1290.00", "currency":"RUB"})
assert Payments.verified(gateway, row, valid) == "succeeded"
for wrong in ({"id":"other"}, {"test":True}, {"test":None}, {"paid":False},
              {"recipient":{"account_id":"other"}}, {"recipient":"other"},
              {"amount":{"value":"1291.00","currency":"RUB"}},
              {"amount":{"value":"1290.00","currency":"USD"}},
              {"metadata":{"order_id":"other"}}, {"metadata":["other"]},
              {"status":"unknown"}):
    try:
        Payments.verified(gateway, row, {**valid, **wrong})
    except PaymentError as error:
        assert error.code == "payment_mismatch"
    else:
        raise AssertionError(wrong)

gateway.verified = lambda r, obj: Payments.verified(gateway, r, obj)
gateway.change = Mock()
gateway.wake = Mock()
gateway.provider = Mock()
gateway.provider.call.return_value = {**valid, "status":"canceled","paid":False}
Payments.sync(gateway, None, row)
gateway.provider.call.assert_called_once_with("payments/test-payment")
assert gateway.change.call_args.kwargs["state"] == "canceled"
assert gateway.change.call_args.kwargs["payload"] is None
print("OK: 11 payment mismatches rejected, cancellation drops pending payload")

with patch("payments.now", return_value=1800000000):
    assert capture_time({}, 1799980000) == 1800000000
    assert capture_time({"captured_at": "2027-01-15T07:00:00.445Z"}, 1799980000) == 1799996400
    assert capture_time({"captured_at": "2027-01-15T10:00:00+03:00"}, 1799980000) == 1799996400
    for wrong in ("no", "2027-01-15T07:00:00", "1970-01-01T00:00:00Z", "2040-01-01T00:00:00Z", 5):
        try:
            capture_time({"captured_at": wrong}, 1799980000)
        except PaymentError:
            continue
        raise AssertionError(wrong)
print("OK: a delayed confirmation preserves the charge time across time zones")
