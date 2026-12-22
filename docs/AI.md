# AI controls

AI is **off** for every organization until an owner or admin turns it on (**Settings → AI**). No
check, gate or report uses it. The agents that will write test cases go through the same single
door (`runAi` in `apps/api/src/lib/ai.ts`), so everything here holds for them too. Today the only
call VeriQ makes is the connection test in Settings.

## What an organization decides

| Setting | Meaning |
|---|---|
| On or off | Off: no call is sent, from the next call on |
| Monthly budget | Whole US dollars per calendar month (UTC), $10 at first, at most $5000; 0 stops every call |
| Model | Claude Haiku 5.5, Sonnet 5.6 (default) or Opus 5.6, with its price beside it |
| AI key | The organization's own Claude API key. Checked with Anthropic, encrypted in the vault, never shown again |

Removing the key also turns AI off: going on with the server's key would send the organization's
data through another account without anyone agreeing to it.

## Order of a call

1. AI off, no key, or a stored secret that can't be read: refused, nothing is sent.
2. Secrets and personal data are taken out (below).
3. The most the call can cost is reserved. If it doesn't fit in what is left of the budget, it is
   refused. Calls of one organization reserve one after the other, so they can't overrun together.
4. The call is logged with the cleaned text, then sent.
5. The real cost replaces the reserved one. A call the provider refused costs nothing. One that got
   no answer keeps the reserved cost, because it may have been charged.

The budget uses Anthropic's list prices (`AI_MODELS` in `packages/shared/src/ai.ts`, with the date
they were checked). Discounts, taxes and later price changes aren't in it. Set a spending limit in
the Claude Console as well: that one is Anthropic's own.

## What is taken out

Each value becomes a numbered placeholder, the same one each time: "log in as `[EMAIL_1]`".

- **Secrets VeriQ stores** for the organization: test accounts' passwords, the Cloudflare token,
  notification addresses and their signing secrets, the AI key. Also when URL-, JSON- or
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
out, the cost, and **What was sent**: the exact cleaned texts and the answer. The texts are deleted
after 30 days; the call and its cost stay. The app can't change what the log says was sent, or
delete a call. Turning AI on or off, and changes of budget, model and key, are in the audit log.

## Server settings

| Variable | Default | |
|---|---|---|
| `AI_API_KEY` | – | A Claude API key for organizations without their own. Unset: each needs its own key |
| `AI_PLATFORM_BUDGET_USD` | `20` | The most all organizations **together** spend on that key per month |

With `AI_API_KEY` set and open sign-up, anyone who signs up can use that key until the shared budget
is gone. Leave it unset unless you want to pay for others.

Anthropic processes what is sent under its own terms, chosen by the account the key belongs to.
