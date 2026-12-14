/**
 * The in-app guide, the tour and the docs name screens, buttons and fields. When one of those
 * is renamed in the app and the guide isn't, a new user follows steps that don't exist. This
 * test fails instead: every name the guide marks with <Ui>, every "Screen → *Field*" in the docs
 * and every element the tour points at must exist in the dashboard (or, for messages a run
 * prints, in the engine).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const files = (dir: string, ext: RegExp): string[] => fs.readdirSync(path.join(root, dir), { withFileTypes: true, recursive: true })
  .filter((d) => d.isFile() && ext.test(d.name)).map((d) => path.join(d.parentPath, d.name));
const read = (f: string) => fs.readFileSync(f, 'utf8');
const guideFile = path.join(root, 'apps/dashboard/src/pages/Guide.tsx');
const tourFile = path.join(root, 'apps/dashboard/src/components/Tour.tsx');
// Where a name can live: the dashboard (not the guide itself), the engine's messages, shared code,
// and the GitHub Action's steps and scripts (its step names and messages show in the job's log)
const app = files('apps/dashboard/src', /\.tsx?$/).filter((f) => f !== guideFile).map(read).join('\n').replace(/\s+/g, ' ');
const engine = [...files('src', /\.ts$/), ...files('packages/shared/src', /\.ts$/), path.join(root, 'action.yml'), ...files('action', /\.sh$/)].map(read).join('\n').replace(/\s+/g, ' ');
const has = (text: string, term: string) => term.split('…').map((p) => p.trim()).filter(Boolean).every((p) => text.toLowerCase().includes(p.toLowerCase()));

test('every name the integration guide marks as part of the app exists in the app, or in what a run prints', () => {
  const src = read(guideFile);
  const terms = [...src.matchAll(/<Ui>([^<{}]+)<\/Ui>/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
  assert.ok(terms.length > 20, `the guide's names of screens, buttons and fields were found (${terms.length})`);
  const missing = terms.filter((t) => !has(app, t) && !has(engine, t));
  assert.deepEqual(missing, [], `named in the guide but not in the app: ${missing.join(' | ')}`);
});

test('every element the tour points at exists', () => {
  const targets = [...read(tourFile).matchAll(/target: '\[data-tour="([\w-]+)"\]'/g)].map((m) => m[1]);
  assert.ok(targets.length >= 5);
  const shell = files('apps/dashboard/src', /\.tsx$/).filter((f) => f !== tourFile).map(read).join('\n');
  const missing = targets.filter((t) => !shell.includes(`data-tour="${t}"`));
  assert.deepEqual(missing, []);
});

test('every "Screen → Field" the docs name exists in the dashboard', () => {
  const docs = ['README.md', ...files('deploy', /\.md$/).map((f) => path.relative(root, f)), ...files('docs', /\.md$/).map((f) => path.relative(root, f))]
    .filter((f) => !/VALIDATION\.md$/.test(f)); // a history of what was tested, not instructions
  const refs: Array<{ file: string; term: string }> = [];
  for (const f of docs) {
    for (const m of read(path.join(root, f)).matchAll(/\b(?:CI setup|Runs|Environments|Issues|Reports)\s*→\s*\*{1,2}([^*]{1,80})\*{1,2}/g)) refs.push({ file: f, term: m[1].replace(/\s+/g, ' ').trim() });
  }
  assert.ok(refs.length >= 2, `the docs' screen references were found (${refs.length})`);
  const missing = refs.filter((r) => !has(app, r.term));
  assert.deepEqual(missing, [], `named in the docs but not in the dashboard: ${missing.map((r) => `${r.file}: ${r.term}`).join(' | ')}`);
});
