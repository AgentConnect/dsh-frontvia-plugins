import { ucpCheckoutContact, ucpCheckoutDelivery, isUcpBusinessMethod, UcpCartRejection, isUcpResponseError, matchesUcpConfirmation, MOCK_HANDLER, UCP_PURCHASE_PROFILE, type CartRejection, type UcpPurchase } from "./ucp-business.js";
import { projectOrderShipping } from "./order-tracking.js";
import { viewScopes, type ViewScope } from "./view-scope.js";
import { createHash, randomUUID } from "node:crypto";
import {
  Vault,
  Serial,
  fail,
  canonical,
} from "./state.js";
import type {PapPort, PapRequestOptions} from "./pap-port.js";
import { PapRequestError } from "./pap03-transport.js";
export type {PapPort} from "./pap-port.js";
import { ReadCache, SharedReads } from "./read-cache.js";
import { z } from "zod";
import {
  shoppingActionSchema,
  type ShoppingAction,
} from "./shopping-action.js";
import { contactSchema, cartContactReady, manualCart, manualContactSchema } from "./contact-fields.js";
import { ConsultationService, consultationSite } from "./consultation.js";
import { CustomerAftersales } from "./aftersales.js";
import type { AftersalesChange } from "./aftersales-contract.js";
import { ASK_METHOD, type AskConversation, type AskResponse } from "./ucp-ask.js";
import { renderToolValue } from "./tool-presentation.js";
export type CustomerConfig = {
  dataDir: string;
  sites: {
    siteId: string;
    storeId: string;
    mockPayment?: boolean;
  }[];
};
type SavedRpcError = { code?: number; type?: string; request_id?: string };
function safeRpcError(error: any): SavedRpcError {
  return {
    ...(Number.isSafeInteger(error?.code) ? { code: error.code } : {}),
    ...(typeof error?.data?.type === "string" && /^[A-Z][A-Z0-9_]{0,69}$/.test(error.data.type)
      ? { type: error.data.type } : {}),
    ...(typeof error?.data?.request_id === "string" && /^[a-f0-9-]{36}$/i.test(error.data.request_id)
      ? { request_id: error.data.request_id } : {}),
  };
}
function confirmationNotAdmitted(error: any): boolean {
  // The server attaches operation_id/after_reconcile once admission commits.
  // Missing lookup results or upstream errors alone never authorize a retry.
  return error?.data?.retry_policy === "after_change" &&
    !error.data.operation_id &&
    [-32601, -32602, 1001, 1002, 1101, 1102, 1201, 1203, 1204, 1302, 1401].includes(error.code);
}
type Command = {
  key: string;
  method: string;
  params: any;
  status: "pending" | "done" | "discarded";
  waitEnded?: boolean;
  // An older profile only tracked Prepare. No recorded proof means unknown.
  prepareDispatch?: "not_sent" | "unknown";
  dispatch?: "not_sent" | "unknown";
  reopen?: { cartId: string; key: string };
  cartRejection?: CartRejection;
  checkoutRejection?: "UCP_ETAG_MISMATCH";
  lastError?: SavedRpcError;
  lastLookupError?: SavedRpcError;
  result?: any;
};
function hasReplayableUcpContext(command: Command) {
  return command.params.ucp_wire_version === 2 || ![
    command.params.context, command.params.patch?.context, command.params.ucp_cart_snapshot?.context,
  ].some(context => context?.country !== undefined || context?.locale !== undefined);
}
// A terminal cart edit can leave a changed cart. Read its authoritative state
// before allowing a new edit; never treat checkout/payment uncertainty this way.
function settledCartFailure(command: Command, operation: any) {
  return (
    operation?.status === "failed" &&
    ["partial", "applied"].includes(operation.effects) &&
    [
      "commerce.carts.lines.add",
      "commerce.carts.lines.update",
      "commerce.carts.lines.remove",
      "commerce.carts.update",
      "commerce.carts.delivery_option.select",
    ].includes(command.method) &&
    typeof command.params.cart_id === "string" &&
    operation.result_ref?.id === command.params.cart_id
  );
}
type Intent = {
  id: string;
  expiresAt: number;
  snapshot: any;
  visibleHash: string;
  nonce: string;
  key: string;
  token?: string;
};
type StageAsk = (text: string, publish: () => void) => void;
type AskContinuation = AskConversation & { sessionKey: string };
type AskDelivery = { deliveryId: string; conversation: AskContinuation };
export type Flow = {
  id: string;
  sessionId: string;
  connectionRef: string;
  siteId: string;
  storeId: string;
  connection: any;
  products?: any;
  variants?: any;
  variantProductId?: string;
  cart?: any;
  delivery?: any;
  quote?: any;
  checkout?: any;
  ucpPurchase?: UcpPurchase;
  ask?: {
    // When shopping is withdrawn, retain the last known owner of this chat.
    storeId?: string;
    connectionDigest?: string;
    conversation?: AskContinuation; // Previously stored inline. Read once on upgrade.
    last?: { callId: string; operationRef: string; sessionKey: string; idempotencyKey: string; conversation?: AskConversation; issuedAt: number; deliveryId?: string };
  };
  order?: any;
  orders?: any;
  viewedOrder?: any;
  ordersCursor?: string;
  operation?: any;
  intent?: Intent;
  pending?: string;
  commands: Record<string, Command>;
  invocations?: Record<string, string>;
  updatedAt: string;
  capabilities?: any;
  purchaseReady?: boolean;
  paymentQr?: {
    checkoutId: string;
    expiresAt: string;
    svg: string;
    payee: string;
    amount: any;
  };
};
function supportsCustomerFlow(methods?: string[]) {
  return methods?.includes("commerce.capabilities.get") || methods?.includes(ASK_METHOD);
}

function onlyAskAdvertised(methods?: string[]) {
  return methods?.includes(ASK_METHOD) && !methods.includes("commerce.capabilities.get");
}

function validCapabilities(cap: any) {
  return Array.isArray(cap?.methods) && typeof cap.store_id === "string" &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(cap.store_id);
}

// An absent selection is legal. Malformed selections cannot establish or
// disprove a connection, including when the final PAP check was interrupted.
function connectionFrom(connections: any) {
  const entries = Array.isArray(connections) ? connections : connections?.items ?? connections?.connections ?? [];
  if (!Array.isArray(entries)) return null;
  const selected = entries.find((v: any) => v?.current === true) ?? (entries.length === 1 ? entries[0] : undefined);
  if (!selected) return undefined;
  if (typeof selected.connection_id !== "string" || !Number.isSafeInteger(selected.generation)) return null;
  return {connection_id: selected.connection_id, generation: selected.generation};
}

function askOnly(f: Flow) {
  const cap = f.capabilities;
  if (!cap || f.storeId !== cap.store_id || f.connection || cap.ucp || cap.ucp_connection) return false;
  if (cap.ucpAskOnly === true) return cap.ucpSyntheticStoreId === f.storeId;
  // Older Common-only flows saved exactly this synthetic projection.
  return Object.keys(cap).length === 2 && cap.methods?.length === 2 &&
    cap.methods[0]?.method === "commerce.capabilities.get" && cap.methods[1]?.method === ASK_METHOD;
}

function pricing(f: Flow) {
  if (f.capabilities?.ucp) return f.capabilities.default_context ?? {};
  const c = f.capabilities?.default_context;
  if (
    !c ||
    !(
      (c.country === "CN" && c.currency === "CNY" && c.locale === "zh-CN") ||
      (c.country === "US" &&
        c.currency === "USD" &&
        ["en-US", "zh-CN"].includes(c.locale))
    )
  )
    fail("PRICING_CONTEXT_UNSUPPORTED");
  return {
    country: c.country as "CN" | "US",
    currency: c.currency as "CNY" | "USD",
    locale: c.locale as string,
  };
}
const digest = (v: unknown) =>
  createHash("sha256").update(canonical(v)).digest("hex");
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const version = z.string().min(1).max(128);
export { contactSchema } from "./contact-fields.js";
const privateKeys = new Set([
  "email",
  "phone",
  "shipping_address",
  "billing_address",
  "customer",
  "customer_id",
  "buyer",
  "user_id",
  "identity_ref",
  "confirmation",
  "continue_url",
  "payment_reference",
  "bytes_base64",
  "next_actions",
  "paymentQr",
  "qr_svg",
  "return_url",
  "access_token",
  "refresh_token",
  "token",
  "session_id",
  "note",
  "extensions",
  "legacyCompanyRef",
]);
export function modelData(value: any): any {
  if (Array.isArray(value)) return value.slice(0, 20).map(modelData);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !privateKeys.has(k))
        .map(([k, v]) => {
          if (k === "next_cursor" && typeof v === "string" && v.length <= 4096)
            return [k, v];
          const visible = modelData(v);
          // Shopping can fill the preview. Preserve the negotiated Ask entry
          // in both site descriptions (strings) and capabilities (records).
          if (k === "methods" && Array.isArray(v) && v.length > visible.length) {
            const ask = v.findIndex(entry => entry === ASK_METHOD || entry?.method === ASK_METHOD);
            if (ask >= visible.length) visible.push(modelData(v[ask]));
          }
          return [k, visible];
        }),
    );
  return typeof value === "string" ? value.slice(0, 2000) : value;
}
export class CustomerService {
  private capabilitiesCache = new ReadCache(120000);
  private catalogCache = new ReadCache(60000, Date.now, 32);
  private views = new SharedReads();
  readonly consultation: ConsultationService;
  private readonly aftersales: CustomerAftersales;
  private serial = new Serial();
  constructor(
    readonly config: CustomerConfig,
    readonly pap: PapPort,
    private vault: Pick<Vault,"get"|"set"|"keys">,
  ) {
    if (pap.apiVersion !== 3) fail("PAP_VERSION_UNSUPPORTED");
    this.consultation = new ConsultationService(pap, vault);
    this.aftersales = new CustomerAftersales(pap, vault);
  }
  private save(f: Flow) {
    f.updatedAt = new Date().toISOString();
    this.vault.set(`flow:${f.id}`, f);
  }
  flow(sessionId: string, flowId: string): Flow {
    const f = this.vault.get<Flow>(`flow:${flowId}`);
    if (!f || f.sessionId !== sessionId) fail("FLOW_NOT_OWNED");
    if (this.pap.canAccess?.(f.connectionRef) === false)
      fail(this.pap.isCurrentIdentity?.(f.connectionRef) === true
        ? "PAP_DISCONNECTED" : "PERSONAL_ACCOUNT_CHANGED");
    for (const order of [f.order, f.viewedOrder, ...(f.orders?.items ?? [])]) {
      if (order?.ucp && !order.pending_items && Array.isArray(order.line_items) &&
          order.fulfillment?.expectations?.some((entry: any) => entry.method_type === "shipping")) {
        projectOrderShipping(order);
      }
    }
    const submitted = f.intent?.token && f.commands[f.intent.key];
    if (!f.pending && submitted && submitted.status === "done") {
      this.retireFailedConfirmation(f, submitted, submitted.result?.operation);
      if (!f.intent) this.save(f);
    }
    return f;
  }
  list(sessionId?: string) {
    const chatSites = new Set(this.pap.sites()
      .filter(site => onlyAskAdvertised(site.description?.methods))
      .map(site => site.id));
    return this.vault
      .keys("flow:")
      .map((k) => this.vault.get<Flow>(k)!)
      .filter((f) => !sessionId || f.sessionId === sessionId)
      .filter((f) => this.pap.canAccess?.(f.connectionRef) !== false)
      .map((f) => ({
        flowId: f.id,
        sessionId: f.sessionId,
        siteId: f.siteId,
        ...(askOnly(f) || chatSites.has(f.siteId) || this.pap.catalogWithoutBinding?.(f.connectionRef, f.storeId)
          ? { kind: "ask" } : {}),
        updatedAt: f.updatedAt,
        pending: !!f.pending,
      }))
      .concat(this.consultation.list(sessionId));
  }
  private policy(f: Flow): CustomerConfig["sites"][number] {
    const configured = this.config.sites.find(
      (s) => s.siteId === f.siteId && s.storeId === f.storeId,
    );
    if (configured) return configured;
    const site = this.pap.sites().find((s) => s.id === f.siteId);
    if (
      site && supportsCustomerFlow(site.description?.methods) &&
      (site.service?.store_id ?? f.capabilities?.store_id) === f.storeId
    )
      return { siteId: f.siteId, storeId: f.storeId };
    return fail("SITE_NOT_APPROVED");
  }
  private readOptions(f: Flow, method: string): PapRequestOptions | undefined {
    if (method === "capabilities.get") return {onInterruptedMetadata: cap => {
      if (validCapabilities(cap)) this.interruptedBinding(f, cap);
    }};
    if (method === "connections.list") return {onInterruptedMetadata: connections => {
      const live = connectionFrom(connections);
      if (live) this.interruptedBinding(f, f.capabilities, live);
    }};
    if (/^(products|variants|carts|quotes|orders)\./.test(method)) return {maxResponseBytes: 8 * 1024 * 1024};
  }
  private async read(
    f: Flow,
    method: string,
    params = {},
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (method !== "capabilities.get")
      this.requireMethod(f, `commerce.${method}`);
    const fetch = async () => {
      try {
        const r = await this.pap.request(
          f.connectionRef,
          `commerce.${method}`,
          params,
          signal,
          this.readOptions(f, method),
        );
        if (r.error)
          fail(
            typeof r.error.data?.type === "string" &&
              /^[A-Z_]{1,70}$/.test(r.error.data.type)
              ? r.error.data.type
              : `COMMERCE_${r.error.code}`,
          );
        if (!r.result || !("data" in r.result))
          fail("INVALID_COMMERCE_RESPONSE");
        return r.result.data;
      } catch (error) {
        this.capabilitiesCache.clear();
        this.catalogCache.clear();
        throw error;
      }
    };
    const catalog = [
      "products.search",
      "products.get",
      "variants.list",
    ].includes(method);
    const generation =
      catalog && this.pap.capabilityCacheKey?.(f.connectionRef);
    // Display metadata only. Transaction state is never served from this cache.
    return catalog
      ? this.catalogCache.get(
          generation
            ? canonical([
                f.sessionId,
                f.siteId,
                f.storeId,
                generation,
                method,
                params,
              ])
            : undefined,
          fetch,
        )
      : fetch();
  }
  private requireMethod(f: Flow, method: string) {
    if (f.cart && Boolean(f.cart.ucp) !== Boolean(f.capabilities?.ucp) && isUcpBusinessMethod(method)
      && /^commerce\.(carts|checkouts)\./.test(method))
      fail("METHOD_UNAVAILABLE");
    const advertised = this.pap.sites().find((s) => s.id === f.siteId)
      ?.description?.methods;
    if (advertised && !advertised.includes(method))
      fail("METHOD_NOT_ADVERTISED");
    if (!Array.isArray(f.capabilities?.methods)) fail("CAPABILITIES_INVALID");
    if (
      !f.capabilities.methods.some(
        (m: any) => m.method === method && m.availability === "supported",
      )
    )
      fail("METHOD_UNAVAILABLE");
  }
  // A missing shopping projection cannot undo a previously observed change
  // of store or connection. Persist only the rejection, never a partial cart.
  private conflictKey(f: Flow) {
    return "ask-conflict:" + digest([f.connectionRef, f.storeId, f.connection]);
  }
  private rejectBinding(f: Flow, code = "STORE_BINDING_MISMATCH"): never {
    this.capabilitiesCache.clear();
    if (f.storeId && f.capabilities?.store_id === f.storeId)
      this.vault.set(this.conflictKey(f), true);
    return fail(code);
  }
  private listsConnections(cap: Flow["capabilities"]) {
    return cap.methods?.some((m: any) =>
      m.method === "commerce.connections.list" && m.availability === "supported");
  }
  private async selectedConnection(f: Flow, signal?: AbortSignal) {
    if (!this.listsConnections(f.capabilities)) return;
    const selected = connectionFrom(await this.read(f, "connections.list", {}, signal));
    if (selected === null) fail("CONNECTION_SELECTION_REQUIRED");
    return selected;
  }
  private temporaryBinding(cap: any) {
    return !cap.ucp_connection && !cap.legacyCompanyRef && cap.store_id === cap.ucpSyntheticStoreId &&
      (cap.ucpAskOnly === true || cap.ucp === true);
  }
  private canAdoptStore(f: Flow, cap: any) {
    // A chat can adopt its own newly discovered store, never move commerce state.
    const sameCompany = (cap.ucp_connection && f.storeId === cap.ucpSyntheticStoreId && !f.connection && cap.ucp === true) ||
      (!cap.ucp_connection && cap.legacyCompanyRef === f.storeId &&
        (!cap.ucp || cap.ucpSyntheticStoreId === f.storeId));
    // Catalog search may arrive before the real store ID. Only the temporary
    // company binding can be replaced, even if discovery happens in stages.
    const catalogOnly = f.capabilities?.ucp === true && !f.connection && !f.capabilities.ucp_connection &&
      !f.capabilities.legacyCompanyRef && f.capabilities.store_id === f.storeId &&
      f.capabilities.ucpSyntheticStoreId === f.storeId;
    return sameCompany && (askOnly(f) || catalogOnly) &&
      !f.cart && !f.checkout && !f.ucpPurchase &&
      !f.quote && !f.order && !f.orders && !f.viewedOrder && !f.operation && !f.pending && !f.intent &&
      !f.delivery && !f.paymentQr && !Object.keys(f.commands).length;
  }

