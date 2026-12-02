import { CancellationTokenSource, MessageConnection } from "vscode-jsonrpc";
import { CompletionContext, CompletionProvider } from "../completion-provider";
import { mathRetryInsertion, projectMathCloser } from "./math-retry";
import { insertionFromCompletion, normalizeNewlines, positionAt } from "./range-conversion";

export interface FormattingOptions { tabSize: number; insertSpaces: boolean }
export interface CompletionTransportOptions {
  writeTimeoutMs?: number;
  /** Retire the transport before using it again: a timed-out write may still arrive. */
  onStalled?(rpc: MessageConnection): void;
}
interface DocumentSnapshot {
  readonly text: string;
  readonly version: number;
  readonly transient?: true;
}

interface DocumentSession {
  rpc: MessageConnection;
  queue: Promise<unknown>;
  document?: DocumentSnapshot;
  retired: boolean;
  cancelled: Promise<never>;
  cancel(): void;
}
let nextDocument = 0;

/** One instance per editor. Virtual documents contain bounded context, not note paths. */
export class CopilotCompletionProvider implements CompletionProvider {
  private readonly uri = `file:///inline-suggestions/editor-${++nextDocument}.md`;
  private session?: DocumentSession;
  private readonly unusable = new WeakSet<MessageConnection>();
  private revision = 0;
  private active?: AbortController;
  private closed = false;

  constructor(
    private readonly connection: () => MessageConnection | undefined,
    private readonly formatting: () => FormattingOptions,
    private readonly enabled: () => boolean = () => true,
    private readonly transport: CompletionTransportOptions = {},
  ) {}

