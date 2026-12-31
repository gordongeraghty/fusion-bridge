// Table-driven tests for secret shapes and for ordinary text that must stay untouched.
// All values are made up and built from pieces so that no scanner sees a whole token.
import test from "node:test";
import assert from "node:assert/strict";
import { fastestOfFive } from "./helpers/steady_time.mjs";

const { redactSensitiveContent: redact } = await import(
  process.env.REDACT_MODULE || "../src/safety/redact.mjs"
);

const A = "Qm7Zr2Lk9Xv4Tn8Bw3Hd6Jf1Ys5Gc0Pa";
const take = (n, at = 0) => (A + A + A + A).slice(at, at + n);
const HEX = "9f3a7c1e5b2d8046".repeat(4);
const PW = "Zr8" + "kQ2mWx7Lp";
const SHORT = "k9" + "Qz7";
const B64 = Buffer.from("svc-user:" + PW).toString("base64");
const AZ = take(43, 3) + take(43, 11) + "==";

// Each wrapper puts `line` into a document. `keep` lists text that must survive.
const WRAP = {
  line: (l) => ({ doc: `keep-first\n${l}\nkeep-last`, keep: ["keep-first\n", "\nkeep-last"] }),
  json: (l) => ({ doc: JSON.stringify({ note: "keep-note", cfg: l, port: 5432 }), json: 1 }),
  json2: (l) => ({
    doc: JSON.stringify({ note: "keep-note", payload: JSON.stringify({ cfg: l, port: 5432 }) }),
    json: 2,
  }),
  yaml: (l) => ({
    doc: `service:\n  env:\n    ${l}\n  replicas: 3`,
    keep: ["service:\n  env:\n", "\n  replicas: 3"],
  }),
  shell: (l, c) => ({
    doc: `cd /srv/app\n${c.shell ? c.shell(l) : l + " && echo done"}\nls -la`,
    keep: ["cd /srv/app\n", "\nls -la", ...(c.shell ? ["https://api.example.com/v1"] : [])],
  }),
  prose: (l) => ({
    doc: `Yesterday we used ${l} on staging.\nkeep-next`,
    keep: ["Yesterday we used ", "\nkeep-next"],
  }),
  diffAdd: (l) => ({
    doc: `@@ -1,2 +1,2 @@\n keep-ctx\n+${l}\n keep-tail`,
    keep: ["@@ -1,2 +1,2 @@\n keep-ctx\n+", "\n keep-tail"],
  }),
  diffDel: (l) => ({
    doc: `@@ -1,2 +1,2 @@\n keep-ctx\n-${l}\n keep-tail`,
    keep: ["@@ -1,2 +1,2 @@\n keep-ctx\n-", "\n keep-tail"],
  }),
  crlf: (l) => ({
    doc: `keep-first\r\n${l}\r\nkeep-last`,
    keep: ["keep-first\r\n", "\r\nkeep-last"],
  }),
};
const ALL = Object.keys(WRAP);

const curlH = (l) => `curl -H '${l}' https://api.example.com/v1`;
const header = (id, l, v) => ({ id, line: l, secrets: [v], shell: curlH });
const plain = (id, l, v = PW) => ({ id, line: l, secrets: [v] });
const bare = (id, tok) => ({ id, line: tok, secrets: [tok] });

