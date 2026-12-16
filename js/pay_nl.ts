import type { PSPAddressFormat, PSPCheckResult, PSPDriver, PSPPushResult, PSPRequest, PSPPayResult, PSPWebRequest, PSPMethod } from "@webhare/psp-base";
import { logDebug } from "@webhare/services";
import { Money } from "@webhare/std";

/* Uses the paynl-sdk 2.x API, see https://github.com/paynl/nodejs-sdk and https://developer.pay.nl/reference
   The SDK uses the global fetch(), so enable the 'wrq' debug flag to see all traffic to pay.nl (note that it logs the
   Authorization header, which contains the API token) */
import { ApiError, createPayNLClient, type OrderCreateOptions, type PayNLProvider } from "paynl-sdk";

interface PayNLConfig {
  atCode: string;
  atToken: string;
  serviceId: string;
  test: boolean;
  webhooks: boolean;
}

interface PayNLMeta {
  /** The pay.nl order id. Payments started with paynl-sdk 1.x stored a transaction id (EX-... or a number) which
      Orders.get() still accepts */
  transactionId: string;
}

type PayNLOrderStatus = Awaited<ReturnType<PayNLProvider["Orders"]["status"]>>;

const statusTimeout = 5000;

/** Convert pay.nl API errors (which carry their details in the response body) to a readable error */
function toError(error: unknown, context: string): Error {
  if (error instanceof ApiError) {
    logDebug("psp_pay_nl:paynlerror", { context, statusCode: error.statusCode, statusText: error.statusText, body: error.body });
    const violations = error.body.violations?.map(v => `${v.propertyPath}: ${v.message}`).join(", ");
    const message = [error.body.title, error.body.detail, violations].filter(Boolean).join(" ");
    return new Error(`pay.nl ${context} failed: HTTP ${error.statusCode} ${error.statusText} - ${error.body.code}: ${message}`, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error("Timeout"));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Map a pay.nl order/transaction status to a PSP check result. See https://developer.pay.nl/docs/transaction-statuses */
function mapStatus(status: PayNLOrderStatus): PSPCheckResult {
  const code = status.code;
  if (code === 100) //PAID
    return { setStatus: "approved" };
  if (code !== null && code < 0) //CANCEL, EXPIRED, DENIED, ...
    return { setStatus: "failed" };
  if (code !== null && code > 0) //PENDING, AUTHORIZE, VERIFY... - still waiting for an update
    return {};
  throw new Error(`Unknown pay.nl status, code: ${code}, action: ${status.action}`);
}

/** Pay.nl has no separate infix, so it goes in front of the last name ('van der' 'Berg' -> 'van der Berg') */
function getLastName(request: PSPRequest): string | undefined {
  return [request.infix, request.lastName].filter(Boolean).join(" ") || undefined;
}

/** The customer as known to WRD (wrdpersonentity/wrdpersonfields of the payment), so the order can be found back in
    my.pay.nl and Pay.nl can prefill its payment pages */
function getCustomer(request: PSPRequest): OrderCreateOptions["customer"] {
  return {
    ipAddress: request.ipAddress,
    ...(request.email ? { email: request.email } : null),
    ...(request.firstName ? { firstName: request.firstName } : null),
    ...(getLastName(request) ? { lastName: getLastName(request) } : null),
    ...(request.lang ? { language: request.lang.substring(0, 2).toUpperCase() } : null), //ISO 639-1, eg 'nl' or 'en-US' -> 'NL', 'EN'
    ...(request.customerId ? { reference: request.customerId } : null)
  };
}

function getPostalAddress(request: PSPRequest, address: PSPAddressFormat): NonNullable<OrderCreateOptions["order"]>["invoiceAddress"] {
  return {
    ...(request.firstName ? { firstName: request.firstName } : null),
    ...(getLastName(request) ? { lastName: getLastName(request) } : null),
    street: address.street || null,
    streetNumber: address.houseNumber || address.nrDetail || null,
    zipCode: address.zip || null,
    city: address.city || null,
    country: address.country || null,
    ...(address.state ? { region: address.state } : null)
  };
}

export class PayNLDriver implements PSPDriver<PayNLMeta> {
  readonly config: PayNLConfig;
  readonly payNL: PayNLProvider;

  constructor(config: PayNLConfig) {
    this.config = config;
    this.payNL = createPayNLClient({ username: config.atCode, password: config.atToken });
  }

  /** Connect to the remote, return settings or error */
  async connect() {
    for (const stringfield of ["atCode", "atToken", "serviceId"] as const)
      if (!this.config[stringfield])
        return { error: "Incomplete configuration, missing " + stringfield };

    for (const boolfield of ["test", "webhooks"] as const)
      if (!(boolfield in this.config))
        return { error: "Incomplete configuration, missing " + boolfield };

    let serviceconfig;
    try {
      serviceconfig = await this.payNL.Service.getConfig(this.config.serviceId);
    } catch (e) {
      return { error: toError(e, "getConfig").message };
    }

    const methods: PSPMethod[] = [];
    for (const option of serviceconfig.checkoutOptions)
      for (const method of option.paymentMethods)
        if (!methods.some(m => m.rowkey === String(method.id)))
          methods.push({ rowkey: String(method.id), title: method.name, requirements: ["ipAddress"] });

    return { methods, isLive: !this.config.test };
  }

  /** Run a new payment request */
  async startPayment(request: PSPRequest): Promise<PSPPayResult<PayNLMeta>> {
    if (!request.ipAddress)
      throw new Error("Missing IP address");

    const amountInCents = Money.multiply(request.toPay, "100").toNumber();
    if (!Number.isInteger(amountInCents))
      throw new Error(`Amount ${request.toPay.toString()} has more than 2 decimals`);

    const extras: Record<string, string> = {};
    for (const extrafield of ["extra1", "extra2", "extra3"] as const)
      if (request.extraPspData?.[extrafield])
        extras[extrafield] = String(request.extraPspData[extrafield]);

    const req: OrderCreateOptions = {
      serviceId: this.config.serviceId,
      amount: { value: amountInCents, currency: "EUR" },
      returnUrl: request.returnUrl, //returnURL only exists since WebHare 6.2
      description: request.orderId,
      ...(this.config.webhooks ? { exchangeUrl: request.pushUrl } : null),
      paymentMethod: { id: parseInt(request.method) },
      customer: getCustomer(request),
      ...(request.billingAddress ? { order: { invoiceAddress: getPostalAddress(request, request.billingAddress) } } : null),
      integration: { test: this.config.test },
      ...(Object.keys(extras).length ? { stats: extras } : null)
    };

    logDebug("psp_pay_nl:paynlrequest", { req });
    let order;
    try {
      order = await this.payNL.Orders.create(req);
    } catch (e) {
      throw toError(e, "Orders.create");
    }
    logDebug("psp_pay_nl:paynlreponse", { order });

    return {
      navigateTo: { type: "redirect", url: order.links.redirect },
      paymentMetadata: { transactionId: order.id }
    };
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
    logDebug("psp_pay_nl:paynl.orderget", { paymeta });
    let order;
    try {
      order = await withTimeout(this.payNL.Orders.get(paymeta.transactionId), statusTimeout,
        () => logDebug("psp_pay_nl:paynltimeout", { paymeta }));
    } catch (e) {
      throw toError(e, "Orders.get");
    }
    logDebug("psp_pay_nl:paynlresult", { paymeta, order });
    return mapStatus(order.status);
  }
}
