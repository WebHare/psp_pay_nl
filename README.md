# psp_pay_nl

pay.nl payment provider (PSP) for WebHare.

Registers the payment provider `psp_pay_nl:paynl`. Add it to a WRD payment provider field using the
'Manage payment providers' dialog and configure the AT code, API token and service ID (SL-code).

The driver can also be used directly with the generic `wrd:js` provider using
`mod::psp_pay_nl/js/pay_nl.ts#PayNLDriver` and a JSON configuration:

```json
{ "atCode": "AT-....", "atToken": "...", "serviceId": "SL-....", "test": false, "webhooks": true }
```

## Customer data
The customer's name and e-mail address (from `wrdpersonentity` or `wrdpersonfields` of the payment) and the
`billingaddress` are sent to pay.nl as the order's customer and invoice address, so the payment can be found back
in my.pay.nl. The infix is put in front of the last name, as pay.nl has no separate field for it.

## extraPspData
The fields `extra1`, `extra2` and `extra3` of the payment request can be set through `extraPspData`.

## Tests
WebHare.bv developers can obtain test credentials using `Q secrets/load-into-webhare pay_nl`
(`Q` is an alias for `/opt/webhare-cloud/webhare-cue/bin/cue.sh`).
Without these credentials only the offline part of the test runs. Completing the payment in the pay.nl sandbox also
needs `PAY_NL_SLSECRET`, the secret of the sales location (add it as field `slsecret` to the 1Password item).

The GitHub CI gets these as `TESTSECRET_PAY_NL_*` repository secrets, configured in
`data/github-projects.yaml` of the `webhare_portal` module.