const POSITIVE = [
  // (a) names in any case
  plain("a db_password=", `db_password=${PW}`),
  plain("a password:", `password: ${PW}`),
  plain("a apiKey:", `apiKey: ${PW}`),
  plain("a dbPassword=", `dbPassword=${PW}`),
  plain("a client-secret:", `client-secret: ${PW}`),
  plain("a secret_key =", `secret_key = ${PW}`),
  plain("a pwd=", `pwd=${PW}`),
  plain("a passphrase:", `passphrase: ${PW}`),
  plain("a short double-quoted", `password = "${SHORT}"`, SHORT),
  plain("a short single-quoted", `api_key: '${SHORT}'`, SHORT),
  plain("a short const", `const dbPassword = "${SHORT}";`, SHORT),
  plain("a short JSON pair", `"password": "${SHORT}"`, SHORT),
  // (b) transport
  header("b Basic auth", `Authorization: Basic ${B64}`, B64),
  header("b Proxy-Authorization", `Proxy-Authorization: Basic ${B64}`, B64),
  plain("b https URL", `https://svc:${PW}@git.example.com/repo.git`),
  plain("b ftp URL", `ftp://svc:${PW}@files.example.com/pub`),
  plain("b smtp URL", `smtp://mailer:${PW}@smtp.example.com:587`),
  plain("b ldap URL", `ldap://admin:${PW}@ldap.example.com`),
  plain("b URL empty user", `https://:${PW}@cache.example.com`),
  plain("b URL percent-encoded", "https://svc:" + "Zr8kQ%40mW%23x7Lp" + "@h.example.com/x", "Zr8kQ%40mW%23x7Lp"),
  plain("b URL @ in password", "https://svc:" + "Zr8kQ2@mWx7Lp" + "@h.example.com/x", "Zr8kQ2@mWx7Lp"),
  plain("b amqp", `amqp://guest:${PW}@mq.example.com:5672/vhost`),
  plain("b amqps", `amqps://guest:${PW}@mq.example.com/vhost`),
  plain("b mssql", `mssql://sa:${PW}@sql.example.com:1433/app`),
  plain("b sqlserver", `sqlserver://sa:${PW}@sql.example.com/app`),
  plain("b Server=;Password=", `'Server=db.example.com;Database=app;User Id=sa;Password=${PW};'`),
  plain("b Server=;Pwd=", `Server=db.example.com;Uid=sa;Pwd=${PW};Encrypt=true`),
  plain("b JDBC ?password=", `jdbc:postgresql://db.example.com/app?user=svc&password=${PW}&ssl=true`),
  plain("b --password V", `mysqldump --user root --password ${PW} appdb`),
  plain("b --password=V", `mysqldump --password=${PW} appdb`),
  plain("b curl -u", `curl -u svc:${PW} https://api.example.com/v1`),
  plain("b curl --user", `curl --user svc:${PW} https://api.example.com/v1`),
  header("b x-api-key", `x-api-key: ${PW}`, PW),
  header("b X-Auth-Token", `X-Auth-Token: ${PW}`, PW),
  header("b Cookie", `Cookie: session=${take(32, 5)}; theme=dark`, take(32, 5)),
  header("b Set-Cookie", `Set-Cookie: sid=${take(32, 9)}; Path=/; HttpOnly`, take(32, 9)),
  // (c) vendor shapes
  plain("c Azure AccountKey", `DefaultEndpointsProtocol=https;AccountName=demoacct;AccountKey=${AZ};EndpointSuffix=core.windows.net`, AZ),
  plain("c Azure SharedAccessKey", `Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=root;SharedAccessKey=${AZ}`, AZ),
  bare("c GitLab", "glpat-" + take(20)),
  bare("c npm", "npm_" + take(36)),
  bare("c SendGrid", "SG." + take(22) + "." + take(43, 7)),
  bare("c Shopify", "shpat_" + HEX.slice(0, 32)),
  bare("c DigitalOcean", "dop_v1_" + HEX),
  bare("c PyPI", "pypi-" + "AgEIcHlwaS5vcmc" + take(70)),
  bare("c Docker", "dckr_pat_" + take(27)),
  bare("c Slack app", "xapp-" + "1-A04QZ7K2M9X-" + "5829104736251-" + HEX),
  bare("c Stripe webhook", "whsec_" + take(32)),
  bare("c Vault", "hvs." + take(24)),
  bare("c Google client secret", "GOCSPX-" + take(28)),
  bare("c Google OAuth", "ya29." + "a0Af" + take(70)),
];

// (d) private key blocks without an END line.
const BEGIN = "-----BEGIN " + "PRIVATE KEY-----";
const RSA = "-----BEGIN " + "RSA PRIVATE KEY-----";
const END = "-----END " + "PRIVATE KEY-----";
const K1 = "MIIEvQIBADANBgkq" + take(48);
const K2 = take(64, 13);
const K3 = take(64, 21);
const PEM = `${BEGIN}\n${K1}\n${K2}`;
const block = (l) => ({ doc: `keep-first\n${l}`, keep: ["keep-first\n"] });
const KEY_DOCS = {
  plain: block(PEM),
  rsaHeader: block(`${RSA}\n${K1}\n${K2}`),
  trailingText: { doc: `${PEM}\n\nThe paste was cut off here.`, keep: ["The paste was cut off here."] },
  json: { doc: JSON.stringify({ note: "keep-note", cfg: PEM, port: 5432 }), json: 1 },
  json2: WRAP.json2(PEM),
  yaml: {
    doc: `tls:\n  key: |\n    ${BEGIN}\n    ${K1}\n    ${K2}\n  replicas: 3`,
    keep: ["tls:\n", "\n  replicas: 3"],
  },
  shell: { doc: `cat > k.pem <<EOT\n${PEM}\nEOT\nls -la`, keep: ["cat > k.pem <<EOT\n", "\nls -la"] },
  diff: {
    doc: `@@ -0,0 +1,3 @@\n+${BEGIN}\n+${K1}\n+${K2}\n keep-tail`,
    keep: ["@@ -0,0 +1,3 @@\n", " keep-tail"],
  },
  crlf: { doc: `keep-first\r\n${BEGIN}\r\n${K1}\r\n${K2}`, keep: ["keep-first\r\n"] },
};
const TWO = {
  doc: `${BEGIN}\n${K1}\n\nkeep-between: see the second key below.\n\n${BEGIN}\n${K3}\n${END}\nkeep-last`,
  keep: ["keep-between: see the second key below.", "keep-last"],
};

// 6-character windows of the secret; a shorter secret is checked whole.
function leaks(out, secret) {
  if (secret.length <= 6) return out.includes(secret);
  for (let i = 0; i + 6 <= secret.length; i += 1) {
    if (out.includes(secret.slice(i, i + 6))) return true;
  }
  return false;
}

function problems(spec, secrets) {
  const result = redact(spec.doc);
  const out = result.text;
  const bad = [];
  if (secrets.some((s) => leaks(out, s))) bad.push("leak");
  if (result.secretDetected !== true) bad.push("not detected");
  if ((spec.keep || []).some((k) => !out.includes(k))) bad.push("lost text");
  if (redact(out).text !== out) bad.push("second run changes");
  if (spec.json) {
    try {
      const parsed = JSON.parse(out);
      const inner = spec.json === 2 ? JSON.parse(parsed.payload) : parsed;
      if (parsed.note !== "keep-note" || inner.port !== 5432) bad.push("JSON sibling changed");
    } catch {
      bad.push("JSON broken");
    }
  }
  return bad;
}

