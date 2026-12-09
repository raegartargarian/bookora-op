/**
 * Cloudflare Workers entrypoint of the relay, at `https://ai.bookoracloud.ir`
 * (`wrangler.toml` next to this file): the backend's fallback when it cannot
 * reach api.openai.com directly. Its `/v1/*` goes on to the Deno relay
 * (`OPENAI_UPSTREAM`); Telegram, Zernio, /fetch, /webpush and /fcm are served
 * here (`/fcm` needs the `FCM_PROJECT_ID` var).
 *
 * There is ONE relay implementation: `handleRequest` from `deno/main.ts`.
 * This file only adapts the platform: Worker bindings become an `EnvSource`,
 * and the realtime WebSocket pair is Cloudflare's `WebSocketPair` instead of
 * `Deno.upgradeWebSocket`. Never copy relay logic in here.
 *
 * Deploy (from `openai-proxy/cloudflare/`):
 *   npx wrangler deploy
 *   npx wrangler secret put PROXY_SECRET       # same value as the backend's OPENAI_PROXY_SECRET
 *   npx wrangler secret put ALLOWED_MODELS
 */
import {
  type EnvSource,
  handleRequest,
  type RealtimeDeps,
  type RelaySocket,
} from "../deno/main.ts";

type Bindings = Record<string, unknown>;

declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

function envSource(bindings: Bindings): EnvSource {
  return {
    get: (key) => {
      const value = bindings[key];
      return typeof value === "string" ? value : undefined;
    },
  };
}

const cloudflareRealtimeDeps: RealtimeDeps = {
  upgrade: () => {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] as WebSocket & { accept(): void };
    server.accept();
    const response = new Response(
      null,
      { status: 101, webSocket: client } as ResponseInit,
    );
    return { socket: server as unknown as RelaySocket, response };
  },
  connect: (url, protocols) => new WebSocket(url, protocols) as unknown as RelaySocket,
};

export default {
  fetch(request: Request, bindings: Bindings): Promise<Response> {
    return handleRequest(request, envSource(bindings), cloudflareRealtimeDeps);
  },
};
