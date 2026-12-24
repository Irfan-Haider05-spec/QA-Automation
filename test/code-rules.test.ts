/** The rules that code states: found through controller, service and schema, and through a page's own files. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_RULE_LIMITS, CodeRuleSchema } from '@qa/shared';
import { dashboardDir, pageRules, routeRules } from '../src/discovery/code-rules.js';
import { discoverRoutes } from '../src/discovery/express-routes.js';

// Made up, and put together here: written as one word it looks like a real key to secret scanners
const FAKE_KEY = ['sk', 'live', 'abcdefghijklmnop1234567890'].join('_');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'veriq-code-rules-'));
const write = (files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); } };
after(() => fs.rmSync(root, { recursive: true, force: true }));

before(() => write({
  'api/src/routes/index.ts': `import { RefundRoutes } from "../modules/refund/refund.routes"; import { TeamRoutes } from "../modules/team/team.routes";
    export const apiRoutes = [{ path: "/refund", route: RefundRoutes }, { path: "/team", route: TeamRoutes }];`,
  'api/src/modules/refund/refund.routes.ts': `import { Router } from "express"; import { RefundController } from "./refund.controller"; import { RefundValidation } from "./refund.validation";
    const router = Router();
    router.post("/", auth("ADMIN"), validateRequest(RefundValidation.create), RefundController.createRefund);
    router.route("/:id").get(auth(), RefundController.one).delete(auth("ADMIN"), RefundController.remove);
    router.get("/", auth(), RefundController.list);
    export const RefundRoutes = router;`,
  'api/src/modules/refund/refund.controller.ts': `import { RefundService } from "./refund.service";
    const createRefund = catchAsync(async (req, res) => { const out = await RefundService.createToDB(req.user, req.body); sendResponse(res, out); });
    const one = async (req, res, next) => { const r = await Refund.findById(req.params.id); if (!r) return next(new ApiError(StatusCodes.NOT_FOUND, "Refund not found")); res.json(r); };
    const removeIt = async (req, res) => { if (req.user.role === "ADMIN") { res.json(await Refund.deleteOne()); } else { return res.status(403).json({ success: false, message: "Only an admin can delete" }); } };
    const list = async (req, res) => { if (req.query.x) { logger.info("nothing refused here"); } res.json([]); };
    export const RefundController = { createRefund, one, remove: removeIt, list };`,
  'api/src/modules/refund/refund.service.ts': `import { checkLimit } from "../../helpers/limit.js"; import Stripe from "stripe";
    const createToDB = async (user, payload) => {
      const order = await Order.findOne({ _id: payload.order });
      if (!order) { throw new ApiError(StatusCodes.NOT_FOUND, "Order doesn't exist"); }
      /* a comment */ if (payload.amount > order.paid) // more than paid
        throw new ApiError(400, \`Can't refund more than \${order.paid}\`);
      if (key === "Bearer ${FAKE_KEY}") throw new ForbiddenError("No such key");
      checkLimit(payload.amount);
      try { await stripe.go(); } catch (e) { if (e.code) throw e; }
      return Refund.create(payload);
    };
    export const RefundService = { createToDB };`,
  'api/src/helpers/limit.ts': 'export function checkLimit(amount) { if (amount <= 0) throw new ConflictException("Nothing to refund"); return checkLimit(amount); }',
  'api/src/modules/refund/refund.validation.ts': `const create = z.object({ body: z.object({ from: z.string().min(3, "From is short"), to: z.string() }).refine((b) => b.from < b.to, { message: "From must be before to" }) });
    const other = z.object({}).refine(() => true, "Not this one"); export const RefundValidation = { create, other };`,
  'api/src/modules/team/team.routes.ts': `import { Router } from "express"; const router = Router();
    router.get("/", (req, res) => { ${Array.from({ length: 20 }, (_, i) => `if (req.query.a${i}) throw new Error("Too many of number ${i}");`).join('\n')} if (x) return res.status(400).json({ error: "${'long '.repeat(90)}" }); });
    export const TeamRoutes = router;`,

  'web/package.json': '{"dependencies":{"react":"18"}}',
  'web/src/App.tsx': `import Refunds from "@/pages/Refunds"; import Layout from "./Layout"; import { Guard } from "./Guard"; const Users = lazy(() => import("./pages/Users"));
    export default () => <Routes><Route path="/" element={<Guard><Layout /></Guard>}><Route path="refunds" element={<Guard><Refunds /></Guard>} /><Route path="users/:userId" element={<Users />} /><Route path="plain" element={<b>x</b>} /></Route></Routes>;`,
  'web/src/Layout.tsx': 'export default () => <main />;', 'web/src/Guard.tsx': 'export const Guard = (p) => p.children;',
  'web/src/pages/Refunds.tsx': `import { RefundForm } from "../components/RefundForm"; import ghost from "./ghost";
    export default function Refunds() { const send = async () => { if (amount > paid) { toast.error("You can't refund more than was paid"); return; } if (debug) { console.error("just a log line"); } }; return <RefundForm onSend={send} />; }`,
  'web/src/components/RefundForm.tsx': `const schema = z.object({ password: z.string().min(8, "Password needs 8 letters"), title: z.string().min(1) });
    export const RefundForm = () => <Form><Form.Item name="reason" rules={[{ required: true, message: "Please give a reason" }]}><input /></Form.Item><input {...register("note", { maxLength: { value: 50, message: "The note is too long" } })} /></Form>;`,
  'web/src/pages/Users.tsx': 'export default function Users() { if (!allowed) { return <b />; } const go = () => { if (self) return Swal.fire({ title: "You can\'t remove yourself" }); }; return <a onClick={go} />; }',
  'web/src/router.tsx': 'import Refunds from "./pages/Refunds"; export const router = createBrowserRouter([{ path: "/admin", children: [{ index: true, element: <Refunds /> }] }]);',
}));