function check(docs, secrets) {
  const failed = docs
    .map(([name, spec]) => [name, problems(spec, secrets)])
    .filter(([, bad]) => bad.length > 0)
    .map(([name, bad]) => `${name}(${bad.join(",")})`);
  assert.equal(failed.length, 0, "FAILED " + failed.join(" "));
}

for (const c of POSITIVE) {
  test(`redacts ${c.id}`, () => check(ALL.map((n) => [n, WRAP[n](c.line, c)]), c.secrets));
}
test("redacts a short values in real JSON objects", () => {
  const inner = { password: SHORT, apiKey: SHORT, client_secret: SHORT, port: 5432 };
  const doc = JSON.stringify({ note: "keep-note", ...inner });
  const nested = JSON.stringify({ note: "keep-note", payload: JSON.stringify(inner) });
  check([["json", { doc, json: 1 }], ["json2", { doc: nested, json: 2 }]], [SHORT]);
});
test("redacts d unclosed private key", () => check(Object.entries(KEY_DOCS), [K1, K2]));
test("redacts d two key blocks, first unclosed", () => check([["two", TWO]], [K1, K3]));

const NEGATIVE = String.raw`
password: string
  password?: string;
  apiKey: string | undefined;
  token: Promise<string>
  secret: Buffer,
  password: z.string().min(8),
  passwordHash: varchar(255) NOT NULL,
  private readonly apiKey: string;
def login(user: str, password: str) -> bool:
func Login(password string) error {
const token = getToken()
const password = await promptPassword();
apiKey = config.get("apiKey")
password = input("Password: ")
token = os.environ["API_TOKEN"]
secret = os.getenv("CLIENT_SECRET")
const apiKey = import.meta.env.VITE_API_KEY;
apiKey: process.env.API_KEY,
  password: req.body.password,
  token: this.token,
this.password = password;
  password,
const { password, token } = req.body;
if (!password) throw new Error("password is required");
if (token === null) return;
return { apiKey: options.apiKey ?? null };
max_tokens: 4096
"max_tokens": 4096,
total_tokens=1532
token_count: 87
tokenizer: cl100k_base
token_type: "Bearer"
password_min_length: 12
secretName: my-app-tls
<input type="password" name="password" autocomplete="current-password">
password = None
  "password": null,
  "password": "",
token: ${"$"}{TOKEN}
password: $DB_PASSWORD
api_key: <your-key>
password: ********
apiKey: "..."
token: ${"$"}{{ secrets.GITHUB_TOKEN }}
password: {{ .Values.db.password }}
--password <password>
mysql -u root -p
curl -u "$USER:$PASS" https://api.example.com
curl --user <user>:<password> https://api.example.com
docker run -u 1000:1000 alpine
docker run --user node:node alpine
git push -u origin main
python -u worker.py
Use the "user:pass" form in the URL.
The format is scheme://user:password@host/path.
https://user:password@example.com
http://localhost:3000/@scope/pkg
git@github.com:org/repo.git
https://example.com:8080/a@b
ssh://git@github.com/org/repo.git
https://registry.npmjs.org/@types/node
https://unpkg.com:443/react@18.2.0/index.js
mailto:dev@example.com
postgres connection strings look like host:port/db
amqp://localhost:5672
Server=localhost;Database=app;Integrated Security=true;
Server=db;User Id=sa;Password=${"$"}{DB_PASSWORD};
Authorization: Basic <base64-credentials>
Authorization: Basic authentication is not supported.
We use Basic authorization for the legacy endpoint.
Authorization: Bearer <token>
x-api-key: <your-api-key>
x-api-key: $ANTHROPIC_API_KEY
headers["x-api-key"] = apiKey;
const cookie = req.headers.cookie;
res.setHeader("Set-Cookie", cookie);
Cookie: <name>=<value>
The Cookie header is optional.
Set-Cookie: theme=dark; Path=/
npm_config_cache=/tmp/npm-cache
npm_package_version
npm_lifecycle_event=test
glpat- is the prefix of GitLab personal access tokens.
SG.Util.format(value)
pypi-publish:
uses: pypa/gh-action-pypi-publish@release/v1
xapp-level tokens start with xapp-
hvs.example
ya29 is the usual prefix.
whsec_... comes from the dashboard.
AccountKey=<account-key>;
SharedAccessKey={key};
commit 3f9a1c7e5b2d8046aa19c3e7f0b4d2a68c5e1f90
integrity sha512-Qm7Zr2Lk9Xv4Tn8Bw3Hd6Jf1Ys5Gc0Pa==
id: 550e8400-e29b-41d4-a716-446655440000
pwd
cd "$(pwd)"
PWD=/home/user/project
OLDPWD=/tmp
pwd = os.getcwd()
primary_key: user_id
keyboard: us
secretary: Jane
The password: it must be at least 12 characters.
Token: the smallest unit a model reads.
`
  .split("\n")
  .filter(Boolean)
  .map((l, i) => [`${i + 1}: ${l.trim()}`, l]);

// A key header that is only mentioned must not swallow what follows it.
const AFTER = "\n\nRun the build.\nThen open the report.\n";
NEGATIVE.push(
  ["prose key header", `Keys start with ${BEGIN} and end with a matching line.${AFTER}`],
  ["markdown key header", `The \`${RSA}\` header marks an RSA key.${AFTER}`],
  ["string literal key header", `if (text.includes("${BEGIN}")) return true;${AFTER}`],
  ["regex key header", `const RE = /-----BEGIN [A-Z ]*${"PRIVATE"} KEY-----/g;${AFTER}`],
  ["source regex with BEGIN text", `const HEAD = /${BEGIN}/;\nconst x = 1;\nexport default x;\n`],
  ["header at end of a line", `Look for this line:\n${BEGIN}${AFTER}`]
);

