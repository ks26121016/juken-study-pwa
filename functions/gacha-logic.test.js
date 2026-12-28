"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { rarityForRoll, duplicatePoints } = require("./gacha-logic");

test("normal draw rarity boundaries", () => {
  assert.equal(rarityForRoll(1, 0), "SSR");
  assert.equal(rarityForRoll(1, 1), "SR");
  assert.equal(rarityForRoll(1, 4.99), "SR");
  assert.equal(rarityForRoll(1, 5), "R");
  assert.equal(rarityForRoll(1, 29.99), "R");
  assert.equal(rarityForRoll(1, 30), "N");
  assert.equal(rarityForRoll(49, 99.99), "N");
});

test("50th draw guarantees SSR or SR only", () => {
  assert.equal(rarityForRoll(50, 0), "SSR");
  assert.equal(rarityForRoll(50, 49.99), "SSR");
  assert.equal(rarityForRoll(50, 50), "SR");
  assert.equal(rarityForRoll(100, 99.99), "SR");
});

test("duplicate points match each rarity", () => {
  assert.deepEqual(
    ["N", "R", "SR", "SSR"].map(duplicatePoints),
    [5, 15, 50, 200]
  );
});

test("invalid draw inputs are rejected", () => {
  assert.throws(() => rarityForRoll(0, 10), TypeError);
  assert.throws(() => rarityForRoll(1, 100), TypeError);
  assert.throws(() => duplicatePoints("UNKNOWN"), TypeError);
});
