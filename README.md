# psp_pay_nl

pay.nl payment provider (PSP) for WebHare.

Registers the payment provider `psp_pay_nl:paynl`. Add it to a WRD payment provider field using the
'Manage payment providers' dialog and configure the AT code, API token and service ID (SL-code).

The driver can also be used directly with the generic `wrd:js` provider using
`mod::psp_pay_nl/js/pay_nl.ts#PayNLDriver` and a JSON configuration:

```json
{ "atCode": "AT-....", "atToken": "...", "serviceId": "SL-....", "test": false, "webhooks": true }
```

## extraPspData
The fields `extra1`, `extra2` and `extra3` of the payment request can be set through `extraPspData`.

## Tests
WebHare.bv developers can obtain test credentials using `Q secrets/load-into-webhare pay_nl`.
Without these credentials only the offline part of the test runs.
