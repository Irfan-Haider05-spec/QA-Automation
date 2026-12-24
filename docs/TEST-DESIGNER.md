# The Test Designer

VeriQ's AI finds the rules of a project and writes test cases for them, as drafts. A person reads each one and approves, changes
or retires it. Approved cases run without any AI, like every other test case.

- Dashboard: Project → **Test cases** → **Write with AI**. Owners, admins and developers can start it.
- Needs AI set up on the server and turned on in Settings: [AI.md](AI.md).
- API: `…/projects/:projectId/test-designer` (`GET`, `POST { areas, notes? }`),
  `…/test-designer/:jobId/state` (`POST { state: "queued" | "cancelled" }`).
- Code: `apps/api/src/lib/test-designer.ts` (what is asked, what is accepted),
  `apps/api/src/lib/design-jobs.ts` (the queue).

## What it needs to know

It works from the [App map](APP-MAP.md). The more the map knows, the more it can write:

| To get | Do |
|---|---|
| Routes, and the fields they take | Send a run from CI. Fields come from validation schemas VeriQ can read, or from an OpenAPI file |
| Fields of answers | A run with the API smoke test. Only `GET` routes; one with an id only if `target.pathParams` has a value for it |
| Headings, buttons, fields and columns of pages | A run with the dashboard crawl |
| Rules in the code | A run from CI: it has the code (next section) |
| Rules the code doesn't state | **Anything it should know?** in the dialog, one per line. Optional |

Without known fields it can write little more than steps for a person. A page whose headings and
buttons VeriQ hasn't seen can't be chosen: a model could only guess them. If a new run doesn't bring
them, the hosted runner (or the workflow in CI) is older than the server: rebuild it.

## Rules from the code

CI reads the conditions under which the code refuses something, with message, status, file and line.
It reads the syntax tree; no AI and nothing guessed:

- **A route** (Express with TypeScript or JavaScript): its handler and the functions of the repository
  that calls, up to 3 deep: `if (amount > order.paid) throw new ApiError(400, "…")`, `return
  res.status(403).json(…)`, `next(new ApiError(…))`, and `refine()` in its validation schema.
- **A page** (React Router): its component and the files that imports, 2 deep: form and schema messages
  (Zod, Yup, Ant Design, React Hook Form) and conditions that show the user an error. The folder is
  `sourceDir` of the dashboard in `qa.config.ts`; without it, the one frontend in the repository, or
  the one with the dashboard's name.

The model then states up to 4 rules per part. Each has to name the line it comes from, the team's text,
or "map" when no line says it; it can't name a line that doesn't exist. The result lists every rule with
its line, and a test case keeps the line as its source.

**A rule from the code says what the app does today, not what it should do.** If the code is wrong, so
is the rule: that is what the person who approves looks for. A rule that is missing in the code can't
be found this way; that is what the text field is for.

These conditions go to the VeriQ server and stay with the run. Secrets in them are taken out first. To
keep all code text in CI, set `codeRules: false` in `qa.config.ts`.

Not read yet: other languages and frameworks (Python, PHP, NestJS, Next.js pages), and the backend's
rules for a page of a dashboard that is another project.

## How a request works

1. The chosen API modules and pages become parts: up to 8 routes, or one page. One request takes 20 parts.
2. For each part the model gets the facts, the team's rules and the titles of existing cases. It first writes the rules, then cases for them. It answers
   in a fixed form in which it can only choose: a route from the list, an account from the list, values,
   fields to check, a heading or button of the page. It never writes a URL, a status code or a JSON path.
3. VeriQ turns the choices into test cases and checks each one (next section).
4. What holds up is added as drafts, marked **by AI**, with where it comes from.

One part at a time, projects taking turns. It goes on without an open page and after a restart. If the
AI can't be reached, is turned off or its limit is used up, the job stops with the reason, and **Go
on** continues at the same part. An answer that can't be used costs only its own part. A cancelled job
adds nothing more.

## What is left out

The dialog's result lists every idea that was left out, with the reason:

- It uses a field or a button where it doesn't belong: a field of another route, a button of another page.
- It contradicts what is known: a required field missing from a request that should succeed, a value
  outside its limits, an account expected to use a route it has no role for.
- It expects "invalid" and nothing sent breaks a known limit. It is
  kept when the case names a line of that route's code, or when the text field is filled in.
- VeriQ's own checks do it already: that a route answers, or refuses people without login or role.
- It repeats a title or the steps of another case.
- It needs two ids in one path.
- On a page: it looks for something VeriQ hasn't seen there, or checks nothing.

Titles and menus that stand on nearly every page are left out of what the model sees: checking them says
nothing about one page.

Buttons that could change data are never offered to the model: cases for pages only look.

Cases that send data run only on an environment marked disposable, like all test cases.

**What this can't judge** is whether a rule is right for the business. That is why a person approves.

## How good is it?

The Test cases tab counts what became of its cases: approved as written, changed by a person, retired,
waiting. That is the measure for choosing a model: after a change of `AI_MODEL`, compare the share
approved as written. A small model on a slow computer needs minutes per part.
