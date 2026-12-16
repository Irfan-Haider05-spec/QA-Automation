/**
 * Source files of a backend in any of the languages VeriQ reads (JavaScript/TypeScript, Python,
 * PHP), with comments blanked out so a rule never matches commented-out code. Blanking keeps every
 * newline, so a match's line number is the line in the real file.
 *
 * Dependencies, builds, virtual environments, vendored code and tests are skipped: a weak hash
 * in a test fixture or a vendored library is not the app's own code.
 */
import fs from "node:fs";
import path from "node:path";

export type CodeLang = "js" | "py" | "php";
export interface CodeFile { rel: string; lang: CodeLang; text: string }

const LANG: Array<[RegExp, CodeLang]> = [[/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "js"], [/\.py$/, "py"], [/\.php$/, "php"]];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", ".git", ".next", ".nuxt", "vendor", "venv", ".venv", "env", "site-packages",
  "__pycache__", ".tox", "storage", "cache", "test", "tests", "__tests__", "spec", "fixtures", "__mocks__", "e2e", "cypress", "public", "static"]);
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.ts$|^test_.*\.py$|_test\.py$|Test\.php$|^conftest\.py$/;
const MAX_FILES = 8000, MAX_BYTES = 1024 * 1024;

export function langOf(file: string): CodeLang | null { return LANG.find(([re]) => re.test(file))?.[1] ?? null; }

/** Source files under dir (comments blanked), sorted by path; warnings say what was cut short */
export function codeFiles(dir: string, warnings: string[] = [], opts: { includeTests?: boolean; langs?: CodeLang[] } = {}): CodeFile[] {
  const out: CodeFile[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 20 || out.length >= MAX_FILES) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        const skip = opts.includeTests ? /^(node_modules|vendor|venv|env|site-packages|__pycache__|dist|build|coverage)$/.test(e.name) : SKIP_DIRS.has(e.name);
        if (!e.name.startsWith(".") && !skip) walk(full, depth + 1);
        continue;
      }
      const lang = e.isFile() ? langOf(e.name) : null;
      if (!lang || (opts.langs && !opts.langs.includes(lang)) || (!opts.includeTests && TEST_FILE.test(e.name))) continue;
      if (out.length >= MAX_FILES) { warnings.push(`Stopped after ${MAX_FILES} source files`); return; }
      try {
        if (fs.statSync(full).size > MAX_BYTES) { warnings.push(`${path.relative(dir, full)} skipped: larger than 1 MiB`); continue; }
        out.push({ rel: path.relative(dir, full).split(path.sep).join("/"), lang, text: blankComments(fs.readFileSync(full, "utf8"), lang) });
      } catch { /* vanished or unreadable */ }
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * Comments replaced by spaces (newlines kept). Strings are skipped over so "//" in a URL is not a
 * comment. JavaScript regex literals are not recognised: a "//" inside one blanks the rest of
 * that line, which only hides code from the rules, never invents a match.
 */
export function blankComments(text: string, lang: CodeLang): string {
  const out = text.split("");
  const blank = (from: number, to: number) => { for (let k = from; k < to; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " "; };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i], d = text[i + 1];
    // Strings: Python triple quotes, then ' " and JavaScript/PHP template-ish backticks
    if (lang === "py" && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const q = text.slice(i, i + 3), end = text.indexOf(q, i + 3);
      i = end < 0 ? n : end + 3; continue;
    }
    if (c === '"' || c === "'" || (c === "`" && lang !== "py")) {
      let j = i + 1;
      while (j < n && text[j] !== c) { if (text[j] === "\\") j++; else if (text[j] === "\n" && c !== "`" && lang !== "php") break; j++; }
      i = j + 1; continue;
    }
    if ((lang !== "py" && c === "/" && d === "/") || ((lang === "py" || lang === "php") && c === "#" && !(lang === "php" && d === "["))) {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? n : end); i = end < 0 ? n : end; continue;
    }
    if (lang !== "py" && c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      blank(i, end < 0 ? n : end + 2); i = end < 0 ? n : end + 2; continue;
    }
    i++;
  }
  return out.join("");
}

/** 1-based line of a character position */
export function lineOf(text: string, index: number): number {
  let line = 1;
  for (let k = 0; k < index && k < text.length; k++) if (text.charCodeAt(k) === 10) line++;
  return line;
}

/** Text of lines [line - before, line + after] */
export function around(text: string, index: number, before: number, after: number): string {
  const lines = text.split("\n"), at = lineOf(text, index) - 1;
  return lines.slice(Math.max(0, at - before), at + after + 1).join("\n");
}

/** Every match of re (global) with its line */
export function matches(f: CodeFile, re: RegExp): Array<{ m: RegExpExecArray; line: number }> {
  const out: Array<{ m: RegExpExecArray; line: number }> = [];
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(f.text)) && out.length < 500) { out.push({ m, line: lineOf(f.text, m.index) }); if (m[0] === "") g.lastIndex++; }
  return out;
}
