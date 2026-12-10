# Serving the coaching model from your own PC

This guide puts an Ollama model on a machine you own (a desktop with a GPU is ideal) and lets each
user's Sales Copilot backend reach it over HTTPS with a shared key. Only text travels to your PC:
the coached customer line, up to eleven lines before it, and the approved product facts. Audio
and transcription stay where they are today, on each user's side.

```
user's backend ──HTTPS + key──▶ Cloudflare Tunnel ──▶ Caddy (checks key, allows 2 paths) ──▶ Ollama
  (their machine)                (public URL)            127.0.0.1:8080                      127.0.0.1:11434
```

Nothing on your PC listens on the internet. The tunnel makes an outbound connection to Cloudflare,
Caddy refuses any request without the key, and Ollama only listens on loopback.

If your PC is off or the tunnel is down, each backend falls back to Claude when the user has set
`ANTHROPIC_API_KEY` (see [MODELS.md](MODELS.md)). Without it, coaching shows an error until your PC is back.

## What it costs and what to expect

- **Money:** Ollama, Caddy and Cloudflare Tunnel are free. A stable address needs a domain on
  Cloudflare (a few dollars a year); the free quick tunnel works without one, but its URL changes
  every time it starts.
- **Hardware (rough guide):** a 7–8B model at 4-bit needs about 6 GB of GPU memory and answers in
  roughly 1–3 seconds. On CPU only, expect 10–30 seconds, which is too slow for live calls.
- **Capacity:** one consumer GPU handles a few coaching requests at once; the rest wait their turn.
  That suits a small group of users, not dozens on calls at the same moment.
- **Privacy:** the coached lines pass through Cloudflare (which terminates HTTPS) and your PC. Tell
  your users, and don't log request bodies.

## 1. Run Ollama on loopback with a model loaded

Install Ollama from your distribution or <https://ollama.com/download>, then pull a model that
supports structured output:

```bash
ollama pull qwen2.5:7b
```

On Linux, Ollama runs as a systemd service. Keep it on loopback (the default) and add two settings:
keep the model in memory so the first request of the day isn't slow, and allow two requests at once.

```bash
sudo systemctl edit ollama.service
```

Add these lines in the editor that opens, then save:

```ini
[Service]
Environment="OLLAMA_HOST=127.0.0.1:11434"
Environment="OLLAMA_KEEP_ALIVE=24h"
Environment="OLLAMA_NUM_PARALLEL=2"
```

```bash
sudo systemctl restart ollama.service
```

```bash
ollama run qwen2.5:7b "Reply with the word ready."
```

```bash
ollama ps
```

`ollama ps` shows whether the model is on the GPU (`100% GPU`) or partly on the CPU. If it is on
the CPU, choose a smaller model.

Never set `OLLAMA_HOST=0.0.0.0` for this setup: Ollama has no login, and its API can also download
and delete models.

## 2. Put Caddy in front to check the key

Caddy forwards only the two requests the coach makes (`GET /api/tags` for the readiness check and
`POST /api/chat` for coaching) and only when they carry your key. Everything else gets a 401,
including model downloads and deletions.

