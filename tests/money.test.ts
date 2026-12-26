import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSum } from "../server/money";

test("summa: minglik ajratgich va tiyin qismi to'g'ri o'qiladi", () => {
  const cases: [unknown, number][] = [
    ["500000", 500000], ["500 000", 500000], ["500.000", 500000], ["500,000", 500000], ["500'000", 500000],
    ["500 000 so‘m", 500000], ["1 500 000", 1500000], ["1.500.000", 1500000],
    ["250 000.00", 250000], ["250000.00", 250000], ["220 000,00 UZS", 220000], ["500.000.00", 500000], ["500.000,00", 500000],
    ["50.000", 50000], [" 300\u00a0000 ", 300000], [300000, 300000], [250000.4, 250000],
  ];
  for (const [v, want] of cases) assert.equal(parseSum(v), want, String(v));
  for (const v of ["", "so‘m", null, undefined, {}]) assert.ok(Number.isNaN(parseSum(v)), String(v));
});
