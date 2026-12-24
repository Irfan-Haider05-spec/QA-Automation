/** A local fake of the GitHub API for tests: only what VeriQ calls, with GitHub's status codes */
import crypto from "node:crypto";
import http from "node:http";
import sodium from "libsodium-wrappers";

export const APP_ID = "424242", CLIENT_ID = "Iv1.fake", CLIENT_SECRET = "fake-client-secret";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
export const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

export interface FakeRepo { full: string; installation: number; archived?: boolean; empty?: boolean; keys: { publicKey: Uint8Array; privateKey: Uint8Array }; secrets: Map<string, string>; variables: Map<string, string>; main: Map<string, string>; branches: Map<string, Map<string, string>>; from: Map<string, string>; pulls: Array<{ head: string; base: string; title: string; body: string; state?: "closed" | "merged" }>; replaced: Array<{ path: string; sha: string; branch: string; message: string }> }

/** Each fake branch's head commit */
export const shaOf = (branch: string) => crypto.createHash("sha1").update(branch).digest("hex");
/** A file's blob sha, as GitHub computes it */
export const blobSha = (text: string) => crypto.createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** A minimal GitHub: only what VeriQ calls, with GitHub's status codes */
export function fakeGitHub() {
  const repos = new Map<string, FakeRepo>();
  const users = new Map<string, number[]>(); // OAuth code → installations that GitHub account can access
  const seen: string[] = [];
  const repo = (full: string, installation: number, opts: { archived?: boolean; empty?: boolean } = {}) => {
    const r: FakeRepo = { full, installation, archived: opts.archived, empty: opts.empty, keys: sodium.crypto_box_keypair(), secrets: new Map(), variables: new Map(), main: new Map(), branches: new Map(), from: new Map(), pulls: [], replaced: [] };
    repos.set(full, r);
    return r;
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const url = new URL(req.url!, "http://x"), p = decodeURIComponent(url.pathname), auth = req.headers.authorization ?? "";
    const send = (status: number, data?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(data === undefined ? "" : JSON.stringify(data)); };
    seen.push(`${req.method} ${p} ${auth.slice(0, 20)}`);
    if (req.method === "POST" && p === "/login/oauth/access_token") {
      if (body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET || !users.has(body.code)) return send(200, { error: "bad_verification_code" });
      return send(200, { access_token: `gho_${body.code}`, token_type: "bearer" });
    }
    if (req.method === "GET" && p === "/user/installations") {
      const ids = users.get(auth.replace("Bearer gho_", "")) ?? [];
      return send(200, { total_count: ids.length, installations: ids.map((id) => ({ id, app_id: Number(APP_ID), account: { login: `acct-${id}`, type: id % 2 ? "User" : "Organization" } })) });
    }
    const appToken = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (req.method === "POST" && appToken) {
      const [h, pl, sig] = auth.replace("Bearer ", "").split(".");
      const ok = crypto.verify("RSA-SHA256", Buffer.from(`${h}.${pl}`), publicKey, Buffer.from(sig ?? "", "base64url"));
      const claims = ok ? JSON.parse(Buffer.from(pl, "base64url").toString()) : {};
      if (!ok || claims.iss !== APP_ID || claims.exp - claims.iat > 600) return send(401, { message: "A JSON web token could not be decoded" });
      return send(201, { token: `ghs_inst_${appToken[1]}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    const inst = Number(/^Bearer ghs_inst_(\d+)$/.exec(auth)?.[1] ?? 0);
    if (req.method === "GET" && p === "/installation/repositories") {
      const list = [...repos.values()].filter((r) => r.installation === inst);
      return send(200, { total_count: list.length, repositories: list.map((r) => ({ full_name: r.full, private: true, default_branch: "main", archived: !!r.archived })) });
    }
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p);
    const r = m ? repos.get(m[1]) : undefined;
    if (!m || !r || r.installation !== inst) return send(404, { message: "Not Found" });
    const rest = m[2] ?? "";
    if (req.method === "GET" && rest === "") return send(200, { full_name: r.full, private: true, default_branch: "main", archived: !!r.archived });
    if (req.method === "GET" && rest === "/actions/secrets/public-key") return send(200, { key_id: "kid-1", key: sodium.to_base64(r.keys.publicKey, sodium.base64_variants.ORIGINAL) });
    const secret = /^\/actions\/secrets\/(\w+)$/.exec(rest);
    if (req.method === "PUT" && secret) {
      if (body.key_id !== "kid-1") return send(422, { message: "Bad key id" });
      const plain = sodium.crypto_box_seal_open(sodium.from_base64(body.encrypted_value, sodium.base64_variants.ORIGINAL), r.keys.publicKey, r.keys.privateKey);
      const existed = r.secrets.has(secret[1]);
      r.secrets.set(secret[1], sodium.to_string(plain));
      return send(existed ? 204 : 201);
    }
    if (req.method === "POST" && rest === "/actions/variables") {
      if (r.variables.has(body.name)) return send(409, { message: "Already exists" });
      r.variables.set(body.name, body.value); return send(201);
    }
    const variable = /^\/actions\/variables\/(\w+)$/.exec(rest);
    if (req.method === "PATCH" && variable) { r.variables.set(variable[1], body.value); return send(204); }
    const content = /^\/contents\/(.+)$/.exec(rest);
    const ref = url.searchParams.get("ref") ?? "main";
    if (req.method === "GET" && content) {
      // Like GitHub: the file's blob sha and its content, base64 with line breaks
      const text = (ref === "main" ? r.main : r.branches.get(ref))?.get(content[1]);
      if (text === undefined) return send(404, { message: "Not Found" });
      return send(200, { path: content[1], sha: blobSha(text), encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    // The file list of a branch, and each file by its blob sha (git/trees, git/blobs)
    const tree = /^\/git\/trees\/(.+)$/.exec(rest);
    if (req.method === "GET" && tree) {
      if (r.empty) return send(409, { message: "Git Repository is empty." });
      const files = tree[1] === "main" ? r.main : r.branches.get(tree[1]);
      if (!files) return send(404, { message: "Not Found" });
      return send(200, { truncated: false, tree: [...files].map(([path, text]) => ({ path, type: "blob", sha: blobSha(text), size: Buffer.byteLength(text) })) });
    }
    const blob = /^\/git\/blobs\/([a-f0-9]{40})$/.exec(rest);
    if (req.method === "GET" && blob) {
      const text = [r.main, ...r.branches.values()].flatMap((f) => [...f.values()]).find((t) => blobSha(t) === blob[1]);
      return text === undefined ? send(404, { message: "Not Found" }) : send(200, { sha: blob[1], encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    if (req.method === "GET" && rest === "/branches") return send(200, ["main", ...r.branches.keys()].map((name) => ({ name })));
    const pull = /^\/pulls\/(\d+)$/.exec(rest);
    if (req.method === "GET" && pull) {
      const x = r.pulls[Number(pull[1]) - 1];
      return x ? send(200, { state: x.state ? "closed" : "open", merged: x.state === "merged" }) : send(404, { message: "Not Found" });
    }
    const head = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (req.method === "GET" && head) return head[1] === "main" || r.branches.has(head[1]) ? send(200, { object: { sha: shaOf(head[1]) } }) : send(404, { message: "Not Found" });
    if (req.method === "POST" && rest === "/git/refs") {
      const name = body.ref.replace("refs/heads/", "");
      if (name === "main" || r.branches.has(name)) return send(422, { message: "Reference already exists" });
      r.branches.set(name, new Map()); r.from.set(name, body.sha); return send(201, { ref: body.ref });
    }
    if (req.method === "PUT" && content) {
      const b = r.branches.get(body.branch);
      if (!b) return send(404, { message: "Branch not found" });
      if (body.sha) r.replaced.push({ path: content[1], sha: body.sha, branch: body.branch, message: body.message });
      b.set(content[1], Buffer.from(body.content, "base64").toString("utf8")); return send(body.sha ? 200 : 201, {});
    }
    if (req.method === "POST" && rest === "/pulls") {
      r.pulls.push({ head: body.head, base: body.base, title: body.title, body: body.body });
      return send(201, { html_url: `https://github.example.test/${r.full}/pull/${r.pulls.length}` });
    }
    send(404, { message: "Not Found" });
  });
  return { server, repos, users, seen, repo };
}
