"use strict";

const DUPLICATE_POINTS = Object.freeze({ N: 5, R: 15, SR: 50, SSR: 200 });

function rarityForRoll(drawCount, roll) {
  if (!Number.isSafeInteger(drawCount) || drawCount < 1) throw new TypeError("drawCount must be a positive integer");
  if (typeof roll !== "number" || !Number.isFinite(roll) || roll < 0 || roll >= 100) throw new TypeError("roll must be in [0, 100)");
  if (drawCount % 50 === 0) return roll < 50 ? "SSR" : "SR";
  if (roll < 1) return "SSR";
  if (roll < 5) return "SR";
  if (roll < 30) return "R";
  return "N";
}

function duplicatePoints(rarity) {
  if (!Object.hasOwn(DUPLICATE_POINTS, rarity)) throw new TypeError("Unknown rarity");
  return DUPLICATE_POINTS[rarity];
}

module.exports = { rarityForRoll, duplicatePoints };
