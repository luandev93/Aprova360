import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP = path.join(ROOT, "public", "js", "app.js");

test("app.js não referencia o símbolo editorial removido EDITORIAL_ARCHIVED_IDS", () => {
  const source = readFileSync(APP, "utf8");
  assert.equal(
    source.includes("EDITORIAL_ARCHIVED_IDS"),
    false,
    "o identificador foi removido do app; referências quebram o filtro de arquivamento",
  );
  assert.match(source, /function setArchivedQuestionIds\(ids\)/);
});
