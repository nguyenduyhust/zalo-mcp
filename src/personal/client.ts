import fs from "node:fs";
import { imageSize } from "image-size";
import {
  CloseReason,
  SyncDeviceStatus,
  ThreadType,
  Zalo,
  type API,
  type Credentials,
  type Message,
  type SyncedConversation,
} from "zca-js";
import { config, readJsonFile, writeSecretFile } from "../config.js";
import { log } from "../util.js";

export type StoredCredentials = Credentials & { savedAt?: string };

export type BufferedMessage = {
  threadId: string;
  threadType: "user" | "group";
  msgId: string;
  cliMsgId: string;
  fromId: string;
  fromName: string;
  isSelf: boolean;
  /** ISO timestamp */
  time: string;
  msgType: string;
  text: string | null;
  /** Non-text content (links, images, files, stickers...) as Zalo returned it. */
  content: unknown;
  quote?: { fromId: string; text: string } | undefined;
};

type ListenerState = "disabled" | "starting" | "connected" | "closed";

export type SyncJob = {
  state: "waiting_phone" | "syncing" | "done" | "failed";
  startedAt: string;
  days: number;
  phoneStatus?: string;
  conversations?: number;
  totalConversations?: number;
  messages?: number;
  finishedAt?: string;
  error?: string;
};

