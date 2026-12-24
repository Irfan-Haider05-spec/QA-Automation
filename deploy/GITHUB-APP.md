# GitHub App for "Connect GitHub repo"

With this App registered once by the operator, a developer connects a repository from the
dashboard (project → **CI setup** → **Install VeriQ on GitHub** → pick the repo). VeriQ then
creates the project API key, stores it as the repository secret `QA_PLATFORM_API_KEY`, sets
the variable `QA_STAGING_URL`, and opens a pull request with `.github/workflows/qa.yml` and
`qa.config.ts`. The pull request is cut from and opens into the branch named in **Branch that
deploys to staging** (`staging` by default), so production only gets the files through the
team's usual release; a repository without that branch gets it on its default branch (with a
staging environment chosen, a missing branch is an error instead). Nothing changes until
someone merges that pull request. If the branch already has VeriQ's two files in an older
version, the pull request updates them (the change shows in the pull request). Untick **Update
VeriQ's files if the repository already has them** to keep your own versions. No other file is
ever touched.
GitHub runs the nightly schedule only from the default branch, so that part starts once the
workflow reaches it.

For a frontend project (stack *Frontend / web app*) pick every environment whose dashboards
it deploys (one per host) and name the deploy checks your host posts on each commit
(default `*staging*`, e.g. Cloudflare's "Workers Builds: <worker>"). Each environment's job
waits only for its own check: one named after another environment (e.g. `…-business` for the
admin job) is skipped, and a failed deploy shows in VeriQ as a "Couldn't test" run with the
build log link. No `QA_STAGING_URL` is
set: each CI run reads the dashboards (URL, login page, the account it logs in as) from the
environment on the platform, so a dashboard that moves is changed there and the next run uses
it, with no edit to `qa.config.ts`. An environment without dashboards is refused before
anything is written.

An app that isn't hosted yet (CI setup → *Not hosted yet: start it in GitHub for each test*)
gets a workflow that starts it inside GitHub for every pull request, push and night, with
fresh databases and the repository secrets you named, and tests it there. No
`QA_STAGING_URL`, domain or verification is involved. The environment you pick must have its
URLs on `http://127.0.0.1:<port>` (the API's on the app's port), or nothing is written. The
pull request lists the secrets to add before merging.

If Cloudflare's Bot Fight Mode blocks GitHub's runners, add a token under **Cloudflare bot
protection** on the same tab. This works before or after the pull request, with no change to the
workflow: each run lets its own runner through for the run and removes it afterwards. For
other bot protection, fill in **Runner for staging and nightly** (e.g. `self-hosted, veriq`)
and see [SELF-HOSTED-RUNNER.md](SELF-HOSTED-RUNNER.md).

Merging the setup pull request runs the first check at once on what is deployed: that push
changes only VeriQ's files, so the job does not wait for a new deploy. Every later push to the
staging branch that changes the app waits for its deploy as before.

Without the App, everything else works as before: the CI setup tab shows the files to copy.

The examples use the split setup (dashboard `https://qa.example.com`, API
`https://api.qa.example.com`). On a one-server install both are your `DOMAIN`.

## 1. Register the App

GitHub → your organization (or your account) → **Settings → Developer settings → GitHub Apps
→ New GitHub App**.

| Field | Value |
|---|---|
| GitHub App name | e.g. `VeriQ Acme` (its URL name becomes the slug) |
| Homepage URL | `https://qa.example.com` |
| Redirect URI (older screens: Callback URL), under "Identifying and authorizing users" → **Add redirect URI** | `https://qa.example.com/github/callback` (the dashboard); leave "Allow wildcard matching" off |
| Expire user authorization tokens | leave on |
| Request user authorization (OAuth) during installation | **on** (required: this is how VeriQ proves who installed it) |
| Enable Device Flow | off |
| Redirect on update | **on** |
| Setup URL | leave empty |
| Webhook → Active | on |
| Webhook URL | `https://api.qa.example.com/api/v1/github/webhook` (the API) |
| Webhook secret | output of `openssl rand -hex 32` |
| Where can this GitHub App be installed? | **Any account** if clients install it on their own repositories; otherwise only on this account |

**Repository permissions** (nothing else):

| Permission | Access | Why |
|---|---|---|
| Contents | Read and write | read the app's setup; the setup branch and its files |
| Workflows | Read and write | GitHub requires it to add a file under `.github/workflows/` |
| Pull requests | Read and write | open the setup pull request, see when it is merged |
| Secrets | Read and write | set `QA_PLATFORM_API_KEY` (encrypted with the repository's key) |
| Variables | Read and write | set `QA_STAGING_URL` |
| Metadata | Read-only | mandatory |

Open **Repository permissions** (it starts collapsed) to set these. No account permissions and no event subscriptions are needed (GitHub always sends the
uninstall event, which VeriQ uses to forget the installation).

Create the App, then on its page:

1. **General**: note the **App ID** and the **Client ID**. **Public page** shows the URL name
   in `github.com/apps/<slug>`.
2. **Credentials** (left menu; older screens show these on General): **Generate a new client
   secret** and copy it at once (GitHub shows it only once).
3. **Credentials → Generate a private key**: a `.pem` file downloads. Encode it onto one line:
   - Linux: `base64 -w0 veriq.private-key.pem`
   - macOS: `base64 -i veriq.private-key.pem | tr -d '\n'`
   - Windows PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("veriq.private-key.pem"))`

Keep the `.pem`, the client secret and the webhook secret out of git and chat.

## 2. Add the settings to `deploy/.env` on the server

```bash
# Connect GitHub repo: all five GITHUB_APP_* or none
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=veriq-acme
GITHUB_APP_CLIENT_ID=Iv23...
GITHUB_APP_CLIENT_SECRET=...
GITHUB_APP_PRIVATE_KEY_BASE64=LS0tLS1CRUdJTi...
GITHUB_WEBHOOK_SECRET=...            # the same value as in the App's webhook settings
```

Nothing else: `PUBLIC_API_URL` (what the generated workflow calls) is set by the compose file
from `API_DOMAIN` (or `DOMAIN` on one server), and the workflow downloads the VeriQ action from
this server (`/api/v1/runner/action.tgz`, unlocked by the project's API key), so no action
repository is named or configured. An old `GITHUB_ACTION_REF` line can be deleted; it is no
longer read.

Then recreate the API so it reads them:

```bash
cd deploy && docker compose up -d api
docker compose logs api --tail 20     # a partial GITHUB_APP_* set stops it with a clear error
```

The dashboard needs no change: `/github/callback` is a normal page of it.

GitHub Enterprise Server: also set `GITHUB_API_URL=https://<host>/api/v3` and
`GITHUB_URL=https://<host>` (both must be `https://`).

## 3. Check it

1. Log in as an owner or admin, open a project → **CI setup**. A **Connect GitHub repo**
   panel appears (it stays hidden while the App isn't configured).
2. Optionally pick the staging environment.
3. **Install VeriQ on GitHub** → choose the account and repositories on GitHub → you return to
   the CI setup tab. Already installed? **Link an existing installation**.
4. Pick the repository → **Open setup pull request** → the link to the pull request appears.
   On GitHub, the repository has the secret (and the variable when the environment has an
   API URL), and the pull request holds the two files. Merge it to turn the checks on.

## More than one GitHub account

The CI setup tab lists the **Linked GitHub accounts** (owners and admins): **Add a GitHub
account** installs VeriQ on another account, **Link an existing installation** links one that
is already installed, **Manage on GitHub** opens the installation (choose repositories there,
or uninstall), and **Remove** unlinks it from VeriQ (it stays installed on GitHub).

- The App must be **public** to be installed on any account other than the one that owns it.
  If GitHub says "… is a private GitHub App", open the App's settings → **Advanced** →
  **Make public**. (This is what "Any account" at creation sets; an App made with "Only on this
  account" stays private until you change it here.) Public only means others may install it;
  it sees nothing until they do, and only the repositories they choose.
- GitHub links the installations of the GitHub user signed in to github.com in that browser.
  For a second personal account, sign out of GitHub (or use another browser profile), sign in
  as that account, then choose **Add a GitHub account**. An organization can be added by any
  of its owners.

**Connect again** replaces the secret with a new key and revokes the previous one;
**Disconnect** revokes the key (the files stay in the repository). Uninstalling the App on
GitHub removes the installation from VeriQ automatically.

## Troubleshooting

| What you see | Fix |
|---|---|
| "GitHub didn't return a sign-in code" on `/github/callback` | Turn on *Request user authorization (OAuth) during installation*, then use **Link an existing installation** |
| "Your GitHub account can't see a VeriQ installation yet" | Install the App on the account that owns the repository |
| Repository missing from the list | **Manage on GitHub** next to the account → add the repository to the App's access |
| "… is a private GitHub App" when adding another account | App settings → **Advanced** → **Make public** |
| A second personal account doesn't appear after linking | GitHub linked the account signed in to github.com: sign in there as the other account, then **Add a GitHub account** |
| 403 when opening the pull request | The App lacks a permission above (often **Workflows**); after changing permissions, the account owner must accept the new permissions on GitHub |
| Webhook deliveries fail with 401 | `GITHUB_WEBHOOK_SECRET` differs from the App's webhook secret |
