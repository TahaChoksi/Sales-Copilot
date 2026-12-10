# Hosting Sales Copilot on Cloudflare

This runs the existing backend as a container on Cloudflare, behind a login. Pilot users then need only the
Chrome extension: no Python, no local server.

```
Chrome extension ─┐
Workspace page  ──┴─▶ copilot.example.com ─▶ Cloudflare Access ─▶ Worker ─▶ Container "main"
                       (your domain)         (who may sign in)     (checks    (the FastAPI backend,
                                                                     the login) port 8080)
```

- **Cloudflare Access** decides who can sign in (for example, a list of email addresses).
- **The Worker** ([src/index.ts](src/index.ts)) checks the Access login on every request, including WebSocket
  audio, and rejects anything without it. It then sends the request to a single container named `main`.
- **The container** runs the [Dockerfile](../../Dockerfile) at the repository root: the same backend you run
  locally, listening on port 8080.

## Before you start

You do these steps yourself, in your own Cloudflare account:

- A Cloudflare account on the **Workers Paid** plan (Containers require it; usage is billed on top).
- A **domain on Cloudflare** for the app, such as `copilot.example.com`.
- **Docker** running on the machine you deploy from. Wrangler builds the image locally and uploads it.
- **Node.js** 20 or later.
- Your provider keys: an ElevenLabs key for Scribe, and an Anthropic key for coaching. There's no GPU in the
  container, so coaching uses Claude, or Ollama on your own PC through the tunnel in
  [SELF_HOSTING.md](../../backend/SELF_HOSTING.md).

## 1. Create the Access application

In the Cloudflare dashboard, open **Zero Trust → Access → Applications → Add an application → Self-hosted**:

1. Set the application domain to the address you'll use, for example `copilot.example.com`.
2. Add a policy that **allows** your pilot users, for example by listing their email addresses.
3. Under the application's cookie settings, leave **SameSite** as **None**. The extension's requests and audio
   WebSocket come from a `chrome-extension://` page, and stricter settings can keep the login cookie from
   being sent with them.
4. Save, then copy two values:
   - the **Application Audience (AUD) tag**, from the application's overview
   - your **team domain**, `https://<your-team>.cloudflareaccess.com`, from **Zero Trust → Settings**

## 2. Fill in the settings

Edit [wrangler.jsonc](wrangler.jsonc):

| Setting | Value |
|---|---|
| `routes[0].pattern` | your domain, for example `copilot.example.com` |
| `TEAM_DOMAIN` | `https://<your-team>.cloudflareaccess.com` |
| `POLICY_AUD` | the AUD tag from step 1 |
| `SALES_COPILOT_EXTENSION_ORIGIN` | `chrome-extension://mfcghmnghikncpigfmgnlficihainoli` |
| `SALES_COPILOT_COACH_PROVIDERS` | `claude`, or `ollama,claude` with your own Ollama server |

The extension ID is fixed by the `key` in [extension/manifest.json](../../extension/manifest.json), so it's the
same for everyone who loads the extension. If you use Ollama on your PC, also add
`SALES_COPILOT_OLLAMA_BASE_URL` and `SALES_COPILOT_LLM_MODEL` as `vars`.

Then store the keys as secrets (each command asks for the value; it never goes in a file):

```bash
cd deploy/cloudflare
```

```bash
npm install
```

```bash
npx wrangler secret put ELEVENLABS_API_KEY
```

```bash
npx wrangler secret put ANTHROPIC_API_KEY
```

Add `OLLAMA_API_KEY` the same way if your Ollama server uses one.

## 3. Deploy

With Docker running:

```bash
npm run check
```

```bash
npx wrangler deploy
```

`npm run check` regenerates the Cloudflare types from your settings and typechecks the Worker. The first
deploy builds and uploads the image and can take several minutes before the container answers.

## 4. Check it

1. Open `https://copilot.example.com/` in Chrome. Cloudflare Access asks you to sign in, then the coaching
   workspace opens. The first request after a deploy or a quiet spell can take up to a minute while the
   container starts.
2. In a private window, open `https://copilot.example.com/health`. You should get the Access sign-in page, not
   `{"status":"ok"}`.
3. Reload the extension at `chrome://extensions`. Its ID should now be `mfcghmnghikncpigfmgnlficihainoli`.
4. On a Meet tab, open the extension. Under **Connection details**, enter `https://copilot.example.com`, choose
   **Save address**, and allow access when Chrome asks.
5. Use **Sign in to the hosted backend** once, then run the **pre-call check**. Both transcription and
   coaching should say Ready, with a sample suggestion.
6. Run a short fictional call. Confirm that audio streams, turns appear in the Meet panel and the workspace,
   and coaching arrives.

Step 6 is the first real test of the audio WebSocket and the live-update stream passing through Access and
the Worker. They couldn't be tested before deployment because they need a real Cloudflare account. If the
pre-call check works but audio doesn't start, check the Access cookie's SameSite setting (step 1.3) and that
your Access sign-in hasn't expired (the application's session duration).

## What to know before inviting users

- **Sessions live in the container's memory.** They are lost when the container stops: after 6 hours with no
  requests, on every deploy, and whenever Cloudflare restarts it for maintenance. Review calls soon after
  they end. Storing sessions durably is the next piece of work for a hosted service.
- **One container serves everyone.** All sessions share one `basic` instance (1 GiB memory, 1/4 vCPU), which
  suits a handful of reps. Change `instance` in [src/index.ts](src/index.ts) for more headroom.
- **Saved training examples are off.** The container's disk is wiped when it restarts, so
  `SALES_COPILOT_EXAMPLES_DB` is not set. Corrections can't be saved in the hosted version yet.
- **Where call data goes.** Meeting audio goes to ElevenLabs. Reviewed text and product facts go to Anthropic
  (or your Ollama server). Everything passes through Cloudflare, which terminates HTTPS. Tell your users.
- **Everyone shares your provider keys and costs.** Only people in the Access policy can use them; remove
  someone from the policy to cut their access immediately.
- **Local testing is unchanged.** Run the backend on your machine as before. `wrangler dev` would need an
  Access login the local Worker can't verify, so it rejects every request.
