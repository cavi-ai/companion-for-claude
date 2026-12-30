// Desktop-only streaming POST over Node http(s). Reached through a lazy import
// behind Platform.isDesktop; Node builtins load through Electron's window.require.

import { RequestNotSentError } from "./types";

type IncomingMessage = import("node:http").IncomingMessage;

export interface StreamTransportResult {
  status: number;
  /** The response body of a non-2xx status; empty on success. */
  errorBody: string;
}

export interface StreamTransport {
  /** Delivers decoded 2xx chunks. Rejects with RequestNotSentError only when a second transport can safely send the request. */
  stream(
    url: string,
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal | undefined,
    onChunk: (chunk: string) => void,
  ): Promise<StreamTransportResult>;
}

export const nodeStreamTransport: StreamTransport = {
  async stream(url, headers, body, signal, onChunk) {
    signal?.throwIfAborted();
    const nodeRequire = (window as { require: (m: string) => unknown }).require;
    const secure = !url.startsWith("http:");
    const client = nodeRequire(secure ? "node:https" : "node:http") as typeof import("node:https");
    let close: () => void = () => undefined;
    const onAbort = (): void => close();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        let connected = false;
        const markConnected = () => { connected = true; };
        const request = client.request(url, { method: "POST", headers }, (res) => {
          markConnected();
          close = () => { res.destroy(new Error("Aborted")); };
          resolve(res);
        });
        close = () => { request.destroy(new Error("Aborted")); };
        request.once("socket", (socket) => {
          // The agent can assign an already-connected socket to a queued request.
          const ready = !socket.connecting && (!secure || (socket as import("node:tls").TLSSocket).getCipher?.());
          if (request.reusedSocket || ready) {
            markConnected();
          } else {
            socket.once(secure ? "secureConnect" : "connect", markConnected);
          }
        });
        request.on("error", (error: Error) => reject(connected ? error : new RequestNotSentError(error)));
        request.end(body);
      });
      response.setEncoding("utf8");
      const status = response.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      let errorBody = "";
      // Leaving the loop early, by a throw from onChunk included, destroys the connection.
      for await (const chunk of response as AsyncIterable<string>) {
        if (ok) onChunk(chunk);
        else errorBody += chunk;
      }
      return { status, errorBody };
    } catch (error) {
      if (signal?.aborted) throw new DOMException("The request was aborted.", "AbortError");
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  },
};
