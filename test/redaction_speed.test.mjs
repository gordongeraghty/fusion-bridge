// Hostile text must not take much longer than its size suggests. Each case doubles an input and
// compares the times, so a slow or busy machine changes both sides alike.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const { redactSensitiveContent: redact } = await import(
  process.env.REDACT_MODULE || "../src/safety/redact.mjs"
);

const repeat = (unit) => (size) => unit.repeat(Math.ceil(size / unit.length));
const BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");

// Cases that were slow only on larger text.
const SIZES = { "key headers before one far END line": 256000, "unclosed key headers": 256000, "unclosed key headers with a version": 128000 };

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

function best(text, rounds) {
  let time = Infinity;
  // One round is enough once it is clearly slow.
  for (let i = 0; i < rounds && !(time < Infinity && time > 200); i += 1) {
    const started = performance.now();
    redact(text);
    time = Math.min(time, performance.now() - started);
  }
  return time;
}

for (const [name, build] of Object.entries(CASES)) {
  test(`redaction time grows with the size of the text: ${name}`, () => {
    const size = SIZES[name] ?? 32000;
    let ratio = 0;
    // Quadratic code gives about 4 every time. Take the best of a few tries, as other work on the
    // machine can slow one of the two runs.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const small = best(build(size), 3);
      const large = best(build(2 * size), 3);
      // Under 20 ms the clock and the garbage collector decide the ratio, and nothing is slow.
      if (large < 20) return;
      ratio = large / small;
      if (ratio < 3) return;
      if (small > 200) break;
    }
    assert.fail(`doubling the text took ${ratio.toFixed(1)} times as long`);
  });
}

// Growth alone does not show a rule that is slow from the start. These took 1 to 8 seconds, and content
// may hold 2 million characters. The limit leaves room for a slow or busy machine.
for (const unit of ["az -p a ", "az -pa ", "-p ", "-a a ", "docker login -p a ", "curl -u a:b ", "password=", "passwords: ["]) {
  test(`950,000 characters of ${JSON.stringify(unit)} take less than two seconds`, () => {
    const text = unit.repeat(Math.ceil(950_000 / unit.length));
    assert.ok(best(text, 2) < 2000);
  });
}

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
