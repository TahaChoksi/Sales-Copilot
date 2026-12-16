// Cloudflare front for the Pitch Lens backend.
// 1. Every request must carry a valid Cloudflare Access token, or it gets a 403.
// 2. Valid requests go to one container instance named "main". Live sessions are held in that instance's
//    memory (and saved to SALES_COPILOT_SESSIONS_DB when set), so all users and tabs must reach the same one.
import {DurableObject} from "cloudflare:workers";
import {AccessError, normaliseTeamDomain, verifyAccessJwt} from "./access";

export interface Env {
  BACKEND: DurableObjectNamespace<Backend>;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
  [setting: string]: unknown;
}

const PORT = 8080;
// Without SALES_COPILOT_SESSIONS_DB, sessions are lost when the container stops, so keep it up for the longest
// the platform allows after the last request. Open WebSockets and live-update streams count as activity.
const KEEP_ALIVE_MS = 6 * 60 * 60 * 1000;
// Backend settings handed to the container: plain vars from wrangler.jsonc and secrets from `wrangler secret put`.
const BACKEND_SETTINGS = [
  "SALES_COPILOT_EXTENSION_ORIGIN", "ELEVENLABS_API_KEY", "SALES_COPILOT_KEYTERMS",
  "SALES_COPILOT_COACH_PROVIDERS", "ANTHROPIC_API_KEY", "SALES_COPILOT_CLAUDE_MODEL",
  "SALES_COPILOT_LLM_MODEL", "SALES_COPILOT_OLLAMA_BASE_URL", "OLLAMA_API_KEY", "SALES_COPILOT_OLLAMA_TIMEOUT",
  "SALES_COPILOT_SESSIONS_DB",
];

export class Backend extends DurableObject<Env> {
  private ready = false;
  private starting: Promise<void> | undefined;

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!;
    if (!container.running) this.ready = false;
    if (!this.ready) {
      try {
        await (this.starting ??= this.start().finally(() => { this.starting = undefined; }));
      } catch {
        return new Response("Pitch Lens is starting. Try again in a minute.",
          {status: 503, headers: {"Retry-After": "30"}});
      }
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    // Returned as is, so WebSocket upgrades and streamed responses pass straight through.
    return container.getTcpPort(PORT).fetch(forwarded);
  }

  private async start(): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) {
      const env: Record<string, string> = {};
      for (const name of BACKEND_SETTINGS) {
        const value = this.env[name];
        if (typeof value === "string" && value) env[name] = value;
      }
      // Internet access is needed for Scribe, Claude and a remote Ollama server.
      container.start({image: container.images.base, instance: "basic", enableInternet: true, env});
    }
    await container.setInactivityTimeout(KEEP_ALIVE_MS);
    // The process starts before uvicorn listens: wait for the health check, up to about 30 seconds.
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const response = await container.getTcpPort(PORT).fetch("http://container/health",
          {signal: AbortSignal.timeout(1000)});
        if (response.ok) {
          this.ready = true;
          return;
        }
      } catch {
        // Not listening yet.
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error("The backend did not become ready");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let teamDomain: string;
    try {
      if (!env.POLICY_AUD || env.POLICY_AUD.startsWith("replace-")) throw new AccessError("POLICY_AUD missing");
      teamDomain = normaliseTeamDomain(env.TEAM_DOMAIN);
    } catch {
      return new Response("Set TEAM_DOMAIN and POLICY_AUD for the Cloudflare Access application.", {status: 500});
    }
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    let email: string | undefined;
    try {
      if (!token) throw new AccessError("No Access token");
      email = (await verifyAccessJwt(token, {teamDomain, audience: env.POLICY_AUD})).email;
    } catch {
      // Missing, malformed, expired, forged or wrong-app tokens all get the same answer.
      return new Response("Sign in to Pitch Lens through Cloudflare Access, then try again.", {status: 403});
    }
    const forwarded = new Request(request);
    // Only the verified identity reaches the backend; a client can't supply its own.
    forwarded.headers.delete("X-Authenticated-Email");
    if (email) forwarded.headers.set("X-Authenticated-Email", email);
    return env.BACKEND.getByName("main").fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;
