/**
 * Accessibility (WCAG 2 A/AA) with axe-core on every crawled page.
 * One finding per rule per app, listing the pages it appears on, so a shared
 * layout problem shows up once instead of once per page.
 * Severities are kept low (critical → medium) so a11y debt doesn't block
 * merges until the team decides it should.
 */
import type { Finding, QaPlugin, Severity } from "../core/types.js";
import { getCrawl } from "../web/crawler.js";

const SEV: Record<string, Severity> = { critical: "medium", serious: "low", moderate: "info", minor: "info" };

/** axe's "Fix any of the following:\n  a\n  b" as one sentence: "Fix any of the following: a; b." */
export function readableFix(summary: string): string {
  return summary.split(/\n(?=\S)/).map((block) => {
    const [head, ...items] = block.split("\n").map((l) => l.trim()).filter(Boolean);
    return items.length ? `${head} ${items.join("; ")}.` : head;
  }).join(" ");
}

export const webA11yPlugin: QaPlugin = {
  name: "web-a11y",
  layer: "web",
  description: "axe-core WCAG 2 A/AA scan of every crawled dashboard page",
  needs: ["webApps"],
  async run(ctx) {
    const findings: Finding[] = [];
    let scanned = 0;
    for (const app of ctx.config.web.apps.filter((a) => a.baseUrl)) {
      const c = await getCrawl(ctx, app);
      type V = NonNullable<(typeof c.pages)[number]["axe"]>[number];
      const byRule = new Map<string, { v: V; pages: Array<{ template: string; url: string }>; elements: Array<V["nodes"][number] & { page: string }> }>();
      for (const p of c.pages) {
        if (!p.axe) continue;
        scanned++;
        for (const v of p.axe) {
          const e = byRule.get(v.id) ?? { v, pages: [], elements: [] };
          if (!e.pages.some((x) => x.template === p.template)) e.pages.push({ template: p.template, url: p.url });
          // Up to 3 example elements per rule, from as many different pages as possible
          for (const n of v.nodes) if (e.elements.length < 3 && !e.elements.some((x) => x.selector === n.selector && x.page === p.template)) e.elements.push({ ...n, page: p.template });
          byRule.set(v.id, e);
        }
      }
      for (const [id, { v, pages, elements }] of byRule) {
        const listed = pages.slice(0, 8).map((x) => x.template);
        const fix = elements.find((e) => e.fix)?.fix;
        findings.push({
          plugin: this.name, severity: SEV[v.impact ?? "minor"] ?? "info", category: "quality", target: `${app.name} a11y:${id}`,
          title: `${v.help} (${v.impact ?? "minor"})`,
          detail: [
            `Where: the ${app.name} dashboard, on ${pages.length} of ${c.pages.length} page(s) checked: ${listed.join(", ")}${pages.length > 8 ? " …" : ""}`,
            ...elements.map((e) => `Element on ${e.page}: ${e.selector}${e.html ? `\n  ${e.html}` : ""}`),
          ].join("\n"),
          remediation: `${fix ? `${readableFix(fix)} ` : ""}Rule ${id}: ${v.helpUrl}`,
          evidence: { url: pages[0]?.url, pages: pages.map((x) => x.template), elements: elements.map((e) => ({ selector: e.selector, html: e.html, page: e.page })), docsUrl: v.helpUrl },
        });
      }
    }
    return { findings, stats: { pagesScanned: scanned } };
  },
};
