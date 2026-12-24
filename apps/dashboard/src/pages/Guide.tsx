import { Link } from "react-router-dom";
import { useCurrentOrg } from "../lib/org";
import { useNewProject } from "../lib/newProject";
import { startTour } from "../components/Tour";
import { PLATFORM_URL } from "../api/client";
import { useGitHub } from "../api/queries";

/** A screen, button, field or message of the app, by its exact name (test/docs-drift.test.ts checks it exists) */
const Ui = ({ children }: { children: string }) => <b>{children}</b>;

/** In-app integration guide: how to put VeriQ on a project, end to end. */
export function GuidePage() {
  const { orgId, can, role } = useCurrentOrg();
  const github = useGitHub(orgId).data?.enabled;
  const newProject = useNewProject(), wizard = github && (role === "owner" || role === "admin");
  return (
    <div className="page guide">
      <div className="page-head">
        <div>
          <h1>Integration guide</h1>
          <p className="sub">How to put VeriQ on a project — from the first local check to CI and this dashboard.</p>
        </div>
        <button type="button" className="btn" onClick={startTour}>Take the tour</button>
      </div>

      <section className="panel">
        <div className="panel-body">
          <p>
            VeriQ tests a project from the outside. For an API it reads the code to find routes, roles and the
            login, then runs read-only checks against the running staging copy; for a frontend it opens the
            staging dashboards in a browser, logs in with the test accounts and checks every page it reaches.
            <b>Nothing from VeriQ ships inside your app</b> — you add a config file and a CI workflow, nothing more.
          </p>
          <p className="muted small">
            In the commands below, <code>qa</code> means <code>node &lt;path-to-veriq&gt;/bin/qa.mjs</code>.
            Run it from the project you want to test.
          </p>
        </div>
      </section>

      <section className="panel" aria-labelledby="ways-h">
        <div className="panel-head"><h2 id="ways-h">Which way fits your project?</h2></div>
        <div className="panel-body">
          <p>You don't need a server or a domain to start. Pick the first one that matches where your code is today:</p>
          <ul className="bullets">
            <li>
              <b>Only on GitHub, not hosted yet.</b> In <Ui>CI setup</Ui>, choose <Ui>Not hosted yet: start it in GitHub for each test</Ui>.
              Each pull request, push and night, GitHub starts your app (with a fresh database if you tick one), VeriQ tests it there and stops it.
              Give the environment the URL <code>http://127.0.0.1:&lt;port&gt;</code> and create its test accounts in your <Ui>Seed command</Ui>. No domain, no verification, no server cost.
              With the GitHub App, <Ui>Fill in from your repository</Ui> → <Ui>Read the repository</Ui> suggests the <Ui>Language</Ui>, commands (including the <Ui>Migration command</Ui>), port, databases and <Ui>Environment variables</Ui> for Node.js, Python and PHP apps, each with the file it came from; check them, then <Ui>Use these settings</Ui>.
            </li>
            <li>
              <b>On free hosting</b> (Vercel, Netlify, Cloudflare Pages, Render…). Use the address it gives you (e.g. <code>my-app.vercel.app</code>) as the environment's URL and keep
              <Ui> On a server: your staging, or free hosting such as Vercel, Netlify or Render</Ui>. Tests from GitHub need no verification; to also run tests from VeriQ (<Ui>Run now</Ui>, schedules), verify it with the route method: for a static site, put the file in <code>public/.well-known/</code>.
            </li>
            <li><b>On your own staging server.</b> The fast path below.</li>
            <li>
              <b>Any of these, from the first minute:</b> every pull request already gets the checks that only read the code (committed secrets, routes without auth, missing validation),
              with nothing running at all. And <code>qa run --suite local --upload</code> tests the app on your own computer and sends the result here.
            </li>
          </ul>
        </div>
      </section>

      <section className="panel" aria-labelledby="fast-h" data-testid="guide-fast-path">
        <div className="panel-head"><h2 id="fast-h">{github ? "Fastest: connect a GitHub repository" : "Set up a project on this platform"}</h2></div>
        <div className="panel-body">
          {wizard && (
            <>
              <p><Link to={newProject}>New project</Link> takes you from the repository to the first run on one page:</p>
              <ol className="steps">
                <li><Ui>Repository</Ui>: pick it. VeriQ reads the <Ui>Branch that deploys to staging</Ui>, the apps, their login pages and the roles in the code; change what isn't right.</li>
                <li><Ui>Address</Ui>: give staging's URL. <Ui>Check and continue</Ui> opens it at once and says what is wrong when it doesn't answer.</li>
                <li><Ui>Test accounts</Ui>: a login, its password and its role; <Ui>Add another account</Ui> for each further one. An API needs its own: two customers with the same role, so VeriQ can check that one can't read the other's data, and an admin. <Ui>Try the login now</Ui> needs the domain verified; otherwise the first run logs in.</li>
                <li><Ui>Pull request</Ui>: <Ui>Open setup pull request</Ui>. For a frontend it can also prove the domain is yours. Merge it, and the page follows it to the first run.</li>
              </ol>
              <p>Leave whenever you like: the project shows <Ui>Continue setup</Ui> until its first run. A frontend and its backend are two projects of the same client. The same setup, step by step on the project's own tabs:</p>
            </>
          )}
          <ol className="steps">
            <li>
              {can("projects.create") ? <><Link to={`/o/${orgId}/projects?new=1`}>Create the project</Link></> : <>Ask an admin to create the project</>} and pick
              its stack: your API's framework (e.g. <Ui>Node.js / Express</Ui>), or <Ui>Frontend / web app</Ui> for dashboards only, tested in a browser.
            </li>
            <li>
              In <Ui>Environments</Ui>, add staging. For an API, give its base URL. For a frontend, add one environment per
              dashboard host, with each dashboard's URL and login page. Then <Ui>verify the domain</Ui> and add the
              <Ui> test accounts</Ui> (one per role); for each dashboard, <Ui>Logs in as</Ui> picks the account it uses.
              Runs read these URLs, login pages and accounts from here every time, so you change them here, not in the repository.
            </li>
            <li>
              Does your site use Cloudflare's Bot Fight Mode? In the project's <Ui>CI setup</Ui> tab, add a token under
              <Ui> Cloudflare bot protection</Ui> (once). Each run then lets its own runner through and removes it afterwards.
            </li>
            <li>
              {github
                ? <>In <Ui>CI setup</Ui>, set the <Ui>Branch that deploys to staging</Ui> (for a frontend, also tick its environments), choose <Ui>Install VeriQ on GitHub</Ui>, pick the repository and <Ui>Open setup pull request</Ui>. VeriQ sets the secret and opens a pull request with the workflow and <code>qa.config.ts</code>.</>
                : <>In <Ui>CI setup</Ui>, set the <Ui>Branch that deploys to staging</Ui>, copy the workflow and <code>qa.config.ts</code> into the repository, and add the repository secret it lists.</>}
            </li>
            <li>Merge it. The merge runs the first check right away on what is deployed now; after that, every push to the staging branch is tested once it is deployed.</li>
          </ol>
          <p className="muted small">An API backend's routes, login route and public routes are read from your code on every run, so there are no paths to fill in. The numbered steps further down are the manual route and explain what each piece does.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="results-h">
        <div className="panel-head"><h2 id="results-h">Where the results show</h2></div>
        <div className="panel-body">
          <ul className="bullets">
            <li><Ui>Runs</Ui>: every run, from GitHub or this platform. <Ui>Test runs</Ui> tested the code; <Ui>Couldn't test</Ui> lists runs stopped by a setup problem, with what stopped each one. Those open no issues.</li>
            <li><Ui>Issues</Ui>: each problem once, however often it's found, with where it is (pages and elements, or file and line), how to fix it and how it was found. A problem on a page also shows the app, the test account, <Ui>Steps to reproduce</Ui>, the <Ui>Browser errors</Ui> and <Ui>Failed requests</Ui> seen there, and the screenshot.</li>
            <li><Ui>Readiness</Ui>: a 103-item production checklist and what is shown to be in place, by VeriQ's tests or the team's word.</li>
            <li><Ui>Checks</Ui>: how accurate each check is on the project, from your reviews, and whether it may fail the gate (below).</li>
            <li><Ui>Reports</Ui>: quality over a period for a client or a project, with its production readiness. The pass rate counts only runs that tested the code; download it as PDF or CSV, or share a link.</li>
            <li>In GitHub: a "QA gate" status on each commit and the job's log, which names every problem and its cause.</li>
          </ul>
        </div>
      </section>

      <section className="panel" aria-labelledby="review-guide-h">
        <div className="panel-head"><h2 id="review-guide-h">Review issues, so VeriQ stays accurate</h2></div>
        <div className="panel-body">
          <p>Open an issue and say what it is under <Ui>Review</Ui>:</p>
          <ul className="bullets">
            <li><Ui>Real problem</Ui>: it stays open until a run no longer finds it. If it was ignored, it opens again.</li>
            <li><Ui>False positive</Ui> or <Ui>Not applicable</Ui>, with why: the issue is ignored with that reason, and the next run from GitHub or this platform no longer fails on it. Issues you accept for now or ignore count the same way.</li>
            <li>The <Ui>Not reviewed</Ui> filter on <Ui>Issues</Ui> lists what is left to judge.</li>
          </ul>
          <p>The <Ui>Checks</Ui> tab counts the reviews for each check. <Ui>Blocking</Ui> checks fail the gate at your severity; <Ui>Advisory</Ui> ones report without failing it. Checks marked <Ui>Beta</Ui> read code patterns and haven't been measured on customer projects yet, so they are advisory until reviews show they are accurate. When enough reviews agree, the tab suggests <Ui>Make blocking</Ui> or <Ui>Make advisory</Ui>; owners and admins choose. A repository can also decide in qa.config.ts with <code>gate.blocking</code> and <code>gate.advisory</code>, and that wins for its runs.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="fresh-guide-h">
        <div className="panel-head"><h2 id="fresh-guide-h">Start counting again</h2></div>
        <div className="panel-body">
          <p>When older runs no longer describe a project (VeriQ was updated, the setup changed, a big release), use <Ui>Fresh start</Ui> in the project's <Ui>Settings</Ui>, say why, and press <Ui>Start fresh</Ui>:</p>
          <ul className="bullets">
            <li>The runs list, the status bar, <Ui>Trends</Ui>, <Ui>Readiness</Ui> and reports use only the runs after it. Earlier runs are kept: <Ui>Show earlier runs</Ui> on the <Ui>Runs</Ui> tab lists them, marked before the fresh start.</li>
            <li>Open issues are <Ui>Archived</Ui>. A new run that finds one opens it again, as new. Accepted and ignored issues, and every review, stay as they are.</li>
            <li>You can do it again whenever you need, for example after failed test runs or a fix to the setup: <Ui>Start fresh again</Ui> counts from that moment, and the runs since the last fresh start are hidden too. Nothing is deleted.</li>
            <li><Ui>Count every run again</Ui> undoes it: every run counts again and every archived issue opens again.</li>
          </ul>
        </div>
      </section>

      <section className="panel" aria-labelledby="rd-guide-h">
        <div className="panel-head"><h2 id="rd-guide-h">Production readiness</h2></div>
        <div className="panel-body">
          <p>The <Ui>Readiness</Ui> tab of a project lists the things a team should have before real users arrive (103 in all), and how each one is known. Only the items that apply to the project's stack are listed and counted: a web frontend gets no database or API items, an API without dashboards no accessibility or page-speed items. Change the stack in <Ui>Settings</Ui> if it's wrong.</p>
          <ul className="bullets">
            <li><b>VeriQ checks it</b> (CORS, cross-site scripting, upload limits, certificates…): <Ui>Verified by VeriQ</Ui> only when a run in the last 30 days actually tested it and found nothing. A check that was skipped, or not set up for that item, proves nothing; <Ui>Not tested yet</Ui> names the check to turn on. Such an item can be marked not applicable, never "in place".</li>
            <li><b>Your test</b> (refunds, plan limits, transactions…): tag a test case, an API scenario or a DB rule with <code>readiness:</code> and the item's id (for example <code>readiness:refunds</code>). A passing one verifies the item; a failing one is a problem. Or confirm it yourself.</li>
            <li><b>Team confirms</b> (backups, postmortems, feature flags): press <Ui>Confirm</Ui> and say what is in place, with a link if you have one. It is asked again after 90 days.</li>
          </ul>
          <p className="muted small">The client report shows only each item's status, never the team's notes or links.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="up-guide-h">
        <div className="panel-head"><h2 id="up-guide-h">Uptime</h2></div>
        <div className="panel-body">
          <p>In a project's <Ui>Uptime</Ui> tab, VeriQ's server checks a hosted environment from outside, every minute or as you set. The environment's domain must be verified first, so nobody can point the monitor at someone else's site.</p>
          <ul className="bullets">
            <li><Ui>Path to check</Ui>: a route that answers 200 without logging in, such as the health route. A 404 or 401 shows <Ui>Check the path</Ui> and counts as neither up nor down.</li>
            <li>Two failed checks in a row open an incident; the next answer closes it. Notification channels that tick <Ui>Environment down</Ui> and <Ui>Environment back up</Ui> are told both.</li>
            <li>Availability counts only checked time, and each number says how many checks it rests on. After 7 days of checks the readiness item "Uptime monitored" is verified, or shows a problem below your <Ui>Target (%)</Ui>.</li>
            <li>An app that runs inside GitHub (127.0.0.1) can't be monitored from VeriQ: monitor your hosted staging or production.</li>
          </ul>
        </div>
      </section>

      <section className="panel" aria-labelledby="setup-guide-h">
        <div className="panel-head"><h2 id="setup-guide-h">Check setup before the first run</h2></div>
        <div className="panel-body">
          <p>Each environment's card on <Ui>Environments</Ui> has <Ui>Check setup</Ui>. In about a minute it checks, one row each, with the fix and a link to where it's made:</p>
          <ul className="bullets">
            <li>the domain is verified, and the API answers (a server that sleeps when idle, such as a free Render service, shows as slow, with how to keep it awake);</li>
            <li>for each dashboard: its login page opens (not a 404 or Cloudflare's bot check), it has a test account, and VeriQ can log in with it. The login is tried by VeriQ's runner in a browser and fills in on the card;</li>
            <li>VeriQ's side: the runner, and whether screenshots are kept.</li>
          </ul>
          <p><Ui>Fix this</Ui> rows stop runs from testing; <Ui>Look at this</Ui> rows make them slower or less complete. Fix, then <Ui>Check again</Ui>. A setup check stores no run. A run that says "Couldn't test" links to it.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="appmap-guide-h">
        <div className="panel-head"><h2 id="appmap-guide-h">What VeriQ knows about a project</h2></div>
        <div className="panel-body">
          <p>The project's <Ui>App map</Ui> tab puts it in one place: the environments, the API's routes and who may call each (anyone, any logged-in user, or some roles), each dashboard's pages, the roles with their test accounts, and the checks that ran.</p>
          <p><Ui>What VeriQ doesn't know yet</Ui> lists what is missing and how to add it, for example a role that routes need and no test account has, or a dashboard whose pages haven't been seen. <Ui>Download JSON</Ui> gives the same map to tools. Open <Ui>Fields</Ui> at a route or a page's <Ui>What it shows</Ui> for the names VeriQ saw. The map holds names of fields, buttons, accounts and roles, never logins, passwords or values. After a run from CI it also shows when the code refuses something.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="cases-guide-h">
        <div className="panel-head"><h2 id="cases-guide-h">Write your own test cases</h2></div>
        <div className="panel-body">
          <p><Ui>Test cases</Ui> holds the tests only your team can write: what a refund must do, who may read an order. One format covers API steps, a journey through a dashboard, a database rule, and steps for a person.</p>
          <ol className="bullets">
            <li><Ui>Add test cases</Ui>: start from an example or open a file. The dialog says in plain words what each case does, and what is wrong with it.</li>
            <li>It is a <Ui>Draft</Ui>: nothing runs until someone reads it and presses <Ui>Approve</Ui>.</li>
            <li>Approved, it is <Ui>Advisory</Ui>: it runs with every staging and full run, from VeriQ and from CI. A failure opens an issue, but doesn't fail the gate.</li>
            <li>After three passes in a row an owner or admin can press <Ui>Make blocking</Ui>. Changing a case makes it a draft again.</li>
          </ol>
          <p>A case that changes data runs only on an environment marked disposable. A case that couldn't run shows why: a missing test account, or two buttons with the same name. That is never counted as a failure of your app.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="ai-guide-h">
        <div className="panel-head"><h2 id="ai-guide-h">Let AI write test cases</h2></div>
        <div className="panel-body">
          <p>AI is off at first, and no check needs it. VeriQ brings its own, so you need no account or key. In <Ui>Settings</Ui>, an owner or admin can:</p>
          <ol className="bullets">
            <li>Press <Ui>Turn AI on</Ui>. It says where the AI runs and what it gets.</li>
            <li>Press <Ui>Test the connection</Ui>, then open <Ui>What was sent</Ui> in the <Ui>AI log</Ui>: the made-up email and password in the test were taken out.</li>
          </ol>
          <p>Then, on a project's <Ui>Test cases</Ui> tab, press <Ui>Write with AI</Ui>:</p>
          <ol className="bullets">
            <li>Choose API modules and pages. The AI finds their rules itself, in the code your last run from CI read, and writes test cases for them. Under <Ui>Anything it should know? (optional)</Ui> add only what the code can't say. It writes for one after the other; a part can take a few minutes, and you can close the page.</li>
            <li>Open the rules it went by: each names the line of code it comes from. The code says what the app does today, so check that the rule is right.</li>
            <li>Read each draft, then approve, change or retire it. The list of ideas left out says what VeriQ refused and why, for example a field your API doesn't have.</li>
          </ol>
          <p>It knows only what the <Ui>App map</Ui> knows: send a run from CI and press <Ui>Run now</Ui> once before you start. A page VeriQ hasn't looked at that way can't be chosen. The tab counts how many of its cases were approved as written.</p>
          <p>Secrets and personal data are taken out before anything is sent. Names in ordinary sentences can't all be recognized, so test with made-up data.</p>
        </div>
      </section>

      <section className="panel" aria-labelledby="ct-h">
        <div className="panel-head"><h2 id="ct-h">When a run says "Couldn't test"</h2></div>
        <div className="panel-body">
          <p>The code wasn't tested: the environment couldn't be reached or a test account couldn't log in. The run's page and the GitHub job's log say why:</p>
          <ul className="bullets">
            <li><Ui>Your app couldn't be prepared in GitHub</Ui>, <Ui>Your app stopped right after starting in GitHub</Ui> or <Ui>Your app didn't answer</Ui>: for an app that runs in GitHub. The job's <Ui>Your app's log, then stop it</Ui> step shows its output. Usually a missing secret (add it under <Ui>Secrets your app needs</Ui>), a wrong <Ui>Start command</Ui>, or an app that doesn't listen on the <Ui>Port</Ui> (it gets PORT).</li>
            <li><Ui>Your deploy failed, so nothing new was tested</Ui>: your host's build of this commit failed (for example a Cloudflare Workers build), so VeriQ didn't test the old version. Open the build log the message links to, fix the build, then push again. Each environment waits only for its own build: a failed build of one dashboard doesn't stop the test of another.</li>
            <li><Ui>Cloudflare's bot check stopped the browser</Ui>: add a token under <Ui>Cloudflare bot protection</Ui> in <Ui>CI setup</Ui>.</li>
            <li><b>the login request … answered 401</b> (or "Invalid credentials"): the test account's email or password doesn't match staging. Fix it in <Ui>Environments</Ui>.</li>
            <li><Ui>got no answer</Ui>: the API refused the dashboard's origin (CORS) or is down. Allow the dashboard's origin on the API.</li>
            <li><Ui>The API may be asleep or starting up</Ui>: the login request had no answer after two minutes. VeriQ waits that long for an API that is starting (free hosting such as Render stops a service after 15 minutes without requests and takes about a minute to start it). Run again, or keep the API awake with an uptime check every few minutes.</li>
            <li><Ui>login form fields not found</Ui>: the login page's address is wrong, or its form is unusual; check the dashboard's login page in <Ui>Environments</Ui>.</li>
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>1 · Prepare</h2></div>
        <div className="panel-body">
          <ul className="bullets">
            <li>In the VeriQ folder, run <code>npm ci</code> once (Node 20 or newer).</li>
            <li>In the project, make a branch: <code>git checkout -b veriq-setup</code>.</li>
            <li>
              On staging, create <b>one dedicated QA account per role</b> (e.g. admin, manager, customer)
              through the app's normal sign-up or admin flow. Never use real users — a run may log the
              account out of other sessions.
            </li>
            <li>No Express backend? Export the API's OpenAPI 3 or a Postman collection for the next step.</li>
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>2 · Generate the config with <span className="mono">qa init</span></h2></div>
        <div className="panel-body">
          <p>From the project's folder:</p>
          <pre className="code">{`qa init`}</pre>
          <p className="muted small">
            Backend in a subfolder? add <code>--backend-dir server</code>. No Express source?
            <code> --openapi openapi.json</code>.
          </p>
          <p>It reads the backend (TypeScript or JavaScript, ES imports or <code>require</code>), finds the API
            prefix, login route, roles and open routes, and writes — never overwriting a file:</p>
          <ul className="bullets">
            <li><code>qa.config.ts</code> — what to check: backend, login, accounts, public routes, suites</li>
            <li><code>.env.qa.example</code> — the variable names your <code>.env.qa</code> will need</li>
            <li><code>.gitignore</code> gains <code>.env.qa</code> and <code>qa-out/</code></li>
          </ul>
          <p className="muted small">The GitHub workflow comes from this platform in step 8, with nothing to fill in.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>3 · Review <span className="mono">qa.config.ts</span></h2></div>
        <div className="panel-body">
          <p>Open it and check every line marked <code>CHECK</code>:</p>
          <ul className="bullets">
            <li><b>login</b>: the request body and where the token is in the response. Log in once with Postman to confirm.</li>
            <li>
              <b>publicRoutes</b>: only routes that are meant to be open without login (login, health, webhooks).
              Every other open route is left as a commented suggestion — decide for each whether to add auth or
              mark it public. When in doubt, leave it; VeriQ keeps reporting it.
            </li>
            <li><b>accounts</b>: one per role. Remember the names (e.g. <code>admin</code>) — you'll enter them on this platform later.</li>
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>4 · First run, no server needed</h2></div>
        <div className="panel-body">
          <pre className="code">{`qa run --suite pr`}</pre>
          <p>This reads the source only: routes without auth, secrets in code, <code>.env.example</code> drift,
            weak dependencies, missing validation, MongoDB indexes. Put each finding in one of three buckets:</p>
          <ul className="bullets">
            <li><b>Real bug, quick</b> — fix it now.</li>
            <li><b>Real bug, slow</b> — open a ticket, then baseline it (step 5).</li>
            <li><b>False finding</b> — fix the config (e.g. <code>publicRoutes</code>) and run again.</li>
          </ul>
          <p className="muted small">Never weaken a check to go green. Fix the cause, or baseline a known issue so only new ones block.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>5 · Baseline, so only new issues block</h2></div>
        <div className="panel-body">
          <pre className="code">{`qa run --suite pr --baseline
git add qa-known-issues.json`}</pre>
          <p>After this, the gate fails only on <b>new</b> high/critical findings; existing ones stay visible as
            "known". Don't baseline criticals — fix them.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>6 · Live checks on staging (read-only)</h2></div>
        <div className="panel-body">
          <pre className="code">{`cp .env.qa.example .env.qa     # set QA_BASE_URL and each account's id / password
qa run --suite staging`}</pre>
          <p>This checks login, each role's access, CORS, health and a smoke test of every route. Writing
            requests (create / update / delete) are <b>off</b> by default; they run only with
            <code> QA_ALLOW_MUTATIONS=true</code> <b>and</b> <code>QA_DISPOSABLE=true</code>, and only against a
            throwaway database — never shared staging.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>7 · Commit and open a pull request</h2></div>
        <div className="panel-body">
          <pre className="code">{`git add qa.config.ts .env.qa.example .gitignore qa-known-issues.json
git status      # .env.qa must NOT be listed
git commit -m "Add VeriQ"
git push -u origin veriq-setup`}</pre>
          <p>Once the workflow from step 8 is in, the VeriQ job runs on every PR, posts a comment and sets a
            "QA gate" status. When it's stable for a week, make that check required on <code>main</code> (repo
            Settings → Branches).</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>8 · Connect it to this platform</h2></div>
        <div className="panel-body">
          <ol className="steps">
            <li>{can("projects.create")
              ? <>Create the project: <Link to={`/o/${orgId}/projects?new=1`}>New project</Link>.</>
              : <>Ask an admin to create the project here.</>}</li>
            <li>In the project, add the <Ui>staging</Ui> environment and its API base URL, then <Ui>verify the domain</Ui> (hosted runs only test verified domains).</li>
            <li>Store the <Ui>test accounts</Ui> — the same names as in <code>qa.config.ts</code>. They're encrypted in the vault; passwords never go into CI secrets.</li>
            <li>Create an <Ui>API key</Ui> (tick <i>Can read test-account passwords</i> so CI uses the stored accounts).</li>
            <li>The project's <Ui>CI setup</Ui> tab generates the workflow and lists the repository secret to add, or
              opens it all as a pull request with <Ui>Connect GitHub repo</Ui>. The VeriQ action comes from this server:
              there is nothing to configure.</li>
          </ol>
          <p className="muted small">
            With this platform, the GitHub variable <code>QA_PLATFORM_URL</code> is <code>{PLATFORM_URL}</code>, and
            every run shows up under Reports.
          </p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>Going deeper, once the basics run</h2></div>
        <div className="panel-body">
          <ul className="bullets">
            <li><b>Business scenarios</b> (<code>qa-scenarios/*.yaml</code>) — real rules, e.g. "a cancelled order can't be paid". <code>scenario-lint</code> checks they still match the backend on every PR.</li>
            <li><b>Data checks</b> (<code>qa-db-checks/*.yaml</code>) — bad data inside the database, via a read-only DB user.</li>
            <li><b>Database checks</b> — password storage, indexes, unique values, orphans, balances under concurrency, queries and connections per request, and migration rollbacks, on PostgreSQL, MySQL/MariaDB, SQL Server, Oracle, SQLite or MongoDB. They read your code on every pull request, and the database too when there is one: the fresh one GitHub starts next to your app, or the one in <code>QA_DB_URL</code> (a read-only user). Only on a throwaway database does VeriQ roll back the latest migration and apply it again.</li>
            <li><b>Operations and repository checks</b> — time limits and retries on calls to other services, scheduled jobs that check in, the error tracker, JSON logs with a request id, over-broad permissions, infrastructure in code, versions and changelog, DNS, and account deletion and data export (an estimate). The main branch's protection and reviews are read in GitHub Actions with the workflow's own token.</li>
            <li><b>Write tests</b> — a throwaway database with seeded QA accounts in the PR job (<code>QA_ALLOW_MUTATIONS</code> + <code>QA_DISPOSABLE</code>).</li>
            <li><b>Web dashboards &amp; mobile</b> — the <code>web</code> and <code>mobile</code> sections of the config.</li>
            <li><b>Alerts</b> — <Link to={`/o/${orgId}/notifications`}>Notifications</Link> for Slack or email on failed gates and returning issues.</li>
          </ul>
          <p className="muted small">A starter scenario file is in <code>examples/api-scenarios.yaml</code> in the VeriQ repository.</p>
        </div>
      </section>
    </div>
  );
}
