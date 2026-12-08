import fs from "node:fs";
import { imageSize } from "image-size";
import { CloseReason, ThreadType, Zalo, type API, type Credentials, type Message } from "zca-js";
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
    buf.push(m);
    if (buf.length > config.personal.bufferSize) buf.splice(0, buf.length - config.personal.bufferSize);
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

  conversations() {
    return [...this.buffers.values()]
      .map((buf) => {
        const last = buf[buf.length - 1]!;
        const other = buf.find((m) => !m.isSelf);
        return {
          threadId: last.threadId,
          threadType: last.threadType,
          name: last.threadType === "user" ? other?.fromName ?? null : null,
          bufferedMessages: buf.length,
          lastMessageAt: last.time,
          lastMessage: last.text ?? `[${last.msgType}]`,
        };
      })
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  }
}

export const personal = new PersonalClient();