for (const [name, text] of NEGATIVE) {
  test(`leaves alone ${name}`, () => {
    const result = redact(text);
    assert.equal(result.text, text);
    assert.equal(result.secretDetected, false);
  });
}

// Found by people who tried to break the rules. V is a random value, P a typical password.
const V = take(24, 5);
const P = ["Summer", "2024!"].join("");
const J = ["eyJhbGciOiJSUzI1NiJ9", "eyJpc3MiOiIxMjM0NSJ9", take(32)].join(".");
const HOOK = (host) => ["https:/", host].join("/");
const FOUND = [
  [`GITLAB_TOKEN=${"gl" + "pat-"}${take(20)} ./deploy.sh --user ci -p ${P}`, P],
  [`NPM_TOKEN=${"np" + "m_"}${take(36)} SMTP_LOGIN=${V} npm publish`, V],
  [`Authorization: token ${"gh" + "s_"}12345_${J}`, take(32)],
  [`here is my api key: ${V}`, V],
  [`API Key: ${V}`, V],
  [`Incorrect API key provided: ${V}. You can find your API key at https://x.test`, V],
  [`my password is ${P}`, P],
  [`pw: ${P}`, P],
  [`**Password:** ${P}`, P],
  [`**Password**: \`${P}\``, P],
  [`auth: {\n    user: "me@corp.test",\n    pass: "${P}",\n  },`, P],
  [`{"auth": {"user": "me", "pass": "${P}"}}`, P],
  [`env:\n  - name: DB_PASSWORD\n    value: "${P}"`, P],
  [`{"name":"X-Api-Key","value":"${V}"}`, V],
  [`{"key":"api_key","value":"${V}","enabled":true}`, V],
  [`<add key="SmtpPassword" value="${P}" />`, P],
  [`<string name="api_key">${V}</string>`, V],
  [`<key>API_KEY</key>\n<string>${V}</string>`, V],
  [`CREATE USER app WITH PASSWORD '${P}';`, P],
  [`ALTER USER postgres PASSWORD '${P}';`, P],
  [`CREATE USER 'app'@'%' IDENTIFIED BY '${P}';`, P],
  [`mysql -h db -u root -p'${P}' app`, P],
  [`docker login -u me -p ${P} reg.corp.test`, P],
  [`mongosh --host db -u admin -p ${P}`, P],
  [`redis-cli -h cache -a ${P} PING`, P],
  [`sqlcmd -S db -U sa -P '${P}'`, P],
  [`echo "${V}" | docker login -u me --password-stdin`, V],
  [`echo '${P}' | sudo -S apt update`, P],
  [`const secret = process.env.JWT_SECRET || "${V}";`, V],
  [`password = os.environ.get("DB_PASS", "${P}")`, P],
  [`ENV.fetch("DB_PASSWORD", "${P}")`, P],
  [`${HOOK("hooks.slack.com")}/services/T01ABCDEF/B01ABCDEF/${V}`, V],
  [`${HOOK("discord.com")}/api/webhooks/123456789012345678/${take(48)}`, take(48)],
  [`${HOOK("api.telegram.org")}/bot7123456789:AA${take(33)}/sendMessage`, take(33)],
  [`${"cf" + "ut_"}${take(48)}`, take(48)],
  [`${"vc" + "p_"}${take(48)}`, take(48)],
  [`resend = Resend("${"r" + "e_"}${take(8)}_${V}")`, V],
  [`curl -H "Authorization: ${V}" https://api.corp.test`, V],
  [`curl -H "Authorization: Bearer ${P}x" https://api.corp.test`, P],
  [`APP_NAME=Laravel\nAPP_KEY=base64:${B64}\nAPP_DEBUG=true`, B64],
  [`STRIPE_KEY=${V}`, V],
  [`ADMIN_PW=${V}`, V],
  [`machine api.heroku.com\n  login me@corp.test\n  password ${V}`, V],
  [`ENV DB_PASSWORD ${V}`, V],
  [`setx DB_PASSWORD "${V}"`, V],
  [`#define WIFI_PASSWORD "${P}"`, P],
  [`const char password[] = "${P}";`, P],
  [`const API_KEY: &str = "${V}";`, V],
  [`variable "db_password" {\n  type    = string\n  default = "${P}"\n}`, P],
  [`password: |\n  ${P}`, P],
  [`password: $ecret2024!`, "ecret2024"],
  [`password: Password1`, "Password1"],
  [`define( 'DB_PASSWORD', 'hunterxmoon' );`, "hunterxmoon"],
  [`db_password=purple-tractor-seven-lemon`, "tractor"],
  [`https://maps.example.com/api/staticmap?center=x&key=${V}`, V],
  [`Access key ID,Secret access key\n${"AK" + "IAABCDEFGHIJKLMNOP"},${take(40, 2)}`, take(40, 2)],
  [`ds.setPassword("${P}");`, P],
  [`ConvertTo-SecureString "${P}" -AsPlainText -Force`, P],
  [`Server=db;Database=app;User Id=sa;Password=two words 1;Encrypt=True`, "two words"],
  [`curl 'https://app.example.com/api/me' -b 'theme=dark; sessionid=${HEX.slice(0, 32)}'`, HEX.slice(0, 32)],
  ["I set the password to Tr0ub4dor9x but login fails", "Tr0ub4dor9x"],
  ['auth: { user: "me@example.com", pass: "wxyz qrst lmno bcdf" }', "qrst"],
  ["DB_DSN=root:Tr0ub4dor9x@tcp(localhost:3306)/shop", "Tr0ub4dor9x"],
  ["data:\n  password: VHIwdWI0ZG9yOXg=", "VHIwdWI0"],
  [`{"auths":{"https://index.docker.io/v1/":{"auth":"${B64}"}}}`, B64],
  [`client-key-data: ${Buffer.from("-----BEGIN RSA " + "PRIVATE KEY-----\n" + A).toString("base64")}`, "UFJJVkFURSBLRVkt"],
  ["ansible_become_pass: Tr0ub4dor9x", "Tr0ub4dor9x"],
  [`-----BEGIN ${"PRIVATE"} KEY-----\n${take(64)}\n${J}`, take(32)],
  [`DB_PASSWORD=ab,cd\\t${J}`, "ab,cd"],
  [`DB_PASSWORD: two words9 K="-----BEGIN ${"PRIVATE"} KEY-----\\n${A}"`, "words9"],
  ['{"pwd":"Summer2024!\\\\","port":5432}', "Summer2024"],
  [`{"passwords":["${P}","${V}"]}`, P],
  [`"api_keys": [\n  "${V}"\n]`, V],
  [`secrets = ['${V}', 'x']`, V],
  [`passwords:\n  - ${P}\n  - "${V}"`, P],
  [`{"value":"${P}","name":"DB_PASSWORD"}`, P],
  [`if (password === "${P}") {`, P],
  [`password != '${P}'`, P],
  [`options.password ??= "${P}";`, P],
  [`let password = String::from("${P}");`, P],
  // Longer than the 400 characters that the first version looked back.
  [`docker login ${"--opt value ".repeat(60)}-u me -p ${P}`, P],
];
const FINE = [
  "az -p a az -p a az group list",
  'tokens: ["the", "quick", "brown1"]',
  "passwords: [required, optional]",
  "const tokens = ['--font-size-4xs', '--space-2xl'];",
  "passwords:\n  - minimum 8 characters\n  - no spaces",
  'if (password === "") return;',
  'if (token == "Bearer") next();',
  'token !== "EOF"',
  '{"value":"2026-01-05","name":"created"}',
  'secrets: ["db-creds", "api-creds"]',
  "docker login; mkdir -p folder/name1",
  "docker run -d --name redis -p 127.0.0.1:6379:6379 redis:7",
  "docker run -p $PORT:8080 app",
  "docker compose -p my-stack -f docker-compose.yml up -d",
  "docker exec -it web mkdir -p /app/data",
  "docker run --rm node npx tsc -p tsconfig.json",
  "docker exec app find /data -name '*.log' -print",
  "az webapp create -g MyRG -p MyPlan -n myapp",
  "showPassword = !showPassword;",
  "on:click={() => showPassword = !showPassword}",
  "showPassword: !showPassword,",
  "type Mutation { signup(email: String!, password: String!): AuthPayload! }",
  "mutation Login($password: String!) {",
  "signIn({ email: email!, password: password! })",
  "## Basic Options\n1. [Basic Operations](#basic-operations)\nBasic Output",
  "$password = $env:DB_PASSWORD",
  "docker login -u me --password $env:DOCKER_PASSWORD",
  "git remote set-url origin https://me:$env:GH_TOKEN@github.com/me/repo.git",
  "Invoke-Sqlcmd -ServerInstance . -Database app -Password $pw",
  "SELECT * FROM users WHERE username = #{username} AND password = #{password}",
  "WHERE username = %(username)s AND password = %(password)s",
  'test: ["CMD-SHELL", "mysqladmin ping -h localhost -u root -p$$MYSQL_ROOT_PASSWORD"]',
  "password: !secret wifi_password",
  "password: *db_password1",
  "'@inquirer/password': 5.1.2(@types/node@25.9.3)",
  "e.push({marker:r,length:0,token:e.tokens.length-1,end:-1,open:i.can_open});return e",
  "this.accessToken?this._manuallySetToken=!1:r&&(this._manuallySetToken=!0),this.x=n",
  "{INVALID_VERSION:9,INVALID_HEADER_TOKEN:10,INVALID_CONTENT_LENGTH:11}",
  "declare function isArrowToken(token: CommentOrToken): token is ArrowToken$1;",
  "params: { session: { email: @user.email, password: @user.password } }",
  'curl -u "CLIENT_ID:CLIENT_SECRET" https://api.example.com/oauth/token',
  "https://username:app_password@bitbucket.org/ws/repo.git",
  "NEXT_PUBLIC_POSTHOG_KEY=phc_Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56",
  '"fileKey": "aB3dE5fG7hI9jK1lM3nO5p"',
  "Cookie: _ga=GA1.2.1234567890.1234567890; lang=en-US",
  'echo "test" | vitest run --passWithNoTests',
  'echo "hello" | gpg --batch --passphrase-file pw.txt -c',
  "The --password option is deprecated, use --password-stdin instead.",
  "error: --password requires a value",
  "Pass the --api-key argument or set the environment variable",
  'console.log("token:",tokens[0]);',
  'fetch("/api?access_token="+a1.token).then(r=>r.json())',
  'System.out.println("password:"+user1.getPassword());',
  'console.log("password:",!!password);',
  "const schema = { password: /^(?=.*[A-Z])(?=.*\\d).{8,}$/, email: /@/ };",
  "token: /[A-Za-z0-9_-]{20,}/",
  "sed -E 's/token=[A-Za-z0-9]+/token=X/' access.log",
  '{"errors":{"password":["validation.min.8"]}}',
  '{"errors":{"password":["min8"],"email":["required"]}}',
  '{"input_cost_per_token": 1.4999999999999999e-07, "output_cost_per_token": 6e-07}',
  "time_to_first_token=1.234567891s total=3.2s",
  'curl -fsSL https://get.docker.com | sh\ndocker run --rm -u 1000:1000 -v "$PWD:/app" node:20 npm ci',
  "See https://hub.docker.com/_/node for tags.\n\ndocker run -it --user node:node node:20 bash",
  "See https://pip.pypa.io/ for details.\npip install -U git+https://github.com/huggingface/transformers",
  "user=$1; password=$2; host=$3",
  "var a=1;password=e.target.value;b(password);",
  "number = 3; secret = 42; guess = 0",
  "int n = 0; secret = argv[1]; run(secret);",
  'Sentry.init({ dsn: "https://0a1b2c3d4e5f60718293a4b5c6d7e8f9@o447951.ingest.sentry.io/5429213" });',
  'CELERY_BROKER_URL = "amqp://guest:guest@localhost:5672//"',
  "curl -u admin:admin http://localhost:9200",
  "git clone https://username:mypassword@github.com/org/repo.git",
  "addColumn('password', 'varchar(255)').execute()",
  "'password' => 'min:8',",
  '{ "token": "#1a2b3c", "role": "background" }',
  '{ kind: "dimension", token: "0.75rem" }',
  '{ name: "accent", token: "blue500" }',
  '{"tests_pass": 1234567, "tests_fail": 2}',
  '{"boardingPass":"BA2490","seat":"12A"}',
  '{"account_key": "ACC1001", "region": "EMEA"}',
  "https://app.uniswap.org/swap?token=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "login.username=Benutzername\nlogin.password=Kennwort\nlogin.submit=Anmelden",
  'var jwtSecret = []byte("your-256-bit-secret")',
  "token: ****abcd1234",
  "Password: min8chars, one number",
  "password: 8-characters-minimum",
  "password: pbkdf2_sha256",
  "SELECT * FROM users WHERE password = @Password1",
  "NEXT_PUBLIC_SITE_KEY=6LcAbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
];
for (const [text, secret] of FOUND) {
  test(`redacts ${text.replace(/\s+/g, " ").slice(0, 60)}`, () => {
    const once = redact(text);
    assert.ok(!once.text.includes(secret), once.text);
    assert.equal(once.secretDetected, true);
    assert.equal(redact(once.text).text, once.text, "a second run changes the text");
    const wrapped = redact(JSON.stringify({ a: 1, text, b: 2 }));
    assert.deepEqual(Object.keys(JSON.parse(wrapped.text)), ["a", "text", "b"]);
  });
}
for (const text of FINE) {
  test(`leaves alone ${text.replace(/\s+/g, " ").slice(0, 60)}`, () => {
    const result = redact(text);
    assert.equal(result.text, text);
    assert.equal(result.secretDetected, false);
  });
}