test("a route's rules: from its controller, the service and helpers it calls, and across a schema's fields", () => {
  const dir = path.join(root, 'api'), { routes } = discoverRoutes({ backendDir: dir, routesIndex: 'src/routes/index.ts', apiPrefix: '/api' });
  assert.equal(routes.length, 5);
  const rules = routeRules(routes, dir);
  assert.deepEqual(rules.get('POST /api/refund')!.map(({ at, ...r }) => r), [
    { when: '!order, where order = await Order.findOne({ _id: payload.order })', says: "Order doesn't exist", status: 404 },
    { when: 'payload.amount > order.paid, where order = await Order.findOne({ _id: payload.order })', says: "Can't refund more than …", status: 400 },
    { when: 'key === "Bearer [SECRET_1]"', says: 'No such key', status: 403 },
    { when: 'amount <= 0', says: 'Nothing to refund', status: 409 },
    { when: 'body fails refine((b) => b.from < b.to)', says: 'From must be before to' },
  ]);
  assert.equal(rules.get('POST /api/refund')![1].at, 'src/modules/refund/refund.service.ts:5');
  assert.deepEqual(rules.get('GET /api/refund/:id'), [{ when: '!r, where r = await Refund.findById(req.params.id)', says: 'Refund not found', status: 404, at: 'src/modules/refund/refund.controller.ts:3' }]);
  assert.deepEqual(rules.get('DELETE /api/refund/:id')!.map((r) => [r.when, r.says, r.status]), [['not (req.user.role === "ADMIN")', 'Only an admin can delete', 403]]);
  assert.equal(rules.has('GET /api/refund'), false, 'nothing refused, nothing said');
  const many = rules.get('GET /api/team')!;
  assert.equal(many.length, CODE_RULE_LIMITS.perRoute);
  assert.ok([...rules.values()].flat().every((r) => CodeRuleSchema.safeParse(r).success));
});

test('a page: messages for developers are no rules, messages kept in an errors object are', () => {
  write({
    'form/src/App.jsx': 'import Page from "./Page"; export default () => <Route path="/new" element={<Page />} />;',
    'form/src/Page.jsx': `import { useUser } from "./User"; export default function Page() { const { user } = useUser();
      const check = () => { const errors = {}; if (!form.name) errors.name = "Name is required"; if (form.points < 1) { setErrors({ ...errors, points: "Points must be above zero" }); return; } if (a !== b) throw new Error("Passwords don't match"); if (x) total = "Not a message at all"; };
      return <a onClick={check}>{user.name}</a>; }`,
    'form/src/User.jsx': 'export const useUser = () => { const context = useContext(UserContext); if (!context) { throw new Error("useUser must be used within a UserProvider"); } return context; }; export const useB = () => { if (!c) throw new Error("useB was called outside of the BProvider"); };',
  });
  assert.deepEqual(pageRules(path.join(root, 'form')).get('/new')!.map((r) => [r.when, r.says]), [['!form.name', 'Name is required'], ['form.points < 1', 'Points must be above zero'], ['a !== b', "Passwords don't match"]]);
});

