"""Verify reconciliation without a network, customer, charge or provider credential."""
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from payments import Payments, PaymentError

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
