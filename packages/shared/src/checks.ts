/**
 * What each VeriQ check is and how it finds problems, in plain words, for people reading an
 * issue or a report who never saw the engine. Keyed by the check's id (`plugin` on a finding).
 */
export interface CheckInfo {
  /** Short name, e.g. "Accessibility" */
  name: string;
  /** What it looks at and how a problem is found */
  how: string;
  /** Live checks test the deployed app; source checks read the repository's code */
  kind: "live" | "source";
}

export const CHECKS: Readonly<Record<string, CheckInfo>> = {
  "web-crawl": { kind: "live", name: "Dashboard crawl", how: "VeriQ opened the dashboard in Chrome, logged in with the test account and visited every page it could reach. It records JavaScript errors, failed API calls, blank pages, slow pages and pages that send a logged-in user back to the login screen." },
  "web-a11y": { kind: "live", name: "Accessibility", how: "On every page of the dashboard crawl, VeriQ ran axe-core's WCAG 2 A/AA rules against the rendered page. Each issue is one rule, with the pages and elements that break it." },
  "web-visual": { kind: "live", name: "Visual changes", how: "VeriQ took a screenshot of every crawled page and compared it with the approved baseline image." },
  lighthouse: { kind: "live", name: "Performance (Lighthouse)", how: "VeriQ ran Google Lighthouse on key dashboard pages while logged in: load speed, largest paint, blocking time, layout shift and best practices." },
  flows: { kind: "live", name: "Business flows", how: "VeriQ ran the scripted business flows through the dashboards in a real browser and checked each step's expected result." },
  "cross-browser": { kind: "live", name: "Cross-browser", how: "VeriQ opened the key pages in Chromium, Firefox and WebKit at desktop and mobile sizes and compared what rendered." },
  "health-cors": { kind: "live", name: "Health, headers and CORS", how: "VeriQ called the API's health endpoint, checked its security headers and sent requests from allowed and unknown origins." },
  "api-auth": { kind: "live", name: "API access control", how: "VeriQ called each API route without a token and with each test account's role, expecting 401 without a token and 403 for a role that must not use it." },
  "api-smoke": { kind: "live", name: "API smoke test", how: "VeriQ called every API route that needs no parameters with an allowed role, expecting no server error and a reasonable response time." },
  "tenant-isolation": { kind: "live", name: "Tenant isolation", how: "Logged in as one merchant, VeriQ tried to read and change another merchant's records, which must be refused." },
  "api-fuzz": { kind: "live", name: "API fuzzing", how: "VeriQ sent generated, unusual inputs to each API operation from the OpenAPI description and looked for server errors and schema violations." },
  "api-scenarios": { kind: "live", name: "API scenarios", how: "VeriQ ran the team's written API scenarios step by step and compared each response with what the scenario expects." },
  "data-exposure": { kind: "live", name: "Data exposure", how: "VeriQ looked through successful API responses for sensitive field names and credential-like values." },
  "load-smoke": { kind: "live", name: "Load", how: "VeriQ sent a short, capped burst of concurrent GET requests and measured the error rate and 95th-percentile latency." },
  "zap-baseline": { kind: "live", name: "Passive security scan", how: "VeriQ ran a passive security scan (OWASP ZAP baseline, or built-in rules) over the app's pages and responses." },
  "socket-fanout": { kind: "live", name: "Real-time events", how: "VeriQ connected to the Socket.IO server as real users and checked that tokens are required and events reach subscribers on every instance." },
  mobile: { kind: "live", name: "Mobile flows", how: "VeriQ ran the Maestro flows on a device or emulator." },
  "route-auth": { kind: "source", name: "Route security (code)", how: "VeriQ read the backend's route definitions and checked each one for missing authentication or role checks, missing handlers and shadowed routes." },
  "validation-coverage": { kind: "source", name: "Input validation (code)", how: "VeriQ read the backend's write routes and flagged those without a validation middleware or a declared request schema." },
  "env-drift": { kind: "source", name: "Environment variables (code)", how: "VeriQ compared the environment variables the code reads with those documented in .env.example." },
  secrets: { kind: "source", name: "Committed secrets (code)", how: "VeriQ scanned the repository's files for committed credentials, keys and .env files." },
  sast: { kind: "source", name: "Code security scan", how: "VeriQ ran static security rules over the source code and reports each match with its file and line." },
  deps: { kind: "source", name: "Dependencies", how: "VeriQ ran npm audit on the lockfile and reports packages with known vulnerabilities." },
  "scenario-lint": { kind: "source", name: "Scenario files", how: "VeriQ checked the API scenario files against the routes found in the code: unknown paths, accounts, variables and missing required fields." },
  "code-quality": { kind: "source", name: "Code quality", how: "VeriQ ran the configured linters and type checks over the source and reports their errors with file and line." },
};

/** The check's description, or a neutral one for a check this table doesn't list */
export function checkInfo(plugin: string): CheckInfo {
  return CHECKS[plugin] ?? { kind: "live", name: plugin, how: `Found by VeriQ's "${plugin}" check.` };
}