test("a cut-off key does not hide the fields after it, and their secrets stay hidden", () => {
  const body = `${"-----BEGIN "}PRIVATE KEY-----\n${take(64)}\n${take(30)}\n`;
  const out = redact(JSON.stringify({ key: body, accessToken: V, port: 5432 }));
  assert.ok(!out.text.includes(V) && !out.text.includes(take(30)), out.text);
  assert.equal(JSON.parse(out.text).port, 5432);
});

test("adapter payloads: a secret is found through the name that belongs to it", async () => {
  const { scanAndRedactAdapterPayload: scan } = await import("../src/providers/adapter_client.mjs");
  for (const payload of [
    { env: [{ name: "DB_PASSWORD", value: P }] },
    { env: [{ value: P, name: "DB_PASSWORD" }] },
    { headers: [{ key: "x-api-key", value: V }] },
    { passwords: [P, V] },
    { settings: [["DB_PASSWORD", P]] },
    { password: 12345678 },
  ]) {
    const result = scan(payload);
    const text = JSON.stringify(result.redactedPayload);
    assert.equal(result.secretDetected, true, JSON.stringify(payload));
    assert.ok(![P, V, "12345678"].some((secret) => text.includes(secret)), text);
    assert.equal(JSON.stringify(result.originalPayload), JSON.stringify(payload), "the original stays as it was");
  }
  for (const payload of [
    { env: [{ name: "REGION", value: "ap-southeast-2" }], names: ["token", "password"] },
    { tokens: [151643, 151644], max_tokens: 4096, pairs: [["width", 100]] },
    { fields: [{ name: "password", value: "" }, { name: "password", value: null }] },
  ]) {
    const result = scan(payload);
    assert.deepEqual(result.redactedPayload, payload);
    assert.equal(result.secretDetected, false, JSON.stringify(payload));
  }
});

