import { lookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export type ModelNetworkFailureCode =
  | "AUTHORIZATION_DENIED"
  | "CANCELLED"
  | "CONNECT_TIMEOUT"
  | "DEADLINE"
  | "DESTINATION_DENIED"
  | "ENCODING_DENIED"
  | "IDLE_TIMEOUT"
  | "NETWORK_UNAVAILABLE"
  | "PRIVATE_ADDRESS_DENIED"
  | "PROGRESS_TIMEOUT"
  | "REQUEST_LIMIT"
  | "RESPONSE_INVALID"
  | "RESPONSE_LIMIT";

export class ModelNetworkError extends Error {
  constructor(readonly code: ModelNetworkFailureCode) {
    super(code);
    this.name = "ModelNetworkError";
  }
}

export interface ModelNetworkPolicy {
  authorizeUrl(url: URL): boolean;
  headers: Readonly<Record<string, string>>;
  maxRequestBytes: number;
  maxResponseBytes: number;
  deadlineAt: number;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  progressTimeoutMs: number;
  signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
  allowPrivateEndpoints?: boolean;
}

export type ModelFetch = ((input: string, init?: RequestInit) => Promise<Response>) & {
  markProgress?: () => void;
};

function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    const range = parsed.range();
    return range === "unicast";
  } catch {
    return false;
  }
}

const callerHeaders = new Set(["content-type", "accept", "x-request-id", "anthropic-version", "anthropic-beta"]);

export function createModelFetch(policy: ModelNetworkPolicy): ModelFetch {
  let used = false;
  const modelFetch = (async (input: string, init: RequestInit = {}) => {
    if (used) throw new ModelNetworkError("DESTINATION_DENIED");
    used = true;
    const url = new URL(input);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const allowPrivate = policy.allowPrivateEndpoints === true;
    const isHttp = url.protocol === "http:";
    const isHttps = url.protocol === "https:";
    if ((!isHttps && !(allowPrivate && isHttp)) || url.username || url.password || url.hash || !policy.authorizeUrl(url)) {
      throw new ModelNetworkError("DESTINATION_DENIED");
    }

    if (init.body !== undefined && init.body !== null && typeof init.body !== "string" && !(init.body instanceof Uint8Array)) {
      throw new ModelNetworkError("REQUEST_LIMIT");
    }
    const body = Buffer.from(init.body === undefined || init.body === null ? "" : (init.body as string | Uint8Array));
    if (body.length > policy.maxRequestBytes) throw new ModelNetworkError("REQUEST_LIMIT");

    const headers: Record<string, string> = {};
    for (const [name, value] of new Headers(init.headers)) {
      if (callerHeaders.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    }
    for (const [name, value] of Object.entries(policy.headers)) {
      headers[name.toLowerCase()] = value;
    }
    headers["accept-encoding"] = "identity";
    headers["content-length"] = String(body.length);

    if (Date.now() >= policy.deadlineAt) throw new ModelNetworkError("DEADLINE");
    if (policy.signal?.aborted) throw new ModelNetworkError("CANCELLED");

    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await lookup(hostname, { all: true, verbatim: true }).catch(() => {
          throw new ModelNetworkError("NETWORK_UNAVAILABLE");
        });

    if (!addresses.length || (!allowPrivate && addresses.some((item) => !isPublicAddress(item.address)))) {
      throw new ModelNetworkError("PRIVATE_ADDRESS_DENIED");
    }

    try {
      await policy.beforeDispatch?.();
    } catch {
      throw new ModelNetworkError("AUTHORIZATION_DENIED");
    }

    const address = addresses[0]!;
    return await new Promise<Response>((resolve, reject) => {
      let ended = false;
      let settled = false;
      let outgoing: ClientRequest | undefined;
      let incoming: IncomingMessage | undefined;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const timers: Partial<Record<"total" | "connect" | "idle" | "progress", ReturnType<typeof setTimeout>>> = {};

      const cleanup = () => {
        for (const t of Object.values(timers)) if (t) clearTimeout(t);
        policy.signal?.removeEventListener("abort", onAbort);
      };

      const fail = (code: ModelNetworkFailureCode) => {
        if (ended) return;
        ended = true;
        cleanup();
        outgoing?.destroy();
        incoming?.destroy();
        const err = new ModelNetworkError(code);
        if (!settled) reject(err);
        else controller?.error(err);
      };

      const arm = (kind: "total" | "connect" | "idle" | "progress", ms: number, code: ModelNetworkFailureCode) => {
        if (timers[kind]) clearTimeout(timers[kind]);
        timers[kind] = setTimeout(() => fail(code), Math.max(1, ms));
      };

      const onAbort = () => fail("CANCELLED");
      policy.signal?.addEventListener("abort", onAbort, { once: true });
      arm("total", policy.deadlineAt - Date.now(), "DEADLINE");
      arm("connect", policy.connectTimeoutMs, "CONNECT_TIMEOUT");

      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      outgoing = send(
        url,
        {
          method: init.method ?? (body.length ? "POST" : "GET"),
          headers,
          agent: false,
          ...(url.protocol === "https:" ? { rejectUnauthorized: true, servername: hostname } : {}),
          family: address.family,
          lookup: (_host, _options, cb) => cb(null, address.address, address.family),
        },
        (response) => {
          incoming = response;
          if (ended) {
            response.destroy();
            return;
          }
          const status = response.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            fail("DESTINATION_DENIED");
            return;
          }
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined && !["set-cookie", "authorization", "proxy-authenticate"].includes(name)) {
              responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
            }
          }
          let bytes = 0;
          const stream = new ReadableStream<Uint8Array>(
            {
              start(ctrl) {
                controller = ctrl;
              },
              pull() {
                response.resume();
              },
              cancel() {
                fail("CANCELLED");
              },
            },
            { highWaterMark: 1 },
          );
          response.on("data", (chunk: Buffer) => {
            if (ended) return;
            arm("idle", policy.idleTimeoutMs, "IDLE_TIMEOUT");
            arm("progress", policy.progressTimeoutMs, "PROGRESS_TIMEOUT");
            bytes += chunk.length;
            if (bytes > policy.maxResponseBytes) {
              fail("RESPONSE_LIMIT");
              return;
            }
            controller!.enqueue(new Uint8Array(chunk));
            if ((controller!.desiredSize ?? 0) <= 0) response.pause();
          });
          response.once("aborted", () => fail("NETWORK_UNAVAILABLE"));
          response.once("error", () => fail("NETWORK_UNAVAILABLE"));
          response.once("end", () => {
            if (ended) return;
            ended = true;
            cleanup();
            controller!.close();
          });
          settled = true;
          resolve(new Response([204, 205, 304].includes(status) ? null : stream, { status, headers: responseHeaders }));
        },
      );

      outgoing.once("socket", (socket) => {
        socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => {
          if (timers.connect) clearTimeout(timers.connect);
          arm("idle", policy.idleTimeoutMs, "IDLE_TIMEOUT");
          arm("progress", policy.progressTimeoutMs, "PROGRESS_TIMEOUT");
        });
      });
      outgoing.once("error", () => fail("NETWORK_UNAVAILABLE"));
      outgoing.end(body);
    });
  }) as ModelFetch;
  return modelFetch;
}
