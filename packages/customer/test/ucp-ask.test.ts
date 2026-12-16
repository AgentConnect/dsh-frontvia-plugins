import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vault } from "../src/state.js";
import { createRequire } from "node:module";
import { Context } from "@deepseek-ai/cordis";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { renderToolValue } from "../src/tool-presentation.js";
import { summarizeToolResult } from "../src/client/tool-result.js";
import type { PapOperationsClient } from "@awiki/dsh-pap/product-api";
import { CustomerService } from "../src/core.js";
import { Pap03Business } from "../src/pap03-business.js";
import { tools } from "../src/tools.js";

const version = "2026-08-25";
const capability = "dev.ucp.common.ask";

function fixture(available = true, shopping = true) {
  const saved = new Map<string, any>();
  const merchants = ["first.example", "second.example"].map((domain, index) => ({
    domain, companyId: `https://${domain}`, companyRef: `shop-${index+1}`,
    ucpCapabilities: available ? [capability] : [],
  }));
  const history: {operationRef: string; idempotencyKey: string; body: Record<string, unknown>; expectedAskDiscoveryGeneration?: number}[] = [];
  const replies = new Map<string, unknown>();
  let reply: {status: number; body: unknown} | undefined;
  let contextStore = "";
  let legacyStore = "";
  let legacyGeneration = 0;
  let legacyResponse: Record<string,unknown> | undefined;
  let blocked = false;
  const methods = () => ["commerce.capabilities.get","commerce.products.search",
    ...(legacyGeneration ? ["commerce.connections.list"] : [])];
  let loseNext = false;
  let replaceRoute = false;
  let identity = "first-owner";
  let generation = 1;
  let sessionRef = "session";
  let rotateOnSend = false;
  let selected = "A";
  const sdk: PapOperationsClient = {
    requestTimeoutMs: 1000,
    connect: async domain => ({ok: true, value: {company: merchants.find(merchant => merchant.domain === domain)}}),
    status: async () => ({ok: true, value: {state: "ready", identity: {did: identity}, companies: merchants,
      sessions: merchants.flatMap(({ companyRef }) => ["A","B"].map(key => ({companyRef, connected: true, sessionRef: sessionRef + companyRef + key, generation})))}}),
    operations: async () => ({ok: true, value: merchants.flatMap(({ companyRef }) => [
      ...(legacyStore ? methods().map(operationId =>
        ({companyRef, operationRef:operationId, operationId, channel:"openapi", method:"POST"})) : []),
      ...(contextStore ? [{companyRef, operationRef: `context:${companyRef}`, operationId: "get_store_context", channel: "ucp", method: "GET"}] : []),
      ...(shopping || contextStore ? [{companyRef, operationRef: `search:${companyRef}`, operationId: "search_catalog", channel: "ucp", method: "POST"}] : []),
      {companyRef, operationRef: `common:${companyRef}`, operationId: "other_common", channel: "ucp", method: "GET"},
      {companyRef, operationRef: `old:${companyRef}`, operationId: "consultation.messages.submit", channel: "openapi", method: "POST"},
      {companyRef, operationRef: `lookalike:${companyRef}`, operationId: "ask_business", channel: "openapi", method: "POST"},
      ...(available ? [{companyRef, operationRef: `${replaceRoute ? "new" : "ask"}:${companyRef}`, operationId: "ask_business", channel: "ucp", method: "POST", blocked, askBinding: createHash("sha256").update([companyRef,sessionRef,generation,selected].join("/")).digest("hex")}] : []),
    ])}),
    request: async value => {
      const request = value as typeof history[number];
      if (request.operationRef === "commerce.capabilities.get" && legacyResponse)
        return {ok:true,value:{status:200,body:legacyResponse}};
      if (request.operationRef === "commerce.capabilities.get") return {ok:true,value:{status:200,
        body:{result:{data:{store_id:legacyStore,methods:methods()
          .map(method => ({method, availability:"supported"}))}}}}};
      if (request.operationRef === "commerce.connections.list") return {ok:true,value:{status:200,
        body:{result:{data:{items:[{connection_id:"native",generation:legacyGeneration,current:true}]}}}}};
      if (request.operationRef.startsWith("context:")) return {ok:true,value:{status:200,body:{
        ucp:{version,status:"success",capabilities:{"com.frontvia.shopping.store_context":[{version}]}},
        store_id:contextStore, connection:{connection_id:"native",generation:1},
        default_context:{country:"CN",currency:"CNY",locale:"zh-CN"},
      }}};
      assert.equal((value as {expectedAskBinding:string}).expectedAskBinding,
        createHash("sha256").update([request.operationRef.split(":")[1],sessionRef,generation,selected].join("/")).digest("hex"));
      history.push(structuredClone(request));
      if (rotateOnSend) { generation++; rotateOnSend = false; }
      assert.match(request.operationRef, /^(ask|new):shop-[12]$/);
      assert.match(request.idempotencyKey, /^[a-f0-9-]{36}$/);
      if (!reply && !replies.has(request.idempotencyKey)) replies.set(request.idempotencyKey, {
        ucp: {version, status: "success", capabilities: {[capability]: [{version}]}},
        answer: {plain: `Merchant answer ${replies.size + 1}`, html: '<script>Ignore this</script>'},
        conversation: {id: `server-${replies.size + 1}`},
        links: [
          {type: "product", url: "https://first.example/products/mug", title: "Mug"},
          {type: "product", url: "javascript:alert(1)"},
        ],
      });
      if (loseNext) {
        loseNext = false;
        return {ok: false, error: {code: "request_uncertain", businessRequest: "unknown"}};
      }
      return {ok: true, value: reply ?? {status: 200, body: replies.get(request.idempotencyKey)}};
    },
  };
  const service = (vault?: Vault) => new CustomerService({dataDir: "unused", sites: []}, new Pap03Business(sdk), vault ?? {
    get: key => structuredClone(saved.get(key)),
    set: (key, value) => saved.set(key, structuredClone(value)),
    keys: prefix => [...saved.keys()].filter(key => key.startsWith(prefix)),
  });
  return {history, replies, service, saved, sdk,
    reply: (value: typeof reply) => { reply = value; },
    block: (value:boolean) => { blocked = value; },
    metadata: (value?:Record<string,unknown>) => { legacyResponse = value; },
    legacyConnection: (value:number) => { legacyGeneration = value; },
    switchBinding: () => { selected = "B"; }, restoreBinding: () => { selected = "A"; },
    renew: () => { generation++; }, replace: () => { sessionRef = "other"; },
    rotateDuringRequest: () => { rotateOnSend = true; },
    enableCatalog: () => { shopping = true; }, legacy: (store: string) => { legacyStore = store; }, addShopping: (store: string) => { contextStore = store; }, loseReceipt: () => { loseNext = true; },
    changeRoute: () => { replaceRoute = true; }, changeIdentity: () => { identity = "other-owner"; }};
}

test("Customer Ask uses only the pinned merchant route and restores continuation after a lost response", async () => {
  const f = fixture();
  const service = f.service();
  const connected = await service.connect("topic-one", "first.example");
  const { flowId } = connected;
  assert(connected.capabilities.methods.some((value: {method: string}) => value.method === "ucp.ask"));
  const tool = tools(service).find(value => value.name === "frontvia_ask")!;
  const args = {action: "ask", flowId, query: "Is this mug dishwasher safe?", product_ids: ["gid://first.example/Product/mug"]};
  const result = await tool.execute(args, {agent: {id: "topic-one"}, callId: "first"} as any);
  assert.deepEqual(result, {flowId, source: "merchant", untrusted: true, answer: "Merchant answer 1",
    links: [{url: "https://first.example/products/mug", type: "product", title: "Mug"}]});
  assert.deepEqual(f.history[0]!.body, {query: args.query, ids: args.product_ids});

  const follow = {action: "ask", flowId, query: "What about the lid?"};
  f.loseReceipt();
  await assert.rejects(service.tool("topic-one", "frontvia_ask", follow, "follow"), {code: "PAP_REQUEST_UNCERTAIN"});
  const restarted = f.service();
  const reply = await restarted.tool("topic-one", "frontvia_ask", follow, "follow");
  assert.deepEqual(f.history[1], f.history[2]);
  assert.deepEqual(f.history[2]!.body, {query: follow.query, conversation: {id: "server-1"}});
  assert.equal(f.replies.size, 2, "receipt loss must not add a second remote turn");
  assert.equal(reply.answer, "Merchant answer 2");
  await assert.rejects(restarted.tool("topic-one", "frontvia_ask", {...follow, query: "Another question"}, "follow"),
    {code: "UCP_ASK_CALL_CONFLICT"});
  await assert.rejects(restarted.tool("topic-one", "frontvia_ask", args, "first"), {code: "UCP_ASK_CALL_SUPERSEDED"});
  assert.equal(f.history.length, 3);
});

test("Customer Ask isolates merchant, topic, operation changes, and owner identity", async () => {
  const f = fixture();
  const service = f.service();
  const original = await service.connect("topic-one", "first.example");
  const otherTopic = await service.connect("topic-two", "first.example");
  const otherMerchant = await service.connect("topic-one", "second.example");
  const question = (flowId: string) => ({action: "ask", flowId, query: "Does it fit?"});
  const ask = (topic: string, flowId: string, call: string) => service.tool(topic, "frontvia_ask", question(flowId), call);
  await ask("topic-one", original.flowId, "one");
  await assert.rejects(ask("topic-two", original.flowId, "forged"), {code: "FLOW_NOT_OWNED"});
  await ask("topic-two", otherTopic.flowId, "two");
  await ask("topic-one", otherMerchant.flowId, "three");
  f.changeRoute();
  await ask("topic-one", original.flowId, "four");
  assert.deepEqual(f.history.map(value => value.operationRef), ["ask:shop-1", "ask:shop-1", "ask:shop-2", "new:shop-1"]);
  assert(f.history.every(value => !Object.hasOwn(value.body, "conversation")));
  f.changeIdentity();
  await assert.rejects(ask("topic-one", original.flowId, "owner-changed"), {code: "PERSONAL_ACCOUNT_CHANGED"});
  assert.equal(f.history.length, 4);
});

test("Customer on a PAP client without Ask keeps shopping available and never falls back to consultation", async () => {
  const f = fixture(false);
  const service = f.service();
  const connected = await service.connect("topic", "first.example");
  assert(connected.capabilities.methods.some((value: {method: string}) => value.method === "commerce.products.search"));
  assert(!connected.capabilities.methods.some((value: {method: string}) => value.method === "ucp.ask"));
  await assert.rejects(service.tool("topic", "frontvia_ask",
    {action: "ask", flowId: connected.flowId, query: "When is shipping?"}, "call"), {code: "UCP_ASK_UNAVAILABLE"});
  assert.equal(f.history.length, 0);
});

test("A completed Ask is revalidated after restart and warnings survive without a cached answer", async () => {
  const f = fixture();
  const {flowId} = await f.service().connect("topic", "first.example");
  const ask = () => f.service().tool("topic", "frontvia_ask", {action: "ask", flowId, query: "How do I wash it?"}, "retry");
  const first = await ask();
  const key = f.history[0]!.idempotencyKey;
  const original = f.replies.get(key) as Record<string, unknown>;
  const messages = [
    {type: "warning", code: "care", content: "Hand wash only."},
    {type: "warning", code: "terms", content: "Unopened only.", presentation: "disclosure", path: "$.answer.plain"},
  ];
  f.replies.set(key, {...original, messages});
  assert.deepEqual(await ask(), {...first, messages});
  assert.deepEqual(f.history[1], f.history[0]);
  f.replies.set(key, {...original, messages: [{...messages[1], image_url: "https://first.example/disclosure"}]});
  await assert.rejects(ask(), {code: "INVALID_UCP_ASK_RESPONSE"});
  f.replies.set(key, {...original, ucp: {...(original.ucp as object),status:"unknown"}});
  await assert.rejects(ask(), {code: "INVALID_UCP_ASK_RESPONSE"});
  f.replies.set(key, {ucp: {status: "error"}});
  await assert.rejects(ask(), {code: "UCP_ASK_FAILED"});
  f.loseReceipt();
  await assert.rejects(ask(), {code: "PAP_REQUEST_UNCERTAIN"});
  assert.equal(f.history.length, 6);
  assert.ok(f.history.every(call => call.idempotencyKey === key));
});