test("a -p at the end of a line keeps the JSON around it whole", () => {
  for (const sql of ["mysql -u root -p\nSHOW TABLES;", "mongosh -u root -p\nshow collections", "curl -u\nname:x1y2z3"]) {
    const text = JSON.stringify({ a: sql, b: 1 });
    assert.equal(redact(text).text, text);
    assert.equal(redact(sql).text, sql);
  }
  const quoted = JSON.stringify({ a: `mongosh -u root -p "${P}"`, b: 1 });
  const out = redact(quoted).text;
  assert.ok(!out.includes(P), out);
  assert.equal(JSON.parse(out).b, 1);
});

test("a key id inside a name in capitals is still hidden", () => {
  const id = ["AKIA", "BVTSGTXLQ4CGFQLQ"].join("");
  const out = redact(`token:API_KEY_${id}`).text;
  assert.ok(!out.includes(id), out);
});

test("a second run leaves a hidden Bearer line as it is", () => {
  const once = redact(JSON.stringify({ x: `\nAPI_TOKEN=Bearer ${V}\n`, y: 1 })).text;
  assert.ok(!once.includes(V), once);
  assert.equal(JSON.parse(once).y, 1);
  assert.equal(redact(once).text, once);
});

test("lists and comparisons in other orders", () => {
  for (const text of [
    `if ("${P}" === password) {`,
    `- value: ${P}\n  name: DB_PASSWORD\n`,
    `passwords: ["a]b", "${P}"]`,
    `passwords: [${P}, x]`,
    JSON.stringify({ text: `{"passwords": ["${P}"]}` }),
  ]) {
    const out = redact(text).text;
    assert.ok(!out.includes(P), out);
    assert.equal(redact(out).text, out);
  }
  for (const text of [
    'if ("required" === form.password) {',
    'if ("string" === typeof password) {',
    "- value: ap-southeast-2\n  name: REGION\n",
    "tokens: [token1, token2, word]",
    "tokens = [t.strip() for t in tokens]",
    'secrets: ["DB_PASSWORD", "API_TOKEN"]',
  ]) {
    assert.equal(redact(text).text, text);
  }
});

