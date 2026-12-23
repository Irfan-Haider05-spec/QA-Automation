# AI controls

VeriQ brings its own AI. The server names a model; users need no account, subscription or key.

AI is **off** for every organization until an owner or admin turns it on (**Settings → AI**). No
check, gate or report uses it. Two things call it: the connection test in Settings, and the
[Test Designer](TEST-DESIGNER.md), when someone presses **Write with AI**. Both go through one door
(`runAi` and `askAi` in `apps/api/src/lib/ai.ts`), and so will later agents.

## Choosing the model

Any service with the OpenAI chat API works. Changing the model is a change of settings and a
restart, not of code.

| | On your computer, with Ollama | Hosted |
|---|---|---|
| `AI_API_URL` | `http://127.0.0.1:11434/v1` | the service's address, up to and including its version |
| `AI_MODEL` | `qwen2.5:7b-instruct-q4_K_M` (a name from `ollama list`) | the service's name for the model |
| `AI_API_KEY` | – | your key |
| `AI_PRICE_INPUT_USD`, `AI_PRICE_OUTPUT_USD` | – | its prices per million tokens; required with a key |

**With Ollama, also set its context length** to `AI_CONTEXT_TOKENS`, or it cuts longer texts without
saying so. On Windows, in PowerShell: `setx OLLAMA_CONTEXT_LENGTH 8192`, then quit Ollama from the
tray and start it again. From inside a container, the computer's Ollama is
`http://host.docker.internal:11434/v1`. Ollama has no login: never open its port to the internet.

| Variable | Default | |
|---|---|---|
| `AI_CONTEXT_TOKENS` | `8192` | What the model takes, text and answer together. Longer texts are refused. The Test Designer needs 8000 or more |
| `AI_MAX_PARALLEL` | `1` | Calls answered at the same time, per API process; the others wait. Raise it for a hosted model |
| `AI_TIMEOUT_SECONDS` | `600` | Longest wait for a turn, and then for an answer |
| `AI_ORG_MONTHLY_TOKENS` | `1000000` | Per organization and calendar month (UTC). A plan's `monthlyAiTokens` comes first |
| `AI_PLATFORM_BUDGET_USD` | `20` | The most all organizations together may cost per month, at the prices above |

### For testing: a server with the model on your own computer

VeriQ on a server can use the Ollama on your computer over a private VPN, here Tailscale (its free
plan is enough). Nothing is opened to the internet, and Ollama itself stays on `127.0.0.1`.

1. **Computer:** install Tailscale and sign in. Then, in PowerShell opened as administrator:

   ```powershell
   setx OLLAMA_CONTEXT_LENGTH 8192      # then quit Ollama from the tray and start it again
   tailscale serve --bg --tcp 11434 tcp://127.0.0.1:11434
   tailscale ip -4                      # the address for the next steps, 100.x.y.z
   ```

2. **Server:** install Tailscale, sign in to the same account, and check the way there, first from
   the server, then from the API's container (in `deploy/`, with the compose file you use):

   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up
   curl http://100.x.y.z:11434/v1/models
   docker compose -f docker-compose.api.yml exec api node -e "fetch('http://100.x.y.z:11434/v1/models').then(r=>r.text()).then(console.log)"
   ```

   Both list the model. If the answer is 403, Ollama refuses the address: on the computer, turn the
   `serve` command off, run `setx OLLAMA_HOST 100.x.y.z:11434` and restart Ollama. It then listens on
   the VPN alone, and no longer on `127.0.0.1`.

3. **`deploy/.env` on the server**, then `docker compose -f docker-compose.api.yml up -d api`:

   ```
   AI_API_URL=http://100.x.y.z:11434/v1
   AI_MODEL=qwen2.5:7b-instruct-q4_K_M
   ```

VeriQ counts a VPN address as the server's own network, so the dashboard says no other company gets
the texts. Your computer does: turn AI on only in your own test organizations. While the computer is
off or asleep, calls fail within seconds with "The AI server can't be reached"; everything else in
VeriQ goes on. To stop: `tailscale serve --tcp=11434 off`, and empty the two settings.

Cloudflare's proxy ends a request after about 2 minutes, and a slow computer may need
longer for its first answer. Load the model first (`ollama run qwen2.5:7b-instruct-q4_K_M "hi"`). If
the connection test still ends with an error, the AI log shows the answer once it is there.

## Order of a call

1. No AI on the server, or AI off in the organization: refused, nothing is sent.
2. The call waits its turn. Organizations take turns, so one with many calls doesn't hold up the rest.
3. Secrets and personal data are taken out (below). A stored secret that can't be read stops the call.
4. The most the call can use is reserved. If it doesn't fit in the organization's tokens or the
   server's budget, it is refused. Calls at the same time can't overrun either together.
5. The call is logged with the cleaned text, then sent.
6. What it really used replaces what was reserved. A refused call counts as nothing. One that got no
   answer keeps the reserved amount, because the model may have worked on it.

`askAi` also holds the answer to a JSON schema, and checks it again itself. An answer that doesn't
fit is asked again once, with what was wrong; then the call fails. What a model writes is never
used unchecked.

## Who gets the texts

Before turning AI on, the dashboard says where the model runs: on the server's own network (judged
by the address in `AI_API_URL`), or at another company, by its host name. The answer is kept with
the yes. **When the server moves to another provider, AI goes off** until an owner or admin agrees
again. A change of model at the same provider doesn't need that.

## What is taken out

Each value becomes a numbered placeholder, the same one each time: "log in as `[EMAIL_1]`".

- **Secrets VeriQ stores** for the organization: test accounts' passwords, the Cloudflare token,
  notification addresses and their signing secrets, the server's AI key. Also when URL-, JSON- or
  base64-encoded.
- **Secrets by their name or format:** values of `password`, `token`, `apiKey` and similar names in
  JSON, code, `.env`, URLs, HTML and headers; logins in connection strings; private keys, JWTs, keys
  of well-known services; long random strings.
- **Personal data:** email addresses, phone numbers, card numbers, bank accounts (IBAN), Pakistani
  CNIC and US SSN numbers, public IP addresses, and values of names such as `fullName`, `address`
  and `dateOfBirth`.

**What it can't promise.** Rules find what has a recognizable form. A person's name, an address or a
password in an ordinary sentence ("the code is blue horse") stays, unless VeriQ stores it. Test
with made-up data, not with a copy of production.

## The log

**Settings → AI log** shows owners and admins every call: when, what for, the result, what was taken
out, the tokens, and **What was sent**: the exact cleaned texts and the answer. The texts are deleted
after 30 days; the call and its size stay. The app can't change what the log says was sent, or
delete a call. Turning AI on or off is in the audit log.