Install Caddy (<https://caddyserver.com/docs/install>), then create a key and keep it somewhere safe:

```bash
openssl rand -hex 32
```

Save this as `/etc/caddy/Caddyfile`:

```caddyfile
# Listens on loopback only. HTTPS is handled by the tunnel in front of it.
http://127.0.0.1:8080 {
	@coach {
		header Authorization "Bearer {$COACH_KEY}"
		path /api/chat /api/tags
	}
	handle @coach {
		reverse_proxy 127.0.0.1:11434 {
			# Ollama only accepts requests addressed to itself.
			header_up Host localhost:11434
		}
	}
	handle {
		respond "Unauthorized" 401
	}
}
```

Give Caddy the key through its service environment rather than writing it into the file:

```bash
sudo systemctl edit caddy.service
```

```ini
[Service]
Environment="COACH_KEY=paste-the-key-here"
```

```bash
sudo systemctl restart caddy.service
```

Check both cases locally. The first should list your models; the second should print `Unauthorized`:

```bash
curl -s -H "Authorization: Bearer paste-the-key-here" http://127.0.0.1:8080/api/tags
```

```bash
curl -s http://127.0.0.1:8080/api/tags
```

## 3. Give it a public HTTPS address with Cloudflare Tunnel

Install `cloudflared`
(<https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/>).

**To try it out (no domain needed):**

```bash
cloudflared tunnel --url http://127.0.0.1:8080
```

It prints an address such as `https://random-words.trycloudflare.com`. It works until you stop the
command, and you get a new address next time, so use this only for testing.

**For a stable address (domain on Cloudflare):**

```bash
cloudflared tunnel login
```

```bash
cloudflared tunnel create sales-coach
```

```bash
cloudflared tunnel route dns sales-coach coach.example.com
```

Create `~/.cloudflared/config.yml`, using the tunnel ID and credentials file that `create` printed:

```yaml
tunnel: <tunnel-id>
credentials-file: /home/<you>/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: coach.example.com
    service: http://127.0.0.1:8080
  - service: http_status:404
```

Run it once to check, then install it as a service so it starts with your PC:

```bash
cloudflared tunnel run sales-coach
```

```bash
sudo cloudflared service install
```

From any other network (a phone hotspot is a good test), this should list your models:

```bash
curl -s -H "Authorization: Bearer paste-the-key-here" https://coach.example.com/api/tags
```

Optional but worthwhile: in the Cloudflare dashboard, add a rate-limiting rule for the hostname so a
leaked key can't keep your GPU busy.

## 4. Point each user's backend at it

Each user sets these before starting the backend:

```bash
export SALES_COPILOT_OLLAMA_BASE_URL=https://coach.example.com
```

```bash
export SALES_COPILOT_LLM_MODEL=qwen2.5:7b
```

```bash
read -rsp "Coach server key: " OLLAMA_API_KEY; echo; export OLLAMA_API_KEY
```

Optionally, so coaching keeps working when your PC is off:

```bash
read -rsp "Anthropic API key: " ANTHROPIC_API_KEY; echo; export ANTHROPIC_API_KEY
```

The base URL must be the `https://` address itself: the backend requires HTTPS when a key is set and
does not follow redirects. Open the capture page; the readiness check lists the models on your PC, and
warns if the model name doesn't match or the server can't be reached.

## Running it day to day

- **Keep the PC awake.** Turn off automatic suspend in your desktop's power settings; a sleeping PC
  looks the same as one that is switched off.
- **Slow responses delay the fallback.** Each backend waits up to 90 seconds for Ollama before trying
  Claude. If your PC is reachable but overloaded, users wait. If it's off, the tunnel fails quickly
  and Claude answers straight away.
- **Rotating the key.** Change `COACH_KEY` (`sudo systemctl edit caddy.service`), restart Caddy, and
  send users the new key. Everyone shares one key in this setup, so a user who leaves keeps access
  until you rotate it. Separate keys per user come with accounts, later.
- **Updating the model.** `ollama pull` a new model, then tell users the new `SALES_COPILOT_LLM_MODEL`.
  Keep the old one until everyone has switched.
- **Checking health.** `systemctl status ollama caddy cloudflared` on your PC; the readiness check on
  the user's side.

## Troubleshooting

The backend reports both 401 and 403 as "Ollama denied access. Check the backend API key", so test
from your PC with `curl` to tell them apart:

- **401 `Unauthorized`:** Caddy rejected the request. The key differs from `COACH_KEY` (check for a
  stray space or newline), or the path is not `/api/chat` or `/api/tags`.
- **403 with an empty body:** Ollama rejected the request because it was addressed to another host
  name. Check that the `header_up Host localhost:11434` line is in the Caddyfile and Caddy was
  restarted. (Tested: Ollama 0.40 answers 403 to a request for `coach.example.com` and 200 once the
  host is rewritten.)
- **502 or 530 from the public address:** the tunnel is up but Caddy or Ollama isn't running, or the
  tunnel connector on your PC is offline.
- **The capture page says the model isn't available:** the user's `SALES_COPILOT_LLM_MODEL` doesn't
  match a name in `ollama list` on your PC.

## When to move off your PC

Move the same three pieces (Ollama, Caddy, the tunnel or a normal HTTPS server) to a rented GPU
machine when any of these happen: users notice coaching is unavailable, requests queue during busy
hours, or you need to use your PC for something else while people are on calls. Nothing changes for
users except the base URL.