test("adapter payloads: other ways to name a secret, and harmless names", async () => {
  const { scanAndRedactAdapterPayload: scan } = await import("../src/providers/adapter_client.mjs");
  for (const payload of [
    { Environment: [{ Name: "DB_PASSWORD", Value: P }] },
    { password: { value: P } },
    { credentials: [V] },
    { passwords: { admin: P } },
    { args: ["run", "--password", P, "--verbose"] },
    { env: [{ name: "API_TOKEN", value: "qwertyuiopasdfghjklzxcvb" }] },
  ]) {
    const result = scan(payload);
    const text = JSON.stringify(result.redactedPayload);
    assert.equal(result.secretDetected, true, JSON.stringify(payload));
    assert.ok(![P, V, "qwertyuiopasdfghjklzxcvb"].some((secret) => text.includes(secret)), text);
  }
  for (const payload of [
    { secrets: ["DB_PASSWORD", "API_TOKEN_2"] },
    { fields: [{ key: "password", value: "required" }, { name: "token", value: "optional" }] },
    { pairs: [["password", "required"]], args: ["run", "--token", "--verbose"] },
    { cmd: "mysql -u root -p\nshow tables" },
    { password: { value: "required", minLength: 8 } },
    { tokens: { input: 151643, output: 20 } },
  ]) {
    const result = scan(payload);
    assert.deepEqual(result.redactedPayload, payload);
    assert.equal(result.secretDetected, false, JSON.stringify(payload));
  }
});

test("text that was JSON is still the same JSON around a hidden value", () => {
  for (const [value, hidden] of [
    [{ scripts: { sign: `sh -c "openssl pkcs12 -in a.p12 -passin pass:${P}"`, build: "tsc" } }, true],
    [{ text: `error near passwords: [${P}`, line: 4 }, true],
    [{ sign: 'sh -c "openssl pkcs12 -passin pass:$KEY_PASS2"', build: "tsc" }, false],
    [{ login: "docker login ghcr.io -u me -p", build: "docker build .", deploy: "mysql -h db -u app -p", testing: "node --test" }, false],
    [{ hint: "echo 'password:'", user: "alice1", note: "it's" }, false],
  ]) {
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2), JSON.stringify({ inner: JSON.stringify(value) })]) {
      const out = redact(text).text;
      assert.ok(!out.includes(P), out);
      const [before, after] = [text, out].map((t) => {
        const parsed = JSON.parse(t);
        return parsed.inner ? JSON.parse(parsed.inner) : parsed;
      });
      assert.deepEqual(Object.keys(after), Object.keys(before));
      if (!hidden) assert.equal(out, text);
      assert.equal(after.line ?? after.build ?? after.scripts?.build, before.line ?? before.build ?? before.scripts?.build);
    }
  }
});

test("adapter payloads: a list of two names is not a name and its value", async () => {
  const { scanAndRedactAdapterPayload: scan } = await import("../src/providers/adapter_client.mjs");
  for (const list of [["password", "username"], ["password", "lastname"], ["DB_PASSWORD", "telephone"]]) {
    assert.equal(scan({ schema: { type: "object", required: list } }).secretDetected, false, list.join());
  }
});