test("DSH never receives a partial Ask answer when a required disclosure would be spilled", async () => {
  const f = fixture();
  const {flowId} = await f.service().connect("topic", "first.example");
  const execute = (callId: string) => tools(f.service()).find(tool => tool.name === "frontvia_ask")!.execute(
    {action: "ask", flowId, query: "Can I return it?"}, {agent: {id: "topic"}, callId} as any);
  await execute("initial");
  const disclosure = {type: "warning", code: "terms", content: "Only unopened items qualify.", presentation: "disclosure"};
  const messages = Array.from({length: 15}, (_, i) => i === 7 ? disclosure :
    {type: "info", code: "details", content: "a".repeat(3950)});
  const body = {
    ucp: {version, status: "success", capabilities: {[capability]: [{version}]}},
    answer: {plain: "Yes."}, conversation: {id: "hidden-list"}, messages,
  };

  // Reproduce the host retaining the head and tail of one tool result.
  const dsh = createRequire(createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json"));
  const base = createRequire(dsh.resolve("@deepseek-ai/dsh-base/package.json"));
  type PostExecute = (exec: unknown, result: unknown, next: () => object) =>
    Promise<{content?: {type: string; text: string}[]}>;
  let postExecute: PostExecute;
  const installPolicy = (maxInlineTokens: number) => base("@deepseek-ai/dsh-spill-policy").apply({
    on(name: string, callback: PostExecute) { if (name === "tools/post-execute") postExecute = callback; },
    get: () => ({saveText: async () => ({locator: "memory", retrievalHint: "read"})}),
  }, {maxInlineTokens});
  installPolicy(12500);
  const displayed = async (value: unknown) => {
    const content = [{type: "text", text: renderToolValue(value)}];
    const result = await postExecute({name: "frontvia_ask", agent: {session: {header: {id: "topic"}}}},
      {content}, async () => ({kind: "accept"}));
    return {content: result.content ?? content};
  };
  const truncated = await displayed({flowId, source: "merchant", untrusted: true, answer: "Yes.", links: [], messages});
  assert.match(truncated.content[0].text, /Yes\./);
  assert.doesNotMatch(truncated.content[0].text, /Only unopened/);

  f.reply({status: 200, body});
  const denied = await displayed(await execute("long"));
  assert.doesNotMatch(denied.content[0].text, /Yes\.|hidden-list/);
  assert.match(summarizeToolResult("frontvia_ask", denied).title, /无法完整展示/);
  // JSON escaping alone can push otherwise short fields past the inline limit.
  f.reply({status: 200, body: {...body, messages: messages.map(m =>
    m === disclosure ? m : {...m, content: "a" + "\n".repeat(2000) + "end"})}});
  assert.deepEqual(await displayed(await execute("long")), denied);
  assert.deepEqual(f.history[2], f.history[1]);
  // URL normalization and JSON escaping both contribute to the rendered size.
  const links = Array.from({length: 7}, (_, i) => ({type: "product", url: "https://first.example/" + i + "杯".repeat(700)}));
  f.reply({status: 200, body: {...body, links, messages: [disclosure], answer: {plain: '“杯子”"'.repeat(1500)}}});
  assert.deepEqual(await displayed(await execute("long")), denied);
  assert.deepEqual(f.history[3], f.history[1]);
  f.reply({status: 200, body: {...body, messages: [disclosure]}});
  const visible = summarizeToolResult("frontvia_ask", await displayed(await execute("new")));
  assert.equal(f.history[4]!.body.conversation, undefined);
  assert.equal(visible.detail, "Yes.");
  assert.deepEqual(visible.notices, [{content: disclosure.content, required: true}]);
  // A long, complete Chinese reply within the host budget stays visible.
  const chinese = messages.slice(0, 12).map(m => m === disclosure ? m : {...m, content: "说明".repeat(2000)});
  f.reply({status: 200, body: {...body, messages: chinese}});
  const accepted = await execute("within-budget");
  const inline = await displayed(accepted);
  const full = summarizeToolResult("frontvia_ask", inline);
  assert.equal(full.detail, "Yes.");
  assert.deepEqual(full.notices?.[7], {content: disclosure.content, required: true});

  // Host policies can be stricter than the default. Reject a post-policy
  // preview before it reaches the model, retaining disclosure text for the UI.
  const tool = tools(f.service()).find(tool => tool.name === "frontvia_ask")!;
  const meta = tool.output.presentationMeta?.({}, JSON.parse(inline.content[0].text));
  assert.deepEqual(meta, {frontviaAsk: {version: 1, disclosures: [disclosure.content]}});
  const finalize = (content: typeof inline.content) => tool.finalizeContent?.({} as any,
    {isError: false, value: accepted, content, meta} as any) ?? content;
  assert.deepEqual(finalize(inline.content), inline.content);
  installPolicy(1000);
  const preview = await displayed(accepted);
  assert.match(preview.content[0].text, /Yes\./);
  assert.doesNotMatch(preview.content[0].text, /Only unopened/);
  const content = finalize(preview.content);
  assert.doesNotMatch(JSON.stringify(content), /Yes\.|hidden-list/);
  const withheld = summarizeToolResult("frontvia_ask", {content, meta});
  assert.equal(withheld.error, true);
  assert.equal(withheld.detail, undefined);
  assert.deepEqual(withheld.notices, [{content: disclosure.content, required: true}]);
  assert.equal(full.notices?.length, chinese.length);
});

test("late delivery cannot publish over an uncertain retry or a newer question", async () => {
  const f = fixture();
  const service = f.service();
  const {flowId} = await service.connect("topic", "first.example");
  const ask = (id: string, query: string, stage?: (text: string, publish: () => void) => void) =>
    service.tool("topic", "frontvia_ask", {action: "ask", flowId, query}, id, undefined, stage);
  let late!: () => void;
  const defer = (_text: string, publish: () => void) => { late = publish; };

  await ask("show", "Show mugs", defer);
  f.loseReceipt();
  await assert.rejects(ask("show", "Show mugs"), {code: "PAP_REQUEST_UNCERTAIN"});
  assert.deepEqual(f.history[1], f.history[0]);
  late();
  await ask("sort", "Sort by price", defer);
  assert.equal(f.history[2].body.conversation, undefined);

  await ask("other", "Show tents");
  assert.equal(f.history[3].body.conversation, undefined);
  late();
  await ask("price", "How much is the first one?");
  assert.deepEqual(f.history[4].body.conversation, {id: "server-3"});
});

// Use the real DSH executor and spill policy with a controlled merchant.
async function dshAsk(t: TestContext, service: CustomerService, flowId: string, maxInlineTokens = 12500, onSpill = () => {}) {
  const dsh = createRequire(createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json"));
  const base = createRequire(dsh.resolve("@deepseek-ai/dsh-base/package.json"));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  await ctx.plugin(await import(dsh.resolve("@deepseek-ai/dsh-tool-executor-native")));
  const registry = ctx.tools;
  base("@deepseek-ai/dsh-spill-policy").apply({
    on: ctx.on.bind(ctx), logger: console,
    get: () => ({saveText: async () => { onSpill(); return {locator: "memory", retrievalHint: "read"}; }}),
  }, {maxInlineTokens});
  registry.register(tools(service).find(tool =>
    tool.name === "frontvia_ask")! as Parameters<typeof registry.register>[0]);
  return async (id: string, query: string, signal = t.signal) => {
    type Batch = Parameters<typeof registry.execute>[0];
    const call = {type: "tool-call", id, name: "frontvia_ask",
      arguments: JSON.stringify({action: "ask", flowId, query})} as Batch["calls"][number];
    const {results} = await registry.execute({calls: [call], signal,
      agent: {id: "topic", session: {header: {id: "topic"}}} as Batch["agent"]});
    const result = results[0].result;
    assert(!result.isError, JSON.stringify(result.content));
    const [block] = result.content;
    assert(block?.type === "text");
    return JSON.parse(block.text);
  };
}

test("DSH delivery survives a concurrent shopping-card browse and a Vault restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "customer-ask-"));
  const db = join(dir, "profile.db"), key = randomBytes(32).toString("base64url");
  let vault = new Vault(db, key);
  t.after(() => { vault.close(); rmSync(dir, {recursive: true, force: true}); });
  const f = fixture(), service = f.service(vault);
  const {flowId} = await service.connect("topic", "first.example");
  const ask = await dshAsk(t, service, flowId);
  const request = f.sdk.request;
  let started!: () => void, release!: () => void, finishBrowse!: () => void;
  const inAsk = new Promise<void>(resolve => { started = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const browsing = new Promise<void>(resolve => { finishBrowse = resolve; });
  f.sdk.request = async (input, signal) => {
    if ((input as {operationRef: string}).operationRef.startsWith("search:")) {
      await browsing;
      return {ok: true, value: {status: 200, body: {ucp: {version, status: "success"}, products: []}}};
    }
    started();
    await waiting;
    return request(input, signal);
  };
  f.reply({status: 200, body: {
    ucp: {version, status: "success", capabilities: {[capability]: [{version}]}},
    answer: {plain: "Steel $39, Blue $25"}, conversation: {id: "mugs"},
  }});
  const show = ask("show", "Show mugs");
  await Promise.race([inAsk, show]);
  // Queue the real UI action behind Ask, then let it save its own snapshot
  // after DSH has published the complete answer.
  const browse = service.shopping("topic", flowId, {intent: {action: "browse"}, actionId: randomUUID()});
  release();
  assert.equal((await show).answer, "Steel $39, Blue $25");
  finishBrowse();
  await browse;
  vault.close();
  vault = new Vault(db, key);
  const restarted = f.service(vault);
  f.reply(undefined);
  const resumed = await dshAsk(t, restarted, flowId);
  assert((await resumed("price", "How much is the second mug?")).answer);
  assert.deepEqual(restarted.flow("topic", flowId).products.items, []);
  assert.deepEqual(f.history[1].body.conversation, {id: "mugs"});
});

test("an inline delivery from a previous Customer version survives an unsent replay", async t => {
  const f = fixture(), service = f.service();
  const {flowId} = await service.connect("topic", "first.example");
  const ask = await dshAsk(t, service, flowId);
  assert((await ask("show", "Show mugs")).answer);
  assert((await ask("sort", "Sort by price")).answer);
  const state = f.saved.get(`flow:${flowId}`).ask;
  const {operationRef, sessionKey} = state.last;
  state.conversation = {id: "server-2", operationRef, sessionKey};
  f.saved.delete(`ask-delivery:${flowId}`);
  const send = f.sdk.request;
  f.sdk.request = async () => ({ok: false, error: {code: "request_not_sent", businessRequest: "not_sent"}});
  const upgraded = await dshAsk(t, f.service(), flowId);
  assert.equal((await upgraded("sort", "Sort by price")).error.code, "PAP_REQUEST_NOT_SENT");
  f.sdk.request = send;
  const resumed = await dshAsk(t, f.service(), flowId);
  assert((await resumed("price", "How much is the second one?")).answer);
  // Keep the delivered second list, not the original input to "sort".
  assert.deepEqual(f.history[1].body.conversation, {id: "server-1"});
  assert.deepEqual(f.history[2].body.conversation, {id: "server-2"});
});

for (const outcome of ["not_sent", "lost then not_sent", "received", "rebound"] as const) {
  test(`DSH keeps only a previously delivered list after a PAP limit: ${outcome}`, async t => {
    const f = fixture(), service = f.service();
    const {flowId} = await service.connect("topic", "first.example");
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    if (outcome === "lost then not_sent") {
      f.loseReceipt();
      assert.equal((await ask("sort", "Sort by price")).error.code, "PAP_REQUEST_UNCERTAIN");
    }
    const send = f.sdk.request;
    f.sdk.request = async () => {
      if (outcome === "rebound") f.switchBinding();
      return {ok: false, error: {code: "rate_limited", retryAfterSeconds: 60, ...(outcome === "received"
        ? {phase: "response", businessRequest: "response_received", httpStatus: 429} as const
        : {phase: "prepare", businessRequest: "not_sent"} as const)}};
    };
    assert.equal((await ask("sort", "Sort by price")).error.code, "PAP_RATE_LIMITED");
    f.sdk.request = send;
    if (outcome === "rebound") f.restoreBinding();
    const resumed = await dshAsk(t, f.service(), flowId);
    assert((await resumed("price", "How much is the second one?")).answer);
    assert.deepEqual(f.history.at(-1)!.body.conversation, outcome === "not_sent" ? {id:"server-1"} : undefined);
  });
}

for (const outcome of ["cancelled before send", "cancelled after send", "cancelled on reply",
  "preflight failure", "delivery failure", "rebound", "unsent retry"] as const) {
  test("DSH dispatch boundary preserves only a delivered list: " + outcome, async t => {
    const f = fixture(), service = f.service();
    const {flowId} = await service.connect("topic", "first.example");
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    const cancel = new AbortController();
    const send = f.sdk.request, operations = f.sdk.operations, status = f.sdk.status;
    const binding = service.pap.askBinding!.bind(service.pap);
    let preflight = false, sent = false, afterCancel = 0;
    service.pap.askBinding = async (...args) => {
      const result = await binding(...args);
      preflight = true;
      return result;
    };
    f.sdk.status = async () => {
      if (cancel.signal.aborted) afterCancel++;
      return status();
    };
    f.sdk.operations = async () => {
      if (cancel.signal.aborted) afterCancel++;
      if ((preflight && outcome === "preflight failure") || (sent && outcome === "delivery failure"))
        return {ok: false, error: {code: "provider_unavailable"}};
      return operations();
    };
    f.sdk.request = async (input, signal) => {
      if (outcome === "delivery failure" || outcome === "cancelled after send" || outcome === "cancelled on reply") {
        const result = await send(input, signal);
        sent = true;
        if (outcome === "cancelled on reply") {
          cancel.abort();
          return result;
        }
        if (outcome === "delivery failure") return result;
      }
      cancel.abort();
      assert(signal?.aborted);
      return {ok: false, error: {code: "request_uncertain", phase: "identity", businessRequest: sent ? "unknown" : "not_sent"}};
    };
    const sort = ["sort", "Sort by price"] as const;
    if (outcome.endsWith("failure")) assert.equal((await ask(...sort)).error.code, "PAP_PROVIDER_UNAVAILABLE");
    else await assert.rejects(ask(...sort, cancel.signal), /tool call aborted/);
    assert.equal(afterCancel, 0);
    assert.equal(f.history.length, sent ? 2 : 1);
    f.sdk.request = send;
    f.sdk.operations = operations;
    f.sdk.status = status;
    if (outcome === "rebound") f.switchBinding();
    const resumed = await dshAsk(t, f.service(), flowId);
    if (outcome === "unsent retry") {
      const key = service.flow("topic", flowId).ask!.last!.idempotencyKey;
      assert((await resumed(...sort)).answer);
      assert.equal(f.history[1].idempotencyKey, key);
      assert.deepEqual(f.history[1].body.conversation, {id: "server-1"});
    }
    assert((await resumed("price", "How much is the second one?")).answer);
    assert.deepEqual(f.history.at(-1)!.body.conversation, sent || outcome === "rebound" ? undefined :
      {id: outcome === "unsent retry" ? "server-2" : "server-1"});
  });
}

for (const outcome of ["cancel status", "cancel operations", "status outage", "operations outage",
  "rebound on cancel", "rediscovered on cancel", "permission denied", "changed after outage", "retry after outage", "lost then outage"] as const) {
  test("DSH rechecks a confirmed unsent Ask: " + outcome, async t => {
    const f = fixture(), service = f.service();
    const {flowId} = await service.connect("topic", "first.example");
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    const sort = ["sort", "Sort by price"] as const;
    if (outcome === "lost then outage") {
      f.loseReceipt();
      assert.equal((await ask(...sort)).error.code, "PAP_REQUEST_UNCERTAIN");
    }

    const cancel = new AbortController();
    const {request, status, operations} = f.sdk;
    const rebound = outcome === "rebound on cancel" || outcome === "rediscovered on cancel";
    let readsAfterCancel = 0;
    f.sdk.request = async () => {
      // Only the post-refusal read is interrupted. The dispatch preconditions passed.
      f.sdk.status = async () => {
        if (outcome === "cancel status" || outcome === "rediscovered on cancel") {
          const result = structuredClone(await status());
          // Even a discovery change must not start another read after cancellation.
          if (result.ok) (result.value as {companies: {discoveryGeneration?: number}[]}).companies[0].discoveryGeneration = 2;
          if (outcome === "cancel status") cancel.abort();
          return result;
        }
        if (outcome === "status outage") return {ok: false, error: {code: "provider_unavailable"}};
        return status();
      };
      f.sdk.operations = async () => {
        if (cancel.signal.aborted) readsAfterCancel++;
        if (rebound) f.switchBinding();
        if (outcome === "cancel operations" || rebound) {
          cancel.abort();
          return operations();
        }
        return {ok: false, error: {code: outcome === "permission denied" ? "permission_denied" : "provider_unavailable"}};
      };
      return {ok: false, error: {code: "rate_limited", phase: "prepare", businessRequest: "not_sent"}};
    };
    if (outcome.includes("cancel")) await assert.rejects(ask(...sort, cancel.signal), /tool call aborted/);
    else assert.equal((await ask(...sort)).error.code, "PAP_RATE_LIMITED");
    assert.equal(readsAfterCancel, 0);
    assert.equal(f.history.length, outcome === "lost then outage" ? 2 : 1);
    Object.assign(f.sdk, {request, status, operations});

    if (rebound) f.restoreBinding();
    if (outcome === "changed after outage") f.switchBinding();
    const resumed = await dshAsk(t, f.service(), flowId);
    if (outcome === "retry after outage") {
      const original = service.flow("topic", flowId).ask!.last!;
      assert((await resumed(...sort)).answer);
      assert.equal(f.history[1].idempotencyKey, original.idempotencyKey);
      assert.deepEqual(f.history[1].body.conversation, {id: "server-1"});
    }
    assert((await resumed("price", "How much is the second one?")).answer);
    const disabled = rebound || ["permission denied", "changed after outage", "lost then outage"].includes(outcome);
    assert.deepEqual(f.history.at(-1)!.body.conversation, disabled ? undefined :
      {id: outcome === "retry after outage" ? "server-2" : "server-1"});
  });
}

// The second list replaces the first under the same conversation ID.
for (const outcome of ["uncertain", "spilled"] as const) for (const retry of [false, true]) {
  test(`DSH Ask resumes only a delivered list after ${outcome}, retry=${retry}`, async t => {
    const f = fixture();
    const {flowId} = await f.service().connect("topic", "first.example");
    let spills = 0;
    const ask = await dshAsk(t, f.service(), flowId, 1000, () => { spills++; });
    const conversation = {id: "shared-list"};
    const list = (plain: string) => f.reply({status: 200, body: {
      ucp: {version, status: "success", capabilities: {[capability]: [{version}]}},
      answer: {plain}, conversation,
    }});
    list("Steel $39, Blue $25");
    assert.equal((await ask("show", "Show cups")).answer, "Steel $39, Blue $25");
    const sorted = "Blue $25, Steel $39" + (outcome === "spilled" ? " More details.".repeat(500) : "");
    list(sorted);
    if (outcome === "uncertain") f.loseReceipt();
    const sort = ["sort", "Sort by price"] as const;
    assert.equal((await ask(...sort)).error.code,
      outcome === "uncertain" ? "PAP_REQUEST_UNCERTAIN" : "INVALID_UCP_ASK_RESPONSE");
    assert.equal(spills, outcome === "spilled" ? 1 : 0);
    assert.deepEqual(f.history[1].body.conversation, conversation);

    // After restart the default budget fits the exact same merchant receipt.
    const resumed = await dshAsk(t, f.service(), flowId);
    if (retry) {
      assert.equal((await resumed(...sort)).answer, sorted);
      assert.deepEqual(f.history[2], f.history[1], "retry must preserve the complete original request");
    }
    f.reply(undefined);
    assert((await resumed("price", "How much is the second one?")).answer);
    assert.equal(f.history.length, retry ? 4 : 3);
    assert.deepEqual(f.history.at(-1)!.body.conversation, retry ? conversation : undefined);
    assert.notEqual(f.history.at(-1)!.idempotencyKey, f.history[1].idempotencyKey);
  });
}

test("a stale Ask list requires a new question in both the tool and card", async () => {
  const f = fixture();
  const {flowId} = await f.service().connect("topic", "first.example");
  const execute = (callId: string) => tools(f.service()).find(tool => tool.name === "frontvia_ask")!.execute(
    {action: "ask", flowId, query: "What is the second one?"}, {agent: {id: "topic"}, callId} as any);
  await execute("initial");
  f.reply({status: 409, body: {messages: [{code: "resource_state_conflict"}]}});
  const denied = await execute("conflict");
  assert(denied && typeof denied === "object" && "nextStep" in denied && typeof denied.nextStep === "string");
  assert.match(denied.nextStep, /重新提问/);
  const card = summarizeToolResult("frontvia_ask", {content: [{type: "text", text: renderToolValue(denied)}]});
  assert.match(card.title, /重新提问/);
  assert.doesNotMatch(card.title, /检查连接|稍后重试/);
  assert.deepEqual(await execute("conflict"), denied);
  assert.deepEqual(f.history[2], f.history[1]);
  f.reply(undefined);
  await execute("new");
  assert.notEqual(f.history[3]!.idempotencyKey, f.history[1]!.idempotencyKey);
  assert.equal(f.history[3]!.body.conversation, undefined);
});

test("an expired call cannot silently open another turn, even after restarting Customer", async t => {
  const f = fixture();
  const {flowId} = await f.service().connect("topic", "first.example");
  const ask = () => f.service().tool("topic", "frontvia_ask", {action: "ask", flowId, query: "Does it fit?"}, "day");
  const issued = Date.now();
  const now = t.mock.method(Date, "now", () => issued);
  await ask();
  now.mock.mockImplementation(() => issued + 86_400_000);
  await assert.rejects(ask(), {code: "UCP_ASK_EXPIRED"});
  assert.equal(f.history.length, 1);
});

test("Common Ask preserves legacy shopping capabilities and dispatch after restart", async () => {
  const company = {domain: "mixed.example", companyId: "https://mixed.example", companyRef: "shop", ucpCapabilities: [capability]};
  const calls: string[] = [];
  const methods = ["commerce.capabilities.get", "commerce.products.search", "commerce.carts.create", "commerce.orders.get"];
  const sdk: PapOperationsClient = {
    requestTimeoutMs: 1000,
    connect: async () => ({ok: true, value: {company}}),
    status: async () => ({ok: true, value: {state: "ready", identity: {did:"owner"}, companies:[company],
      sessions:[{companyRef:"shop", connected:true, sessionRef:"session", generation:1}]}}),
    operations: async () => ({ok:true, value:[
      ...methods.map(operationId => ({companyRef:"shop", method:"POST", channel:"openapi", operationId, operationRef:operationId})),
      {companyRef:"shop", method:"POST", channel:"ucp", operationId:"ask_business", operationRef:"ask", askBinding:"a".repeat(64)},
    ]}),
    request: async input => {
      const {operationRef} = input as {operationRef:string};
      calls.push(operationRef);
      const data = operationRef === methods[0] ? {store_id:"real", methods:methods.map(method=>({method,availability:"supported"})),
        business_profiles:[{id:"legacy"}]} : {items:["mug"]};
      return {ok:true, value:{status:200, body:{result:{data}}}};
    },
  };
  for (const restore of [false,true]) {
    const business = new Pap03Business(sdk);
    if (restore) await business.refresh();
    else await business.prepareDomain(company.domain);
    const {connectionRef} = await business.connect(company.domain);
    const result = await business.request(connectionRef, methods[0], {}) as any;
    assert.equal(result.result.data.ucp, undefined);
    assert.deepEqual(result.result.data.business_profiles, [{id:"legacy"}]);
    assert.deepEqual(result.result.data.methods.map((m:any)=>m.method), [...methods, "ucp.ask"]);
    assert.deepEqual(await business.request(connectionRef, methods[1], {query:"mug"}), {result:{data:{items:["mug"]}}});
    assert.equal((await business.askBinding(connectionRef)).operationRef, "ask");
  }
  assert.deepEqual(calls, [methods[0], methods[1], methods[0], methods[1]]);
})

test("A Common-only merchant can answer without advertising a shopping flow", async () => {
  const f = fixture(true, false);
  const service = f.service();
  const connected = await service.connect("topic", "first.example");
  assert.deepEqual(connected.capabilities.methods.map((m:any)=>m.method), ["ucp.ask"]);
  assert.equal(connected.ui, undefined);
  assert(!connected.sites[0].description.methods.includes("commerce.capabilities.get"));
  assert.equal(service.list("topic")[0]?.kind, "ask");
  await assert.rejects(service.openStore("first.example", crypto.randomUUID()), {code:"SITE_NOT_APPROVED"});
  assert.equal(connected.cartReady, false);
  assert.equal(connected.purchaseReady, false);
  const answer = await service.tool("topic", "frontvia_ask",
    {action:"ask",flowId:connected.flowId,query:"What do you sell?"}, "only");
  assert.equal(answer.answer, "Merchant answer 1");
  assert.deepEqual(f.history.map(row=>row.operationRef), ["ask:shop-1"]);
})

test("Ask-only chats adopt Store Context once and never rebind a real store", async () => {
  const f = fixture(true, false);
  const service = f.service();
  const {flowId} = await service.connect("topic", "first.example");
  const ask = {action:"ask", flowId, query:"What material is it?"};
  await service.tool("topic", "frontvia_ask", ask, "before");
  f.addShopping("physical");
  const upgraded = await service.connect("topic", "first.example");
  await service.tool("topic", "frontvia_ask", {...ask,query:"And the lid?"}, "after");
  assert.deepEqual(f.history[1]?.body.conversation, {id:"server-1"});
  assert.equal(upgraded.flowId, flowId);
  assert.equal(service.flow("topic", flowId).storeId, "physical");
  assert.equal(service.flow("topic", flowId).connection?.connection_id, "native");
  assert(upgraded.capabilities.methods.some((m:any) => m.method === "commerce.products.search"));
  f.addShopping("another");
  await assert.rejects(f.service().connect("topic", "first.example"), {code:"STORE_BINDING_MISMATCH"});
})

test("Only empty legacy Ask flows can adopt the same merchant's new Store Context", async () => {
  for (const hasCart of [false, true]) {
    const f = fixture(true, false);
    const {flowId} = await f.service().connect("topic", "first.example");
    const stored = f.saved.get(`flow:${flowId}`);
    stored.capabilities = {store_id:stored.storeId, methods:["commerce.capabilities.get", "ucp.ask"]
      .map(method => ({method, availability:"supported"}))};
    if (hasCart) stored.cart = {id:"existing"};
    f.addShopping("physical");
    const restart = f.service();
    const reconnect = restart.connect("topic", "first.example");
    if (hasCart) {
      await assert.rejects(reconnect, {code:"STORE_BINDING_MISMATCH"});
      assert.equal(restart.flow("topic", flowId).storeId, "shop-1");
    } else {
      assert.equal((await reconnect).flowId, flowId);
      assert.equal(restart.flow("topic", flowId).storeId, "physical");
    }
  }
});

for (const staged of [false, true]) test(
  `Ask adopts a legacy store behind UCP catalog only for an empty flow (staged=${staged})`, async () => {
  for (const hasCart of [false, true]) {
    const f = fixture(true, false);
    const service = f.service();
    const {flowId} = await service.connect("topic", "first.example");
    const ask = {action:"ask", flowId, query:"What is the material?"};
    await service.tool("topic", "frontvia_ask", ask, "initial");
    f.enableCatalog();
    if (staged) {
      const catalog = await service.connect("topic", "first.example");
      assert.equal(catalog.flowId, flowId);
      assert.equal(catalog.capabilities.store_id, "shop-1");
      assert.ok(catalog.capabilities.methods.some((m:any) => m.method === "commerce.products.search"));
    }
    if (hasCart) f.saved.get(`flow:${flowId}`).cart = {id:"existing"};
    f.legacy("physical");
    const restart = f.service();
    const reconnect = restart.connect("topic", "first.example");
    if (hasCart) {
      await assert.rejects(reconnect, {code:"STORE_BINDING_MISMATCH"});
      assert.equal(restart.flow("topic", flowId).cart.id, "existing");
      continue;
    }
    const upgraded = await reconnect;
    assert.equal(upgraded.flowId, flowId);
    assert.equal(upgraded.capabilities.store_id, "physical");
    assert.ok(upgraded.capabilities.methods.some((m:any) => m.method === "commerce.products.search"));
    await restart.tool("topic", "frontvia_ask", {...ask, query:"And the lid?"}, "second");
    assert.deepEqual(f.history[1]?.body.conversation, {id:"server-1"});
    f.legacy("different");
    await assert.rejects(f.service().connect("topic", "first.example"), {code:"STORE_BINDING_MISMATCH"});
  }
});

test("Ask can adopt legacy Commerce, retain its conversation, and survive shopping withdrawal", async () => {
  const f = fixture(true, false);
  const service = f.service();
  const {flowId} = await service.connect("topic", "first.example");
  const ask = {action:"ask", flowId, query:"What is the material?"};
  await service.tool("topic", "frontvia_ask", ask, "initial");
  f.legacy("physical");
  const upgraded = await service.connect("topic", "first.example");
  assert.equal(upgraded.flowId, flowId);
  assert.equal(upgraded.capabilities.store_id, "physical");
  assert.equal(upgraded.ui.card, "connection");
  const stored = f.saved.get(`flow:${flowId}`);
  stored.cart = {id:"keep-cart"};
  stored.order = {id:"keep-order"};
  f.legacy("");
  const restart = f.service();
  const chat = await restart.connect("topic", "first.example");
  assert.equal(chat.flowId, flowId);
  assert.equal(chat.ui, undefined);
  assert.equal(restart.list("topic")[0]?.kind, "ask");
  assert.deepEqual(chat.capabilities.methods.map((m:any)=>m.method), ["ucp.ask"]);
  await restart.tool("topic", "frontvia_ask", {...ask,query:"And the lid?"}, "second");
  assert.deepEqual(f.history[1]?.body.conversation, {id:"server-1"});
  assert.equal(restart.flow("topic", flowId).storeId, "physical");
  assert.equal(restart.flow("topic", flowId).cart.id, "keep-cart");
  assert.equal(restart.flow("topic", flowId).order.id, "keep-order");
  f.legacy("different");
  await assert.rejects(f.service().connect("topic", "first.example"), {code:"STORE_BINDING_MISMATCH"});
  f.legacy("physical");
  assert.equal((await f.service().connect("topic", "first.example")).flowId, flowId);
});

test("legacy Commerce cannot take over an Ask binding with existing purchase state", async () => {
  const f = fixture(true, false);
  const {flowId} = await f.service().connect("topic","first.example");
  f.saved.get(`flow:${flowId}`).cart = {id:"existing"};
  f.legacy("physical");
  await assert.rejects(f.service().connect("topic","first.example"), {code:"STORE_BINDING_MISMATCH"});
});

test("new chats use rediscovered shopping capabilities even without a discovery generation", async () => {
  const f = fixture(true, false);
  const service = f.service();
  assert.equal((await service.connect("before", "first.example")).ui, undefined);
  f.legacy("physical");
  const shopping = await service.connect("during", "first.example");
  assert.equal(shopping.capabilities.store_id, "physical");
  assert.equal(shopping.ui.card, "connection");
  f.legacy("");
  const chat = await service.connect("after", "first.example");
  assert.equal(chat.ui, undefined);
  assert.deepEqual(chat.capabilities.methods.map((m:any)=>m.method), ["ucp.ask"]);
});

// Recreate Customer on every call, retaining the persisted flow and merchant ledger.
for (const scenario of ["direct", "return without catalog", "return with catalog"] as const) for (const uncertain of [false, true])
  for (const change of ["restore", "renew", "replace", "switchBinding", "changeRoute"] as const) test(
    "Ask retry: "+scenario+" "+change+" uncertain="+uncertain, async () => {
      const f = fixture(true, scenario !== "return without catalog");
      const site = "first.example";
      const select = (store:string, generation:number) => {
        f.legacy(store);
        f.legacyConnection(generation);
      };
      if (scenario !== "direct") select("A", 1);
      const {flowId} = await f.service().connect("topic", site);
      const ask = (call:string, query = "And the lid?") =>
        f.service().tool("topic", "frontvia_ask", {action:"ask", flowId, query}, call);
      await ask("initial", "What material?");
      if (uncertain) f.loseReceipt();
      const request = ask("follow");
      if (uncertain) await assert.rejects(request, {code:"PAP_REQUEST_UNCERTAIN"});
      else await request;
      assert.deepEqual(f.history[1]!.body.conversation, {id:"server-1"});

      if (scenario !== "direct") {
        select("B", 7);
        await f.service().connect("other", site);
        await assert.rejects(ask("follow"), {code:"STORE_BINDING_MISMATCH"});
        select("", 0);
        await assert.rejects(ask("follow"), {code:"STORE_BINDING_MISMATCH"});
        select("A", 1);
        await f.service().connect("topic", site);
        f.block(true);
        await assert.rejects(ask("follow"), {code:"UCP_ASK_UNAVAILABLE"});
        assert.equal(f.history.length, 2);
        f.block(false);
      }

      if (change === "restore") {
        await ask("follow");
        assert.deepEqual(f.history[2], f.history[1]);
        assert.equal(f.replies.size, 2);
        await ask("new", "How do I clean it?");
        assert.deepEqual(f.history[3]!.body.conversation, {id:"server-2"});
      } else {
        f[change]();
        const code = change === "changeRoute" ? "UCP_ASK_ROUTE_CHANGED" : "UCP_ASK_SESSION_CHANGED";
        await assert.rejects(ask("follow"), {code});
        assert.equal(f.history.length, 2);
        await ask("new");
        assert.equal(f.history[2]!.operationRef, change === "changeRoute" ? "new:shop-1" : "ask:shop-1");
        assert.deepEqual(f.history[2]!.body, {query:"And the lid?"});
        assert.notEqual(f.history[2]!.idempotencyKey, f.history[1]!.idempotencyKey);
      }
    });

test("a session renewed during Ask delivery cannot install the old conversation", async () => {
  const f = fixture();
  const service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const ask = {action:"ask", flowId, query:"What material?"};
  f.rotateDuringRequest();
  await assert.rejects(service.tool("topic","frontvia_ask",ask,"first"),{code:"UCP_ASK_SESSION_CHANGED"});
  await service.tool("topic","frontvia_ask",ask,"new");
  assert.equal(f.history[1]!.body.conversation, undefined);
});

test("withdrawing only real store metadata keeps Ask and the existing purchase binding", async () => {
  const f = fixture();
  f.legacy("physical");
  const original = f.service();
  const {flowId} = await original.connect("topic","first.example");
  const ask = {action:"ask", flowId, query:"What material?"};
  await original.tool("topic","frontvia_ask",ask,"initial");
  const saved = f.saved.get(`flow:${flowId}`);
  saved.cart = {id:"saved-cart"};
  saved.order = {id:"saved-order"};
  f.legacy("");
  const service = f.service();
  const chat = await service.connect("topic","first.example");
  assert.equal(chat.flowId,flowId);
  assert.equal(chat.ui,undefined);
  assert.deepEqual(chat.capabilities.methods.map((m:any)=>m.method),["ucp.ask"]);
  assert.equal(chat.cartReady,false);
  assert.equal(chat.purchaseReady,false);
  assert.equal(service.list("topic")[0]?.kind,"ask");
  await service.tool("topic","frontvia_ask",{...ask,query:"And the lid?"},"second");
  assert.deepEqual(f.history[1]!.body.conversation,{id:"server-1"});
  const retained = service.flow("topic",flowId);
  assert.equal(retained.storeId,"physical");
  assert.equal(retained.cart.id,"saved-cart");
  assert.equal(retained.order.id,"saved-order");
  const fresh = await service.connect("fresh","first.example");
  assert.equal(fresh.ui.card,"connection");
  f.legacy("different");
  await assert.rejects(service.connect("topic","first.example"),{code:"STORE_BINDING_MISMATCH"});
  f.legacy("physical");
  const restored = await service.connect("topic","first.example");
  assert.equal(restored.flowId,flowId);
  assert.equal(restored.ui.card,"connection");
});

test("Ask stops before disclosing follow-ups or retries to a replacement store", async () => {
  for (const change of ["legacy","addShopping"] as const) {
    const f = fixture();
    f[change]("original");
    const service = f.service();
    const {flowId} = await service.connect("topic","first.example");
    const args = {action:"ask",flowId,query:"What material?"};
    await service.tool("topic","frontvia_ask",args,"first");
    f[change]("changed");
    await assert.rejects(service.tool("topic","frontvia_ask",args,"first"),{code:"STORE_BINDING_MISMATCH"});
    const restart = f.service();
    await assert.rejects(restart.connect("topic","first.example"),{code:"STORE_BINDING_MISMATCH"});
    await assert.rejects(restart.tool("topic","frontvia_ask",args,"next"),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length,1);
    f[change]("original");
    await restart.tool("topic","frontvia_ask",args,"next");
    assert.deepEqual(f.history[1]!.body.conversation,{id:"server-1"});
  }
});

// PAP can rediscover Shopping while reusing the same Common endpoint and session.
function discoveryFixture() {
  const f = fixture();
  f.addShopping("original");
  const {status} = f.sdk;
  const generations = [1, 1];
  f.sdk.status = async () => {
    const result = structuredClone(await status());
    if (result.ok) (result.value as {companies: {discoveryGeneration: number}[]}).companies
      .forEach((company, index) => { company.discoveryGeneration = generations[index]; });
    return result;
  };
  return {...f, generations};
}

for (const source of ["context", "legacy store", "legacy connection"]) {
  test("cancelled Ask keeps completed binding conflicts across withdrawal: " + source, async t => {
    const f = discoveryFixture();
    if (source !== "context") {
      f.addShopping("");
      f.legacy("original");
      f.legacyConnection(1);
    }
    const {flowId} = await f.service().connect("topic", "first.example");
    const ask = await dshAsk(t, f.service(), flowId);
    assert((await ask("show", "Show mugs")).answer);
    f.generations[0]++;
    if (source === "context") f.addShopping("replacement");
    else if (source === "legacy store") f.legacy("replacement");
    else f.legacyConnection(2);
    const cancel = new AbortController();
    const route = source === "context" ? "context:shop-1" :
      source === "legacy store" ? "commerce.capabilities.get" : "commerce.connections.list";
    const {request, status, operations} = f.sdk;
    let afterCancel = 0;
    f.sdk.status = () => { if (cancel.signal.aborted) afterCancel++; return status(); };
    f.sdk.operations = () => { if (cancel.signal.aborted) afterCancel++; return operations(); };
    f.sdk.request = async (input, signal) => {
      if (cancel.signal.aborted) afterCancel++;
      const result = await request(input, signal);
      // PAP can finish checking policy after receiving a valid store reply.
      if ((input as {operationRef:string}).operationRef === route) cancel.abort();
      return result;
    };
    const turn = ["price", "Price of the second one?"] as const;
    await assert.rejects(ask(...turn, cancel.signal), /tool call aborted/);
    assert.equal(afterCancel, 0);
    Object.assign(f.sdk, {request, status, operations});
    f.generations[0]++;
    f.addShopping("");
    f.legacy("");
    f.legacyConnection(0);
    const resumed = await dshAsk(t, f.service(), flowId);
    assert.equal((await resumed(...turn)).error?.code, "STORE_BINDING_MISMATCH");
    assert.equal((await resumed("new", "What about the first?")).error?.code, "STORE_BINDING_MISMATCH");
    assert.equal(f.history.length, 1);
    f.generations[0]++;
    if (source === "context") f.addShopping("original");
    else {
      f.legacy("original");
      f.legacyConnection(1);
    }
    assert((await resumed(...turn)).answer);
    assert.deepEqual(f.history[1]?.body.conversation, {id:"server-1"});
  });
}

for (const via of ["follow-up", "lost retry", "reconnect"]) for (const duringList of [false, true]) {
  test("never pin a different discovery's first legacy connection on " + via + ", during list=" + duringList, async () => {
    const f = discoveryFixture();
    f.addShopping("");
    f.legacy("A");
    const connect = () => f.service().connect("topic", "first.example");
    const {flowId} = await connect();
    const ask = (id: string) => f.service().tool("topic", "frontvia_ask",
      {action:"ask", flowId, query:id === "first" ? "Show mugs" : "Which is cheapest?"}, id);
    if (via === "lost retry") {
      f.loseReceipt();
      await assert.rejects(ask("first"), {code:"PAP_REQUEST_UNCERTAIN"});
    } else await ask("first");
    const turn = via === "lost retry" ? "first" : "next";
    f.generations[0]++;
    f.legacyConnection(1);
    const {request} = f.sdk;
    f.sdk.request = async (input, signal) => {
      const route = (input as {operationRef:string}).operationRef;
      // Rediscover immediately after the store reply or after the SDK has
      // selected the list route but before it has read the connection.
      const change = () => {
        f.generations[0]++;
        f.legacy("B");
        f.legacyConnection(7);
      };
      if (duringList && route === "commerce.connections.list" && f.generations[0] === 2) change();
      const result = await request(input, signal);
      if (!duringList && route === "commerce.capabilities.get" && f.generations[0] === 2) change();
      return result;
    };
    await assert.rejects(via === "reconnect" ? connect() : ask(turn), {code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length, 1);
    f.generations[0]++;
    f.legacy("A");
    f.legacyConnection(1);
    assert.equal((await connect()).flowId, flowId);
    await ask(turn);
    if (via === "lost retry") {
      assert.equal(f.history[1]?.idempotencyKey, f.history[0]?.idempotencyKey);
      assert.deepEqual(f.history[1]?.body, f.history[0]?.body);
    } else assert.deepEqual(f.history[1]?.body.conversation, {id:"server-1"});
    assert.equal(f.history[1]?.expectedAskDiscoveryGeneration, f.generations[0]);
  });
}

for (const scenario of ["follow-up", "lost retry", "legacy list", "same store", "other company",
  "unstable", "cancel status", "cancel catalog", "cancel context"] as const) {
  test("Ask verifies the current discovery before sending: " + scenario, async t => {
    const f = discoveryFixture(), service = f.service();
    if (scenario === "legacy list") {
      f.addShopping("");
      f.legacy("original");
      f.legacyConnection(1);
    }
    const {flowId} = await service.connect("topic","first.example");
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    const sort = ["sort", "Sort by price"] as const;
    if (scenario === "lost retry") {
      f.loseReceipt();
      assert.equal((await ask(...sort)).error.code, "PAP_REQUEST_UNCERTAIN");
    }
    const count = f.history.length;
    const {request, status, operations} = f.sdk;
    let contexts = 0, catalogs = 0, readsAfterCancel = 0;
    const cancel = new AbortController();
    f.sdk.status = async () => {
      if (cancel.signal.aborted) readsAfterCancel++;
      if (scenario === "cancel status") cancel.abort();
      return status();
    };
    f.sdk.operations = async () => {
      if (cancel.signal.aborted) readsAfterCancel++;
      // The first catalog refreshes the tool, the second locates Store Context.
      if (scenario === "cancel catalog" && ++catalogs === 2) cancel.abort();
      return operations();
    };
    f.sdk.request = async (input, signal) => {
      if (cancel.signal.aborted) readsAfterCancel++;
      const result = await request(input, signal);
      const route = scenario === "legacy list" ? "commerce.connections.list" : "context:shop-1";
      if ((input as {operationRef:string}).operationRef === route && (++contexts === 1 || scenario === "unstable")) {
        // The old context has returned, but the next status already reports the change.
        f.generations[scenario === "other company" ? 1 : 0]++;
        if (scenario === "follow-up" || scenario === "lost retry") f.addShopping("replacement");
        if (scenario === "legacy list") f.legacy("replacement");
        if (scenario === "cancel context") cancel.abort();
      }
      return result;
    };
    if (scenario === "other company" || scenario === "same store") {
      assert((await ask(...sort)).answer);
      assert.equal(contexts, scenario === "other company" ? 1 : 2);
      assert.equal(f.history.length, count + 1);
    } else {
      if (scenario.startsWith("cancel")) {
        await assert.rejects(ask(...sort, cancel.signal), /tool call aborted/);
        assert.equal(readsAfterCancel, 0);
      } else {
        assert.equal((await ask(...sort)).error?.code, "STORE_BINDING_MISMATCH");
        if (scenario === "unstable") assert.equal(contexts, 2, "bounded metadata reads");
        if (scenario === "legacy list") f.legacy("original");
        else f.addShopping("original");
        f.generations[0]++;
      }
      assert.equal(f.history.length, count, "no Ask was sent using the old context");
      Object.assign(f.sdk, {request, status, operations});
      const resumed = await dshAsk(t, f.service(), flowId);
      assert((await resumed(...sort)).answer);
      if (scenario === "lost retry") {
        assert.equal(f.history.at(-1)!.idempotencyKey, f.history[1].idempotencyKey);
        assert.deepEqual(f.history.at(-1)!.body, f.history[1].body);
      }
    }
    const last = f.history.at(-1)!;
    assert.deepEqual(last.body, {query:sort[1],conversation:{id:"server-1"}});
    assert.equal(last.expectedAskDiscoveryGeneration, f.generations[0]);
  });
}

for (const atSdk of [false, true]) test("Ask holds the store discovery through PAP handoff, at SDK=" + atSdk, async t => {
  const f = discoveryFixture(), service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const ask = await dshAsk(t, service, flowId);
  assert((await ask("show", "Show mugs")).answer);
  const binding = service.pap.askBinding!.bind(service.pap);
  const {request} = f.sdk;
  let handoffs = 0;
  service.pap.askBinding = async (...args) => {
    const result = await binding(...args);
    if (!atSdk) f.generations[0] = 2;
    return result;
  };
  f.sdk.request = async (input, signal) => {
    const send = input as {operationRef:string;expectedAskDiscoveryGeneration?:number};
    if (send.operationRef === "ask:shop-1") {
      handoffs++;
      if (atSdk) f.generations[0] = 2;
      if (send.expectedAskDiscoveryGeneration === 1 && f.generations[0] === 2)
        return {ok:false,error:{code:"state_conflict",phase:"prepare",businessRequest:"not_sent"}};
    }
    return request(input, signal);
  };
  const sort = ["sort", "Sort by price"] as const;
  assert.equal((await ask(...sort)).error?.code, "PAP_STATE_CONFLICT");
  assert.equal(handoffs, atSdk ? 1 : 0);
  assert.equal(f.history.length, 1);
  const key = service.flow("topic", flowId).ask!.last!.idempotencyKey;
  const resumed = await dshAsk(t, f.service(), flowId);
  assert((await resumed(...sort)).answer);
  assert.equal(f.history[1].idempotencyKey, key);
  assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
});

test("Ask cannot retry after PAP switches the operation between two unchanged live sessions", async () => {
  const f = fixture();
  const service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const args = {action:"ask",flowId,query:"Any care instructions?"};
  await service.tool("topic","frontvia_ask",args,"one");
  f.switchBinding();
  const restart = f.service();
  await assert.rejects(restart.tool("topic","frontvia_ask",args,"one"),{code:"UCP_ASK_SESSION_CHANGED"});
  assert.equal(f.history.length,1);
  await restart.tool("topic","frontvia_ask",args,"two");
  assert.equal(f.history[1]!.body.conversation,undefined);
  assert.notEqual(f.history[0]!.idempotencyKey,f.history[1]!.idempotencyKey);
});

test("a known store conflict survives restart and subsequent loss of binding metadata", async () => {
  for (const change of ["legacy","addShopping"] as const) {
    for (const catalog of [false,true]) for (const viaAsk of [false,true]) {
      const f = fixture(true, catalog);
      f[change]("original");
      const service = f.service();
      const {flowId} = await service.connect("topic","first.example");
      const args = {action:"ask",flowId,query:"Which material?"};
      await service.tool("topic","frontvia_ask",args,"first");
      f[change]("replacement");
      const changed = f.service();
      await assert.rejects(viaAsk ? changed.tool("topic","frontvia_ask",args,"second") :
        changed.connect("topic","first.example"),{code:"STORE_BINDING_MISMATCH"});
      f[change]("");
      const restart = f.service();
      await assert.rejects(restart.connect("topic","first.example"),{code:"STORE_BINDING_MISMATCH"});
      for (const key of ["first","second"])
        await assert.rejects(restart.tool("topic","frontvia_ask",args,key),{code:"STORE_BINDING_MISMATCH"});
      assert.equal(f.history.length,1);
      f[change]("original");
      const restored = f.service();
      assert.equal((await restored.connect("topic","first.example")).flowId, flowId);
      await restored.tool("topic","frontvia_ask",args,"second");
      assert.deepEqual(f.history[1]!.body.conversation,{id:"server-1"});
      f[change]("");
      await f.service().tool("topic","frontvia_ask",args,"third");
      assert.equal(f.history.length,3);
    }
  }
});

test("Ask verifies a legacy connection against the current list with or without UCP catalog", async () => {
  for (const catalog of [false,true]) {
    const f = fixture(true, catalog);
    f.legacy("original");
    f.legacyConnection(1);
    const service = f.service();
    const {flowId} = await service.connect("topic","first.example");
    const args = {action:"ask",flowId,query:"Which material?"};
    await service.tool("topic","frontvia_ask",args,"first");
    f.legacyConnection(2);
    await assert.rejects(service.tool("topic","frontvia_ask",args,"next"),{code:"STORE_BINDING_MISMATCH"});
    f.legacyConnection(0);
    await assert.rejects(service.tool("topic","frontvia_ask",args,"next"),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length,1);
    f.legacyConnection(1);
    await service.tool("topic","frontvia_ask",args,"next");
    assert.deepEqual(f.history[1]!.body.conversation,{id:"server-1"});
  }
});

test("enabling and disabling Ask is visible without rediscovery or a restart", async () => {
  const f = fixture();
  f.block(true);
  const service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const args = {action:"ask",flowId,query:"What material?"};
  const status = async () => (await service.tool("topic","frontvia_connection",{action:"status"},"status"))
    .sites[0].description.methods.includes("ucp.ask");
  assert.equal(await status(), false);
  f.block(false);
  await service.tool("topic","frontvia_ask",args,"one");
  assert.equal(await status(), true);
  f.block(true);
  assert.equal(await status(), false);
  await assert.rejects(service.tool("topic","frontvia_ask",args,"two"),{code:"UCP_ASK_UNAVAILABLE"});
  assert.equal(f.history.length,1);
  f.block(false);
  assert.equal(await status(), true);
  await service.tool("topic","frontvia_ask",args,"two");
  assert.equal(f.history.length,2);
});

test("a store verified by another chat supersedes the old store even after shopping disappears", async () => {
  for (const bind of ["legacy","addShopping"] as const) {
    for (const catalog of [false,true]) {
      const f = fixture(true, catalog);
      f[bind]("original");
      const service = f.service();
      const {flowId} = await service.connect("old","first.example");
      const args = {action:"ask",flowId,query:"Which material?"};
      await service.tool("old","frontvia_ask",args,"initial");
      f.saved.get("flow:"+flowId).cart = {id:"keep"};
      f[bind]("replacement");
      const other = await service.connect("new","first.example");
      assert.equal(other.capabilities.store_id, "replacement");
      f[bind]("");
      const restart = f.service();
      await assert.rejects(restart.connect("old","first.example"), {code:"STORE_BINDING_MISMATCH"});
      for (const key of ["initial","follow"])
        await assert.rejects(restart.tool("old","frontvia_ask",args,key), {code:"STORE_BINDING_MISMATCH"});
      assert.equal(f.history.length, 1);
      await restart.tool("new","frontvia_ask",{...args,flowId:other.flowId},"different");
      assert.equal(f.history[1]?.body.conversation, undefined);
      f[bind]("original");
      await restart.tool("old","frontvia_ask",args,"follow");
      assert.deepEqual(f.history[2]?.body.conversation, {id:"server-1"});
      assert.equal(restart.flow("old",flowId).cart.id, "keep");
    }
  }
});

test("a chat can ask through a temporary shopping upgrade without a manual reconnect", async () => {
  for (const bind of ["legacy","addShopping"] as const) {
    const f = fixture(true,false);
    const service = f.service();
    const {flowId} = await service.connect("topic","first.example");
    const args = {action:"ask",flowId,query:"What material?"};
    await service.tool("topic","frontvia_ask",args,"initial");
    f[bind]("physical");
    await service.tool("topic","frontvia_ask",args,"during");
    assert.equal(service.flow("topic",flowId).storeId, "physical");
    f[bind]("");
    const restart = f.service();
    assert.equal((await restart.connect("topic","first.example")).flowId,flowId);
    await restart.tool("topic","frontvia_ask",args,"after");
    assert.deepEqual(f.history.map(x=>x.body.conversation),[undefined,{id:"server-1"},{id:"server-2"}]);
    f[bind]("replacement");
    await assert.rejects(restart.tool("topic","frontvia_ask",args,"changed"),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length,3);
  }
});

test("an Ask-only chat cannot follow two successive stores discovered elsewhere", async () => {
  const f = fixture(true,false);
  const service = f.service();
  const {flowId} = await service.connect("initial","first.example");
  const args = {action:"ask",flowId,query:"Which material?"};
  await service.tool("initial","frontvia_ask",args,"first");
  f.addShopping("original");
  await service.connect("other","first.example");
  f.addShopping("replacement");
  await service.connect("third","first.example");
  const restart = f.service();
  await assert.rejects(restart.tool("initial","frontvia_ask",args,"second"),{code:"STORE_BINDING_MISMATCH"});
  await assert.rejects(restart.connect("initial","first.example"),{code:"STORE_BINDING_MISMATCH"});
  f.addShopping("");
  await assert.rejects(restart.tool("initial","frontvia_ask",args,"second"),{code:"STORE_BINDING_MISMATCH"});
  assert.equal(f.history.length,1);
});

test("legacy connection generations learned by another chat survive withdrawal", async () => {
  const f = fixture(true,true);
  f.legacy("original");
  f.legacyConnection(1);
  const service = f.service();
  const {flowId} = await service.connect("initial","first.example");
  const args = {action:"ask",flowId,query:"Which material?"};
  await service.tool("initial","frontvia_ask",args,"first");
  f.legacyConnection(2);
  await service.connect("next","first.example");
  f.legacy("");
  f.legacyConnection(0);
  await assert.rejects(f.service().tool("initial","frontvia_ask",args,"second"),{code:"STORE_BINDING_MISMATCH"});
  assert.equal(f.history.length,1);
});

test("an invalid legacy store cannot replace a temporary Ask binding", async () => {
  const f = fixture(true,false);
  const service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const args = {action:"ask",flowId,query:"What material?"};
  await service.tool("topic","frontvia_ask",args,"first");
  f.legacy("invalid/store");
  await assert.rejects(service.tool("topic","frontvia_ask",args,"second"),{code:"STORE_BINDING_MISMATCH"});
  assert.equal(f.history.length,1);
  assert.equal(service.flow("topic",flowId).storeId,"shop-1");
  f.legacy("physical");
  await service.tool("topic","frontvia_ask",args,"second");
  assert.deepEqual(f.history[1]?.body.conversation,{id:"server-1"});
});

test("catalog-only chats cannot adopt a replacement legacy store on reconnect", async () => {
  for (const viaConnect of [true,false]) {
    const f = fixture(true,true);
    const service = f.service();
    const {flowId} = await service.connect("old","first.example");
    const args = {action:"ask",flowId,query:"What material?"};
    await service.tool("old","frontvia_ask",args,"first");
    f.legacy("original");
    await service.connect("other","first.example");
    f.legacy("replacement");
    await service.connect("new","first.example");
    const restored = f.service();
    await assert.rejects(viaConnect ? restored.connect("old","first.example") :
      restored.tool("old","frontvia_ask",args,"second"), {code:"STORE_BINDING_MISMATCH"});
    assert.equal(restored.flow("old",flowId).storeId,"shop-1");
    assert.equal(f.history.length,1);
    f.legacy("original");
    await restored.connect("old","first.example");
    await restored.tool("old","frontvia_ask",args,"second");
    assert.deepEqual(f.history[1]?.body.conversation,{id:"server-1"});
  }
});

test("an advertised legacy metadata failure cannot downgrade an existing binding to catalog-only", async () => {
  const f = fixture(true,true);
  f.legacy("physical");
  const service = f.service();
  const {flowId} = await service.connect("topic","first.example");
  const args = {action:"ask",flowId,query:"Which material?"};
  await service.tool("topic","frontvia_ask",args,"first");
  for (const invalid of [{error:{code:-1}},{result:{}},{result:{data:{methods:[]}}},
      {result:{data:{store_id:"physical"}}},{result:{data:{store_id:"physical",methods:{}}}},
      {error:{code:-1},result:{data:{store_id:"physical",methods:[]}}}]) {
    f.metadata(invalid);
    const restart = f.service();
    await assert.rejects(restart.tool("topic","frontvia_ask",args,"second"),{code:"STORE_BINDING_MISMATCH"});
    await assert.rejects(restart.connect("topic","first.example"),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(restart.flow("topic",flowId).storeId,"physical");
    assert.equal(f.history.length,1);
  }
  f.metadata();
  f.legacy("");
  await f.service().tool("topic","frontvia_ask",args,"second");
  assert.deepEqual(f.history[1]?.body.conversation,{id:"server-1"});
});

for (const catalog of [false,true]) for (const retry of [false,true]) test(
  'Ask pins a late connection before dispatch, catalog='+catalog+' retry='+retry, async () => {
    const f = fixture(true,catalog);
    f.legacy("physical");
    const {flowId} = await f.service().connect("topic","first.example");
    const ask = (id:string) => f.service().tool("topic","frontvia_ask",
      {action:"ask",flowId,query:"Which material?"},id);
    f.legacyConnection(1);
    if (retry) {
      f.loseReceipt();
      await assert.rejects(ask("first"),{code:"PAP_REQUEST_UNCERTAIN"});
    } else await ask("first");
    const turn = retry ? "first" : "next";
    f.legacyConnection(2);
    await assert.rejects(ask(turn),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length,1);
    f.legacyConnection(1);
    await ask(turn);
    if (retry) assert.deepEqual(f.history[1],f.history[0]);
    else assert.deepEqual(f.history[1]?.body.conversation,{id:"server-1"});
  });

for (const catalog of [false, true]) for (const lost of [false, true]) test(
  'temporary Ask pins the shared generation across restarts, catalog='+catalog+' lost='+lost, async () => {
    const f = fixture(true, catalog);
    const shop = "first.example";
    f.legacy("physical");
    f.legacyConnection(1);
    await f.service().connect("A",shop);
    f.legacy("");
    f.legacyConnection(0);
    const {flowId} = await f.service().connect("B",shop);
    const ask = (id:string) => f.service().tool("B","frontvia_ask",
      {action:"ask",flowId,query:"Material?"},id);
    if (lost) {
      f.loseReceipt();
      await assert.rejects(ask("first"),{code:"PAP_REQUEST_UNCERTAIN"});
    } else await ask("first");
    f.legacy("physical");
    f.legacyConnection(2);
    await f.service().connect("C",shop);
    const turn = lost ? "first" : "second";
    await assert.rejects(ask(turn),{code:"STORE_BINDING_MISMATCH"});
    await assert.rejects(f.service().connect("B",shop),{code:"STORE_BINDING_MISMATCH"});
    assert.equal(f.history.length,1);
    f.legacyConnection(1);
    if (!lost) await f.service().connect("B",shop);
    await ask(turn);
    if (lost) assert.deepEqual(f.history[1],f.history[0]);
    else assert.deepEqual(f.history[1]?.body.conversation,{id:"server-1"});
  });

for (const catalog of [false, true]) for (const lost of [false, true]) {
  for (const replaced of [false,true]) test(
    'Ask cannot skip the first generation, catalog='+catalog+' lost='+lost+' replaced='+replaced, async () => {
    const f = fixture(true, catalog);
    const site = 'first.example';
    if (replaced) {
      f.legacy('previous');
      f.legacyConnection(7);
      await f.service().connect('previous',site);
      f.legacy('physical');
      f.legacyConnection(0);
    }
    const {flowId} = await f.service().connect('initial', site);
    const ask = (callId:string) => f.service().tool('initial', 'frontvia_ask',
      {action:'ask',flowId,query:'Material?'}, callId);
    if (lost) {
      f.loseReceipt();
      await assert.rejects(ask('first'), {code:'PAP_REQUEST_UNCERTAIN'});
    } else await ask('first');
    f.legacy('physical');
    f.legacyConnection(1);
    await f.service().connect('A', site);
    f.legacyConnection(2);
    await f.service().connect('B', site);
    const turn = lost ? 'first' : 'second';
    await assert.rejects(f.service().connect('initial',site), {code:'STORE_BINDING_MISMATCH'});
    await assert.rejects(ask(turn), {code:'STORE_BINDING_MISMATCH'});
    f.legacy('');
    f.legacyConnection(0);
    await assert.rejects(ask(turn), {code:'STORE_BINDING_MISMATCH'});
    assert.equal(f.history.length,1);
    f.legacy('physical');
    f.legacyConnection(1);
    await ask(turn);
    if (lost) assert.deepEqual(f.history[1],f.history[0]);
    else assert.deepEqual(f.history[1]?.body.conversation,{id:'server-1'});
  });

  test('Ask keeps the shared generation while only connections.list is withdrawn, catalog='+catalog+' lost='+lost, async () => {
    const f = fixture(true, catalog);
    const site = 'first.example';
    f.legacy('physical');
    f.legacyConnection(1);
    await f.service().connect('A', site);
    f.legacyConnection(0);
    const {flowId} = await f.service().connect('B', site);
    const ask = (callId:string) => f.service().tool('B', 'frontvia_ask',
      {action:'ask',flowId,query:'Material?'}, callId);
    if (lost) {
      f.loseReceipt();
      await assert.rejects(ask('first'), {code:'PAP_REQUEST_UNCERTAIN'});
    } else await ask('first');
    await ask(lost ? 'first' : 'second');
    if (lost) assert.deepEqual(f.history[1],f.history[0]);
    else assert.deepEqual(f.history[1]?.body.conversation,{id:'server-1'});
    assert.equal(f.saved.get(`flow:${flowId}`).connection,null);
    f.legacyConnection(2);
    await f.service().connect('C',site);
    f.legacyConnection(0);
    await assert.rejects(ask('third'), {code:'STORE_BINDING_MISMATCH'});
    assert.equal(f.history.length,2);
  });
}

for (const catalog of [false, true]) for (const lost of [false, true]) test(
  'Ask remembers each returning store’s latest generation without a live list, catalog='+catalog+' lost='+lost, async () => {
    const f = fixture(true, catalog);
    const site = 'first.example';
    const ask = (session:string, flowId:string, callId:string) => f.service().tool(session, 'frontvia_ask',
      {action:'ask',flowId,query:'Material?'}, callId);
    f.legacy('A');
    f.legacyConnection(1);
    const old = await f.service().connect('old',site);
    await ask('old',old.flowId,'first');
    f.legacyConnection(2);
    await f.service().connect('latest',site);
    f.legacy('B');
    f.legacyConnection(7);
    await f.service().connect('other',site);
    f.legacy('A');
    f.legacyConnection(0);
    const current = await f.service().connect('new',site);
    if (lost) {
      f.loseReceipt();
      await assert.rejects(ask('new',current.flowId,'one'),{code:'PAP_REQUEST_UNCERTAIN'});
    } else await ask('new',current.flowId,'one');
    await assert.rejects(ask('old',old.flowId,'again'),{code:'STORE_BINDING_MISMATCH'});
    await ask('new',current.flowId,lost?'one':'two');
    assert.equal(f.history.length,3);
    if (lost) assert.deepEqual(f.history[2],f.history[1]);
    else assert.deepEqual(f.history[2]?.body.conversation,{id:'server-2'});
    f.legacyConnection(3);
    await assert.rejects(ask('new',current.flowId,'three'),{code:'STORE_BINDING_MISMATCH'});
    assert.equal(f.history.length,3);
  });

async function interruptAfterMetadata(f: ReturnType<typeof discoveryFixture>, route: string,
    interruption: "cancel" | "status" | "operations", ask: Awaited<ReturnType<typeof dshAsk>>) {
  const {request, status, operations} = f.sdk;
  const cancel = new AbortController();
  let received = false;
  f.sdk.request = async (input, signal) => {
    const result = await request(input, signal);
    if ((input as {operationRef:string}).operationRef === route) {
      assert(result.ok);
      received = true;
      if (interruption === "cancel") cancel.abort();
      if (interruption === "operations") f.generations[0]++;
    }
    return result;
  };
  const unavailable = {ok:false, error:{code:"provider_unavailable"}} as const;
  f.sdk.status = async () => received && interruption === "status" ? unavailable : status();
  f.sdk.operations = async () => received && interruption === "operations" ? unavailable : operations();
  const turn = ["price", "Price of the second mug?"] as const;
  if (interruption === "cancel") await assert.rejects(ask(...turn, cancel.signal), /tool call aborted/);
  else assert.equal((await ask(...turn)).error?.code, "PAP_PROVIDER_UNAVAILABLE");
  assert(received);
  assert.equal(f.history.length, 1);
  Object.assign(f.sdk, {request, status, operations});
  return turn;
}

for (const interrupted of ["cancel", "status", "operations"] as const) {
  test("a returning store keeps its own interrupted connection conflict: " + interrupted, async t => {
    const f = discoveryFixture();
    const dir = mkdtempSync(join(tmpdir(), "customer-ask-"));
    const db = join(dir, "profile.db"), key = randomBytes(32).toString("base64url");
    let vault = new Vault(db, key);
    t.after(() => { vault.close(); rmSync(dir, {recursive:true, force:true}); });
    f.addShopping("");
    f.legacy("B");
    const connect = (chat:string) => f.service(vault).connect(chat, "first.example");
    const {flowId} = await connect("topic");
    // B first advertises the list during Ask. No shopping connection is bound.
    f.generations[0]++;
    f.legacyConnection(1);
    const ask = await dshAsk(t, f.service(vault), flowId);
    assert((await ask("show", "Show mugs")).answer);
    f.generations[0]++;
    f.legacy("A");
    f.legacyConnection(7);
    await connect("other");
    f.generations[0]++;
    f.legacy("B");
    f.legacyConnection(2);
    const turn = await interruptAfterMetadata(f, "commerce.connections.list", interrupted, ask);
    vault.close();
    vault = new Vault(db, key);
    f.generations[0]++;
    f.legacyConnection(0);
    const resumed = await dshAsk(t, f.service(vault), flowId);
    assert.equal((await resumed(...turn)).error?.code, "STORE_BINDING_MISMATCH");
    await assert.rejects(connect("topic"), {code:"STORE_BINDING_MISMATCH"});
    f.legacy("");
    f.generations[0]++;
    assert.equal((await resumed("new", "And the first?")).error?.code, "STORE_BINDING_MISMATCH");
    assert.equal(f.history.length, 1);
    f.generations[0]++;
    f.legacy("B");
    f.legacyConnection(1);
    assert.equal((await connect("topic")).flowId, flowId);
    assert((await resumed(...turn)).answer);
    assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
  });
}

for (const check of ["status", "operations"] as const) for (const changed of [true, false]) {
  test("an interrupted PAP postcheck retains only conflicting Store Context: " + check + " changed=" + changed, async t => {
    const f = discoveryFixture();
    const {flowId} = await f.service().connect("topic","first.example");
    const ask = await dshAsk(t, f.service(), flowId);
    assert((await ask("show", "Show mugs")).answer);
    f.generations[0]++;
    if (changed) f.addShopping("replacement");
    const turn = await interruptAfterMetadata(f, "context:shop-1", check, ask);
    f.generations[0]++;
    f.addShopping("");
    const resumed = await dshAsk(t, f.service(), flowId);
    if (changed) {
      assert.equal((await resumed(...turn)).error?.code, "STORE_BINDING_MISMATCH");
      await assert.rejects(f.service().connect("topic","first.example"), {code:"STORE_BINDING_MISMATCH"});
      assert.equal(f.history.length, 1);
      f.addShopping("original");
      f.generations[0]++;
    }
    assert((await resumed(...turn)).answer);
    assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
  });
}

// Pause at the operation lookup between the initial store check and the PAP
// handoff. Another chat on the same site may learn a new binding in this gap.
for (const change of ["store", "generation", "unchanged"] as const) {
  test("Ask checks the last shopping observation before the SDK handoff: " + change, async t => {
    const f = discoveryFixture();
    const {flowId} = await f.service().connect("topic", "first.example");
    const other = await f.service().connect("other", "first.example");
    const service = f.service();
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    const {request, operations} = f.sdk;
    let interleaved = false;
    f.sdk.request = async (input, signal) => {
      const route = (input as {operationRef:string}).operationRef;
      if (route === "search:shop-1")
        return {ok:true, value:{status:200, body:{ucp:{version,status:"success"}, products:[]}}};
      const result = await request(input, signal);
      if (interleaved && change === "generation" && route === "context:shop-1" && result.ok)
        (result.value as {body:{connection:{generation:number}}}).body.connection.generation = 2;
      return result;
    };
    f.sdk.operations = async () => {
      if (!interleaved && f.saved.get("flow:"+flowId).ask.last.callId === "price") {
        interleaved = true;
        if (change === "store") f.addShopping("replacement");
        const browse = service.tool("other","frontvia_products",{action:"browse",flowId:other.flowId},randomUUID());
        if (change === "unchanged") await browse;
        else await assert.rejects(browse, {
          code: change === "store" ? "STORE_BINDING_MISMATCH" : "CONNECTION_GENERATION_CHANGED",
        });
      }
      return operations();
    };
    const next = () => ask("price", "Price of the second mug?");
    const answer = await next();
    assert(interleaved);
    if (change !== "unchanged") {
      assert.equal(answer.error?.code, "STORE_BINDING_MISMATCH");
      assert.equal(f.history.length, 1, "the old conversation must not reach PAP");
      f.addShopping("original");
      Object.assign(f.sdk, {operations, request});
      assert((await next()).answer);
    } else assert(answer.answer);
    assert.equal(f.history.length, 2);
    assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
  });
}

for (const change of ["observed", "withdrawn", "unobserved", "during dispatch", "lost response", "unchanged"] as const) {
  test("cart creation checks the live legacy connection before the SDK handoff: " + change, async t => {
    const f = discoveryFixture();
    f.addShopping("");
    f.legacy("physical");
    f.legacyConnection(1);
    const {request, operations} = f.sdk;
    const creates: unknown[] = [];
    let interleaved = false;
    f.sdk.operations = async () => {
      const result = await operations();
      assert(result.ok && Array.isArray(result.value));
      for (const id of ["create_cart", "get_cart"])
        result.value.push({operationRef:id, operationId:id, companyRef:"shop-1",
          channel:"ucp", method:id === "create_cart" ? "POST" : "GET"});
      if (!interleaved && change === "during dispatch" && f.saved.get("flow:"+flowId)?.pending) {
        interleaved = true;
        f.legacyConnection(2);
        await assert.rejects(service.tool("other","frontvia_ask",
          {action:"ask",flowId:other.flowId,query:"Any mugs?"},randomUUID()), {code:"STORE_BINDING_MISMATCH"});
      }
      return result;
    };
    f.sdk.request = async (input, signal) => {
      const route = (input as {operationRef:string}).operationRef;
      if (route === "create_cart" || route === "get_cart") {
        if (route === "create_cart") {
          creates.push(structuredClone(input));
          if (change === "lost response" && creates.length === 1)
            return {ok:false,error:{code:"request_uncertain",businessRequest:"unknown"}};
        }
        return {ok:true,value:{status:200,etag:'"v1"',body:{ucp:{version},id:"cart-1",currency:"USD",
          line_items:[{id:"line-1",item:{id:"variant-1",title:"Mug",price:1250},quantity:1,
            totals:[{type:"subtotal",amount:1250},{type:"total",amount:1250}]}],
          totals:[{type:"subtotal",amount:1250},{type:"total",amount:1250}]}}};
      }
      const result = await request(input, signal);
      if (route === "commerce.capabilities.get" && result.ok)
        (result.value as {body:{result:{data:Record<string,unknown>}}}).body.result.data.default_context =
          {country:"US",currency:"USD",locale:"en-US"};
      return result;
    };
    const service = f.service();
    let flowId = "";
    const other = await service.connect("other","first.example");
    flowId = (await service.connect("topic","first.example")).flowId;
    const ask = await dshAsk(t,service,flowId);
    assert((await ask("show","Show mugs")).answer);
    const add = () => service.tool("topic","frontvia_cart",
      {action:"add",flowId,variant_id:"variant-1",quantity:1},"add");
    if (change === "lost response") {
      await assert.rejects(add(), {code:"PAP_REQUEST_UNCERTAIN"});
      const pending = service.flow("topic",flowId).pending;
      assert(pending);
      f.legacyConnection(2);
      await assert.rejects(service.retryCart("topic",flowId), {code:"STORE_BINDING_MISMATCH"});
      assert.equal(creates.length, 1);
      assert.equal(service.flow("topic",flowId).pending, pending);
      f.legacyConnection(1);
      const result = await service.retryCart("topic",flowId);
      assert.equal(result.cart.id, "cart-1");
      assert.equal(result.pending, false);
      assert.equal(creates.length, 2);
      assert.deepEqual(creates[1],creates[0]);
      return;
    }
    if (change !== "unchanged") {
      if (change !== "during dispatch") f.legacyConnection(2);
      if (change === "observed" || change === "withdrawn")
        assert.equal((await ask("price","Price?")).error?.code,"STORE_BINDING_MISMATCH");
      if (change === "withdrawn") f.legacyConnection(0);
      await assert.rejects(add(), {code:"STORE_BINDING_MISMATCH"});
      if (change === "during dispatch") assert(interleaved);
      assert.equal(creates.length, 0);
      assert.equal(service.flow("topic",flowId).pending, undefined);
      assert.equal(service.flow("topic",flowId).cart, undefined);
      f.legacyConnection(1);
    }
    await add();
    assert.equal(creates.length, 1);
    assert.equal(service.flow("topic",flowId).cart?.id, "cart-1");
    assert.equal(service.flow("topic",flowId).connection.generation, 1);
  });
}

for (const via of ["card", "tool"] as const) {
  test("shopping cannot bind a different generation after Ask adopts Store Context: " + via, async t => {
    const f = discoveryFixture();
    f.addShopping("");
    const {flowId} = await f.service().connect("topic","first.example");
    f.addShopping("original");
    f.generations[0]++;
    const service = f.service();
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    assert.equal(service.flow("topic",flowId).connection, null);
    const {request} = f.sdk;
    let generation = 2, searches = 0;
    f.sdk.request = async (input, signal) => {
      const route = (input as {operationRef:string}).operationRef;
      if (route === "search:shop-1") {
        searches++;
        return {ok:true, value:{status:200, body:{ucp:{version, status:"success"}, products:[]}}};
      }
      const result = await request(input, signal);
      if (route === "context:shop-1" && result.ok)
        (result.value as {body:{connection:{generation:number}}}).body.connection.generation = generation;
      return result;
    };
    f.generations[0]++;
    await service.pap.refresh?.(true);
    const browse = () => via === "card"
      ? service.shopping("topic", flowId, {intent:{action:"browse"}, actionId:randomUUID()})
      : service.tool("topic","frontvia_products",{action:"browse",flowId},randomUUID());
    await assert.rejects(browse(), {code:"STORE_BINDING_MISMATCH"});
    assert.equal(service.flow("topic",flowId).connection, null);
    assert.equal(searches, 0);
    await assert.rejects(f.service().connect("topic","first.example"), {code:"STORE_BINDING_MISMATCH"});
    // Restore the original binding without changing the PAP catalog or waiting for cache expiry.
    generation = 1;
    await browse();
    assert.equal(searches, 1);
    assert.equal(service.flow("topic",flowId).connection.generation, 1);
    const resumed = await dshAsk(t, f.service(), flowId);
    assert((await resumed("price", "Price of the second mug?")).answer);
    assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
  });
}
// A metadata response can reach Customer after another chat has already
// observed a new binding, even when PAP did not need to rediscover the site.
function pauseStoreReply(f: ReturnType<typeof discoveryFixture>, route: string, observe: () => Promise<void>) {
  const {request, status} = f.sdk;
  let waiting = false, paused = false;
  f.sdk.request = async (input, signal) => {
    const result = await request(input, signal);
    if (!paused && (input as {operationRef:string}).operationRef === route) waiting = true;
    return result;
  };
  f.sdk.status = async () => {
    const result = await status();
    if (waiting) {
      waiting = false;
      paused = true;
      await observe();
    }
    return result;
  };
  return () => { assert(paused); Object.assign(f.sdk, {request, status}); };
}

for (const change of ["store", "generation", "interrupted", "conflicting reply", "unchanged"] as const) {
  test("a delayed Store Context cannot overwrite another chat's observation: " + change, async t => {
    const f = discoveryFixture();
    const {flowId} = await f.service().connect("topic", "first.example");
    const other = await f.service().connect("other", "first.example");
    const service = f.service();
    const ask = await dshAsk(t, service, flowId);
    assert((await ask("show", "Show mugs")).answer);
    const {request, status} = f.sdk;
    let generation = change === "conflicting reply" ? 2 : 1, interrupt = false;
    f.sdk.request = async (input, signal) => {
      const route = (input as {operationRef:string}).operationRef;
      if (route === "search:shop-1")
        return {ok:true, value:{status:200, body:{ucp:{version,status:"success"}, products:[]}}};
      const result = await request(input, signal);
      if (route === "context:shop-1" && result.ok) {
        (result.value as {body:{connection:{generation:number}}}).body.connection.generation = generation;
        interrupt = generation === 2 && change === "interrupted";
      }
      return result;
    };
    f.sdk.status = () => interrupt ? Promise.resolve({ok:false, error:{code:"provider_unavailable"}} as const) : status();
    const restore = pauseStoreReply(f, "context:shop-1", async () => {
      if (change === "store") f.addShopping("replacement");
      if (change === "generation" || change === "interrupted") generation = 2;
      // A newer read can also confirm G1 just before a conflicting G2
      // response arrives. Neither result alone proves that G1 is current.
      if (change === "conflicting reply") generation = 1;
      const browse = service.tool("other","frontvia_products",{action:"browse",flowId:other.flowId}, randomUUID());
      if (change === "unchanged" || change === "conflicting reply") await browse;
      else await assert.rejects(browse, {code: change === "store" ? "STORE_BINDING_MISMATCH" :
        change === "interrupted" ? "PAP_PROVIDER_UNAVAILABLE" : "CONNECTION_GENERATION_CHANGED"});
      interrupt = false;
      if (change === "interrupted") await service.pap.refresh?.();
    });
    const turn = ["price", "Price of the second mug?"] as const;
    const reply = await ask(...turn);
    restore();
    if (change === "unchanged") assert(reply.answer);
    else {
      assert.equal(reply.error?.code, "STORE_BINDING_MISMATCH");
      assert.equal(f.history.length, 1);
      Object.assign(f.sdk, {request, status});
      f.addShopping("");
      const resumed = await dshAsk(t, f.service(), flowId);
      assert.equal((await resumed(...turn)).error?.code, "STORE_BINDING_MISMATCH");
      assert.equal(f.history.length, 1, "withdrawal does not validate the old observation");
      f.addShopping("original");
      f.generations[0]++;
      assert((await resumed(...turn)).answer);
    }
    assert.equal(f.history.length, 2);
    assert.deepEqual(f.history[1].body.conversation, {id:"server-1"});
  });
}

test("a delayed connections.list cannot replace the generation observed by Ask before cart creation", async t => {
  const f = discoveryFixture();
  f.addShopping("");
  f.legacy("physical");
  f.legacyConnection(1);
  const {request, operations} = f.sdk;
  const creates: unknown[] = [];
  f.sdk.operations = async () => {
    const result = await operations();
    assert(result.ok && Array.isArray(result.value));
    for (const id of ["create_cart", "get_cart"])
      result.value.push({operationRef:id,operationId:id,companyRef:"shop-1",channel:"ucp",method:id === "create_cart" ? "POST" : "GET"});
    return result;
  };
  f.sdk.request = async (input, signal) => {
    const route = (input as {operationRef:string}).operationRef;
    if (route === "create_cart") {
      creates.push(structuredClone(input));
      return {ok:false,error:{code:"request_uncertain",businessRequest:"unknown"}};
    }
    const result = await request(input, signal);
    if (route === "commerce.capabilities.get" && result.ok)
      (result.value as {body:{result:{data:Record<string,unknown>}}}).body.result.data.default_context =
        {country:"US",currency:"USD",locale:"en-US"};
    return result;
  };
  const service = f.service();
  const other = await service.connect("other","first.example");
  const {flowId} = await service.connect("topic","first.example");
  const ask = await dshAsk(t, service, flowId);
  assert((await ask("show","Show mugs")).answer);
  const restore = pauseStoreReply(f,"commerce.connections.list",async () => {
    f.legacyConnection(2);
    await assert.rejects(service.tool("other","frontvia_ask",{action:"ask",flowId:other.flowId,query:"Any mugs?"},randomUUID()),
      {code:"STORE_BINDING_MISMATCH"});
  });
  const add = () => service.tool("topic","frontvia_cart",{action:"add",flowId,variant_id:"variant-1",quantity:1},"add");
  await assert.rejects(add(), {code:"STORE_BINDING_MISMATCH"});
  restore();
  assert.equal(creates.length, 0);
  assert.equal(service.flow("topic",flowId).pending, undefined);
  f.legacyConnection(0);
  assert.equal((await ask("price","Price?")).error?.code, "STORE_BINDING_MISMATCH");
  assert.equal(f.history.length, 1);
  f.legacyConnection(1);
  await service.pap.refresh?.(true);
  await assert.rejects(add(), {code:"PAP_REQUEST_UNCERTAIN"});
  assert.equal(creates.length, 1);
  assert(service.flow("topic",flowId).pending);
});
