import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "mocha";
import { createMessageConnection, MessageConnection, StreamMessageReader, StreamMessageWriter, ResponseError } from "vscode-jsonrpc/node";
import { CopilotCompletionProvider } from "../src/copilot/completion-provider";
import { CopilotAuth } from "../src/copilot/auth";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail("Timed out waiting for protocol event");
}
function fixture(transport?: ConstructorParameters<typeof CopilotCompletionProvider>[3]) {
  const a = new PassThrough(), b = new PassThrough();
  const rpc = createMessageConnection(new StreamMessageReader(a), new StreamMessageWriter(b));
  const peer = createMessageConnection(new StreamMessageReader(b), new StreamMessageWriter(a));
  const calls: { method: string; params: any }[] = [];
  peer.onNotification((method, params) => { calls.push({ method, params }); });
  peer.onRequest("textDocument/inlineCompletion", params => {
    calls.push({ method: "textDocument/inlineCompletion", params });
    return { items: [{ insertText: "next", range: { start: params.position, end: params.position } }] };
  });
  let ready = true;
  let formatting = { tabSize: 4, insertSpaces: false };
  const provider = new CopilotCompletionProvider(() => ready ? rpc : undefined, () => formatting, undefined, transport);
  rpc.listen(); peer.listen();
  cleanups.push(() => { rpc.dispose(); peer.dispose(); });
  return { rpc, peer, provider, calls, setReady(value: boolean) { ready = value; }, setFormatting(value: typeof formatting) { formatting = value; } };
}
const signal = () => new AbortController().signal;
const inline = "textDocument/inlineCompletion";
const change = "textDocument/didChange";
const equation = { prefix: "Energy $E = ", suffix: "$" };

function holdMathRetry(f: ReturnType<typeof fixture>) {
  let release: (() => void) | undefined;
  let cancelled = false;
  f.peer.onRequest(inline, (params, token) => {
    f.calls.push({ method: inline, params });
    if (params.textDocument.version === 1) return { items: [] };
    token.onCancellationRequested(() => { cancelled = true; });
    return new Promise(resolve => {
      release = () => resolve({ items: [{ insertText: "mc^2$ prose", range: { start: params.position, end: params.position } }] });
    });
  });
  return {
    started: () => release !== undefined,
    cancelled: () => cancelled,
    release() { assert.ok(release); release(); },
  };
}

// Hold the first matching write. Optionally deliver it when released.
function holdNotification(rpc: MessageConnection, method: string, deliverOnSettle = false) {
  const send = rpc.sendNotification.bind(rpc);
  let settle: (() => void) | undefined;
  rpc.sendNotification = ((name: unknown, ...args: unknown[]) => {
    const deliver = () => Reflect.apply(send, rpc, [name, ...args]);
    if (name !== method || settle) return deliver();
    return new Promise<void>((resolve, reject) => {
      settle = () => { if (deliverOnSettle) void deliver().then(resolve, reject); else resolve(); };
    });
  }) as typeof rpc.sendNotification;
  return {
    started: () => settle !== undefined,
    settle() { assert.ok(settle); settle(); },
  };
}