test("a secret is found when the signs around it are written as escapes", () => {
  const pw = ["hunter2", "hunter2"].join("");
  const key = ["sk-", take(20, 3)].join("");
  for (const text of [
    `{"body":"{\\u0022password\\u0022:\\u0022${pw}\\u0022}"}`,
    `{"body":"{\\\\u0022password\\\\u0022:\\\\u0022${pw}\\\\u0022}"}`,
    `log: {\\u0022password\\u0022:\\u0022${pw}\\u0022} end`,
    `API_KEY\\u003d${pw}`, `API_KEY\\x3d${pw}`, `API_KEY\\075${pw}`,
    `\\u0027password\\u0027\\u003a\\u0027${pw}\\u0027`,
    `password%3D${pw}`, `password%253D${pw}`, `password&#61;${pw}`, `password&quot;:&quot;${pw}&quot;`,
    `x\\012${key}`, `x\\0${key}`, `\\u001b[?25h${key}`, `\u001b[?25h${key}`,
  ]) {
    const out = redact(text);
    assert.ok(!out.text.includes(pw) && !out.text.includes(key), out.text);
    assert.equal(out.secretDetected, true);
    assert.equal(redact(out.text).text, out.text);
    if (text.startsWith("{")) assert.deepEqual(Object.keys(JSON.parse(JSON.parse(out.text).body.replace(/\\(?:u0022|")/g, '"'))), ["password"]);
  }
  for (const text of ['{"html":"\\u003cb\\u003epassword\\u003c/b\\u003e"}', "a%3Db&c=%22x%22", "path C:\\075\\token", "&quot;token&quot;: &quot;string&quot;"]) {
    assert.equal(redact(text).text, text);
  }
});

test("a cut-off private key after a setting name is hidden whole", () => {
  const header = `${"-----BEGIN "}EC PRIVATE KEY-----`;
  for (const before of ["PRIVATE_KEY=", "PRIVATE_KEY: ", "x DB_PASSWORD=", 'API_TOKEN="', "KEY="]) {
    for (const line of ["\n", "\\n", "\\\\n"]) {
      const out = redact([before + header, take(64), take(40, 7)].join(line)).text;
      assert.ok(!out.includes(take(20)) && !out.includes(take(20, 7)), out);
    }
  }
});

test("a cut-off key does not take the name of the next setting", () => {
  const header = `${"-----BEGIN "}RSA PRIVATE KEY-----`;
  for (const line of ["\n", "\\n"]) {
    for (const next of [`API_TOKEN=${V}`, `export DB_PASSWORD=${P}`, `password: ${P}`]) {
      const out = redact([`KEY=${header}`, take(64), `${take(38, 7)}==`, next, "PORT=5432"].join(line)).text;
      assert.ok(![take(20), take(20, 7), V, P].some((part) => out.includes(part)), out);
      if (line === "\n") assert.ok(out.includes("PORT=5432"), out);
    }
    const top = redact([header, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D", "", take(64), take(40, 7)].join(line)).text;
    assert.ok(!top.includes(take(20)), top);
  }
});

test("secrets that show only in the whole text stay hidden", async () => {
  const { scanAndRedactAdapterPayload: scan } = await import("../src/providers/adapter_client.mjs");
  const lines = [`${"-----BEGIN "}PRIVATE KEY-----`, take(64), `${"-----END "}PRIVATE KEY-----`];
  for (const value of [{ key: lines }, { a: lines[0], b: lines[1], c: lines[2] }, { inner: JSON.stringify({ key: lines }) }]) {
    const out = redact(JSON.stringify(value));
    assert.ok(!out.text.includes(lines[1]), out.text);
    assert.equal(out.secretDetected, true);
  }
  for (const content of ["env:\n  - DB_PASSWORD: correct horse battery", "a\rDB_PASSWORD: correct horse battery"]) {
    const result = scan({ content });
    assert.equal(result.secretDetected, true);
    assert.ok(!JSON.stringify(result.redactedPayload).includes("horse"));
  }
});

test("a name and a value that hold quotes or key marks end quickly", () => {
  for (const row of [
    { name: "token='", value: "1'2" },
    { name: `${"-----BEGIN "}PRIVATE KEY-----`, value: `${"-----END "}PRIVATE KEY-----` },
  ]) {
    // Well under a millisecond each. The old loop took more than 100, and then ran out of stack.
    assert.ok(fastestOfFive(() => assert.doesNotThrow(() => redact(JSON.stringify([row])))) < 50);
  }
});

test("adapter payloads: a password under the short key pass, but not a count or a word", async () => {
  const { scanAndRedactAdapterPayload: scan } = await import("../src/providers/adapter_client.mjs");
  assert.equal(scan({ login: { user: "bob", pass: P } }).redactedPayload.login.pass, "[REDACTED_SECRET]");
  for (const payload of [{ pass: 837, fail: 0 }, { pass: "yes" }, { pass: "required" }, { pass: true }]) {
    assert.deepEqual(scan(payload).redactedPayload, payload);
  }
});

test("the ledger never holds a key that was typed into a name", async () => {
  const { createLedger } = await import("../src/observability/ledger.mjs");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-ledger-"));
  try {
    const ledger = createLedger({ ledgerPath: path.join(dir, "ledger.jsonl"), configDir: dir, env: { FUSION_CONFIG_DIR: dir } });
    const key = ["sk-", take(30, 3)].join("");
    ledger.recordEvent({ tool: "fusion_delegate", backend_id: key, model: `x ${key}`, ok: false });
    const written = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("");
    assert.ok(written.includes("fusion_delegate"), "nothing was written, so this proves nothing");
    assert.ok(!written.includes(key), written);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a key joined to a word by an underscore is hidden", async () => {
  const { redactSensitiveContent } = await import("../src/safety/redact.mjs");
  for (const key of [`sk-${take(30, 3)}`, `ghp_${take(36, 3)}`, `AKIA${"ABCDEFGH23456789"}`]) {
    for (const before of ["ERR_", "_", "my_"]) {
      assert.ok(!redactSensitiveContent(before + key).text.includes(key), before + key.slice(0, 4));
    }
  }
  assert.equal(redactSensitiveContent("my_task and disk_size_limit_in_bytes").text, "my_task and disk_size_limit_in_bytes");
});
