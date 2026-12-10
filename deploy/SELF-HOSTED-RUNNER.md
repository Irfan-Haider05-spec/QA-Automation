# Staging tests behind bot protection: your own runner

> **Using Cloudflare?** You don't need this. In VeriQ, open the project's **CI setup** tab and add
> a token under **Cloudflare bot protection**. Each run then lets its own GitHub runner through
> for the run and removes it afterwards. Use your own runner only for bot protection that isn't
> Cloudflare's, or if you don't want to give VeriQ a Cloudflare token.

Cloudflare's Bot Fight Mode challenges GitHub's runners, whose datacenter IPs change on every
run. VeriQ then can't open the dashboards and every staging run says "Cloudflare's bot check
stopped the browser". Bot Fight Mode can't be skipped with a WAF rule on the Free plan, so it
would have to stay off, including for production.

The fix is to keep Bot Fight Mode on and run the staging and nightly jobs on one machine with a
fixed IP, then allow only that IP in Cloudflare. An IP Access rule set to *Allow* excludes that
IP from Cloudflare's security checks, Bot Fight Mode included. Pull request checks stay on
GitHub's runners: they read the code and never visit the site.

## 1. Choose the machine

Use a separate small server (a $6 droplet is enough) if you can. GitHub runs the repository's
workflow code on it, so anyone who can push to the staging branch can run commands there.

The VeriQ droplet works too, with the precautions below:
- The runner runs as its own user `gh-runner`, with no sudo and not in the `docker` group.
- VeriQ's `.env` files stay readable only by their owner (`chmod 600`).
- Only use this for a **private** repository with a protected staging branch.

## 2. Install what the browser needs (once, as root)

The action installs Chromium itself, cached between runs. The system libraries Chromium
needs are installed once by an admin, because the runner has no sudo:

```bash
# Node.js, only to run Playwright's dependency installer
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
# Chromium's system libraries, for the Playwright version VeriQ uses
sudo npx -y playwright@1.63.0 install-deps chromium
# The runner's user
sudo adduser --disabled-password --gecos "" gh-runner
```

## 3. Register the runner with the repository

1. On GitHub, open the frontend repository and go to **Settings → Actions → Runners → New
   self-hosted runner → Linux x64**. Keep the page open: it shows a download command and a
   one-hour registration token.
2. On the server, as `gh-runner`, run the page's download and extract commands in
   `~/actions-runner`, then configure the runner with the label `veriq`:

```bash
sudo -iu gh-runner
mkdir actions-runner && cd actions-runner
# … the page's curl and tar commands …
./config.sh --url https://github.com/<owner>/<repo> --token <token from the page> \
  --name veriq-staging --labels veriq --unattended
exit
```

3. Back as the admin, start the runner as a service so it survives reboots:

```bash
cd /home/gh-runner/actions-runner
sudo ./svc.sh install gh-runner
sudo ./svc.sh start
```

On the same GitHub page, the runner should now show as **Idle**.

## 4. Allow the server's IP in Cloudflare

1. Find the server's public addresses:

   ```bash
   curl -4 -s https://ifconfig.me; echo
   curl -6 -s https://ifconfig.me; echo
   ```

   If the server has IPv6, it may reach Cloudflare over IPv6, so allow both addresses.
2. In Cloudflare, select the zone, open **Security → Security rules**, then choose **Create rule
   → IP access rules**. Enter the IP, set the action to **Allow** and the zone to this website,
   and add a note such as "VeriQ staging runner". Repeat for the IPv6 address.

   The new dashboard offers this option only once the zone has at least one IP access rule.
   If it's missing, use **Security → WAF → Tools → IP Access Rules**.

An *Allow* rule applies to the whole zone, production included, so it lets only your own
server's IP through.

## 5. Point the staging job at the runner

In VeriQ, go to **CI setup** and enter `self-hosted, veriq` under **Runner for staging and
nightly**. Then open the setup pull request, or copy the workflow.

Alternatively, edit `.github/workflows/qa.yml` in the repository. In the `staging` job only,
change:

```yaml
    runs-on: ubuntu-latest
```

to:

```yaml
    runs-on: [self-hosted, veriq]
```

Keep the `pr` job on `ubuntu-latest`.

## 6. Check it, then turn Bot Fight Mode back on

1. With Bot Fight Mode still off, run the QA workflow (**Actions → QA → Run workflow** on the
   staging branch, or push). The staging job's log shows the runner name `veriq-staging`. The
   "Install Chromium" step says "No sudo on this runner: installing the browser only", and the
   run passes.
2. In Cloudflare, turn **Bot Fight Mode** back on.
3. Run the workflow again. The dashboards still log in, because the server's IP is allowed. A
   "Cloudflare's bot check stopped the browser" message means the rule isn't matching: check
   the IP (step 4, including IPv6).

## Undo

1. Set `runs-on` back to `ubuntu-latest`.
2. Delete the IP access rule.
3. Remove the runner: on the server run `sudo ./svc.sh stop && sudo ./svc.sh uninstall`, then
   as `gh-runner` run `./config.sh remove --token <token>`.