  // connectionRef already scopes a PAP company to its public identity. A live
  // observation in one chat must invalidate incompatible continuations in all.
  private knownStore(f: Flow) {
    return this.vault.get<{storeId: string; firstStoreId: string; firstConnection?: string; connection?: string; revision?: number}>("ask-store:" + digest(f.connectionRef));
  }
  private storeRevision(f: Flow) {
    return this.knownStore(f)?.revision ?? 0;
  }
  private firstConnectionKey(f: Flow, storeId: string) {
    return "ask-first-connection:" + digest([f.connectionRef, storeId]);
  }
  private latestConnectionKey(f: Flow, storeId: string) {
    return "ask-latest-connection:" + digest([f.connectionRef, storeId]);
  }
  // A cancelled or superseded read can disprove the last known binding, but it
  // cannot establish a new one. Keep the rejection across chats and restarts
  // until a complete observation of this store resolves the uncertainty.
  private recheckKey(f: Flow, storeId: string) {
    return "ask-recheck:" + digest([f.connectionRef, storeId]);
  }
  private interruptedBinding(f: Flow, cap: any, live = cap.ucp_connection) {
    if (this.temporaryBinding(cap)) return;
    const known = this.knownStore(f);
    if (!known) return;
    // A returning store can contradict its own last verified generation
    // while also contradicting the store most recently seen in another chat.
    const changedStore = known.storeId !== cap.store_id;
    const previous = changedStore ? this.vault.get<string>(this.latestConnectionKey(f, cap.store_id)) : known.connection;
    const changedConnection = live && previous && previous !== digest(live);
    if (!changedStore && !changedConnection) return;
    this.capabilitiesCache.clear();
    if (changedStore)
      this.vault.set(this.recheckKey(f, known.storeId), known.connection ? "connection" : "store");
    if (changedConnection) this.vault.set(this.recheckKey(f, cap.store_id), "connection");
    // A response already in flight cannot resolve this new uncertainty.
    this.vault.set("ask-store:" + digest(f.connectionRef), {...known, revision:(known.revision ?? 0) + 1});
  }
  private recordStore(f: Flow, revision: number, cap: any, connection = cap.ucp_connection) {
    if (this.temporaryBinding(cap)) return;
    const known = this.knownStore(f);
    if (!known && !f.ask && !cap.methods.some((m:any) => m.method === ASK_METHOD)) return;
    const key = this.recheckKey(f, cap.store_id);
    const recheck = this.vault.get<"store" | "connection" | false>(key);
    const current = connection ? digest(connection) : undefined;
    const same = known?.storeId === cap.store_id && (!current || current === known?.connection);
    // PAP discovery can stay unchanged across store replacements. Compare
    // against the shared observation from before the read, synchronously
    // with publication. An identical concurrent result can be reused as-is.
    if (revision !== (known?.revision ?? 0)) {
      if (same && !recheck) return;
      // Completion order cannot establish which conflicting read was newer.
      // Keep the current pin but require an independent, complete recheck.
      this.interruptedBinding(f, cap, connection);
      fail("STORE_BINDING_MISMATCH");
    }
    const publish = (binding: NonNullable<typeof known>) => {
      this.vault.set("ask-store:" + digest(f.connectionRef), {...binding, revision:revision + 1});
      if (recheck && (connection || recheck === "store")) this.vault.set(key, false);
    };
    if (known && same) return publish(known);
    const firstStoreId = known?.firstStoreId ?? cap.store_id;
    // The original record holds the first store's pin. Later stores sharing
    // the same PAP company each need their own, including after a restart.
    const rememberFirst = (storeId: string, generation?: string) => {
      if (!generation || storeId === firstStoreId) return;
      const key = this.firstConnectionKey(f, storeId);
      if (!this.vault.get<string>(key)) this.vault.set(key, generation);
    };
    // A store change can arrive before connections.list. Keep the last
    // verified generation per store, independently of the first-turn pin.
    if (known?.connection) {
      rememberFirst(known.storeId, known.connection);
      if (known.storeId !== cap.store_id) this.vault.set(this.latestConnectionKey(f, known.storeId), known.connection);
    }
    const latest = current ?? this.vault.get<string>(this.latestConnectionKey(f, cap.store_id));
    rememberFirst(cap.store_id, latest);
    const firstConnection = known?.firstConnection ??
      (known?.storeId === firstStoreId ? known?.connection : undefined) ??
      (cap.store_id === firstStoreId ? latest : undefined);
    publish({storeId:cap.store_id, firstStoreId, firstConnection, connection:latest});
  }
  private async readCapabilities(f: Flow, signal?: AbortSignal) {
    const cap = await this.read(f, "capabilities.get", {}, signal);
    if (!validCapabilities(cap)) fail("STORE_BINDING_MISMATCH");
    return cap;
  }
  private checkStoreIdentity(f: Flow, candidate?: string) {
    const known = this.knownStore(f);
    const temporary = askOnly(f) || (f.capabilities && this.temporaryBinding(f.capabilities));
    // Chats started before the first real discovery can adopt that store only.
    const expected = temporary ? f.ask?.storeId ?? (f.ask?.last ? known?.firstStoreId : undefined) : f.storeId;
    if (known && ((candidate && known.storeId !== candidate) || (expected && known.storeId !== expected)))
      fail("STORE_BINDING_MISMATCH");
    return known;
  }
  private checkKnownStore(f: Flow, shoppingConnection = f.connection) {
    // Legacy discovery reads the store and the selected generation separately.
    // Compare the generation only after both reads, so a restored binding can recover.
    const known = this.checkStoreIdentity(f);
    if (known && this.vault.get(this.recheckKey(f, known.storeId))) fail("STORE_BINDING_MISMATCH");
    const expected = f.ask?.connectionDigest ??
      (f.ask?.last && known ? (known.storeId === known.firstStoreId
        ? known.firstConnection : this.vault.get<string>(this.firstConnectionKey(f, known.storeId))) : undefined);
    if ((expected && expected !== known?.connection) ||
        (known?.connection && shoppingConnection && digest(shoppingConnection) !== known.connection))
      fail("STORE_BINDING_MISMATCH");
    return known;
  }
  private async currentCapabilities(f: Flow, fresh = false, bindStore = false) {
    if (fresh) this.catalogCache.clear();
    // A first shopping connection is a durable binding even on a card browse.
    // Ask may already have learned a different generation without owning a cart.
    const firstShoppingBinding = !!f.ask && !f.connection;
    const key = this.pap.capabilityCacheKey?.(f.connectionRef);
    const cap = await this.capabilitiesCache.get(
      key ? `${f.siteId}:${key}` : undefined,
      async () => {
        const discovery = this.pap.askDiscoveryGeneration?.(f.connectionRef);
        const revision = this.storeRevision(f);
        const cap = await this.readCapabilities(f);
        if (discovery === this.pap.askDiscoveryGeneration?.(f.connectionRef)) this.recordStore(f, revision, cap);
        else {
          this.interruptedBinding(f, cap);
          if (firstShoppingBinding) fail("STORE_BINDING_MISMATCH");
        }
        return cap;
      },
      fresh || firstShoppingBinding,
    );
    const configured = this.config.sites.find(site => site.siteId === f.siteId)?.storeId ??
      this.pap.sites().find(site => site.id === f.siteId)?.service?.store_id;
    const sameSyntheticId = cap.ucp_connection && f.storeId === cap.ucpSyntheticStoreId && !f.connection;
    const syntheticStore = sameSyntheticId && f.capabilities?.ucp === true && !f.capabilities.ucp_connection;
    const upgradeAsk = this.canAdoptStore(f, cap);
    // Check the old flow before either Store Context or legacy discovery replaces its ID.
    if (f.ask && (askOnly(f) || syntheticStore || upgradeAsk))
      this.checkStoreIdentity(f, this.temporaryBinding(cap) ? undefined : cap.store_id);
    if (configured && configured !== cap.store_id) {
      if (!this.temporaryBinding(cap)) this.rejectBinding(f);
      fail("STORE_BINDING_MISMATCH");
    }
    const pending = f.pending ? f.commands[f.pending] : undefined;
    if (syntheticStore && (pending?.params.ucp_protocol === true || f.order?.ucp ||
        ["complete_in_progress", "completed"].includes(f.checkout?.status))) {
      // An owned resource can outlive the default connection reported by Store Context.
      // Keep the saved binding while reading the original buyer resources.
      const methods = cap.methods.filter(({ method }: { method: string }) =>
        /^commerce\.(?:capabilities\.get|carts\.get|checkouts\.get|orders\.(?:get|list))$/.test(method));
      f.capabilities = { ...f.capabilities, methods, ucpBindingRecovery: true,
        ucpCheckoutConfirmation: false, ucpFulfillment: false };
      f.purchaseReady = false;
      return;
    }
    const upgradeSyntheticStore = syntheticStore && !f.quote && !f.order && !f.pending && !f.intent &&
      !Object.values(f.commands).some(command => command.status === "pending");
    if (upgradeSyntheticStore && (f.cart || f.checkout)) {
      if (!f.cart?.ucp || !f.cart.id || (f.checkout && !f.checkout.ucp))
        fail("STORE_BINDING_MISMATCH");
      // Renew the binding only after the current PAP session can read each
      // original UCP resource under the newly negotiated store capabilities.
      const scoped = { ...f, capabilities: cap };
      const cart = await this.read(scoped, "carts.get", { cart_id: f.cart.id });
      if (cart?.id !== f.cart.id || !cart.ucp) fail("STORE_BINDING_MISMATCH");
      const checkout = f.checkout
        ? await this.read(scoped, "checkouts.get", { checkout_id: f.checkout.id })
        : undefined;
      if (checkout && (checkout.id !== f.checkout.id || !checkout.ucp ||
          (checkout.cart_id !== undefined && checkout.cart_id !== cart.id)))
        fail("STORE_BINDING_MISMATCH");
      if (f.checkout && !checkout) fail("STORE_BINDING_MISMATCH");
      f.cart = cart;
      f.checkout = checkout;
    }
    if (bindStore || upgradeAsk || upgradeSyntheticStore) f.storeId = cap.store_id;
    if (cap.store_id !== f.storeId) {
      if (!this.temporaryBinding(cap)) this.rejectBinding(f);
      this.capabilitiesCache.clear();
      fail("STORE_BINDING_MISMATCH");
    }
    if (cap.ucp_connection) {
      if (f.connection && canonical(f.connection) !== canonical(cap.ucp_connection))
        this.rejectBinding(f, "CONNECTION_GENERATION_CHANGED");
      if (!f.connection && !upgradeSyntheticStore && (f.cart || f.checkout || f.pending || f.intent?.token))
        fail("STORE_BINDING_MISMATCH");
      // Read-only recovery above retains the original resources and never
      // installs a connection. Check the candidate only where it can be saved.
      if (firstShoppingBinding) this.checkKnownStore(f, cap.ucp_connection);
      f.connection = cap.ucp_connection;
    } else if (f.capabilities?.ucp_connection) {
      fail("UCP_STORE_CONTEXT_UNAVAILABLE");
    }
    f.capabilities = cap;
    f.purchaseReady = await this.purchaseReady(f);
  }
  private purchaseProfile(f: Flow) { return f.capabilities?.ucp ? UCP_PURCHASE_PROFILE : "frontvia.pap03_purchase.v1"; }
  private cartReady(f: Flow) {
    const method = f.cart
      ? "commerce.carts.lines.add"
      : "commerce.carts.create";
    const advertised = this.pap.sites().find((s) => s.id === f.siteId)
      ?.description?.methods;
    return !!(
      (!advertised || advertised.includes(method)) &&
      f.capabilities?.methods?.some(
        (m: any) => m.method === method && m.availability === "supported",
      ) &&
      f.capabilities?.business_profiles?.some(
        (p: any) =>
          p.id === this.purchaseProfile(f) && p.availability === "supported",
      )
    );
  }
  private async purchaseReady(f:Flow) {
    if (f.capabilities?.ucp) return f.capabilities.ucpCheckoutConfirmation === true;
    return !!(f.capabilities?.business_profiles?.some((p:any)=>p.id===this.purchaseProfile(f)&&p.availability==='supported')&&f.capabilities.methods?.some((m:any)=>m.method==='commerce.checkouts.confirm'&&m.availability==='supported'));
  }
  /** A dedicated owner shopping session does not require an Agent conversation.
   * Retrying the same entry action reuses its durable flow. */
  async openStore(siteId: string, actionId: string) {
    z.uuid().parse(actionId);
    const site = this.pap.sites().find((s) => s.id === siteId);
    if (!site?.description?.methods.includes("commerce.capabilities.get")) fail("SITE_NOT_APPROVED");
    const result = await this.connect(`storefront:${actionId}`, siteId, true);
    return result.ui;
  }
  async connect(sessionId: string, siteId: string, reuse = false) {
    if (!sessionId || sessionId.length > 200) fail("SESSION_REQUIRED");
    // Public PAP restores local lifecycle state without reconnecting a Company.
    // Check chat ownership before explicit discovery or business reads.
    await this.pap.refresh?.(true);
    // A DSH chat retains its model context. Do not mix a second personal
    // account into a chat containing the first account's tool responses.
    for (const prefix of ["flow:", "consultation:"]) {
      for (const key of this.vault.keys(prefix)) {
        const saved = this.vault.get<{
          sessionId: string;
          connectionRef: string;
        }>(key)!;
        if (
          saved.sessionId === sessionId &&
          (this.pap.isCurrentIdentity
            ? this.pap.isCurrentIdentity(saved.connectionRef)
            : this.pap.canAccess?.(saved.connectionRef)) === false
        )
          fail("PERSONAL_CHAT_ACCOUNT_CHANGED");
      }
    }
    await this.pap.prepareDomain?.(siteId,reuse);
    const site = this.pap.sites().find((s) => s.id === siteId);
    if (consultationSite(site) && !supportsCustomerFlow(site?.description?.methods))
      return this.consultation.connect(sessionId, siteId);
    return this.serial.run(`store:${siteId}`, async () => {
      const policy =
        this.config.sites.find((s) => s.siteId === siteId) ??
        (site && supportsCustomerFlow(site.description?.methods)
          ? { siteId, storeId: site.service?.store_id ?? "" }
          : fail("SITE_NOT_APPROVED"));
      const existing = this.list(sessionId).find((f) => f.siteId === siteId && f.kind !== "consultation"),
        flowId = existing?.flowId ?? randomUUID();
      return this.serial.run(flowId, async () => {
        const c = await this.pap.connect(siteId);
        const f: Flow = existing
          ? this.flow(sessionId, flowId)
          : {
              id: flowId,
              sessionId,
              siteId,
              storeId: policy.storeId,
              connectionRef: c.connectionRef,
              connection: null,
              commands: {},
              updatedAt: "",
            };
        if (f.connectionRef !== c.connectionRef) fail("IDENTITY_CHANGED");
        // Shopping can be withdrawn temporarily. Keep the real binding and all
        // buyer resources intact while continuing Ask under the same PAP owner.
        const partial = existing && this.pap.catalogWithoutBinding?.(f.connectionRef, f.storeId);
        if (existing && !askOnly(f) && (onlyAskAdvertised(site?.description?.methods) || partial)) {
          this.capabilitiesCache.clear();
          if (policy.storeId && policy.storeId !== f.storeId) this.rejectBinding(f);
          const {ask} = await this.verifyAskStore(f);
          return { ...modelData({
            sites: this.pap.sites(), connection: this.pap.status(c.connectionRef),
            capabilities: {store_id: f.storeId, methods: [ask]}, cartReady: false, purchaseReady: false,
          }), flowId: f.id };
        }
        const conflictKey = this.conflictKey(f);
        const conflicted = this.vault.get<boolean>(conflictKey);
        const checkStore = site?.description?.methods.includes(ASK_METHOD) || this.knownStore(f);
        const discovery = this.pap.askDiscoveryGeneration?.(f.connectionRef);
        await this.currentCapabilities(f, !!checkStore || conflicted || askOnly(f), !existing && !policy.storeId);
        const cap = f.capabilities;
        if (policy.storeId && cap.store_id !== policy.storeId)
          fail("STORE_BINDING_MISMATCH");
        f.capabilities = cap;
        if (checkStore && discovery !== this.pap.askDiscoveryGeneration?.(f.connectionRef))
          fail("STORE_BINDING_MISMATCH");
        const revision = this.storeRevision(f);
        const selected = await this.selectedConnection(f);
        if (checkStore && discovery !== this.pap.askDiscoveryGeneration?.(f.connectionRef)) {
          this.interruptedBinding(f, cap, selected);
          fail("STORE_BINDING_MISMATCH");
        }
        if (selected) {
          this.checkStoreIdentity(f, cap.store_id);
          this.recordStore(f, revision, cap, selected);
        }
        if (f.ask) this.checkKnownStore(f);
        if (f.connection && selected && canonical(f.connection) !== canonical(selected))
          this.rejectBinding(f, "CONNECTION_GENERATION_CHANGED");
        if (conflicted) {
          if ((this.temporaryBinding(cap) && !askOnly(f)) || (f.connection && !selected && !cap.ucp_connection))
            fail("STORE_BINDING_MISMATCH");
          this.vault.set(conflictKey, false);
        }
        if (selected) f.connection = selected;
        this.save(f);
        const data = {
          sites: this.pap.sites(),
          connection: this.pap.status(c.connectionRef),
          capabilities: cap,
          cartReady: this.cartReady(f),
          purchaseReady: await this.purchaseReady(f),
        };
        if (askOnly(f)) return { ...modelData(data), flowId: f.id };
        return this.result(f, "connection", data);
      });
    });
  }
  private result(f: Flow, card: string, data: any, orderId?: string) {
    return {
      ...modelData({
        ...data,
        catalogSnapshot: {
          version: 1,
          products: f.products,
          variants: f.variants,
          variantProductId: f.variantProductId,
        },
      }),
      ui: {
        kind: "frontvia-customer",
        card,
        flowId: f.id,
        sessionId: f.sessionId,
        ...(orderId ? { orderId } : {}),
      },
      flowId: f.id,
    };
  }
  private apply(f: Flow, method: string, data: any) {
    if (data.operation) f.operation = data.operation;
    const r = data.resource;
    if (r) {
      if (method.startsWith("commerce.carts.")) {
        f.cart = r;
        delete f.delivery;
        delete f.quote;
        delete f.intent;
      }
      if (method.startsWith("commerce.quotes.")) {
        f.quote = r;
        delete f.intent;
      }
      if (method.startsWith("commerce.checkouts.")) {
        f.checkout = r;
        if (data.purchase) f.ucpPurchase = data.purchase;
        else if (f.ucpPurchase?.checkoutId !== r.id || r.status === "canceled")
          delete f.ucpPurchase;
      }
      if (
        method === "commerce.checkouts.cancel" &&
        r.status === "canceled" &&
        r.can_start_new_attempt &&
        !r.order_ids?.length &&
        !f.intent?.token
      ) {
        delete f.checkout;
        delete f.quote;
        delete f.intent;
      }
    }
  }
  // A different chat may have observed a replacement after capabilities
  // were read, even if PAP still advertises the same route and session.
  private assertDispatch(f: Flow, discovery: number | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.pap.askDiscoveryGeneration?.(f.connectionRef) !== discovery)
      fail("STORE_BINDING_MISMATCH");
    this.checkKnownStore(f);
  }
  private async writeGuard(f: Flow, signal?: AbortSignal) {
    const discovery = this.pap.askDiscoveryGeneration?.(f.connectionRef);
    await this.currentCapabilities(f, true);
    const cap = f.capabilities;
    if (cap.ucpBindingRecovery) fail("STORE_BINDING_MISMATCH");
    // Without Store Context, capabilities only identify the store. A new
    // effect must also confirm the selected connection under this discovery.
    if (!cap.ucp_connection && (f.ask || f.connection || this.knownStore(f))) {
      const revision = this.storeRevision(f);
      const live = await this.selectedConnection(f, signal);
      if (signal?.aborted || discovery !== this.pap.askDiscoveryGeneration?.(f.connectionRef)) {
        this.interruptedBinding(f, cap, live);
        signal?.throwIfAborted();
        fail("STORE_BINDING_MISMATCH");
      }
      const known = this.checkStoreIdentity(f, cap.store_id);
      if (live) this.recordStore(f, revision, cap, live);
      if ((f.connection && (!live || canonical(f.connection) !== canonical(live))) ||
          (!live && known?.connection)) this.rejectBinding(f);
      this.checkKnownStore(f, live);
      if (live && !f.connection) {
        if (f.cart || f.checkout || f.pending || f.intent?.token) fail("STORE_BINDING_MISMATCH");
        f.connection = live;
      }
    }
    const check = () => this.assertDispatch(f, discovery, signal);
    check();
    return check;
  }
  private stageWrite(f: Flow, command: Command, check: () => void) {
    const fresh = !f.commands[command.key];
    const priorUnknown = !fresh && (command.dispatch ?? command.prepareDispatch) !== "not_sent";
    // A crash during the handoff is uncertain. Only a positive non-send
    // verdict for every attempt can restore a pending approval or undo staging.
    command.dispatch = "unknown";
    delete command.prepareDispatch;
    f.commands[command.key] = command;
    f.pending = command.key;
    this.save(f);
    const options: PapRequestOptions = {
      beforeDispatch: check,
      onNotSent: verdict => {
        if (priorUnknown) return;
        command.dispatch = "not_sent";
        if (verdict?.approvalPending || (!verdict && !fresh)) {
          // A local failure on an approval retry does not cancel that approval.
          this.save(f);
          return;
        }
        if (verdict && ["PAP_IDENTITY_AUTHORIZATION_DENIED", "PAP_IDENTITY_AUTHORIZATION_EXPIRED"].includes(verdict.code)) {
          command.status = "done";
          command.result = {error:{code:verdict.code}};
          if (f.intent?.key === command.key) delete f.intent;
        } else {
          delete f.commands[command.key];
          if (f.intent?.key === command.key) delete f.intent.token;
        }
        delete f.pending;
        this.save(f);
      },
    };
    return {options, priorUnknown};
  }
  private async write(
    f: Flow,
    method: string,
    params: any,
    callId: string,
    signal?: AbortSignal,
  ) {
    const check = await this.writeGuard(f, signal);
    this.requireMethod(f, method);
    if (
      !f.capabilities?.business_profiles?.some(
        (p: any) =>
          p.id === this.purchaseProfile(f) && p.availability === "supported",
      )
    )
      fail("PURCHASE_PROFILE_UNAVAILABLE");
    if (f.capabilities?.ucp && isUcpBusinessMethod(method))
      params = {...params, ucp_protocol:true, ucp_wire_version:2};
    if (method === "commerce.checkouts.prepare" && f.capabilities?.ucp)
      params = {...params, ucp_store_id:f.storeId, ucp_connection:f.connection};
    const key = digest([f.id, callId, method]),
      old = f.commands[key];
    // Persist the complete replacement before dispatch; recovery keeps its body/key.
    if (f.capabilities?.ucp && method.startsWith("commerce.carts.") && method !== "commerce.carts.create" && f.cart)
      params = {...params, ucp_cart_snapshot: old?.params.ucp_cart_snapshot ?? structuredClone(f.cart)};
    if (
      old &&
      digest(old.params) !==
        digest({ ...params, meta: { idempotency_key: key } })
    )
      fail("IDEMPOTENCY_CONFLICT");
    if (old?.status === "discarded") fail("OPERATION_DISCARDED");
    if (old?.cartRejection) fail(old.cartRejection);
    if (old?.checkoutRejection) fail(old.checkoutRejection);
    if (old?.status === "done") return old.result;
    if (f.pending) fail("RESOLVE_PENDING_OPERATION");
    // Cancellation before admission must not create an unknown remote operation.
    signal?.throwIfAborted();
    const command: Command = {
      key,
      method,
      params: { ...params, meta: { idempotency_key: key } },
      status: "pending",
    };
    return this.dispatchWrite(f, command, signal, check);
  }
  private async dispatchWrite(f: Flow, command: Command, signal?: AbortSignal, initialCheck?: () => void) {
    const check = initialCheck ?? await this.writeGuard(f, signal);
    const {options, priorUnknown} = this.stageWrite(f, command, check);
    let response;
    try {
      response = await this.pap.request(f.connectionRef, command.method, command.params, signal, options);
    } catch (error) {
      // A rejected retry cannot tell us whether the first attempt took effect.
      // Only a successful replay or authoritative reconciliation can settle it.
      if (priorUnknown) throw error;
      if (command.params.ucp_protocol === true && command.method === "commerce.checkouts.update" &&
          isUcpResponseError(error) && error.status === 412 && error.code === "etag_mismatch") {
        command.status = "done";
        command.checkoutRejection = "UCP_ETAG_MISMATCH";
        delete f.pending;
        delete f.ucpPurchase;
        this.save(f);
        const checkout = await this.read(f, "checkouts.get", {checkout_id:command.params.checkout_id});
        this.apply(f, command.method, {resource:checkout});
        this.save(f);
        fail(command.checkoutRejection);
      }
      const rejection = isUcpResponseError(error) ? error.code : undefined;
      const beforeAcceptance = ["buyer_email_required", "checkout_conflict",
        "payment_method_unavailable", "invalid_request", "resource_state_conflict",
      ].includes(rejection ?? "");
      if (command.params.ucp_protocol === true && beforeAcceptance &&
          ["commerce.checkouts.prepare", "commerce.checkouts.confirm", "commerce.checkouts.cancel"].includes(command.method)) {
        command.status = "done";
        delete f.pending;
        this.save(f);
        if (isUcpResponseError(error)) fail(error.message);
      }
      if (!(error instanceof UcpCartRejection)) throw error;
      command.status = "done";
      command.cartRejection = error.code;
      delete f.pending;
      this.save(f);
      if (f.cart) {
        const cart = await this.read(f, "carts.get", { cart_id: f.cart.id });
        this.apply(f, command.method, { resource: cart });
        this.save(f);
      }
      fail(error.code);
    }
    return this.finishWrite(f, command, response);
  }
  private async finishWrite(f: Flow, command: Command, response: any) {
    const method = command.method;
    if (response.error) {
      if (
        [-32602, -32601, 1101, 1102, 1103, 1201, 1203, 1301].includes(
          response.error.code,
        ) &&
        !response.error.data?.operation_id
      ) {
        command.status = "done";
        command.result = { error: modelData(response.error) };
        delete f.pending;
        this.save(f);
      }
      fail(
        response.error.data?.type &&
          /^[A-Z_]{1,70}$/.test(response.error.data.type)
          ? response.error.data.type
          : "OPERATION_NOT_COMPLETED",
      );
    }
    const data = response.result?.data;
    if (!data?.operation) fail("INVALID_OPERATION_RESPONSE");
    const cartFailure = settledCartFailure(command, data.operation);
    if (cartFailure) {
      data.resource = await this.read(f, "carts.get", {
        cart_id: command.params.cart_id,
      });
      if (data.resource?.id !== command.params.cart_id)
        fail("ORIGINAL_RESULT_UNKNOWN");
    }
    this.apply(f, method, data);
    if (
      cartFailure ||
      data.operation.status === "succeeded" ||
      (data.operation.status === "failed" && data.operation.effects === "none")
    ) {
      command.status = "done";
      command.result = data;
      delete f.pending;
    }
    this.save(f);
    return data;
  }
  private change(f: Flow, expected: unknown) {
    if (!f.cart) fail("CART_REQUIRED");
    if (typeof expected !== "string" || !expected)
      fail("CART_VERSION_REQUIRED");
    if (expected !== f.cart.version) fail("CART_VERSION_CHANGED");
    if (f.checkout && !f.checkout.can_start_new_attempt)
      fail("CHECKOUT_IN_PROGRESS");
    return { cart_id: f.cart.id, expected_version: expected };
  }
  async tool(
    sessionId: string,
    name: string,
    args: any,
    callId: string,
    signal?: AbortSignal,
    stageAsk?: StageAsk,
  ) {
    this.views.clear();
    await this.pap.refresh?.(name === "frontvia_ask" || name === "frontvia_connection",
      name === "frontvia_ask" ? signal : undefined);
    if ((name === "frontvia_consultation" || name === "frontvia_knowledge") && !this.consultation.owns(args.flowId)) {
      const parent=this.flow(sessionId,id.parse(args.flowId));
      const connected=await this.consultation.connect(sessionId,parent.siteId);
      args={...args,flowId:connected.flowId};
    }
    if (
      name === "frontvia_consultation" &&
      ["ask", "answer_accept"].includes(args.action) &&
      !this.consultation.canAsk(sessionId, id.parse(args.flowId))
    )
      fail("DIRECT_COMMERCE_REQUIRED");
    if (name === "frontvia_consultation" || name === "frontvia_knowledge")
      return this.consultation.tool(
        sessionId,
        id.parse(args.flowId),
        name,
        args,
        callId,
        signal,
      );
    if (name === "frontvia_connection") {
      if (args.action === "connect")
        return this.connect(sessionId, args.domain);
      return {
        sites: this.pap.sites(),
        flows: this.list(sessionId),
        connections: this.pap.status(),
      };
    }
    const flowId = id.parse(args.flowId);
    if (name === "frontvia_orders" && args.action === "aftersales") {
      const orderId=z.uuid().parse(args.order_id);
      const f=this.flow(sessionId,flowId);
      const view=await this.viewAftersales(sessionId,flowId,orderId,undefined,undefined,signal);
      const result=this.result(f,"aftersales",{
        order_id:orderId, available_actions:view.eligibility.allowed,
        case:view.selected?{id:view.selected.id, stage:view.selected.stage, kind:view.selected.kind}:null,
        nextStep:"在原订单的售后卡片查看并办理。提交或撤回需要买家在宿主确认。",
      },orderId);
      return { ...result, ui:{...result.ui,...(view.selected?{afterSalesCaseId:view.selected.id}:{})} };
    }
    if (name === "frontvia_ask") {
      const saved = this.vault.get<Flow>(`flow:${flowId}`);
      if (!saved || saved.sessionId !== sessionId) fail("FLOW_NOT_OWNED");
      return this.serial.run(`store:${saved.siteId}`, () => this.serial.run(flowId, () =>
        this.ask(sessionId, flowId, args.query, args.product_ids, callId, signal, stageAsk),
      ));
    }
    return this.serial.run(flowId, () =>
      this.shoppingTool(sessionId, flowId, name, args, callId, signal),
    );
  }
  private async verifyAskStore(f: Flow, signal?: AbortSignal) {
    // The legacy store and its connection come from separate calls. Read both
    // under one discovery before publishing any pin or upgrading a chat.
    const configured = this.config.sites.find(site => site.siteId === f.siteId)?.storeId;
    let discovery = this.pap.askDiscoveryGeneration?.(f.connectionRef);
    for (let attempt = 0; ; attempt++) {
      const revision = this.storeRevision(f);
      const cap = await this.readCapabilities(f, signal);
      const ask = cap.methods.find((m:any) => m.method === ASK_METHOD && m.availability === "supported");
      const temporary = this.temporaryBinding(cap);
      const upgrade = !temporary && this.canAdoptStore(f, cap);
      const matches = (!configured || configured === cap.store_id) && (upgrade || cap.store_id === f.storeId);
      let live = cap.ucp_connection;
      if (!temporary && matches && ask && !live && this.listsConnections(cap) &&
          !signal?.aborted && this.pap.askDiscoveryGeneration?.(f.connectionRef) === discovery) {
        try {
          live = await this.selectedConnection({...f, capabilities: cap}, signal);
        } catch (error) {
          this.interruptedBinding(f, cap);
          throw error;
        }
      }
      const current = this.pap.askDiscoveryGeneration?.(f.connectionRef);
      if (signal?.aborted || current !== discovery) {
        this.interruptedBinding(f, cap, live);
        signal?.throwIfAborted();
        if (current === undefined || attempt > 0) fail("STORE_BINDING_MISMATCH");
        discovery = current;
        continue;
      }
      this.recordStore(f, revision, cap, live);
      if (!ask) fail("UCP_ASK_UNAVAILABLE");
      const key = this.conflictKey(f);
      if (temporary) {
        this.checkKnownStore(f);
        if (this.vault.get<boolean>(key) && !askOnly(f)) fail("STORE_BINDING_MISMATCH");
        return {ask, discovery};
      }
      if (!matches) this.rejectBinding(f);
      if (f.connection && (!live || canonical(f.connection) !== canonical(live))) this.rejectBinding(f);
      // A withdrawn list leaves an Ask-only pin intact. An advertised list
      // without a selectable connection cannot confirm that pin.
      const known = this.checkKnownStore(f);
      if (!live && known?.connection && this.listsConnections(cap)) this.rejectBinding(f);
      if (upgrade) {
        f.storeId = cap.store_id;
        f.capabilities = cap;
        this.save(f);
      }
      if (this.vault.get<boolean>(key)) this.vault.set(key, false);
      return {ask, discovery};
    }
  }
  private async ask(sessionId: string, flowId: string, query: string, ids: string[] | undefined, callId: string, signal?: AbortSignal, stageAsk?: StageAsk) {
    signal?.throwIfAborted();
    const f = this.flow(sessionId, flowId);
    this.policy(f);
    if (!this.pap.askBinding || !this.pap.sites().find(site => site.id === f.siteId)?.description?.methods.includes(ASK_METHOD))
      fail("UCP_ASK_UNAVAILABLE");
    const {discovery} = await this.verifyAskStore(f, signal);
    signal?.throwIfAborted();
    const state = f.ask ??= {};
    const known = this.checkKnownStore(f);
    state.storeId = known?.storeId ?? state.storeId;
    // Even a catalog-only chat inherits the last verified generation. Persist
    // it before dispatch, including a retry that learns it for the first time.
    if (!state.connectionDigest && known?.connection) {
      state.connectionDigest = known.connection;
      this.save(f);
    }
    const invocationKey = digest(callId);
    const fingerprint = digest({ method: ASK_METHOD, query, ids: ids ?? [] });
    const prior = f.invocations?.[invocationKey];
    if (prior && prior !== fingerprint) fail("UCP_ASK_CALL_CONFLICT");
    const deliveryKey = `ask-delivery:${flowId}`;
    const delivered = this.vault.get<AskDelivery>(deliveryKey);
    const previous = delivered && delivered.deliveryId === state.last?.deliveryId
      ? delivered.conversation : state.conversation;
    let last = state.last;
    if (last?.callId !== callId) {
      // A displaced turn cannot safely be replayed against the current conversation.
      if (prior) fail("UCP_ASK_CALL_SUPERSEDED");
      const {operationRef, sessionKey} = await this.pap.askBinding(f.connectionRef, signal);
      signal?.throwIfAborted();
      (f.invocations ??= {})[invocationKey] = fingerprint;
      last = state.last = {
        callId, operationRef, sessionKey, idempotencyKey: randomUUID(), issuedAt: Date.now(),
        ...(previous?.operationRef === operationRef && previous.sessionKey === sessionKey && (!previous.expires_at || Date.parse(previous.expires_at) > Date.now())
          ? { conversation: previous } : {}),
      };
    }
    // Revalidate the original turn, including the original continuation, on every delivery.
    if (!Number.isSafeInteger(last.issuedAt) || Date.now() - last.issuedAt >= 86400000 || Date.now() < last.issuedAt)
      fail("UCP_ASK_EXPIRED");
    this.checkKnownStore(f);
    // The merchant can replace a list under the same ID even when its reply
    // never arrives. Only this call can reuse the original request until the
    // new list is delivered. Persist that boundary before dispatching Ask.
    delete state.conversation;
    const deliveryId = randomUUID();
    last.deliveryId = deliveryId;
    this.save(f);
    // DSH can finalize while a shopping action is saving its own flow snapshot.
    // Publish separately. A late callback must not replace a newer delivery.
    const publish = (conversation: AskContinuation) => {
      const current = this.vault.get<Flow>(`flow:${flowId}`);
      if (current?.sessionId !== sessionId || current.ask?.last?.deliveryId !== deliveryId) return;
      this.vault.set(deliveryKey, { deliveryId, conversation });
    };
    let reply: AskResponse;
    try {
      reply = await this.pap.request(f.connectionRef, ASK_METHOD, {
        query, ids, expectedOperationRef: last.operationRef, expectedSessionKey: last.sessionKey,
        expectedAskDiscoveryGeneration: discovery,
        idempotencyKey: last.idempotencyKey, conversation: last.conversation,
      }, signal, {beforeDispatch: () => this.assertDispatch(f, discovery, signal)});
    } catch (error) {
      // Only a proven local refusal leaves the previous delivered list intact.
      // last.conversation can be an uncertain retry's input, never proof of delivery.
      if (previous && previous.operationRef === last.operationRef && previous.sessionKey === last.sessionKey &&
          error instanceof PapRequestError && error.detail?.businessRequest === "not_sent") {
        try {
          // A cancelled or temporarily unavailable recheck can defer validation
          // to the next question. A known change or denial still blocks reuse.
          const binding = signal?.aborted || error.askPreflight
            ? undefined : await this.pap.askBinding(f.connectionRef, signal).catch((cause: unknown) => {
              if (signal?.aborted && cause === signal.reason) return;
              if (cause instanceof PapRequestError && ["provider_unavailable", "protocol_policy_unavailable",
                "credential_unavailable", "rate_limited", "request_not_sent", "request_uncertain"].includes(cause.detail?.code))
                return;
              throw cause;
            });
          this.checkKnownStore(f);
          if (!binding || (binding.operationRef === last.operationRef && binding.sessionKey === last.sessionKey))
            publish(previous);
        } catch { /* Keep the original PAP error and leave the continuation disabled. */ }
      }
      throw error;
    }
    signal?.throwIfAborted();
    this.checkKnownStore(f);
    const result = { flowId, source: "merchant", untrusted: true, answer: reply.answer, links: reply.links,
      ...(reply.messages?.length ? { messages: reply.messages } : {}) };
    const text = renderToolValue(result);
    if (text.length > 48_000) fail("INVALID_UCP_ASK_RESPONSE");
    if (reply.conversation) {
      const conversation = { ...reply.conversation, sessionKey: last.sessionKey };
      if (stageAsk) stageAsk(text, () => publish(conversation));
      else publish(conversation);
    }
    return result;
  }
  // Caller holds the flow lease, including all steps of a manual UI action.
  private async shoppingTool(
    sessionId: string,
    flowId: string,
    name: string,
    args: any,
    callId: string,
    signal?: AbortSignal,
  ) {
    const f = this.flow(sessionId, flowId);
    this.policy(f);
    // Every write rechecks in write(); recovery may dispatch the original
    // command directly, so it also requires fresh discovery here.
    await this.currentCapabilities(
      f,
      name === "frontvia_orders" && args.action === "recover",
    );
    const invocationKey = digest(callId),
      inputHash = digest([name, args]);
    f.invocations ??= {};
    if (
      f.invocations[invocationKey] &&
      f.invocations[invocationKey] !== inputHash
    )
      fail("IDEMPOTENCY_CONFLICT");
    f.invocations[invocationKey] = inputHash;
    this.save(f);
    const original = Object.values(f.commands).find(
      (c) => c.key === digest([f.id, callId, c.method]),
    );
    if (original) {
      if (original.status === "discarded") fail("OPERATION_DISCARDED");
      if (original.cartRejection) fail(original.cartRejection);
      if (original.status === "done")
        return this.result(f, "cart", original.result);
      return this.result(f, "order", await this.recover(f));
    }
    let data: any;
    let card = "cart";
    if (name === "frontvia_products") {
      card = "products";
      if (args.action === "browse" || args.action === "search") {
        const query = args.action === "search" ? args.query?.trim() : undefined;
        data = await this.read(
          f,
          "products.search",
          {
            context: pricing(f),
            ...(query ? { query } : {}),
            page: {
              limit: 8,
              ...(args.cursor ? { cursor: args.cursor } : {}),
            },
          },
          signal,
        );
        f.products = data;
        delete f.variants;
        delete f.variantProductId;
      } else if (args.action === "get" || args.action === "detail") {
        const product_id = id.parse(args.product_id),
          context = pricing(f);
        if (args.action === "detail") {
          // UCP embeds variants in the authorized product response.
          data = await this.read(
            f,
            "products.get",
            { product_id, context },
            signal,
          );
          f.variants = f.capabilities?.ucp
            ? { items: data.variants ?? [], page: { has_more: false, next_cursor: null } }
            : await this.read(
            f,
            "variants.list",
            { product_id, context, page: { limit: 20 } },
            signal,
          );
          f.variantProductId = product_id;
        } else {
          data = await this.read(
            f,
            "products.get",
            { product_id, context },
            signal,
          );
          delete f.variants;
          delete f.variantProductId;
        }
        f.products = { items: [data] };
      } else if (args.action === "variants") {
        data = await this.read(
          f,
          "variants.list",
          {
            product_id: id.parse(args.product_id),
            context: pricing(f),
            page: {
              limit: 20,
              ...(args.cursor ? { cursor: args.cursor } : {}),
            },
          },
          signal,
        );
        f.variants = data;
        f.variantProductId = args.product_id;
      } else fail("INVALID_ACTION");
    } else if (name === "frontvia_cart") {
      if (args.action === "get") {
        data = f.cart
          ? await this.read(f, "carts.get", { cart_id: f.cart.id }, signal)
          : { cart: null };
        if (data.id) f.cart = data;
      } else if (args.action === "delivery_options") {
        if (!f.cart) fail("CART_REQUIRED");
        data = await this.read(
          f,
          "carts.delivery_options.list",
          { cart_id: f.cart.id },
          signal,
        );
        f.delivery = data;
      } else {
        let method: string;
        let params: any;
        if (args.action === "add" && f.capabilities?.ucp) {
          const known = [...(f.variants?.items ?? []),
            ...(f.products?.items ?? []).flatMap((item:any)=>item.variants ?? [])]
            .find((variant:any)=>variant.id === args.variant_id);
          if (known?.buyable === false) fail("OUT_OF_STOCK");
        }
        if (args.action === "add" && !f.cart) {
          method = "carts.create";
          params = {
            context: pricing(f),
            lines: [
              {
                variant_id: id.parse(args.variant_id),
                quantity: z.number().int().min(1).max(100).parse(args.quantity),
              },
            ],
          };
        } else {
          const base = this.change(f, args.expected_version);
          if (args.action === "add") {
            method = "carts.lines.add";
            params = {
              ...base,
              line: {
                variant_id: id.parse(args.variant_id),
                quantity: z.number().int().min(1).max(100).parse(args.quantity),
              },
            };
          } else if (args.action === "update") {
            method = "carts.lines.update";
            params = {
              ...base,
              line_id: id.parse(args.line_id),
              quantity: z.number().int().min(1).max(100).parse(args.quantity),
            };
          } else if (args.action === "remove") {
            method = "carts.lines.remove";
            params = { ...base, line_id: id.parse(args.line_id) };
          } else if (args.action === "delivery_select") {
            method = "carts.delivery_option.select";
            params = {
              ...base,
              group_id: id.parse(args.group_id),
              option_id: id.parse(args.option_id),
            };
          } else fail("INVALID_ACTION");
        }
        data = await this.write(
          f,
          `commerce.${method}`,
          params,
          callId,
          signal,
        );
      }
    } else if (name === "frontvia_checkout") {
      card = "quote";
      if ((args.action === "quote" || args.action === "prepare") && f.capabilities?.ucp) {
        if (!f.cart) fail("CART_REQUIRED");
        if (args.action === "quote") this.change(f, args.expected_version);
        if (f.pending) fail("RESOLVE_PENDING_OPERATION");
        if (f.checkout) {
          f.checkout = await this.read(f, "checkouts.get", {checkout_id:f.checkout.id}, signal);
          if (f.checkout.status === "canceled") delete f.ucpPurchase;
          this.save(f);
        }
        if (f.checkout && f.checkout.status !== "canceled") {
          data = {resource:f.checkout};
        } else {
          data = await this.write(f, "commerce.checkouts.create", {cart_id:f.cart.id}, callId, signal);
        }
      } else if (args.action === "quote")
        data = await this.write(
          f,
          "commerce.quotes.create",
          this.change(f, args.expected_version),
          callId,
          signal,
        );
      else if (args.action === "revise" && f.capabilities?.ucp) {
        if (f.pending) fail("RESOLVE_PENDING_OPERATION");
        if (f.checkout && f.checkout.status !== "canceled") {
          if (f.checkout.status !== "incomplete") fail("CHECKOUT_IN_PROGRESS");
          data = await this.write(f,"commerce.checkouts.cancel",{checkout_id:f.checkout.id},callId,signal);
        } else data = {readyToEdit:true};
      } else if (args.action === "revise") {
        if (f.pending || f.intent?.token) fail("RESOLVE_PENDING_OPERATION");
        if (!f.checkout) {
          delete f.quote;
          delete f.intent;
          data = { readyToRequote: true };
        } else {
          f.checkout = await this.read(
            f,
            "checkouts.get",
            { checkout_id: f.checkout.id },
            signal,
          );
          const payment = f.checkout.payment_summary;
          if (
            f.checkout.status !== "requires_action" ||
            f.checkout.order_ids?.length ||
            payment?.authorized_amount?.amount_minor !== "0" ||
            payment?.captured_amount?.amount_minor !== "0"
          )
            fail("CHECKOUT_IN_PROGRESS");
          delete f.intent;
          this.save(f);
          data = await this.write(
            f,
            "commerce.checkouts.cancel",
            { checkout_id: f.checkout.id },
            callId,
            signal,
          );
        }
      } else if (args.action === "prepare") {
        if (f.pending) fail("RESOLVE_PENDING_OPERATION");
        const q = f.quote;
        if (
          !q?.checkout_allowed ||
          !f.cart ||
          q.cart_version !== f.cart.version ||
          !(Date.parse(q.expires_at) > Date.now())
        )
          fail("QUOTE_CHANGED");
        if (f.checkout && !f.checkout.can_start_new_attempt)
          data = await this.read(
            f,
            "checkouts.get",
            { checkout_id: f.checkout.id },
            signal,
          );
        else
          data = await this.write(
            f,
            "commerce.checkouts.create",
            {
              quote_id: q.id,
              expected_cart_version: q.cart_version,
              amount_limit: { mode: "exact", value: q.totals.grand_total },
            },
            callId,
            signal,
          );
      } else if (args.action === "status") data = await this.refresh(f);
      else fail("INVALID_ACTION");
    } else if (name === "frontvia_orders") {
      card = "order";
      if (args.action === "recover") data = await this.recover(f);
      else if (args.action === "list") {
        f.ordersCursor = args.cursor;
        data = await this.ordersPage(f, signal, !args.referencesOnly);
        f.orders = data;
      } else if (args.action === "get") {
        data = await this.read(
          f,
          "orders.get",
          { order_id: id.parse(args.order_id) },
          signal,
        );
        if (f.capabilities?.ucp) f.viewedOrder = data;
        else f.order = data;
      } else fail("INVALID_ACTION");
    } else fail("TOOL_NOT_ALLOWED");
    this.save(f);
    return this.result(f, card, {
      data,
      ...(name === "frontvia_products" &&
      (args.action === "browse" || args.action === "search")
        ? {
            catalog: {
              mode:
                args.action === "browse" || !args.query?.trim()
                  ? "browse"
                  : "search",
              returnedCount: Array.isArray(data.items) ? data.items.length : 0,
              hasMore: data.page?.has_more === true,
            },
            nextStep:
              data.page?.has_more === true
                ? "先展示本页商品名称和价格；用户要求更多时才用 page.next_cursor 翻页，不要猜关键词搜索或自动读取规格。"
                : "本次查询没有下一页。现在向用户展示返回的商品名称和价格；没有结果则说明未找到。不要猜关键词搜索或自动读取规格。",
          }
        : {}),
      cartVersion: f.cart?.version,
      contactReady: cartContactReady(f.cart, pricing(f).country),
      pending: !!f.pending,
    }, name === "frontvia_orders" && args.action === "get" && f.capabilities?.ucp
      ? data.id
      : undefined);
  }
  /** Owner UI uses the same commerce rules and durable commands as chat tools.
   * The action never confirms a purchase or initiates a payment. */
  async shopping(
    sessionId: string,
    flowId: string,
    input: ShoppingAction,
    signal?: AbortSignal,
  ) {
    const { intent, expected_version, actionId } =
      shoppingActionSchema.parse(input);
    this.views.clear();
    return this.serial.run(flowId, async () => {
      this.flow(sessionId, flowId);
      const run = async (name: string, args: any, step: string) => {
        signal?.throwIfAborted();
        const result: any = await this.shoppingTool(
          sessionId,
          flowId,
          name,
          { flowId, ...args },
          `ui:${actionId}:${step}`,
          signal,
        );
        if (
          result.operation?.status === "failed" ||
          result.data?.operation?.status === "failed" ||
          result.data?.error ||
          result.error
        )
          fail("OPERATION_NOT_COMPLETED");
        const current = this.flow(sessionId, flowId);
        if (current.pending) fail("RESOLVE_PENDING_OPERATION");
        return current;
      };
      const quote = async () => {
        const current = this.flow(sessionId, flowId);
        await run(
          "frontvia_checkout",
          {
            action: "quote",
            expected_version: current.cart?.version,
          },
          "quote",
        );
        await run("frontvia_checkout", { action: "prepare" }, "prepare");
      };
      switch (intent.action) {
        case "browse":
          if (intent.refresh) this.catalogCache.clear();
          await run(
            "frontvia_products",
            {
              action: intent.query ? "search" : "browse",
              query: intent.query,
              cursor: intent.cursor,
            },
            "browse",
          );
          break;
        case "product":
          if (intent.refresh) this.catalogCache.clear();
          await run(
            "frontvia_products",
            { action: "detail", product_id: intent.productId },
            "product",
          );
          break;
        case "variant-page":
          await run(
            "frontvia_products",
            {
              action: "variants",
              product_id: intent.productId,
              cursor: intent.cursor,
            },
            "variants",
          );
          break;
        case "update-line":
        case "remove-line": {
          const current = this.flow(sessionId, flowId);
          if (current.intent?.token || current.order)
            fail("CART_ALREADY_SUBMITTED");
          if (current.checkout) {
            if (!expected_version || current.cart?.version !== expected_version)
              fail("CART_VERSION_CHANGED");
            // Only retire an unsubmitted checkout. revise verifies there is no
            // order, captured/authorized payment or uncertain operation.
            await run(
              "frontvia_checkout",
              { action: "revise" },
              "revise-before-line",
            );
          }
          await run(
            "frontvia_cart",
            {
              action: intent.action === "update-line" ? "update" : "remove",
              line_id: intent.lineId,
              ...(intent.action === "update-line"
                ? { quantity: intent.quantity }
                : {}),
              expected_version,
            },
            "line",
          );
          break;
        }
        case "prepare-delivery": {
          const initial = this.flow(sessionId, flowId);
          this.change(initial, expected_version);
          if (!cartContactReady(initial.cart, pricing(initial).country))
            fail("CONTACT_REQUIRED");
          // Query current merchant options before choosing. Keep each write tied
          // to the latest cart revision, and never quote/submit as a side effect.
          let current = await run(
            "frontvia_cart",
            { action: "delivery_options" },
            "delivery-options",
          );
          const groups = current.delivery?.delivery_groups ?? [];
          for (const { id: groupId } of groups) {
            const delivery = current.delivery;
            if (
              delivery?.cart_id !== current.cart?.id ||
              delivery?.cart_version !== current.cart?.version
            )
              fail("CART_VERSION_CHANGED");
            if (delivery.requirements?.some((r: any) => r.blocking)) break;
            const group = delivery.delivery_groups.find(
              (g: any) => g.id === groupId,
            );
            if (
              !group ||
              group.options.some((o: any) => o.id === group.selected_option_id)
            )
              continue;
            // Unknown/estimated fees need a customer's choice; don't treat them
            // as free. BigInt preserves the API's integer minor-unit amounts.
            const options = group.options.filter(
              (o: any) =>
                o.price_status === "known" &&
                o.amount?.currency === pricing(current).currency &&
                typeof o.amount?.amount_minor === "string" &&
                /^\d+$/.test(o.amount.amount_minor),
            );
            const cheapest = options.reduce(
              (best: any, option: any) =>
                !best ||
                BigInt(option.amount.amount_minor) <
                  BigInt(best.amount.amount_minor)
                  ? option
                  : best,
              undefined,
            );
            if (!cheapest) continue;
            await run(
              "frontvia_cart",
              {
                action: "delivery_select",
                group_id: groupId,
                option_id: cheapest.id,
                expected_version: current.cart.version,
              },
              `delivery:${groupId}`,
            );
            current = await run(
              "frontvia_cart",
              { action: "delivery_options" },
              `delivery-options:${groupId}`,
            );
          }
          break;
        }
        case "select-delivery": {
          const current = this.flow(sessionId, flowId);
          if (current.capabilities?.ucp) {
            if (!current.capabilities.ucpFulfillment || !current.checkout ||
                !expected_version || current.checkout.version !== expected_version ||
                current.checkout.status !== "incomplete") fail("CHECKOUT_FULFILLMENT_UNAVAILABLE");
            await this.write(
              current, "commerce.checkouts.update",
              ucpCheckoutDelivery(current.checkout, intent.groupId, intent.optionId), actionId, signal,
            );
            break;
          }
          await run(
            "frontvia_cart",
            {
              action: "delivery_select",
              group_id: intent.groupId,
              option_id: intent.optionId,
              expected_version,
            },
            "delivery",
          );
          await run(
            "frontvia_cart",
            { action: "delivery_options" },
            "delivery-options",
          );
          break;
        }
        case "quote":
          await run(
            "frontvia_checkout",
            { action: "quote", expected_version },
            "quote",
          );
          break;
        case "edit-cart": {
          const current = this.flow(sessionId, flowId);
          if (!expected_version || current.cart?.version !== expected_version)
            fail("CART_VERSION_CHANGED");
          await run("frontvia_checkout", { action: "revise" }, "revise");
          break;
        }
        case "orders":
          await run(
            "frontvia_orders",
            { action: "list", cursor: intent.cursor, referencesOnly: true },
            "orders",
          );
          break;
        case "order-detail": {
          // Browsing a historic order must never retarget the active checkout's payment/cancel controls.
          const current = this.flow(sessionId, flowId);
          this.policy(current);
          await this.currentCapabilities(current);
          current.viewedOrder = await this.read(
            current,
            "orders.get",
            { order_id: intent.orderId },
            signal,
          );
          this.save(current);
          break;
        }
        case "variants":
          await run(
            "frontvia_products",
            { action: "variants", product_id: intent.productId },
            "variants",
          );
          break;
        case "add":
          await run(
            "frontvia_cart",
            {
              action: "add",
              variant_id: intent.variantId,
              quantity: intent.quantity,
              expected_version,
            },
            "add",
          );
          break;
        case "delivery-options":
          await run(
            "frontvia_cart",
            { action: "delivery_options" },
            "delivery-options",
          );
          break;
        case "delivery":
          await run(
            "frontvia_cart",
            {
              action: "delivery_select",
              group_id: intent.groupId,
              option_id: intent.optionId,
              expected_version,
            },
            "delivery",
          );
          await quote();
          break;
        case "requote": {
          const current = this.flow(sessionId, flowId);
          if (!expected_version || current.cart?.version !== expected_version)
            fail("CART_VERSION_CHANGED");
          await run("frontvia_checkout", { action: "revise" }, "revise");
          await quote();
          break;
        }
        case "prepare":
          await run("frontvia_checkout", { action: "prepare" }, "prepare");
          break;
      }
      return this.humanView(this.flow(sessionId, flowId));
    });
  }
  private async ordersPage(f: Flow, signal?: AbortSignal, hydrate = true) {
    const page = await this.read(
      f,
      "orders.list",
      {
        connection: f.connection,
        page: {
          limit: 10,
          ...(f.ordersCursor ? { cursor: f.ordersCursor } : {}),
        },
      },
      signal,
    );
    if (!hydrate) return page;
    const orders = [];
    for (const order of (page.items ?? []).slice(0, 10)) {
      // Current Commerce returns references; also accept full Order pages.
      orders.push(
        order.id
          ? order
          : await this.read(
              f,
              "orders.get",
              {
                order_id: id.parse(order.order_id),
              },
              signal,
            ),
      );
    }
    return { ...page, items: orders };
  }
  private async refresh(
    f: Flow,
    fresh = false,
    scopes: readonly ViewScope[] = ["all"],
  ) {
    await this.currentCapabilities(f, fresh);
    const includes = (scope: ViewScope) =>
      scopes.includes("all") || scopes.includes(scope);
    const submitted = !!f.intent?.token || !!f.order;
    // Completed cart/quote snapshots do not change with payment or fulfillment.
    const cart =
      scopes.includes("all") ||
      (!submitted && (includes("cart") || includes("checkout")));
    const quote =
      scopes.includes("all") || (!submitted && includes("checkout"));
    const checkout = includes("checkout") || includes("order");
    if (cart && f.cart && !(checkout && f.checkout && f.capabilities?.ucpBindingRecovery))
      f.cart = await this.read(f, "carts.get", { cart_id: f.cart.id });
    if (quote && f.quote)
      f.quote = await this.read(f, "quotes.get", { quote_id: f.quote.id });
    const fetchedOrders = new Map<string, any>();
    const order = async (orderId: string) => {
      if (!fetchedOrders.has(orderId))
        fetchedOrders.set(
          orderId,
          await this.read(f, "orders.get", { order_id: orderId }),
        );
      return fetchedOrders.get(orderId);
    };
    if (checkout && f.checkout) {
      f.checkout = await this.read(f, "checkouts.get", {
        checkout_id: f.checkout.id,
      });
      this.observeUcpPreparation(f);
      this.observeUcpCompletion(f);
      if (f.checkout?.order_ids?.[0])
        f.order = await order(f.checkout.order_ids[0]);
    }
    if (checkout && f.order && !fetchedOrders.has(f.order.id))
      f.order = await order(f.order.id);
    if (includes("order-detail") && f.viewedOrder)
      await order(f.viewedOrder.id);
    if (f.viewedOrder && fetchedOrders.has(f.viewedOrder.id))
      f.viewedOrder = fetchedOrders.get(f.viewedOrder.id);
    // Listing is explicit. Never turn a background refresh into N+1 history reads.
    if (Array.isArray(f.orders?.items))
      f.orders.items = f.orders.items.map(
        (item: any) => fetchedOrders.get(item.id ?? item.order_id) ?? item,
      );
    this.save(f);
    return {
      cart: f.cart,
      quote: f.quote,
      checkout: f.checkout,
      order: f.order,
      orders: f.orders,
      operation: f.operation,
    };
  }
  private discardableAddition(f: Flow) {
    return (
      !!f.pending &&
      !f.capabilities?.ucpBindingRecovery &&
      !f.order &&
      !f.intent?.token &&
      ["commerce.carts.create", "commerce.carts.lines.add"].includes(
        f.commands[f.pending]?.method,
      )
    );
  }
  /** Stop waiting locally. This never replays or reverses a merchant mutation. */
  async discardCartAddition(sessionId: string, flowId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      this.policy(f);
      if (f.pending) {
        if (!this.discardableAddition(f)) fail("CART_DISCARD_UNAVAILABLE");
        const command = f.commands[f.pending];
        if (command.method === "commerce.carts.create" && !f.cart) {
          // End the automatic wait. Only the original receipt can reveal the
          // Cart ID, and an exact replay requires an explicit owner action.
          command.waitEnded = true;
          this.save(f);
          await this.recoverCartCreation(f);
          return this.humanView(f);
        }
        command.status = "discarded";
        delete f.pending;
        this.save(f);
      }
      // The merchant cart remains authoritative, including a late successful add.
      // A read failure must not resurrect the discarded command.
      await this.refresh(f, false, ["cart"]);
      return this.humanView(f);
    });
  }
  private cartCreationPending(f: Flow) {
    const command = f.pending && f.commands[f.pending];
    return (
      !!command &&
      command.method === "commerce.carts.create" &&
      command.waitEnded === true &&
      !f.cart
    );
  }
  private async recoverCartCreation(f: Flow) {
    this.policy(f);
    await this.currentCapabilities(f);
    try {
      await this.recover(f);
    } catch (error: any) {
      // Transport failures and unresolved receipts never erase the original
      // command. Only reads are used; policy checks above still propagate.
      if (
        ![
          "ORIGINAL_RESULT_UNKNOWN",
          "NETWORK_UNCERTAIN",
          "NETWORK_TIMEOUT",
          "NETWORK_FAILURE",
        ].includes(error.code ?? error.message)
      )
        throw error;
    }
  }
  /** Explicit owner-UI retry: only reversible cart edits, never checkout/payment. */
  async retryCart(sessionId: string, flowId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      this.policy(f);
      if (!f.pending) {
        await this.refresh(f);
        return this.humanView(f);
      }
      if (this.cartCreationPending(f) && !this.retryableCart(f)) {
        await this.recoverCartCreation(f);
        return this.humanView(f);
      }
      const command = f.commands[f.pending];
      if (!command || !this.retryableCart(f)) fail("CART_RETRY_UNAVAILABLE");
      await this.currentCapabilities(f, true);
      this.requireMethod(f, command.method);
      if (
        !f.capabilities?.business_profiles?.some(
          (p: any) =>
            p.id === this.purchaseProfile(f) && p.availability === "supported",
        )
      )
        fail("PURCHASE_PROFILE_UNAVAILABLE");
      await this.recover(f, true);
      return this.humanView(f);
    });
  }
  private retryableCart(f: Flow) {
    const command = f.pending && f.commands[f.pending];
    return (
      !!command &&
      !f.capabilities?.ucpBindingRecovery &&
      (!this.cartCreationPending(f) ||
        (command.params.ucp_protocol === true && hasReplayableUcpContext(command))) &&
      !f.order &&
      !f.intent?.token &&
      !f.checkout &&
      [
        "commerce.carts.create",
        "commerce.carts.lines.add",
        "commerce.carts.lines.update",
        "commerce.carts.lines.remove",
        "commerce.carts.update",
        "commerce.carts.delivery_option.select",
      ].includes(command.method)
    );
  }
  async recoverFromOwner(sessionId: string, flowId: string, retryPurchase = true) {
    this.views.clear();
    await this.pap.refresh?.();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      this.policy(f);
      await this.currentCapabilities(f, true);
      if (!retryPurchase && this.discardableAddition(f) && f.pending && f.commands[f.pending].params.ucp_protocol===true) {
        if(f.cart)await this.refresh(f,false,["cart"]);
        else {
          // UCP has no receipt lookup by request key. Keep the original create for an explicit retry.
          f.commands[f.pending].waitEnded=true;
          this.save(f);
        }
        return;
      }
      await this.recover(f, false, retryPurchase);
    });
  }
  private async recover(f: Flow, retryCart = false, ownerPurchaseRetry = false) {
    if (f.pending) {
      const c = f.commands[f.pending];
      if (!c) fail("RECOVERY_STATE_INVALID");
      if (c.params.ucp_protocol === true) {
        if (f.capabilities?.ucpBindingRecovery) {
          if (!f.checkout && !f.cart) fail("ORIGINAL_RESULT_UNKNOWN");
          return this.refresh(f, false, f.checkout ? ["order"] : ["cart"]);
        }
        if (!retryCart && this.cartCreationPending(f))
          fail("ORIGINAL_RESULT_UNKNOWN");
        if (!hasReplayableUcpContext(c))
          fail("ORIGINAL_RESULT_UNKNOWN");
        if (c.method === "commerce.checkouts.prepare") {
          if (f.checkout?.id !== c.params.checkout_id) fail("RECOVERY_STATE_INVALID");
          const observed = await this.refresh(f, false, ["order"]);
          if (!f.pending || !ownerPurchaseRetry) return observed;
          if (!this.canRetryUcpPreparation(f, c)) fail("ORIGINAL_RESULT_UNKNOWN");
          this.requireMethod(f, c.method);
        }
        // A lost Complete response is first reconciled through the original Checkout.
        if (c.method === "commerce.checkouts.confirm") {
          f.checkout = await this.read(f, "checkouts.get", {checkout_id:c.params.checkout_id});
          if (this.observeUcpCompletion(f)) return this.refresh(f, false, ["checkout", "order"]);
          if (!ownerPurchaseRetry) fail("ORIGINAL_RESULT_UNKNOWN");
          this.requireMethod(f, c.method);
          const prepared = f.ucpPurchase;
          if (!prepared || !this.validUcpPurchase(f, prepared) ||
              f.checkout.status !== "ready_for_complete" ||
              !Number.isSafeInteger(c.params.confirmation?.exp) ||
              c.params.confirmation.exp <= Math.floor(Date.now() / 1000))
            fail("ORIGINAL_RESULT_UNKNOWN");
          const {nonce, iat, exp, ...terms} = c.params.confirmation;
          if (canonical(terms) !== canonical(prepared.confirmation) ||
              c.params.payment_reference !== prepared.paymentReference)
            fail("ORIGINAL_RESULT_UNKNOWN");
        }
        // UCP has no generic operation lookup. Replay the persisted request/key.
        await this.dispatchWrite(f, c);
        return this.refresh(f);
      }
      const r = await this.pap.request(
        f.connectionRef,
        "commerce.operations.lookup",
        { method: c.method, idempotency_key: c.key },
      );
      if (r.error) {
        c.lastLookupError = safeRpcError(r.error);
        this.save(f);
        if (
          retryCart && !f.capabilities?.ucp &&
          r.error.code === 1003 &&
          !r.error.data?.operation_id &&
          this.retryableCart(f)
        ) {
          // Reuse the stored payload and key exactly; do not create a second operation.
          const response = await this.pap.request(
            f.connectionRef,
            c.method,
            c.params,
            undefined, {beforeDispatch: await this.writeGuard(f)},
          );
          await this.finishWrite(f, c, response);
          return this.refresh(f);
        }
        fail("ORIGINAL_RESULT_UNKNOWN");
      }
      const op = r.result?.data;
      if (!op?.id) fail("ORIGINAL_RESULT_UNKNOWN");
      f.operation = op;
      const cartFailure = settledCartFailure(c, op);
      if (
        cartFailure ||
        op.status === "succeeded" ||
        (op.status === "failed" && op.effects === "none")
      ) {
        const ref = op.result_ref;
        let resource = null;
        if (ref?.id) {
          const kind = c.method.startsWith("commerce.carts.")
            ? "carts"
            : c.method.startsWith("commerce.quotes.")
              ? "quotes"
              : "checkouts";
          resource = await this.read(f, `${kind}.get`, {
            [`${kind.slice(0, -1)}_id`]: ref.id,
          });
        }
        if (cartFailure && resource?.id !== c.params.cart_id)
          fail("ORIGINAL_RESULT_UNKNOWN");
        if (
          c.method === "commerce.carts.create" &&
          op.status === "succeeded" &&
          !f.cart &&
          !resource?.id
        )
          fail("ORIGINAL_RESULT_UNKNOWN");
        c.result = { operation: op, resource };
        c.status = "done";
        delete f.pending;
        this.apply(f, c.method, c.result);
        this.retireFailedConfirmation(f, c, op);
      }
      this.save(f);
    }
    return this.refresh(f);
  }
  async view(
    sessionId: string,
    flowId: string,
    requestedScopes: readonly ViewScope[] = ["all"],
  ) {
    const scopes = [
      ...new Set(
        z.array(z.enum(viewScopes)).min(1).max(6).parse(requestedScopes),
      ),
    ].sort();
    const f = this.flow(sessionId, flowId);
    const generation =
      this.pap.capabilityCacheKey?.(f.connectionRef) ?? "uncached";
    return this.views.run(
      `${sessionId}:${flowId}:${generation}:${scopes.join(",")}`,
      () =>
        this.serial.run(flowId, async () => {
          const current = this.flow(sessionId, flowId);
          if (this.cartCreationPending(current))
            await this.recoverCartCreation(current);
          else await this.refresh(current, false, scopes);
          return this.humanView(current);
        }),
    );
  }
  private retireFailedConfirmation(f: Flow, command: Command, operation: any) {
    if (
      command.method === "commerce.checkouts.confirm" &&
      operation?.status === "failed" &&
      operation.effects === "none" &&
      f.intent?.key === command.key
    ) {
      // Keep the original command (including its key and receipt) for audit.
      // A subsequent review must create fresh consent; old cards stay invalid.
      delete f.intent;
    }
  }
  private pendingUcpPreparation(f: Flow) {
    const command = f.pending ? f.commands[f.pending] : undefined;
    return command?.method === "commerce.checkouts.prepare" && command.params.ucp_protocol === true
      ? command
      : undefined;
  }

  private canRetryUcpPreparation(f: Flow, command: Command) {
    const checkout = f.checkout;
    return f.capabilities?.ucpCheckoutConfirmation === true &&
      !command.reopen &&
      command.params.ucp_wire_version === 2 &&
      checkout?.id === command.params.checkout_id &&
      ["incomplete", "requires_escalation", "ready_for_complete"].includes(checkout?.status) &&
      (checkout.expires_at === undefined || Date.parse(checkout.expires_at) > Date.now());
  }

  private canReopenUcpDraft(f: Flow, command: Command) {
    const checkout = f.checkout;
    return f.capabilities?.ucpCheckoutConfirmation === true && !!f.cart?.ucp &&
      typeof f.cart.id === "string" && !!checkout && checkout.id === command.params.checkout_id &&
      (command.reopen
        ? command.reopen.cartId === f.cart.id
        : checkout.status === "incomplete" && Date.parse(checkout.expires_at) <= Date.now());
  }

  private observeUcpPreparation(f: Flow) {
    const command = this.pendingUcpPreparation(f);
    if (!command || !f.checkout || command.params.checkout_id !== f.checkout.id) return;
    if (command.reopen && f.checkout.status === "canceled") return;
    const expiredUnsent = (command.dispatch ?? command.prepareDispatch) === "not_sent" && f.checkout.status === "incomplete" &&
      Date.parse(f.checkout.expires_at) <= Date.now();
    if (!expiredUnsent && !["complete_in_progress", "completed", "canceled"].includes(f.checkout.status)) return;
    command.status = "done";
    command.result = { resource: f.checkout };
    delete f.pending;
    if (expiredUnsent || f.checkout.status === "canceled") delete f.ucpPurchase;
    if (expiredUnsent) delete f.checkout;
    this.save(f);
  }

  private observeUcpCompletion(f: Flow) {
    const command = f.pending && f.commands[f.pending];
    if (!command || command.method !== "commerce.checkouts.confirm" ||
        command.params.ucp_protocol !== true || command.params.checkout_id !== f.checkout?.id ||
        !["complete_in_progress", "completed", "canceled"].includes(f.checkout?.status)) return false;
    if (command.params.confirmation?.profile === "frontvia.pap03_purchase.v1") {
      const {nonce, iat, exp, ...terms} = command.params.confirmation;
      const prepared = f.ucpPurchase;
      if (!prepared || prepared.checkoutId !== f.checkout.id ||
          prepared.paymentReference !== command.params.payment_reference ||
          canonical(prepared.confirmation) !== canonical(terms)) return false;
    }
    command.status = "done";
    command.result = {resource: f.checkout};
    delete f.pending;
    this.save(f);
    return true;
  }

  private checkoutHandoff(f: Flow) {
    const checkout = f.checkout;
    if (!checkout || !f.capabilities?.ucp || !z.uuid().safeParse(checkout.id).success)
      return undefined;
    const path = `/ucp/v1/checkout-sessions/${checkout.id}/handoff`;
    try {
      const site = this.pap.sites().find(site => site.id === f.siteId);
      if (!site || !site.domain) return undefined;
      const origin = new URL(`https://${site.domain}`).origin;
      const link = checkout.continue_url ?? (checkout.status === "completed" && f.ucpPurchase?.checkoutId === checkout.id
        ? origin + path : undefined);
      if (!link) return undefined;
      const url = new URL(link);
      if (url.protocol !== "https:" || url.origin !== origin || url.pathname !== path ||
          url.username || url.password || url.search) return undefined;
      if (url.hash) {
        if (checkout.status === "requires_escalation" && /^#[A-Za-z0-9_-]{43}$/.test(url.hash))
          return { url: url.href, hosted: true };
      } else if (f.capabilities.ucpCheckoutConfirmation) {
        return { url: url.href, hosted: false };
      }
    } catch {
      return undefined;
    }
  }

  private canPrepareUcpPurchase(f: Flow) {
    const handlers = f.checkout?.ucp?.payment_handlers?.[MOCK_HANDLER];
    const free = f.checkout?.totals?.grand_total?.amount_minor === "0" &&
      f.checkout?.messages?.some((message: any) => message.code === "purchase_preparation_required");
    return f.capabilities?.ucpCheckoutConfirmation === true && (free || Array.isArray(handlers) && handlers.length > 0);
  }

  private ucpEmailOnly(f: Flow) {
    return f.capabilities?.ucp === true && !!f.checkout &&
      !f.checkout.fulfillment?.methods?.some((method: { type: string }) => method.type === "shipping");
  }

  async prepareUcpPurchase(sessionId: string, flowId: string, actionId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      await this.currentCapabilities(f);
      if (!f.capabilities?.ucpCheckoutConfirmation || !f.checkout)
        fail("PURCHASE_CONFIRMATION_UNAVAILABLE");
      if (f.pending) fail("RESOLVE_PENDING_OPERATION");
      // Preparation is tied to the existing Checkout. Refresh it without
      // re-reading the Cart, and let write() verify current write capability.
      await this.refresh(f, false, ["order"]);
      if (!["incomplete", "requires_escalation", "ready_for_complete"].includes(f.checkout.status))
        return this.humanView(f);
      if (!this.canPrepareUcpPurchase(f)) fail("PURCHASE_CONFIRMATION_UNAVAILABLE");
      await this.write(f, "commerce.checkouts.prepare", {checkout_id:f.checkout.id}, actionId);
      return this.humanView(f);
    });
  }

  async approveUcpHandoff(sessionId: string, flowId: string, challenge: string, actionId: string) {
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      const beforeDispatch = await this.writeGuard(f);
      if (this.checkoutHandoff(f)?.hosted !== false) fail("HANDOFF_UNAVAILABLE");
      this.requireMethod(f, "commerce.checkouts.handoff.approve");
      try {
        const response = await this.pap.request(f.connectionRef, "commerce.checkouts.handoff.approve", {
          checkout_id:f.checkout.id, challenge, idempotency_key:actionId,
        }, undefined, {beforeDispatch});
        if (response.error || response.result?.data?.operation?.status !== "succeeded")
          fail("HANDOFF_APPROVAL_FAILED");
      } catch (error) {
        if (isUcpResponseError(error)) fail(error.message);
        throw error;
      }
      return this.humanView(f);
    });
  }

  async confirmUcpPurchase(sessionId: string, flowId: string, actionId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      await this.currentCapabilities(f, true);
      if (!f.capabilities?.ucpCheckoutConfirmation || !f.checkout)
        fail("PURCHASE_CONFIRMATION_UNAVAILABLE");
      if (f.pending) fail("RESOLVE_PENDING_OPERATION");
      const prepared = f.ucpPurchase;
      await this.refresh(f, false, ["checkout", "order"]);
      if (["complete_in_progress", "completed", "canceled"].includes(f.checkout.status))
        return this.humanView(f);
      if (!prepared || !this.validUcpPurchase(f, prepared) || f.checkout.status !== "ready_for_complete")
        fail("QUOTE_CHANGED");
      const iat = Math.floor(Date.now() / 1000);
      const exp = Math.min(iat + 120, Math.floor(Date.parse(prepared.expiresAt) / 1000));
      if (exp <= iat) fail("CONFIRMATION_EXPIRED");
      await this.write(f, "commerce.checkouts.confirm", {
        checkout_id:f.checkout.id, payment_reference:prepared.paymentReference,
        confirmation:{...prepared.confirmation, nonce:randomUUID(), iat, exp},
      }, actionId);
      await this.refresh(f, false, ["checkout", "order"]);
      return this.humanView(f);
    });
  }

  private validUcpPurchase(f: Flow, prepared: UcpPurchase) {
    return !!prepared.confirmation && prepared.checkoutId === f.checkout?.id &&
      prepared.expiresAt === f.checkout.expires_at &&
      matchesUcpConfirmation(prepared.confirmation, f.checkout, prepared.intentId, f.storeId, f.connection);
  }

  async cancelUcpCheckout(sessionId: string, flowId: string, actionId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      await this.currentCapabilities(f, true);
      if (!f.capabilities?.ucpCheckoutConfirmation || !f.checkout)
        fail("CHECKOUT_CANCEL_UNAVAILABLE");
      if (f.pending) fail("RESOLVE_PENDING_OPERATION");
      // Cancel can race another channel. Refresh the exact checkout and preserve
      // its handoff whenever the server has already admitted completion.
      await this.refresh(f, false, ["checkout", "order"]);
      if (["requires_escalation", "ready_for_complete"].includes(f.checkout.status)) {
        await this.write(f, "commerce.checkouts.cancel", {checkout_id:f.checkout.id}, actionId);
      }
      return this.humanView(f);
    });
  }

  async refreshUcpCheckout(sessionId: string, flowId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      await this.refresh(f, true, ["order"]);
      return this.humanView(f);
    });
  }

  async reopenUcpDraft(sessionId: string, flowId: string, actionId: string, signal?: AbortSignal) {
    this.views.clear();
    z.uuid().parse(actionId);
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      this.policy(f);
      await this.refresh(f, true, ["order"]);
      const command = this.pendingUcpPreparation(f);
      if (!command) return this.humanView(f);
      if (!this.canReopenUcpDraft(f, command)) fail("CHECKOUT_REOPEN_NOT_READY");
      const beforeDispatch = await this.writeGuard(f, signal);
      this.requireMethod(f, "commerce.checkouts.create");
      signal?.throwIfAborted();
      // Commerce locks the original Cart and retires its expired, unprepared draft.
      // Keep this request on the Prepare until both the replacement and the original are known.
      const reopen = command.reopen ??= { cartId: f.cart.id, key: digest([command.key, actionId]) };
      this.save(f);
      const response = await this.pap.request(f.connectionRef, "commerce.checkouts.create", {
        cart_id: reopen.cartId, ucp_protocol: true, ucp_wire_version: 2,
        meta: { idempotency_key: reopen.key },
      }, signal, {beforeDispatch});
      const replacement = response.result?.data?.resource;
      if (!replacement?.ucp || typeof replacement.id !== "string" ||
          (replacement.cart_id !== undefined && replacement.cart_id !== reopen.cartId))
        fail("INVALID_UCP_RESPONSE");
      if (replacement.id === command.params.checkout_id) {
        delete command.reopen;
        await this.refresh(f, false, ["order"]);
        if (f.pending) fail("CHECKOUT_REOPEN_NOT_READY");
        return this.humanView(f);
      }
      const original = await this.read(f, "checkouts.get", { checkout_id: command.params.checkout_id }, signal);
      if (original?.id !== command.params.checkout_id || original.status !== "canceled")
        fail("ORIGINAL_RESULT_UNKNOWN");
      command.status = "done";
      command.result = { resource: original };
      delete command.reopen;
      delete f.pending;
      delete f.ucpPurchase;
      f.checkout = replacement;
      this.save(f);
      return this.humanView(f);
    });
  }

  private humanView(f: Flow) {
    const pending = f.pending ? f.commands[f.pending] : undefined;
    const preparation = this.pendingUcpPreparation(f);
    const handoff = this.checkoutHandoff(f);
    return {
      flowId: f.id,
      sessionId: f.sessionId,
      siteId: f.siteId,
      storeId: f.storeId,
      products: f.products,
      variants: f.variants,
      variantProductId: f.variantProductId,
      cart: f.cart,
      delivery: f.delivery,
      quote: f.quote,
      checkout: f.checkout && {
        id: f.checkout.id,
        status: f.checkout.status,
        version: f.checkout.version,
        expires_at: f.checkout.expires_at,
        handoff: handoff?.url,
        hostedHandoff: handoff?.hosted === true,
        emailOnly: this.ucpEmailOnly(f),
        canPrepare: this.canPrepareUcpPurchase(f),
        canConfirm: !f.pending && f.capabilities?.ucpCheckoutConfirmation === true && !!f.ucpPurchase &&
          this.validUcpPurchase(f, f.ucpPurchase) && f.checkout.status === "ready_for_complete" &&
          Date.parse(f.ucpPurchase.expiresAt) > Date.now(),
        messages: f.checkout.messages,
        buyer: f.checkout.buyer,
        fulfillment: f.checkout.fulfillment,
        currency: f.checkout.currency,
        totals: f.checkout.totals,
        payment_summary: f.checkout.payment_summary,
        paymentAction: this.paymentAction(f),
        paymentExpiresAt: this.paymentAction(f, true, true)?.expiresAt,
      },
      preparationRecovery: !!preparation,
      canRetryPreparation: !!preparation && this.canRetryUcpPreparation(f, preparation),
      canReopenDraft: !!preparation && this.canReopenUcpDraft(f, preparation),
      purchaseRecovery: pending?.method === "commerce.checkouts.confirm",
      canRetryPurchase: pending?.method === "commerce.checkouts.confirm" &&
        f.capabilities?.ucpCheckoutConfirmation === true &&
        pending.params.ucp_wire_version === 2 && f.checkout?.status === "ready_for_complete" &&
        !!f.ucpPurchase && this.validUcpPurchase(f, f.ucpPurchase) &&
        pending.params.confirmation?.exp > Math.floor(Date.now() / 1000),
      order: f.order,
      orders: f.orders,
      viewedOrder: f.viewedOrder,
      operation: f.operation,
      pending: !!f.pending,
      canRetryCart: this.retryableCart(f),
      cartCreationPending: this.cartCreationPending(f),
      canDiscardCartAddition:
        !this.cartCreationPending(f) && this.discardableAddition(f),
      pendingAction: f.pending
        ? (
            {
              "commerce.carts.create": "cart-add",
              "commerce.carts.lines.add": "cart-add",
              "commerce.carts.lines.update": "cart-update",
              "commerce.carts.lines.remove": "cart-remove",
              "commerce.carts.update": "contact",
              "commerce.carts.delivery_option.select": "delivery",
              "commerce.quotes.create": "quote",
              "commerce.checkouts.create": "checkout",
              "commerce.checkouts.prepare": "checkout",
              "commerce.checkouts.confirm": "order",
              "commerce.checkouts.cancel": "cancel",
            } as Record<string, string>
          )[f.commands[f.pending]?.method]
        : undefined,
      cancelPending:
        !!f.pending &&
        f.commands[f.pending]?.method === "commerce.checkouts.cancel",
      canCancelOrder: this.canCancelOrder(f),
      intent: f.intent && {
        id: f.intent.id,
        expiresAt: f.intent.expiresAt,
        submitted: !!f.intent.token,
      },
      capabilities: f.capabilities,
      pricing: pricing(f),
      cartReady: this.cartReady(f),
      purchaseReady: f.purchaseReady,
      mockPayment: this.policy(f).mockPayment === true,
      paymentQr: this.visiblePaymentQr(f),
      inlinePayment:
        !!this.pap.hostedPayment &&
        pricing(f).currency === "CNY" &&
        !!this.paymentAction(f, false, true),
    };
  }
  async contact(
    sessionId: string,
    flowId: string,
    expected: string,
    patch: unknown,
    actionId: string,
    checkoutId?: string,
  ) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      await this.currentCapabilities(f, true);
      const currentCheckoutId = f.capabilities?.ucp ? f.checkout?.id : undefined;
      if (checkoutId !== currentCheckoutId) fail("CONTACT_DRAFT_CHANGED");
      const contact = manualCart(f.cart) || this.ucpEmailOnly(f)
        ? manualContactSchema.or(contactSchema).parse(patch)
        : contactSchema.parse(patch);
      if ("shipping_address" in contact) {
        for (const key of ["city", "region", "postal_code", "phone"] as const) {
          if (!contact.shipping_address[key]) delete contact.shipping_address[key];
        }
        if (contact.shipping_address.country !== pricing(f).country)
          fail("ADDRESS_COUNTRY_MISMATCH");
      }
      if (f.capabilities?.ucp) {
        if ((!f.capabilities.ucpFulfillment && "shipping_address" in contact) || !f.checkout)
          fail("CHECKOUT_FULFILLMENT_UNAVAILABLE");
        if (f.checkout.status === "canceled") fail("CONTACT_DRAFT_CHANGED");
        this.change(f, expected);
        const result = await this.write(f,"commerce.checkouts.update",ucpCheckoutContact(f.checkout,contact),actionId);
        if (result?.operation?.status !== "succeeded" || f.pending) fail("CONTACT_NOT_SAVED");
        return this.humanView(f);
      }
      const result = await this.write(
        f,
        "commerce.carts.update",
        { ...this.change(f, expected), patch: contact },
        actionId,
      );
      if (result?.operation?.status !== "succeeded" || f.pending)
        fail("CONTACT_NOT_SAVED");
      return this.humanView(f);
    });
  }
  private canCancelOrder(f: Flow) {
    const unpaid = [
      "unpaid",
      "not_paid",
      "requires_action",
      "pending",
      "failed",
    ];
    const summary = f.checkout?.payment_summary;
    return !!(
      !f.pending &&
      f.intent?.token &&
      f.order &&
      f.checkout?.status === "completed" &&
      f.checkout.order_ids?.length === 1 &&
      f.checkout.order_ids[0] === f.order.id &&
      f.order.status === "open" &&
      f.order.fulfillment_status === "unfulfilled" &&
      f.order.totals?.grand_total?.currency === "CNY" &&
      unpaid.includes(f.order.payment?.status) &&
      (!summary?.status || unpaid.includes(summary.status)) &&
      [
        summary?.authorized_amount,
        summary?.captured_amount,
        f.order.payment?.authorized_amount,
        f.order.payment?.captured_amount,
      ].every((v) => !v || /^0+$/.test(v.amount_minor)) &&
      f.capabilities?.methods?.some(
        (m: any) =>
          m.method === "commerce.checkouts.cancel" &&
          m.availability === "supported",
      )
    );
  }
  async viewAftersales(sessionId:string,flowId:string,orderId:string,caseId?:string,cursor?:string,signal?:AbortSignal,deferHistory=false) {
    const {connectionRef}=this.flow(sessionId,flowId);
    const result=await this.aftersales.view({connectionRef,orderId},caseId,cursor,signal,deferHistory);
    this.flow(sessionId,flowId);
    return result;
  }

  /** This is called exclusively from the owner UI and still requires PAP's separate operation approval. */
  async changeAftersales(sessionId:string,flowId:string,orderId:string,input:AftersalesChange,signal?:AbortSignal) {
    const {connectionRef}=this.flow(sessionId,flowId);
    const result=await this.aftersales.change({connectionRef,orderId},input,signal);
    this.flow(sessionId,flowId);
    return result;
  }

  async downloadOrderFile(sessionId: string, flowId: string, orderId: string, signal?: AbortSignal) {
    const flow = this.flow(sessionId, flowId);
    const result = await this.pap.request(flow.connectionRef, "commerce.orders.get", { order_id: orderId }, signal);
    const order = result?.result?.data ?? result?.result;
    if (order?.id !== orderId || !Array.isArray(order.messages)) return fail("ORDER_FILE_UNAVAILABLE");
    const available = order.messages.filter((m: any) => m.code === "digital_delivery_available" && m.content_type === "markdown");
    const link = available.length === 1 && /^\[Download the PDF\]\((https:\/\/[^()\s]+)\)$/.exec(available[0].content);
    if (!link) return fail("ORDER_FILE_UNAVAILABLE");
    const url = new URL(link[1]);
    const parts = /^\/commerce\/v1\/stores\/([^/]+)\/orders\/([^/]+)\/lines\/([^/]+)\/files\/([a-f0-9]{64})$/.exec(url.pathname);
    if (!parts || parts[1] !== flow.storeId || parts[2] !== orderId || !order.line_items?.some((line: any) => line.id === parts[3]))
      return fail("ORDER_FILE_UNAVAILABLE");
    const file = await this.pap.request(flow.connectionRef, "commerce.orders.file",
      { store_id:flow.storeId, order_id:orderId, line_id:parts[3], sha256:parts[4] }, signal);
    this.flow(sessionId, flowId);
    if (file?.sha256 !== parts[4] || typeof file?.bytes_base64 !== "string") return fail("ORDER_FILE_UNAVAILABLE");
    return { bytes_base64:file.bytes_base64 };
  }

  async cancelOrder(sessionId: string, flowId: string) {
    this.views.clear();
    return this.serial
      .run(flowId, async () => {
        const f = this.flow(sessionId, flowId);
        if (f.pending) fail("RESOLVE_PENDING_OPERATION");
        if (!f.checkout || !f.intent?.token) fail("ORDER_CANCEL_UNAVAILABLE");
        await this.currentCapabilities(f, true);
        f.checkout = await this.read(f, "checkouts.get", {
          checkout_id: f.checkout.id,
        });
        if (f.checkout.order_ids?.length !== 1)
          fail("ORDER_CANCEL_UNAVAILABLE");
        f.order = await this.read(f, "orders.get", {
          order_id: f.checkout.order_ids[0],
        });
        this.flow(sessionId, flowId);
        if (f.checkout.status === "canceled" && f.order.status === "canceled") {
          delete f.paymentQr;
          this.save(f);
          return this.humanView(f);
        }
        if (!this.canCancelOrder(f)) {
          this.save(f);
          fail("ORDER_CANCEL_UNAVAILABLE");
        }
        delete f.paymentQr;
        this.save(f);
        await this.write(
          f,
          "commerce.checkouts.cancel",
          { checkout_id: f.checkout.id },
          randomUUID(),
        );
        // A pending receipt is not cancellation success. Recovery uses its saved key.
        if (!f.pending) await this.refresh(f);
        return this.humanView(f);
      })
      .finally(() => this.views.clear());
  }
  private visiblePaymentQr(f: Flow) {
    const qr = f.paymentQr;
    if (
      !qr ||
      qr.checkoutId !== f.checkout?.id ||
      f.pending ||
      Date.parse(qr.expiresAt) <= Date.now() ||
      ["canceled", "failed"].includes(f.order?.status) ||
      ["canceled", "failed"].includes(f.checkout?.status) ||
      ![
        "unpaid",
        "not_paid",
        "requires_action",
        "partially_paid",
        "pending",
      ].includes(
        f.order?.payment?.status ?? f.checkout?.payment_summary?.status,
      )
    )
      return;
    return qr;
  }
  /** An explicit owner click starts payment for the already confirmed original order. */
  async startPayment(sessionId: string, flowId: string) {
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      if (!f.intent?.token || f.pending || !f.checkout?.order_ids?.length)
        fail("CONFIRMATION_REQUIRED");
      if (!this.pap.hostedPayment) fail("INLINE_PAYMENT_UNAVAILABLE");
      // Read only this original checkout and its order; do not re-quote or confirm.
      f.checkout = await this.read(f, "checkouts.get", {
        checkout_id: f.checkout.id,
      });
      if (!f.checkout.order_ids?.[0]) fail("PAYMENT_RESULT_UNKNOWN");
      f.order = await this.read(f, "orders.get", {
        order_id: f.checkout.order_ids[0],
      });
      delete f.paymentQr;
      this.save(f);
      const link =
        this.paymentAction(f, false, true) ?? fail("PAYMENT_LINK_UNAVAILABLE");
      const response = await this.pap.hostedPayment(
        f.connectionRef,
        link.url,
        f.checkout.id,
      );
      this.flow(sessionId, flowId); // Recheck ownership after network I/O.
      const d = response?.data;
      if (
        !d ||
        d.checkout_id !== f.checkout.id ||
        d.expires_at !== Math.floor(Date.parse(link.expiresAt) / 1000) ||
        canonical(d.quote?.totals?.grand_total) !==
          canonical(f.order.totals?.grand_total) ||
        !d.payment ||
        typeof d.payment.status !== "string"
      )
        fail("PAYMENT_RESULT_UNKNOWN");
      f.order.payment = d.payment;
      f.order.status = d.order_status;
      if (d.can_pay && d.action) {
        if (
          d.action.type !== "alipay_qr" ||
          Math.floor(Date.parse(d.action.expires_at) / 1000) !== d.expires_at ||
          typeof d.payee_name !== "string" ||
          !d.payee_name.trim() ||
          d.payee_name.length > 200 ||
          typeof d.qr_svg !== "string" ||
          d.qr_svg.length > 256000 ||
          !/^<\?xml[^>]*>\s*<svg\b|^<svg\b/.test(d.qr_svg) ||
          /<(?!\/?(?:svg|path|rect)\b|\?xml\b)|\bon\w+\s*=|href\s*=|url\s*\(|<!/i.test(
            d.qr_svg,
          )
        )
          fail("INVALID_PAYMENT_QR");
        f.paymentQr = {
          checkoutId: f.checkout.id,
          expiresAt: new Date(d.expires_at * 1000).toISOString(),
          svg: d.qr_svg,
          payee: d.payee_name,
          amount: d.quote.totals.grand_total,
        };
      }
      this.save(f);
      return this.humanView(f);
    });
  }
  private paymentAction(f: Flow, allowExpired = false, allowPending = false) {
    if (!f.intent?.token || f.pending || !f.checkout?.order_ids?.length) return;
    if (
      ["canceled", "failed"].includes(f.checkout.status) ||
      ["canceled", "failed"].includes(f.order?.status) ||
      ![
        "unpaid",
        "not_paid",
        "requires_action",
        "partially_paid",
        ...(allowPending ? ["pending"] : []),
      ].includes(f.order?.payment?.status ?? f.checkout.payment_summary?.status)
    )
      return;
    const a = f.checkout.next_actions?.find(
      (a: any) => a.type === "redirect" && a.purpose === "payment",
    );
    if (!a || !Number.isFinite(Date.parse(a.expires_at))) return;
    if (!allowExpired && Date.parse(a.expires_at) <= Date.now()) return;
    try {
      const u = new URL(a.url),
        issuer = new URL(this.pap.identity(f.connectionRef).issuer);
      if (
        u.protocol !== "https:" ||
        u.origin !== issuer.origin ||
        u.username ||
        u.password ||
        u.hash
      )
        return;
      return { url: u.href, expiresAt: a.expires_at };
    } catch {
      return;
    }
  }
  private snapshot(f: Flow) {
    const c = f.checkout?.confirmation,
      q = f.quote,
      cart = f.cart,
      identity = this.pap.identity(f.connectionRef),
      amount = q?.totals?.grand_total;
    if (
      identity.signedIn ||
      f.checkout?.identity_kind !== "pap_subject" ||
      f.checkout?.mode !== "client_confirmation" ||
      f.checkout?.status !== "requires_action" ||
      c?.profile !== this.purchaseProfile(f)
    )
      fail("CLIENT_CONFIRMATION_UNAVAILABLE");
    if (
      !q?.checkout_allowed ||
      !(Date.parse(q.expires_at) > Date.now()) ||
      q.cart_id !== cart?.id ||
      q.cart_version !== cart.version ||
      f.checkout.cart_id !== cart.id ||
      f.checkout.quote_id !== q.id
    )
      fail("QUOTE_CHANGED");
    if (
      c.store_id !== f.storeId ||
      c.connection_id !== f.connection.connection_id ||
      c.generation !== f.connection.generation ||
      c.quote_id !== q.id ||
      c.snapshot_hash !== q.snapshot_hash ||
      !/^[a-f0-9]{64}$/.test(c.snapshot_hash) ||
      c.amount_minor !== amount?.amount_minor ||
      c.currency !== pricing(f).currency ||
      amount.currency !== pricing(f).currency ||
      !/^\d+$/.test(amount.amount_minor)
    )
      fail("CONFIRMATION_BINDING_MISMATCH");
    return {...c,checkout_id:f.checkout.id};
  }
  async review(sessionId: string, flowId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId);
      if (f.pending) fail("RESOLVE_PENDING_OPERATION");
      await this.refresh(f, true);
      if (f.intent?.token) return this.humanView(f);
      if (!f.purchaseReady) fail("PURCHASE_CONFIRMATION_UNAVAILABLE");
      const snapshot = this.snapshot(f),
        visibleHash = digest({ cart: f.cart, quote: f.quote });
      if (
        !f.intent ||
        f.intent.expiresAt <= Date.now() ||
        f.intent.visibleHash !== visibleHash
      ) {
        f.intent = {
          id: randomUUID(),
          snapshot,
          visibleHash,
          expiresAt: Math.min(
            Date.parse(f.quote.expires_at),
            Date.now() + 120000,
          ),
          key: randomUUID(),
          nonce: randomUUID(),
        };
        this.save(f);
      }
      return this.humanView(f);
    });
  }
  /** Called only from the owner UI adapter, never registered as a tool. */
  async confirm(sessionId: string, flowId: string, intentId: string) {
    this.views.clear();
    return this.serial.run(flowId, async () => {
      const f = this.flow(sessionId, flowId),
        intent = f.intent;
      if (!intent || intent.id !== intentId) fail("CONFIRMATION_REQUIRED");
      if (intent.token) {
        await this.recover(f);
        return this.humanView(f);
      }
      if (f.pending) fail("RESOLVE_PENDING_OPERATION");
      if (intent.expiresAt <= Date.now()) fail("CONFIRMATION_EXPIRED");
      await this.refresh(f, true);
      const check = await this.writeGuard(f);
      if (!f.purchaseReady) fail("PURCHASE_CONFIRMATION_UNAVAILABLE");
      if (
        canonical(this.snapshot(f)) !== canonical(intent.snapshot) ||
        digest({ cart: f.cart, quote: f.quote }) !== intent.visibleHash
      )
        fail("QUOTE_CHANGED");
      const issued = Math.floor(Date.now() / 1000),
        expiry = Math.min(issued + 120, Math.floor(intent.expiresAt / 1000));
      if (expiry <= issued) fail("CONFIRMATION_EXPIRED");
      const claims = {
        ...intent.snapshot,
        idempotency_key: intent.key,
        nonce: intent.nonce,
        iat: issued,
        exp: expiry,
      };
      // Public PAP performs the only final approval for this exact business frame.
      intent.token = JSON.stringify(claims);
      const c: Command = {
        key: intent.key,
        method: "commerce.checkouts.confirm",
        params: {
          checkout_id: f.checkout.id,
          idempotency_key: intent.key,
          confirmation: JSON.parse(intent.token),
        },
        status: "pending",
      };
      const r = await this.pap.request(f.connectionRef, c.method, c.params,
        undefined, this.stageWrite(f, c, check).options);
      if (r.error) {
        c.lastError = safeRpcError(r.error);
        if (confirmationNotAdmitted(r.error)) {
          c.status = "done";
          c.result = { error: c.lastError, admission: "rejected" };
          delete f.pending;
          // Retain the original command, but require a new review and click.
          delete f.intent;
          this.save(f);
          fail("CONFIRMATION_REJECTED");
        }
        this.save(f);
        fail("CONFIRMATION_NOT_COMPLETED");
      }
      const d = r.result?.data;
      if (!d?.operation) fail("INVALID_OPERATION_RESPONSE");
      this.apply(f, c.method, d);
      if (
        d.operation.status === "succeeded" ||
        (d.operation.status === "failed" && d.operation.effects === "none")
      ) {
        c.status = "done";
        c.result = d;
        delete f.pending;
        this.retireFailedConfirmation(f, c, d.operation);
      }
      this.save(f);
      await this.refresh(f, true);
      return this.humanView(f);
    });
  }
}