/** Convert a conversation synced from the phone into buffer messages. */
function fromSynced(conv: SyncedConversation, ownId: string): BufferedMessage[] {
  if (!conv.threadId) return [];
  const threadType = conv.type === ThreadType.Group ? "group" : "user";
  return conv.messages.map((m) => {
    let content: unknown;
    let text: string | null = m.content;
    // Non-text messages come as a JSON object string; plain text stays as is.
    if (/^\s*[{[]/.test(m.content)) {
      try {
        const parsed = JSON.parse(m.content);
        if (parsed && typeof parsed === "object") {
          content = parsed;
          text = null;
        }
      } catch {
        /* plain text that happens to start with a bracket */
      }
    }
    return {
      threadId: conv.threadId!,
      threadType,
      msgId: m.msgId !== "0" ? m.msgId : m.cliMsgId,
      cliMsgId: m.cliMsgId,
      fromId: m.uidFrom ?? "",
      fromName: "",
      isSelf: m.uidFrom === ownId,
      time: new Date(m.ts).toISOString(),
      msgType: String(m.msgType),
      text,
      content,
    };
  });
}

async function imageMetadataGetter(filePath: string) {
  const data = await fs.promises.readFile(filePath);
  const dim = imageSize(data);
  return { width: dim.width, height: dim.height, size: data.length };
}

export function toBuffered(message: Message): BufferedMessage {
  const d = message.data;
  const text = typeof d.content === "string" ? d.content : null;
  return {
    threadId: message.threadId,
    threadType: message.type === ThreadType.Group ? "group" : "user",
    msgId: String(d.msgId),
    cliMsgId: String(d.cliMsgId),
    fromId: d.uidFrom,
    fromName: d.dName,
    isSelf: message.isSelf,
    time: new Date(Number(d.ts)).toISOString(),
    msgType: d.msgType,
    text,
    content: text === null ? d.content : undefined,
    quote: d.quote ? { fromId: d.quote.ownerId, text: d.quote.msg } : undefined,
  };
}

class PersonalClient {
  private apiPromise: Promise<API> | null = null;
  private buffers = new Map<string, BufferedMessage[]>();
  listenerState: ListenerState = config.personal.listen ? "starting" : "disabled";
  listenerNote = "";
  syncJob: SyncJob | null = null;
  private cipherReady: Promise<void> | null = null;
  private names = new Map<string, string>();

  /** Log in once, lazily, and reuse the session. */
  api(): Promise<API> {
    if (!this.apiPromise) {
      this.apiPromise = this.login().catch((err) => {
        this.apiPromise = null; // allow a retry on the next call
        throw err;
      });
    }
    return this.apiPromise;
  }

  private async login(): Promise<API> {
    const creds = readJsonFile<StoredCredentials>(config.personal.credentialsPath);
    if (!creds) {
      throw new Error(
        `No Zalo credentials at ${config.personal.credentialsPath}. Run "npx zalo-mcp login" and scan the QR code with the Zalo app.`,
      );
    }
    const zalo = new Zalo({ selfListen: true, checkUpdate: false, logging: false, imageMetadataGetter });
    const api = await zalo.login({
      imei: creds.imei,
      cookie: creds.cookie,
      userAgent: creds.userAgent,
      language: creds.language,
    });
    log("personal: logged in as", api.getOwnId());
    this.persistCookies(api, creds);
    if (config.personal.listen) this.startListener(api);
    return api;
  }

  /** Zalo rotates cookies; keep the stored session fresh. */
  private persistCookies(api: API, creds: StoredCredentials) {
    try {
      const jar = api.getCookie().toJSON();
      if (jar?.cookies?.length) {
        writeSecretFile(config.personal.credentialsPath, {
          ...creds,
          cookie: jar.cookies,
          savedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      log("personal: could not persist cookies:", err);
    }
  }

  /** Restart a listener that closed for good (e.g. kicked by Zalo Web). */
  reconnectListener(api: API) {
    if (!config.personal.listen || this.listenerState !== "closed") return;
    this.listenerState = "starting";
    this.listenerNote = "";
    api.listener.start({ retryOnClose: true });
  }

  private startListener(api: API) {
    const l = api.listener;
    // The phone sync needs the listener's cipher key, sent by Zalo right after connecting.
    this.cipherReady = new Promise((resolve) => l.once("cipher_key", () => resolve()));
    l.on("connected", () => {
      this.listenerState = "connected";
      this.listenerNote = "";
      log("personal: listener connected");
    });
    l.on("message", (m) => this.push(toBuffered(m)));
    l.on("closed", (code, reason) => {
      this.listenerState = "closed";
      this.listenerNote =
        code === CloseReason.DuplicateConnection || code === CloseReason.KickConnection
          ? "Zalo Web was opened elsewhere for this account, which closed this listener (only one web listener per account)."
          : `Closed (${code}) ${reason}`;
      log("personal: listener closed:", code, reason);
    });
    l.on("error", (err) => log("personal: listener error:", err));
    l.start({ retryOnClose: true });
  }

  private push(m: BufferedMessage) {
    const key = `${m.threadType}:${m.threadId}`;
    let buf = this.buffers.get(key);
    if (!buf) this.buffers.set(key, (buf = []));
    if (buf.some((x) => x.msgId === m.msgId)) return;
    buf.push(m);
    // Synced history can arrive after live messages: keep the buffer in time order.
    if (buf.length > 1 && buf[buf.length - 2]!.time > m.time) buf.sort((a, b) => a.time.localeCompare(b.time));
    if (buf.length > config.personal.bufferSize) buf.splice(0, buf.length - config.personal.bufferSize);
  }

  /**
   * Start a background sync of recent history from the phone (like Zalo Web's "sync messages").
   * The user has to confirm the request in the Zalo app.
   */
  async startSync(days: number): Promise<SyncJob> {
    if (this.syncJob && (this.syncJob.state === "waiting_phone" || this.syncJob.state === "syncing")) return this.syncJob;
    if (!config.personal.listen) throw new Error("History sync needs the listener: unset ZALO_PERSONAL_LISTEN=false.");
    const api = await this.api();
    if (this.listenerState === "closed") throw new Error(`Listener is closed: ${this.listenerNote} Reconnect it first.`);
    const job: SyncJob = (this.syncJob = { state: "waiting_phone", startedAt: new Date().toISOString(), days });
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - days);

    (async () => {
      await Promise.race([
        this.cipherReady,
        new Promise((_, rej) => setTimeout(() => rej(new Error("Listener did not get ready in 30s")), 30_000)),
      ]);
      const res = await api.syncMessages({
        from: from.getTime(),
        deviceName: "zalo-mcp",
        onProgress: (p) => {
          if (p.type === "device_status") {
            job.phoneStatus = SyncDeviceStatus[p.status] ?? String(p.status);
            if (p.status === SyncDeviceStatus.Confirmed || p.status === SyncDeviceStatus.BypassConfirmed)
              job.state = "syncing";
          } else if (p.type === "conversations") {
            job.state = "syncing";
            job.totalConversations = p.total;
          } else {
            job.conversations = p.conversations;
            job.totalConversations = p.totalConversations;
            job.messages = p.messages;
          }
        },
      });
      const ownId = api.getOwnId();
      let count = 0;
      for (const conv of res.conversations) {
        for (const m of fromSynced(conv, ownId)) {
          this.push(m);
          count++;
        }
      }
      job.conversations = res.conversations.length;
      job.messages = count;
      if (res.errors.length) job.error = `${res.errors.length} conversation(s) failed to sync`;
      job.state = "done";
    })()
      .catch((err) => {
        job.state = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        log("personal: sync failed:", job.error);
      })
      .finally(() => (job.finishedAt = new Date().toISOString()));
    return job;
  }

  /** Fill in user and group names (synced messages carry ids only). Cached. */
  async resolveNames(ids: { users: string[]; groups: string[] }): Promise<Map<string, string>> {
    const api = await this.api();
    const users = [...new Set(ids.users)].filter((id) => id && !this.names.has(id));
    const groups = [...new Set(ids.groups)].filter((id) => id && !this.names.has(id));
    for (let i = 0; i < users.length; i += 100) {
      try {
        const res = await api.getUserInfo(users.slice(i, i + 100));
        for (const [id, p] of Object.entries(res.changed_profiles))
          this.names.set(id.split("_")[0]!, p.displayName || p.zaloName);
      } catch (err) {
        log("personal: name lookup failed:", err);
      }
    }
    for (let i = 0; i < groups.length; i += 50) {
      try {
        const res = await api.getGroupInfo(groups.slice(i, i + 50));
        for (const g of Object.values(res.gridInfoMap)) this.names.set(g.groupId, g.name);
      } catch (err) {
        log("personal: group lookup failed:", err);
      }
    }
    return this.names;
  }

  recent(opts: { threadId?: string; limit: number; since?: string }): BufferedMessage[] {
    let all: BufferedMessage[] = [];
    for (const [key, buf] of this.buffers) {
      if (opts.threadId && key.split(":")[1] !== opts.threadId) continue;
      all = all.concat(buf);
    }
    if (opts.since) {
      const since = Date.parse(opts.since);
      if (!Number.isNaN(since)) all = all.filter((m) => Date.parse(m.time) > since);
    }
    all.sort((a, b) => a.time.localeCompare(b.time));
    return all.slice(-opts.limit);
  }

  /** Fill in sender names missing from synced messages. */
  async withNames(messages: BufferedMessage[]): Promise<BufferedMessage[]> {
    const missing = messages.filter((m) => !m.fromName && m.fromId).map((m) => m.fromId);
    if (!missing.length) return messages;
    const names = await this.resolveNames({ users: missing, groups: [] });
    return messages.map((m) => (m.fromName || !m.fromId ? m : { ...m, fromName: names.get(m.fromId) ?? "" }));
  }

  async conversations() {
    const bufs = [...this.buffers.values()].filter((b) => b.length);
    const names = await this.resolveNames({
      users: bufs.filter((b) => b[0]!.threadType === "user").map((b) => b[0]!.threadId),
      groups: bufs.filter((b) => b[0]!.threadType === "group").map((b) => b[0]!.threadId),
    });
    return bufs
      .map((buf) => {
        const last = buf[buf.length - 1]!;
        return {
          threadId: last.threadId,
          threadType: last.threadType,
          name: names.get(last.threadId) ?? null,
          bufferedMessages: buf.length,
          lastMessageAt: last.time,
          lastMessage: last.text ?? `[${last.msgType}]`,
        };
      })
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  }
}

export const personal = new PersonalClient();