describe("Copilot completion provider (real JSON-RPC, mock server)", () => {
  it("gates context on real auth state without suppressing document cleanup", async () => {
    const f = fixture();
    let ready = true;
    const auth = new CopilotAuth({ ready: () => ready, resetSession: async () => {},
      notice: () => {}, openUrl: async () => {}, showCode: () => ({ close() {} }) });
    cleanups.push(auth.attach(f.rpc));
    f.peer.onRequest("signOut", () => ({}));
    const provider = new CopilotCompletionProvider(() => f.rpc, () => ({ tabSize: 4, insertSpaces: true }), () => auth.canComplete);
    const context = { prefix: "private note", suffix: "" };
    const blocked = async () => {
      const before = f.calls.length;
      await provider.sync(context); await provider.focus();
      assert.equal(await provider.complete(context, signal()), null);
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(f.calls.length, before);
    };
    await blocked(); // Unknown credentials on startup.
    await f.peer.sendNotification("didChangeStatus", { kind: "Normal" });
    await until(() => auth.canComplete);
    assert.equal(await provider.complete(context, signal()), "next");
    ready = false; await blocked(); ready = true;
    await f.peer.sendNotification("didChangeStatus", { kind: "Error" });
    await until(() => !auth.canComplete); await blocked();
    await f.peer.sendNotification("didChangeStatus", { kind: "Normal" });
    await until(() => auth.canComplete);
    await auth.signOut(); await blocked();
    await provider.close();
    await until(() => f.calls.some(call => call.method === "textDocument/didClose"));
    assert.equal(f.calls.filter(call => call.method === "textDocument/didOpen").length, 1);
    assert.equal(f.calls.filter(call => call.method === "textDocument/inlineCompletion").length, 1);
  });

  it("rechecks permission before queued sync sends any context", async () => {
    const f = fixture();
    let enabled = true;
    const provider = new CopilotCompletionProvider(() => f.rpc, () => ({ tabSize: 4, insertSpaces: true }), () => enabled);
    const pending = provider.complete({ prefix: "not sent", suffix: "" }, signal());
    enabled = false;
    assert.equal(await pending, null);
    assert.deepEqual(f.calls, []);
    await provider.close();
  });

  it("opens, focuses, versions incremental changes, sends formatting, and closes", async () => {
    const f = fixture();
    assert.equal(await f.provider.complete({ prefix: "a", suffix: "" }, signal()), "next");
    assert.deepEqual(f.calls.map(c => c.method), ["textDocument/didOpen", "textDocument/didFocus", "textDocument/inlineCompletion"]);
    const uri = f.calls[0]!.params.textDocument.uri;
    assert.deepEqual(f.calls[0]!.params, { textDocument: { uri, languageId: "markdown", version: 1, text: "a" } });
    f.setFormatting({ tabSize: 2, insertSpaces: true });
    await f.provider.complete({ prefix: "abc", suffix: "" }, signal());
    assert.deepEqual(f.calls[3]!.params, { textDocument: { uri, version: 2 }, contentChanges: [{ range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, text: "bc" }] });
    assert.deepEqual(f.calls[5]!.params, { textDocument: { uri, version: 2 }, position: { line: 0, character: 3 }, context: { triggerKind: 2 }, formattingOptions: { tabSize: 2, insertSpaces: true } });
    await f.provider.complete({ prefix: "ab", suffix: "c" }, signal());
    assert.equal(f.calls.filter(c => c.method === "textDocument/didChange").length, 1);
    await f.provider.close();
    await until(() => f.calls.some(c => c.method === "textDocument/didClose"));
    assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), null);
  });
  it("sends cancellation and promptly ignores a late server response", async () => {
    const f = fixture();
    let release!: (response: unknown) => void;
    let cancelled = false;
    f.peer.onRequest("textDocument/inlineCompletion", (_params, token) => {
      token.onCancellationRequested(() => { cancelled = true; });
      return new Promise(resolve => { release = resolve; });
    });
    const controller = new AbortController();
    const result = f.provider.complete({ prefix: "", suffix: "" }, controller.signal);
    await until(() => !!release);
    controller.abort();
    assert.equal(await result, null);
    await until(() => cancelled); // vscode-jsonrpc maps token cancellation to $/cancelRequest.
    release({ items: [{ insertText: "late", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }] });
    f.peer.onRequest("textDocument/inlineCompletion", () => ({ items: [] }));
    assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), null);
  });
  it("skips pre-aborted requests and unavailable servers", async () => {
    const f = fixture();
    const controller = new AbortController(); controller.abort();
    assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, controller.signal), null);
    f.setReady(false);
    assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), null);
    assert.deepEqual(f.calls, []);
    f.setReady(true);
    assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), "next");
  });
  it("treats ServerCancelled and other errors as null, then recovers", async () => {
    const f = fixture();
    for (const code of [-32802, -32603]) {
      f.peer.onRequest("textDocument/inlineCompletion", () => { throw new ResponseError(code, "server error"); });
      assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), null);
    }
    for (const response of [null, {}, { items: [null] }, JSON.parse(readFileSync("tests/fixtures/copilot/empty-items.json", "utf8")).response]) {
      f.peer.onRequest("textDocument/inlineCompletion", () => response);
      assert.equal(await f.provider.complete({ prefix: "", suffix: "" }, signal()), null);
    }
  });
  it("isolates editor URIs and closes pending requests", async () => {
    const f = fixture();
    const second = new CopilotCompletionProvider(() => f.rpc, () => ({ tabSize: 2, insertSpaces: true }));
    await f.provider.complete({ prefix: "one", suffix: "" }, signal());
    await second.complete({ prefix: "two", suffix: "" }, signal());
    const opens = f.calls.filter(c => c.method === "textDocument/didOpen");
    assert.notEqual(opens[0]!.params.textDocument.uri, opens[1]!.params.textDocument.uri);
    let started = false, cancelled = false;
    let release!: () => void;
    f.peer.onRequest("textDocument/inlineCompletion", (_params, token) => {
      started = true;
      token.onCancellationRequested(() => { cancelled = true; });
      return new Promise(resolve => { release = () => resolve(null); });
    });
    const result = second.complete({ prefix: "two", suffix: "" }, signal());
    await until(() => started);
    await second.close();
    assert.equal(await result, null);
    await until(() => cancelled);
    release();
  });
  it("rejects a context superseded by sync before request dispatch", async () => {
    const f = fixture();
    const result = f.provider.complete({ prefix: "old", suffix: "" }, signal());
    await f.provider.sync({ prefix: "new document", suffix: "" });
    assert.equal(await result, null);
    assert.equal(f.calls.some(c => c.method === "textDocument/inlineCompletion"), false);
  });
  it("does not let pre-aborted calls cancel valid work, but supersession does", async () => {
    const f = fixture();
    const pending: { release(value: unknown): void; cancelled: boolean }[] = [];
    f.peer.onRequest("textDocument/inlineCompletion", (_params, token) => {
      const entry = { release: (_value: unknown) => {}, cancelled: false };
      token.onCancellationRequested(() => { entry.cancelled = true; });
      return new Promise(resolve => { entry.release = resolve; pending.push(entry); });
    });
    const first = f.provider.complete({ prefix: "old", suffix: "" }, signal());
    await until(() => pending.length === 1);
    const aborted = new AbortController(); aborted.abort();
    assert.equal(await f.provider.complete({ prefix: "ignored", suffix: "" }, aborted.signal), null);
    assert.equal(pending[0]!.cancelled, false);
    const second = f.provider.complete({ prefix: "new", suffix: "" }, signal());
    assert.equal(await first, null);
    await until(() => pending.length === 2 && pending[0]!.cancelled);
    pending[0]!.release({ items: [] });
    pending[1]!.release({ items: [{ insertText: " valid", range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } } }] });
    assert.equal(await second, " valid");
  });
  it("reopens the document at version one after a connection replacement", async () => {
    const first = fixture(), second = fixture();
    let connection = first.rpc;
    const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 2, insertSpaces: true }));
    await provider.complete({ prefix: "a", suffix: "" }, signal());
    await provider.complete({ prefix: "ab", suffix: "" }, signal());
    connection = second.rpc;
    await provider.complete({ prefix: "abc", suffix: "" }, signal());
    assert.equal(second.calls[0]!.method, "textDocument/didOpen");
    assert.equal(second.calls[0]!.params.textDocument.version, 1);
    assert.equal(second.calls[0]!.params.textDocument.text, "abc");
    await provider.close();
  });
  it("does not focus a replacement document on behalf of an old completion", async () => {
    const first = fixture(), replacement = fixture();
    let connection = first.rpc;
    const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 2, insertSpaces: true }));
    const context = { prefix: "same text", suffix: "" };
    const oldOpen = holdNotification(first.rpc, "textDocument/didOpen");
    const oldCompletion = provider.complete(context, signal());
    await until(oldOpen.started);

    connection = replacement.rpc;
    await provider.sync(context);
    assert.equal(await oldCompletion, null);
    oldOpen.settle();
    await until(() => replacement.calls.length > 0);
    assert.deepEqual(replacement.calls.map(call => call.method), ["textDocument/didOpen"]);

    assert.equal(await provider.complete(context, signal()), "next");
    assert.deepEqual(replacement.calls.map(call => call.method), [
      "textDocument/didOpen", "textDocument/didFocus", "textDocument/inlineCompletion",
    ]);
    await provider.close();
  });

  it("invalidates a completion as soon as a newer sync starts, even when its write blocks", async () => {
    const f = fixture();
    let respond!: (value: unknown) => void;
    f.peer.onRequest("textDocument/inlineCompletion", () => new Promise(resolve => { respond = resolve; }));
    const pending = f.provider.complete({ prefix: "a", suffix: "" }, signal());
    await until(() => !!respond);
    const original = f.rpc.sendNotification.bind(f.rpc);
    let release!: () => void;
    f.rpc.sendNotification = ((method: string, ...args: unknown[]) => method === "textDocument/didChange"
      ? new Promise<void>(resolve => { release = resolve; }) : (original as any)(method, ...args)) as typeof f.rpc.sendNotification;
    const sync = f.provider.sync({ prefix: "b", suffix: "" });
    await until(() => !!release);
    respond({ items: [{ insertText: "stale", range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } } }] });
    assert.equal(await pending, null);
    release(); await sync;
    await f.provider.close();
  });

  it("ignores a response after an independent document change", async () => {
    const f = fixture();
    let release!: (value: unknown) => void;
    f.peer.onRequest("textDocument/inlineCompletion", () => new Promise(resolve => { release = resolve; }));
    const result = f.provider.complete({ prefix: "a", suffix: "" }, signal());
    await until(() => !!release);
    await f.provider.sync({ prefix: "b", suffix: "" });
    release({ items: [{ insertText: "stale", range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } } }] });
    assert.equal(await result, null);
  });
  for (const method of ["textDocument/didOpen", "textDocument/didChange", "textDocument/didFocus"]) {
    it(`retires a blocked ${method} write and recovers only on a replacement connection`, async () => {
      const first = fixture(), replacement = fixture();
      let connection = first.rpc;
      const stalled: MessageConnection[] = [];
      const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 2, insertSpaces: true }),
        () => true, { writeTimeoutMs: 20, onStalled: rpc => { stalled.push(rpc); } });
      if (method !== "textDocument/didOpen") await provider.complete({ prefix: "a", suffix: "" }, signal());
      const blockedWrite = holdNotification(first.rpc, method);
      assert.equal(await provider.complete({ prefix: "ab", suffix: "" }, signal()), null);
      assert.deepEqual(stalled, [first.rpc]);
      assert.equal(await provider.complete({ prefix: "not sent", suffix: "" }, signal()), null);

      connection = replacement.rpc;
      assert.equal(await provider.complete({ prefix: "replacement", suffix: "" }, signal()), "next");
      assert.equal(replacement.calls[0]!.params.textDocument.version, 1);
      blockedWrite.settle(); // Late settlement cannot overwrite the replacement snapshot.
      await provider.complete({ prefix: "replacement!", suffix: "" }, signal());
      assert.equal(replacement.calls.find(call => call.method === "textDocument/didChange")!.params.textDocument.version, 2);
      await provider.close();
    });
  }

  it("reports a blocked didClose write and leaves the provider closed", async () => {
    const first = fixture(), replacement = fixture();
    let connection = first.rpc;
    const stalled: MessageConnection[] = [];
    const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 2, insertSpaces: true }),
      () => true, { writeTimeoutMs: 20, onStalled: rpc => { stalled.push(rpc); } });
    await provider.complete({ prefix: "a", suffix: "" }, signal());
    const blockedClose = holdNotification(first.rpc, "textDocument/didClose");
    await provider.close();
    assert.deepEqual(stalled, [first.rpc]);
    blockedClose.settle();

    connection = replacement.rpc;
    assert.equal(await provider.complete({ prefix: "replacement", suffix: "" }, signal()), null);
    assert.deepEqual(replacement.calls, []);
  });

  it("bypasses a blocked old connection immediately and skips superseded queued context", async () => {
    const first = fixture(), second = fixture();
    let connection = first.rpc;
    const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 2, insertSpaces: true }));
    const original = first.rpc.sendNotification.bind(first.rpc);
    let release!: () => void;
    first.rpc.sendNotification = ((method: string, ...args: unknown[]) => method === "textDocument/didOpen"
      ? new Promise<void>(resolve => { release = resolve; }) : (original as any)(method, ...args)) as typeof first.rpc.sendNotification;
    const old = provider.complete({ prefix: "old", suffix: "" }, signal());
    await until(() => !!release);
    const superseded = provider.complete({ prefix: "must not send", suffix: "" }, signal());
    const latest = provider.complete({ prefix: "latest", suffix: "" }, signal());
    connection = second.rpc;
    assert.equal(await provider.complete({ prefix: "new connection", suffix: "" }, signal()), "next");
    assert.deepEqual(await Promise.all([old, superseded, latest]), [null, null, null]);
    release();
    await provider.close();
    assert.equal(first.calls.some(call => call.params?.textDocument?.text === "must not send"), false);
    assert.equal(second.calls[0]!.params.textDocument.text, "new connection");
  });

  it("preserves write order while dropping stale work behind a blocked write", async () => {
    const f = fixture();
    const original = f.rpc.sendNotification.bind(f.rpc);
    let release!: () => void;
    f.rpc.sendNotification = ((method: string, ...args: unknown[]) => method === "textDocument/didOpen"
      ? new Promise<void>(resolve => { release = () => { void (original as any)(method, ...args).then(resolve); }; })
      : (original as any)(method, ...args)) as typeof f.rpc.sendNotification;
    const first = f.provider.complete({ prefix: "first", suffix: "" }, signal());
    await until(() => !!release);
    const stale = f.provider.complete({ prefix: "stale", suffix: "" }, signal());
    const latest = f.provider.complete({ prefix: "latest", suffix: "" }, signal());
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(f.calls.length, 0);
    release();
    assert.deepEqual(await Promise.all([first, stale, latest]), [null, null, "next"]);
    const changes = f.calls.filter(call => call.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.params.textDocument.version, 2);
    // The unchanged suffix "st" is retained by the incremental replacement.
    assert.equal(changes[0]!.params.contentChanges[0].text, "late");
    await f.provider.close();
  });

  it("skips cancelled queued document context without retiring a healthy connection", async () => {
    const f = fixture();
    const pending = f.provider.complete({ prefix: "cancelled", suffix: "" }, signal());
    const latest = f.provider.complete({ prefix: "latest", suffix: "" }, signal());
    assert.equal(await pending, null);
    assert.equal(await latest, "next");
    assert.equal(f.calls.filter(call => call.method === "textDocument/didOpen").length, 1);
    assert.equal(f.calls[0]!.params.textDocument.text, "latest");
    await f.provider.close();
  });

  for (const closer of ["$", "$$"]) {
    it(`retries before a final ${closer} on the same URI and restores exact normalized text`, async () => {
      const f = fixture();
      const context = { prefix: `Synthetic\r\n${closer}E = `, suffix: `\t ${closer}  \t\r\nLater $note$` };
      f.peer.onRequest(inline, params => {
        f.calls.push({ method: inline, params });
        return params.textDocument.version === 1 ? { items: [] } : {
          items: [
            { insertText: "unsafe\t", range: { start: params.position, end: { ...params.position, character: params.position.character + 1 } } },
            { insertText: `mc^2${closer} generated prose\nMore`, range: { start: params.position, end: params.position } },
          ],
        };
      });
      const insertion = await f.provider.complete(context, signal());
      assert.equal(insertion, "mc^2");
      assert.equal(context.prefix + insertion + context.suffix, `Synthetic\r\n${closer}E = mc^2\t ${closer}  \t\r\nLater $note$`);
      await until(() => f.calls.length === 6);
      assert.deepEqual(f.calls.map(c => c.method), ["textDocument/didOpen", "textDocument/didFocus", inline, change, inline, change]);
      const uri = f.calls[0]!.params.textDocument.uri;
      assert.deepEqual(f.calls[0]!.params.textDocument, {
        uri, version: 1, languageId: "markdown", text: `Synthetic\n${closer}E = \t ${closer}  \t\nLater $note$`,
      });
      const position = { line: 1, character: closer.length + 4 };
      const closerStart = { line: 1, character: position.character + 2 };
      const closerEnd = { line: 1, character: closerStart.character + closer.length };
      assert.deepEqual(f.calls[3]!.params, {
        textDocument: { uri, version: 2 }, contentChanges: [{ range: { start: closerStart, end: closerEnd }, text: "" }],
      });
      assert.deepEqual(f.calls[5]!.params, {
        textDocument: { uri, version: 3 }, contentChanges: [{ range: { start: closerStart, end: closerStart }, text: closer }],
      });
      for (const [call, version] of [[f.calls[2]!, 1], [f.calls[4]!, 2]] as const) {
        assert.deepEqual(call.params.textDocument, { uri, version });
        assert.deepEqual(call.params.position, position);
      }
    });
  }

  it("only retries a matching equation when normal completion returns an empty items array", async () => {
    for (const [context, response, expected] of [
      [{ prefix: "prose ", suffix: "$" }, { items: [] }, null],
      [equation, { items: [null] }, null],
      [equation, null, null],
      [equation, { items: {} }, null],
      [equation, new ResponseError(-32802, "cancelled"), null],
      [equation, { items: [{ insertText: "normal$ item", range: { start: { line: 0, character: equation.prefix.length }, end: { line: 0, character: equation.prefix.length } } }] }, "normal$ item"],
    ] as const) {
      const f = fixture();
      f.peer.onRequest(inline, params => {
        f.calls.push({ method: inline, params });
        if (response instanceof ResponseError) throw response;
        return response;
      });
      assert.equal(await f.provider.complete(context, signal()), expected);
      assert.deepEqual(f.calls.map(c => c.method), ["textDocument/didOpen", "textDocument/didFocus", inline]);
    }
  });

  it("restores after an empty or failing retry without making a third request", async () => {
    for (const failed of [false, true]) {
      const f = fixture();
      f.peer.onRequest(inline, params => {
        f.calls.push({ method: inline, params });
        if (failed && params.textDocument.version > 1) throw new ResponseError(-32603, "server error");
        return { items: [] };
      });
      assert.equal(await f.provider.complete(equation, signal()), null);
      await f.provider.close();
      await until(() => f.calls.at(-1)?.method === "textDocument/didClose");
      assert.deepEqual(f.calls.map(c => c.method), ["textDocument/didOpen", "textDocument/didFocus", inline,
        change, inline, change, "textDocument/didClose"]);
      assert.equal(f.calls[5]!.params.contentChanges[0].text, "$");
    }
  });

  it("restores only the already-synced delimiter if a newer sync is disallowed", async () => {
    const f = fixture();
    let enabled = true;
    const provider = new CopilotCompletionProvider(() => f.rpc, () => ({ tabSize: 4, insertSpaces: true }), () => enabled);
    const retry = holdMathRetry(f);
    const result = provider.complete(equation, signal());
    await until(retry.started);
    enabled = false;
    await provider.sync({ prefix: "new private note", suffix: "" });
    retry.release();
    assert.equal(await result, null);
    await until(() => f.calls.filter(c => c.method === change).length === 2);
    assert.equal(f.calls.at(-1)!.params.contentChanges[0].text, "$");
  });

  it("restores after cancelling a retry whose server ignores cancellation", async () => {
    const f = fixture();
    const retry = holdMathRetry(f);
    const controller = new AbortController();
    const result = f.provider.complete(equation, controller.signal);
    await until(retry.started);
    controller.abort();
    assert.equal(await result, null);
    await until(() => retry.cancelled() && f.calls.filter(c => c.method === change).length === 2);
    assert.equal(f.calls.at(-1)!.params.contentChanges[0].text, "$");
    retry.release();
    await f.provider.sync(equation);
    assert.equal(f.calls.filter(c => c.method === change).length, 2);
  });

  it("leaves a projected snapshot alone after ordinary sync claims the same text", async () => {
    const f = fixture();
    const retry = holdMathRetry(f);
    const result = f.provider.complete(equation, signal());
    await until(retry.started);
    const withoutCloser = { ...equation, suffix: "" };
    await f.provider.sync(withoutCloser);
    retry.release();
    assert.equal(await result, null);
    await f.provider.sync(withoutCloser);
    await f.provider.close();
    await until(() => f.calls.at(-1)?.method === "textDocument/didClose");
    assert.equal(f.calls.filter(c => c.method === change).length, 1);
  });

  it("does not undo a newer sync whose write is pending when the retry returns", async () => {
    const f = fixture();
    const retry = holdMathRetry(f);
    const result = f.provider.complete(equation, signal());
    await until(retry.started);
    const held = holdNotification(f.rpc, change, true);
    const newer = { ...equation, suffix: " new text" };
    const sync = f.provider.sync(newer);
    await until(held.started);
    retry.release();
    // A full RPC round trip ensures that the retry reply arrived while sync was blocked.
    f.peer.onRequest("test/barrier", () => null);
    await f.rpc.sendRequest("test/barrier");
    held.settle();
    await sync;
    assert.equal(await result, null);
    await f.provider.close();
    await until(() => f.calls.at(-1)?.method === "textDocument/didClose");
    assert.deepEqual(f.calls.filter(c => c.method === change).map(c => [c.params.textDocument.version, c.params.contentChanges[0].text]), [[2, ""], [3, " new text"]]);
  });

  for (const closeEarly of [false, true]) {
    it(`${closeEarly ? "closes" : "restores"} an in-flight projection written after cancellation`, async () => {
      const f = fixture();
      const retry = holdMathRetry(f);
      const held = holdNotification(f.rpc, change, true);
      const controller = new AbortController();
      const result = f.provider.complete(equation, controller.signal);
      await until(held.started);
      const closing = closeEarly ? f.provider.close() : undefined;
      controller.abort();
      assert.equal(await result, null);
      held.settle();
      await closing;
      await until(() => f.calls.length >= 5);
      assert.deepEqual(f.calls.map(c => c.method), ["textDocument/didOpen", "textDocument/didFocus", inline, change,
        closeEarly ? "textDocument/didClose" : change]);
      assert.equal(retry.started(), false);
      if (closeEarly) assert.equal(await f.provider.complete(equation, signal()), null);
      else assert.equal(f.calls[4]!.params.contentChanges[0].text, "$");
    });
  }

  it("does not clean up on a replacement server", async () => {
    const f = fixture(), replacement = fixture();
    let connection = f.rpc;
    const provider = new CopilotCompletionProvider(() => connection, () => ({ tabSize: 4, insertSpaces: true }));
    const retry = holdMathRetry(f);
    const pending = provider.complete(equation, signal());
    await until(retry.started);
    connection = replacement.rpc;
    await provider.sync({ prefix: "new connection", suffix: "" });
    assert.equal(await pending, null);
    retry.release();
    await until(() => replacement.calls.length > 0);
    assert.deepEqual(replacement.calls.map(c => c.method), ["textDocument/didOpen"]);
    assert.equal(f.calls.filter(c => c.method === change).length, 1);
  });

  it("suppresses a usable retry and retires the transport if restore fails", async () => {
    const stalled: MessageConnection[] = [];
    const f = fixture({ onStalled: rpc => stalled.push(rpc) });
    const retry = holdMathRetry(f);
    const pending = f.provider.complete(equation, signal());
    await until(retry.started);
    // Send rejection rather than waiting for the production timeout.
    f.rpc.sendNotification = ((method: unknown) => {
      assert.equal(method, change);
      return Promise.reject(new Error("restore write failed"));
    }) as typeof f.rpc.sendNotification;
    retry.release();
    assert.equal(await pending, null);
    assert.deepEqual(stalled, [f.rpc]);
    assert.equal(await f.provider.complete(equation, signal()), null);
    assert.equal(f.calls.filter(c => c.method === change).length, 1);
  });

  it("normalizes document newlines and avoids splitting changed surrogate pairs", async () => {
    const f = fixture();
    await f.provider.complete({ prefix: "a\r\n😀", suffix: "" }, signal());
    await f.provider.complete({ prefix: "a\r\n😁", suffix: "" }, signal());
    const change = f.calls.find(c => c.method === "textDocument/didChange")!.params.contentChanges[0];
    assert.deepEqual(change, { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } }, text: "😁" });
  });
});
