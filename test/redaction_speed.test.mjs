// Hostile text must not take much longer than its size suggests. See helpers/steady_time.mjs for how a slow
// or busy machine is kept out of the result.
import test from "node:test";
import assert from "node:assert/strict";
import { assertCostNear, assertEvenGrowth, assertUnder, codeText } from "./helpers/steady_time.mjs";

const { redactSensitiveContent: redact } = await import(
  process.env.REDACT_MODULE || "../src/safety/redact.mjs"
);

const repeat = (unit) => (size) => unit.repeat(Math.ceil(size / unit.length));
const BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");

const SIZE = 128_000;
// Cases that were slow only on larger text.
const SIZES = { "key headers before one far END line": 1_024_000, "unclosed key headers": 1_024_000, "unclosed key headers with a version": 512_000 };

const CASES = {
  "blank lines": repeat("\n"),
  "blank CRLF lines": repeat("\r\n"),
  "indented blank lines": repeat("\n  \t"),
  "blank lines after a name": (n) => `\nAPI_TOKEN${"\n".repeat(n)}`,
  "blank lines after export": (n) => `\nexport${"\n".repeat(n)}`,
  "unclosed key headers": repeat(`${BEGIN}\n`),
  "unclosed key headers with short bodies": repeat(`${BEGIN}\nabc\n`),
  "unclosed key headers with a version": repeat(`${BEGIN}Version:`),
  "key headers before one far END line": (n) =>
    `${BEGIN}\n${"A".repeat(24)}\n`.repeat(n / 53) + BEGIN.replace("BEGIN", "END"),
  "a key header of many words": (n) => `-----BEGIN ${"A ".repeat(n / 2)}`,
  "a key header and separators": (n) => BEGIN + "+ ".repeat(n / 2),
  "one long upper-case name": repeat("A_"),
  "one long name of keywords": repeat("TOKEN_"),
  "names joined by signs": repeat("password="),
  "names joined by colons": repeat("password: "),
  "list starts": repeat("passwords: ["),
  "a name and many spaces": (n) => `token${" ".repeat(n)}`,
  "a value with many commas": (n) => `token=a${",a".repeat(n / 2)}`,
  "an argument and many spaces": (n) => ` --user${" ".repeat(n)}`,
  "double quotes": repeat('"'),
  "single quotes": repeat("'"),
  "quotes after names": (n) => `password='${'password="'.repeat(n / 10)}`,
  "escaped quotes after names": repeat('password=\\"'),
  backslashes: repeat("\\"),
  "backslashes after a name": (n) => `password=${"\\".repeat(n)}`,
  "backslashes in a URL": (n) => `postgres:${"\\".repeat(n)}`,
  "punctuation at the end of a URI": (n) => `postgres://${",".repeat(n)}x`,
  "URL starts": repeat("://a:"),
  "colons in a URL": (n) => `://${"a:".repeat(n / 2)}`,
  "cookie headers": repeat("cookie: "),
  "cookie pairs": (n) => `cookie: ${"a=b;".repeat(n / 4)}`,
  "Bearer and spaces": (n) => `Bearer${" ".repeat(n)}`,
  "Basic and one long word": (n) => `Basic ${"A".repeat(n)}`,
  "names, then closing brackets": (n) => "token=".repeat(n / 12) + ")".repeat(n / 2),
  "token starts": repeat("-eyJ"),
  "echo commands": repeat("echo a "),
  "echo, a pipe and many spaces": (n) => `echo a|${" ".repeat(n)}`,
  "a user, a password and many spaces": (n) => `user password${" ".repeat(n)}`,
  "IDENTIFIED BY and many spaces": (n) => `IDENTIFIED BY${" ".repeat(n)}`,
  "cookie headers with no space": repeat("Set-Cookie:"),
  "short arguments": (n) => `;${" -p a".repeat(78)}`.repeat(n / 391),
  "SQL users": repeat("USER a "),
  "Terraform variables": repeat('variable "password" { '),
  "second paths in a diff header": (n) => `diff --git a/${" b/".repeat(n / 3)}\u2028x`,
  "spaces in a diff header": (n) => `diff --git a/${" ".repeat(n)}x`,
  "quotes in a diff header": (n) => `diff --git a/x${'"'.repeat(n)}x b/y`,
};

for (const [name, build] of Object.entries(CASES)) {
  test(`redaction time grows with the size of the text: ${name}`, () =>
    assertEvenGrowth(redact, build, SIZES[name] ?? SIZE, name));
}

// Growth alone does not show a rule that is slow from the start. Each text is compared with one of the same
// shape that the slow rule does not start on, or with ordinary code. For the first six the numbers stand between
// what the text takes now and what it took with the slow rules: about 2 and 45 times as long for "az -p a ".
// "password=" was above its limit in one old version only, and "passwords: [" never was. Theirs are about 3 and
// 6 times what they take now.
for (const [unit, plain, limit] of [
  ["az -p a ", "az xp a ", 12],
  ["az -pa ", "az xpa ", 12],
  ["-p ", "xp ", 12],
  ["-a a ", "xa a ", 12],
  ["docker login -p a ", "docker login xp a ", 5],
  ["curl -u a:b ", "curl xu a:b ", 12],
  ["password=", null, 20],
  ["passwords: [", null, 8],
]) {
  test(`950,000 characters of ${JSON.stringify(unit)} cost about as much as similar text`, () => {
    const hard = repeat(unit)(950_000);
    const usual = plain ? repeat(plain)(950_000) : codeText(950_000);
    return assertCostNear(() => redact(hard), () => redact(usual), limit, unit);
  });
}

// The comparisons above cannot see a fault that slows every text alike. This takes about 30 ms on a fast laptop.
test("950,000 characters of ordinary code take less than five seconds", () => {
  const text = codeText(950_000);
  return assertUnder(5000, () => redact(text), "ordinary code");
});

test("the rules that were made faster still find secrets", () => {
  const value = ["hunter2", "hunter2X"].join("");
  for (const text of [
    `${"\n".repeat(500)}  DB_PASSWORD: ${value}`,
    `+\nDB_PASSWORD = ${value}`,
    `\r\n\r\n\texport DB_PASSWORD=${value}\r\n`,
    `diff --git "a/x y/.env" "b/x y/.env"\n+anything ${value}\n`,
    `diff --git a/config/.env b/config/.env\n+anything ${value}\n`,
    `diff --git a/old.txt b/new.pem\n+anything ${value}\n`,
    `${["postgres:", "//u:"].join("")}${value}@h/db,;).`,
  ]) {
    const result = redact(text);
    assert.ok(!result.text.includes(value), text.trim().slice(0, 60));
    assert.equal(result.secretDetected, true);
  }
});

test("one unbroken value of many MB never throws, and is hidden if it cannot be checked", () => {
  const plain = "x".repeat(11_000_000);
  assert.equal(redact(plain).text, plain);
  for (const start of ['password="', "token="]) {
    const secret = "aB3".repeat(3_700_000);
    const result = redact(start + secret);
    assert.equal(result.secretDetected, true);
    assert.ok(!result.text.includes(secret.slice(0, 60)));
  }
});