  private currentSession(): DocumentSession | undefined {
    const rpc = this.connection();
    if (this.session?.rpc !== rpc) {
      if (this.session) this.retire(this.session);
      this.session = undefined;
    }
    if (!rpc || this.unusable.has(rpc)) return undefined;
    if (!this.session) {
      let cancel!: () => void;
      const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(new Error("Document session retired.")); });
      void cancelled.catch(() => {});
      this.session = { rpc, queue: Promise.resolve(), retired: false, cancelled, cancel };
    }
    return this.session;
  }

  private retire(session: DocumentSession): void {
    session.retired = true;
    session.document = undefined;
    session.cancel();
  }

  private enqueue<T>(session: DocumentSession, operation: () => Promise<T>): Promise<T | undefined> {
    const result = session.queue.then(() => {
      if (session.retired || this.connection() !== session.rpc) return undefined;
      return operation();
    });
    session.queue = result.catch(() => {});
    return result;
  }

  private async write(session: DocumentSession, method: string, params: unknown): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.rpc.sendNotification(method, params), session.cancelled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Document write timed out.")), this.transport.writeTimeoutMs ?? 5000);
        }),
      ]);
    } catch {
      if (!session.retired && this.connection() === session.rpc) {
        // Do not reopen on the same connection: the old write may complete later.
        this.unusable.add(session.rpc);
        this.retire(session);
        try { this.transport.onStalled?.(session.rpc); } catch { /* Host reporting cannot break editing. */ }
      }
      throw new Error("Document transport unavailable.");
    } finally { clearTimeout(timer); }
  }

  /** Independent document changes also invalidate completion snapshots. */
  async sync(context: CompletionContext): Promise<void> {
    const revision = ++this.revision;
    if (!this.isCurrentRevision(revision)) return;
    const session = this.currentSession();
    if (!session) return;
    const text = normalizeNewlines(context.prefix) + normalizeNewlines(context.suffix);
    await this.syncDocument(session, text, () => this.isCurrentRevision(revision)).catch(() => {});
  }

  private isCurrentRevision(revision: number): boolean {
    return !this.closed && this.enabled() && revision === this.revision;
  }

  private syncDocument(session: DocumentSession, text: string, isFresh: () => boolean, transient?: true): Promise<DocumentSnapshot | undefined> {
    return this.enqueue(session, async () => {
      if (!isFresh()) return;
      const previous = session.document;
      if (!previous) {
        await this.write(session, "textDocument/didOpen", {
          textDocument: { uri: this.uri, languageId: "markdown", version: 1, text },
        });
        if (!session.retired) session.document = { text, version: 1 };
      } else if (previous.text !== text) {
        let start = 0;
        while (start < previous.text.length && start < text.length && previous.text[start] === text[start]) start++;
        if (start > 0 && /[\uD800-\uDBFF]/.test(text[start - 1]!)) start--;
        let oldEnd = previous.text.length;
        let newEnd = text.length;
        while (oldEnd > start && newEnd > start && previous.text[oldEnd - 1] === text[newEnd - 1]) { oldEnd--; newEnd--; }
        if (oldEnd < previous.text.length && /[\uDC00-\uDFFF]/.test(previous.text[oldEnd]!)) { oldEnd++; newEnd++; }
        const version = previous.version + 1;
        await this.write(session, "textDocument/didChange", {
          textDocument: { uri: this.uri, version },
          contentChanges: [{ range: { start: positionAt(previous.text, start), end: positionAt(previous.text, oldEnd) }, text: text.slice(start, newEnd) }],
        });
        if (!session.retired) session.document = { text, version, transient };
      } else if (previous.transient && !transient) {
        // An ordinary sync owns this text now, even without a wire change.
        session.document = { text, version: previous.version };
      }
      return session.document;
    });
  }

  async focus(): Promise<void> {
    if (this.closed || !this.enabled()) return;
    const session = this.currentSession();
    if (!session) return;
    await this.focusSession(session, () => !this.closed && this.enabled()).catch(() => {});
  }

  private focusSession(session: DocumentSession, isFresh: () => boolean): Promise<void> {
    return this.enqueue(session, async () => {
      if (isFresh() && session.document) {
        await this.write(session, "textDocument/didFocus", { textDocument: { uri: this.uri } });
      }
    });
  }

  async complete(context: CompletionContext, signal: AbortSignal): Promise<string | null> {
    if (this.closed || !this.enabled() || signal.aborted) return null;
    this.active?.abort();
    const controller = new AbortController();
    this.active = controller;
    const token = new CancellationTokenSource();
    let finishAbort!: (value: null) => void;
    const aborted = new Promise<null>(resolve => { finishAbort = resolve; });
    const abort = () => { token.cancel(); finishAbort(null); };
    const forwardAbort = () => controller.abort();
    controller.signal.addEventListener("abort", abort, { once: true });
    signal.addEventListener("abort", forwardAbort, { once: true });
    const request = async (): Promise<string | null> => {
      const revision = ++this.revision;
      const session = this.currentSession();
      if (!session) return null;
      const prefix = normalizeNewlines(context.prefix);
      const suffix = normalizeNewlines(context.suffix);
      const isFresh = () => !controller.signal.aborted && this.isCurrentRevision(revision);
      const document = await this.syncDocument(session, prefix + suffix, isFresh);
      if (!document) return null;
      const isCurrent = (snapshot: DocumentSnapshot) => isFresh() && !session.retired
        && session.document === snapshot && session.rpc === this.connection();
      if (!isCurrent(document)) return null;
      await this.focusSession(session, () => isCurrent(document));
      if (!isCurrent(document)) return null;
      const fetchItems = async (snapshot: DocumentSnapshot) => {
        const response = await Promise.race([session.rpc.sendRequest<unknown>("textDocument/inlineCompletion", {
          textDocument: { uri: this.uri, version: snapshot.version },
          position: positionAt(prefix, prefix.length),
          context: { triggerKind: 2 }, formattingOptions: this.formatting(),
        }, token.token), session.cancelled]);
        return (response as { items?: unknown[] } | null)?.items;
      };
      const items = await fetchItems(document);
      if (!isCurrent(document) || !Array.isArray(items)) return null;
      if (items.length === 0) {
        const normalized = { prefix, suffix };
        const retry = projectMathCloser(normalized);
        if (!retry) return null;
        let projected: DocumentSnapshot | undefined;
        let restored: DocumentSnapshot | undefined;
        let text: string | null = null;
        try {
          // Await the write itself, not cancellation: even a cancelled write can commit.
          projected = await this.syncDocument(session, prefix + retry.projected.suffix, () => isCurrent(document), true);
          if (!projected || !isCurrent(projected)) return null;
          const fallback = await Promise.race([fetchItems(projected), aborted]);
          if (!isCurrent(projected) || !Array.isArray(fallback)) return null;
          for (const item of fallback) {
            text = mathRetryInsertion(normalized, retry, item);
            if (text !== null) break;
          }
        } finally {
          if (projected) {
            // The queue arbitrates ownership, not the request revision. Close discards the snapshot.
            restored = await this.syncDocument(session, document.text, () => !this.closed && session.document === projected);
          }
        }
        return restored && isCurrent(restored) ? text : null;
      }
      for (const item of items) {
        const text = insertionFromCompletion(context, item);
        if (text !== null) return text;
      }
      return null;
    };
    try { return await Promise.race([request().catch(() => null), aborted]); }
    finally {
      signal.removeEventListener("abort", forwardAbort);
      controller.signal.removeEventListener("abort", abort);
      token.dispose();
      if (this.active === controller) this.active = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort();
    const session = this.currentSession();
    if (!session) return;
    await this.enqueue(session, async () => {
      if (session.document) await this.write(session, "textDocument/didClose", { textDocument: { uri: this.uri } });
    }).catch(() => {});
    this.retire(session);
  }
}