test('real projects: index files that pass services on, CommonJS and ES modules, paths kept in constants', () => {
  write({
    'cjs/routes/index.js': 'const express = require("express"); const userRoute = require("./user.route"); const router = express.Router(); router.use("/users", userRoute); module.exports = router;',
    'cjs/routes/user.route.js': 'const express = require("express"); const userController = require("../controllers/user.controller"); const router = express.Router(); router.post("/", userController.create); router.get("/", userController.list); module.exports = router;',
    'cjs/controllers/user.controller.js': 'const { userService } = require("../services"); const create = catchAsync(async (req, res) => { res.send(await userService.createUser(req.body)); }); const list = catchAsync(async (req, res) => { await userService.missing(); }); module.exports = { create, list };',
    'cjs/services/index.js': 'module.exports.userService = require("./user.service"); module.exports.loop = require("./index");',
    'cjs/services/user.service.js': 'const createUser = async (body) => { if (await User.isEmailTaken(body.email)) { throw new ApiError(httpStatus.BAD_REQUEST, "Email already taken"); } }; module.exports = { createUser };',
    'esm/index.ts': 'import { Router } from "express"; import { a, b } from "./handlers"; const router = Router(); router.get("/a", a); router.get("/b", b); export default router;',
    'esm/handlers/index.ts': 'export * from "./empty"; export * from "./a"; export { inner as b } from "./b"; export * from "./index";', 'esm/handlers/empty.ts': 'export const nothing = 1;',
    'esm/handlers/a.ts': 'import * as service from "../service"; export const a = async (req, res) => { service.check(req); };',
    'esm/handlers/b.ts': 'export const inner = (req, res) => { if (!req.query.b) return res.sendStatus(422); };',
    'esm/service.ts': 'export const check = (req) => { if (req.query.a > 5) throw new BadRequestException("a is too big"); };',
    'consts/src/config/paths.ts': 'export const paths = { app: { root: { path: "/app" }, users: { path: "users" } }, gone: compute() } as const;',
    'consts/src/router.tsx': 'import { paths } from "@/config/paths"; export const r = createBrowserRouter([{ path: paths.app.root.path, children: [{ path: paths.app.users.path, lazy: () => import("./users").then(convert) }, { path: paths.gone.path, lazy: () => import("./users") }] }]);',
    'consts/src/users.tsx': 'export default function Users() { const f = () => { if (self) { toast.error("That is you"); return; } }; return <a onClick={f} />; }',
  });
  const of = (dir: string, routesIndex: string) => { const d = path.join(root, dir); return Object.fromEntries([...routeRules(discoverRoutes({ backendDir: d, routesIndex, apiPrefix: '/v1' }).routes, d)].map(([k, v]) => [k, v.map((r) => [r.says, r.status])])); };
  assert.deepEqual(of('cjs', 'routes/index.js'), { 'POST /v1/users': [['Email already taken', 400]] });
  assert.deepEqual(of('esm', 'index.ts'), { 'GET /v1/a': [['a is too big', 400]], 'GET /v1/b': [[undefined, 422]] });
  assert.deepEqual([...pageRules(path.join(root, 'consts'))].map(([k, v]) => [k, v.map((r) => r.says)]), [['/app/users', ['That is you']]]);
});

test("a page's rules: from its component and the forms it uses; nested routes, lazy pages, parameters", () => {
  const rules = pageRules(path.join(root, 'web'));
  assert.deepEqual([...rules.keys()].sort(), ['/admin', '/refunds', '/users/:id']);
  assert.deepEqual(rules.get('/refunds')!.map((r) => [r.when, r.says, r.at]), [
    ['amount > paid', "You can't refund more than was paid", 'src/pages/Refunds.tsx:2'],
    ['password fails min(8)', 'Password needs 8 letters', 'src/components/RefundForm.tsx:1'],
    ['reason fails required: true', 'Please give a reason', 'src/components/RefundForm.tsx:2'],
    ['note fails maxLength value: 50', 'The note is too long', 'src/components/RefundForm.tsx:2'],
  ]);
  assert.deepEqual(rules.get('/users/:id')!.map((r) => r.says), ["You can't remove yourself"]);
});

test("the dashboard's folder is used only when it can be no other", () => {
  const web = path.join(root, 'web'), app = { name: 'admin' };
  assert.equal(dashboardDir({ ...app, sourceDir: web }, root, 3), web);
  assert.equal(dashboardDir({ ...app, sourceDir: path.join(root, 'none') }, root, 1), undefined);
  assert.equal(dashboardDir(app, web, 1), web);
  assert.equal(dashboardDir(app, root, 1), web, 'the only frontend in the repository');
  assert.equal(dashboardDir(app, root, 2), undefined);
  write({ 'apps/admin-panel/package.json': '{"dependencies":{"react":"18"}}' });
  assert.equal(dashboardDir(app, root, 2), path.join(root, 'apps/admin-panel'));
  assert.equal(dashboardDir({ name: 'business' }, root, 2), undefined);
});
