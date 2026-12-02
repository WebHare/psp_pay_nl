import type { PSPCheckResult, PSPDriver, PSPPushResult, PSPRequest, PSPPayResult, PSPWebRequest, PSPMethod } from "@webhare/psp-base";
import { logDebug } from "@webhare/services";
import { sleep } from "@webhare/std";

/* WARNING Paynl is fully a singleton, so all code shares the actual same instance. can't safely use more than one paynl connection in a process

   See https://www.npmjs.com/package/paynl-sdk for the basic payment flow */
import * as Paynl from "paynl-sdk";
import type { TransactionStart } from "paynl-sdk/lib/datatypes/transaction-start";

interface PayNLConfig {
  atCode: string;
  atToken: string;
  serviceId: string;
  test: boolean;
  webhooks: boolean;
}

interface PayNLMeta {
  transactionId: string;
}

export class PayNLDriver implements PSPDriver<PayNLMeta> {
  readonly config: PayNLConfig;

  constructor(config: PayNLConfig) {
    this.config = config;
  }

  /** Connect to the remote, return settings or error */
  async connect() {
    for (const stringfield of ["atCode", "atToken", "serviceId"] as const)
      if (!this.config[stringfield])
        return { error: "Incomplete configuration, missing " + stringfield };

    for (const boolfield of ["test", "webhooks"] as const)
      if (!(boolfield in this.config))
        return { error: "Incomplete configuration, missing " + boolfield };

    Paynl.Config.setApiToken(this.config.atToken);
    Paynl.Config.setServiceId(this.config.serviceId);

    const methods: PSPMethod[] = [];
    await Paynl.Paymentmethods.getList().forEach((method) => {
      methods.push({ rowkey: String(method.id satisfies number), title: method.name, requirements: ["ipAddress"] });
    });

    return { methods, isLive: !this.config.test };
  }

  /** Run a new payment request */
  async startPayment(request: PSPRequest): Promise<PSPPayResult<PayNLMeta>> {
    Paynl.Config.setApiToken(this.config.atToken);
    Paynl.Config.setServiceId(this.config.serviceId);

    if (!request.ipAddress)
      throw new Error("Missing IP address");

    return await new Promise<PSPPayResult<PayNLMeta>>((resolve, reject) => {
      const req: TransactionStart = {
        amount: parseFloat(request.toPay.toString()),
        returnUrl: request.returnUrl,
        ipAddress: request.ipAddress!,
        description: request.orderId,
        ...(this.config.webhooks ? { exchangeUrl: request.pushUrl } : null),
        paymentMethodId: parseInt(request.method),
        testMode: this.config.test
      };

      for (const extrafield of ["extra1", "extra2", "extra3"] as const)
        if (request.extraPspData?.[extrafield])
          req[extrafield] = request.extraPspData[extrafield]?.toString();

      logDebug("psp_pay_nl:paynlrequest", { req });
      Paynl.Transaction.start(req).subscribe(result => {
        logDebug("psp_pay_nl:paynlreponse", { result });
        resolve({
          navigateTo: { type: "redirect", url: result.paymentURL },
          paymentMetadata: { transactionId: result.transactionId }
        });
      }, error => {
        reject(error as Error);
      });
    });
  }

  async processReturn(paymeta: PayNLMeta, req: PSPWebRequest): Promise<PSPCheckResult> {
    return await this.checkStatus(paymeta);
  }

  async processPush(paymeta: PayNLMeta, req: PSPWebRequest): Promise<PSPPushResult> {
    logDebug("psp_pay_nl:paynlpush", { transactionId: paymeta.transactionId });
    const result = await this.checkStatus(paymeta);
    return {
      ...result,
      response: new Response("TRUE", { headers: { "content-type": "text/plain" } })
    };
  }
  async checkStatus(paymeta: PayNLMeta): Promise<PSPCheckResult> {
    Paynl.Config.setApiToken(this.config.atToken);
    Paynl.Config.setServiceId(this.config.serviceId);

    const timeout = sleep(5000).then(() => {
      logDebug("psp_pay_nl:paynltimeout", { paymeta });
      throw new Error("Timeout");
    });

    const check = new Promise<PSPCheckResult>((resolve, reject) => {
      logDebug("psp_pay_nl:paynl.transactionget", { paymeta });
      Paynl.Transaction.get(paymeta.transactionId).subscribe(result => {
        logDebug("psp_pay_nl:paynlresult", { paymeta, result });
        if (result.isPaid()) {
          resolve({
            setStatus: "approved",
            //@ts-ignore -- cardBrand exists in practice https://github.com/paynl/nodejs-sdk/issues/26
            cardIssuer: String(result.paymentDetails.cardBrand || ''),
            cardNumber: result.paymentDetails.identifierPublic
          });
        } else if (result.isCanceled())
          resolve({ setStatus: "failed" });
        else if (result.isPending())
          resolve({}); ///still waiting for an update
        else //unknown status
          reject(new Error(`Unknown result, state: ${result.paymentDetails.state}, stateName: ${result.paymentDetails.stateName}`));

      }, error => reject(error as Error));
    });

    return Promise.race([check, timeout]);
  }
}
