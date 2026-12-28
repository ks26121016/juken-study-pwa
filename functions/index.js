"use strict";

const crypto = require("node:crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { rarityForRoll, duplicatePoints } = require("./gacha-logic");

initializeApp();
const db = getFirestore();
const REGION = "asia-northeast1";
const STATE_ID = "current";
const CHARACTERS = [
  { id: "nezumi", name: "ねずみ（子）", rarity: "R", emoji: "🐭" },
  { id: "ushi", name: "うし（丑）", rarity: "R", emoji: "🐮" },
  { id: "tora", name: "とら（寅）", rarity: "SR", emoji: "🐯" },
  { id: "usagi", name: "うさぎ（卯）", rarity: "SR", emoji: "🐰" },
  { id: "tatsu", name: "たつ（辰）", rarity: "SSR", emoji: "🐉" },
  { id: "hebi", name: "へび（巳）", rarity: "R", emoji: "🐍" },
  { id: "uma", name: "うま（午）", rarity: "N", emoji: "🐴" },
  { id: "hitsuji", name: "ひつじ（未）", rarity: "N", emoji: "🐑" },
  { id: "saru", name: "さる（申）", rarity: "N", emoji: "🐵" },
  { id: "tori", name: "とり（酉）", rarity: "N", emoji: "🐔" },
  { id: "inu", name: "いぬ（戌）", rarity: "N", emoji: "🐶" },
  { id: "inoshishi", name: "いのしし（亥）", rarity: "N", emoji: "🐗" }
];
const ADJUST_REASONS = new Set(["保護者による追加", "イベント報酬", "景品交換", "修正・調整", "その他"]);

function fail(code, message) { throw new HttpsError(code, message); }
function validId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,80}$/.test(value);
}
function integer(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function familyMemberContext(request, familyId) {
  if (!request.auth) fail("unauthenticated", "ログインしてください。");
  if (typeof familyId !== "string" || !/^[A-Za-z0-9_-]{10,80}$/.test(familyId)) {
    fail("invalid-argument", "家族IDが正しくありません。");
  }
  return { uid: request.auth.uid, memberRef: db.doc(`families/${familyId}/members/${request.auth.uid}`) };
}
function assertFamilyMember(memberSnap) {
  if (!memberSnap.exists || !["owner", "member"].includes(memberSnap.get("role"))) {
    fail("permission-denied", "この家族のガチャを利用する権限がありません。");
  }
}
function stateRef(familyId) {
  return db.doc(`families/${familyId}/gachaState/${STATE_ID}`);
}
function eventRef(familyId, requestId) {
  return db.doc(`families/${familyId}/gachaEvents/${requestId}`);
}
function emptyState() {
  return { tickets: 0, correctProgress: 0, drawCount: 0, points: 0, owned: [], updatedAt: FieldValue.serverTimestamp() };
}
function chooseRarity(drawCount) {
  return rarityForRoll(drawCount, crypto.randomInt(0, 10000) / 100);
}
function chooseCharacter(rarity) {
  const pool = CHARACTERS.filter(character => character.rarity === rarity);
  return pool[crypto.randomInt(0, pool.length)];
}

exports.gachaDraw = onCall({ region: REGION, maxInstances: 10 }, async request => {
  const familyId = request.data?.familyId;
  const requestId = request.data?.requestId;
  const { uid, memberRef } = familyMemberContext(request, familyId);
  if (!validId(requestId)) fail("invalid-argument", "抽選IDが正しくありません。");

  const state = stateRef(familyId);
  const event = eventRef(familyId, requestId);
  return db.runTransaction(async tx => {
    const [memberSnap, eventSnap, stateSnap] = await Promise.all([tx.get(memberRef), tx.get(event), tx.get(state)]);
    assertFamilyMember(memberSnap);
    if (eventSnap.exists) return eventSnap.get("result");
    const current = stateSnap.exists ? stateSnap.data() : emptyState();
    const tickets = Number.isSafeInteger(current.tickets) ? current.tickets : 0;
    if (tickets < 1) fail("failed-precondition", "チケットがありません。");
    const drawCount = (Number.isSafeInteger(current.drawCount) ? current.drawCount : 0) + 1;
    const rarity = chooseRarity(drawCount);
    const character = chooseCharacter(rarity);
    const owned = Array.isArray(current.owned) ? current.owned : [];
    const duplicate = owned.includes(character.id);
    const earnedPoints = duplicate ? duplicatePoints(rarity) : 0;
    const result = {
      characterId: character.id, name: character.name, rarity, emoji: character.emoji,
      duplicate, earnedPoints, drawCount
    };
    const next = {
      ...emptyState(), ...current,
      tickets: tickets - 1,
      drawCount,
      points: (Number.isSafeInteger(current.points) ? current.points : 0) + earnedPoints,
      owned: duplicate ? owned : [...owned, character.id],
      updatedAt: FieldValue.serverTimestamp()
    };
    tx.set(state, next);
    tx.create(event, {
      type: "draw", actorUid: uid, createdAt: FieldValue.serverTimestamp(),
      result, ticketDelta: -1, pointDelta: earnedPoints
    });
    return result;
  });
});


function normalizeAnswer(value) {
  return String(value ?? "").trim().replace(/[\s　]+/g, "");
}
function validQuestionId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value);
}

// Server-verifies a submitted answer against the family-owned question document.
// This records a trusted correctness event but deliberately does not award tickets
// until the family reward policy is explicitly configured.
exports.gachaVerifyLearningAnswer = onCall({ region: REGION, maxInstances: 10 }, async request => {
  const familyId = request.data?.familyId;
  const requestId = request.data?.requestId;
  const questionId = request.data?.questionId;
  const submittedAnswer = request.data?.submittedAnswer;
  const { uid, memberRef } = familyMemberContext(request, familyId);
  if (!validId(requestId)) fail("invalid-argument", "回答記録IDが正しくありません。");
  if (!validQuestionId(questionId)) fail("invalid-argument", "問題IDが正しくありません。");
  if (typeof submittedAnswer !== "string" || submittedAnswer.length > 2000) {
    fail("invalid-argument", "回答内容が正しくありません。");
  }

  const question = db.doc(`families/${familyId}/questions/${questionId}`);
  const event = eventRef(familyId, requestId);
  return db.runTransaction(async tx => {
    const [memberSnap, eventSnap, questionSnap] = await Promise.all([
      tx.get(memberRef), tx.get(event), tx.get(question)
    ]);
    assertFamilyMember(memberSnap);
    if (eventSnap.exists) return eventSnap.get("result");
    if (!questionSnap.exists || questionSnap.get("_deleted") === true) {
      fail("not-found", "問題が見つかりません。");
    }
    const data = questionSnap.data();
    const type = data.questionType || data.question_type || "word";
    const expected = String(data.answer ?? "");
    let correct = false;
    if (type === "multi_choice") {
      const expectedSet = expected.split("|").map(normalizeAnswer).filter(Boolean).sort();
      const submittedSet = submittedAnswer.split("|").map(normalizeAnswer).filter(Boolean).sort();
      correct = expectedSet.length > 0 &&
        expectedSet.length === submittedSet.length &&
        expectedSet.every((value, index) => value === submittedSet[index]);
    } else if (type === "choice") {
      correct = normalizeAnswer(submittedAnswer) === normalizeAnswer(expected);
    } else if (type === "word") {
      correct = normalizeAnswer(submittedAnswer) === normalizeAnswer(expected);
    } else {
      fail("failed-precondition", "この回答形式はまだ検証できません。");
    }
    const state = stateRef(familyId);
    const dayKey = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const claimId = crypto.createHash("sha256").update(`${questionId}:${dayKey}`).digest("hex");
    const claim = db.doc(`families/${familyId}/gachaLearningClaims/${claimId}`);
    const [stateSnap, claimSnap] = correct
      ? await Promise.all([tx.get(state), tx.get(claim)])
      : [null, null];
    const alreadyClaimed = correct && claimSnap.exists;
    const current = stateSnap?.exists ? stateSnap.data() : emptyState();
    const progress = Number.isSafeInteger(current.correctProgress) ? current.correctProgress : 0;
    const nextProgress = correct && !alreadyClaimed ? progress + 1 : progress;
    const ticketsAwarded = correct && !alreadyClaimed ? Math.floor(nextProgress / 5) : 0;
    const remainingProgress = nextProgress % 5;
    const result = {
      verified: true, correct, questionId,
      progressCounted: correct && !alreadyClaimed,
      ticketsAwarded,
      progressToNextTicket: remainingProgress
    };
    tx.create(event, {
      type: "learning_answer", actorUid: uid, questionId, correct,
      progressCounted: result.progressCounted, ticketsAwarded,
      createdAt: FieldValue.serverTimestamp(), result
    });
    if (correct && !alreadyClaimed) {
      tx.create(claim, {
        questionId, dayKey, firstActorUid: uid, createdAt: FieldValue.serverTimestamp()
      });
      tx.set(state, {
        ...emptyState(), ...current,
        correctProgress: remainingProgress,
        correctAnswersTotal: (Number.isSafeInteger(current.correctAnswersTotal) ? current.correctAnswersTotal : 0) + 1,
        tickets: (Number.isSafeInteger(current.tickets) ? current.tickets : 0) + ticketsAwarded,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    return result;
  });
});

exports.gachaAdjust = onCall({ region: REGION, maxInstances: 5 }, async request => {
  const familyId = request.data?.familyId;
  const requestId = request.data?.requestId;
  const { uid, memberRef } = familyMemberContext(request, familyId);
  if (!validId(requestId)) fail("invalid-argument", "操作IDが正しくありません。");
  const kind = request.data?.kind;
  const delta = request.data?.delta;
  const reason = request.data?.reason;
  const memo = typeof request.data?.memo === "string" ? request.data.memo.trim().slice(0, 120) : "";
  if (!["points", "tickets"].includes(kind)) fail("invalid-argument", "調整対象が正しくありません。");
  if (!integer(delta, -100000, 100000) || delta === 0) fail("invalid-argument", "増減数は0以外の整数にしてください。");
  if (!ADJUST_REASONS.has(reason)) fail("invalid-argument", "調整理由を選択してください。");

  const state = stateRef(familyId);
  const event = eventRef(familyId, requestId);
  return db.runTransaction(async tx => {
    const [memberSnap, eventSnap, stateSnap] = await Promise.all([tx.get(memberRef), tx.get(event), tx.get(state)]);
    assertFamilyMember(memberSnap);
    if (eventSnap.exists) return eventSnap.get("result");
    const current = stateSnap.exists ? stateSnap.data() : emptyState();
    const field = kind;
    const before = Number.isSafeInteger(current[field]) ? current[field] : 0;
    const after = before + delta;
    if (!integer(after, 0, 10000000)) fail("failed-precondition", "残高が不正になるため調整できません。");
    const next = { ...emptyState(), ...current, [field]: after, updatedAt: FieldValue.serverTimestamp() };
    const result = { kind, before, delta, after };
    tx.set(state, next);
    tx.create(event, {
      type: "admin_adjustment", actorUid: uid, createdAt: FieldValue.serverTimestamp(),
      kind, before, delta, after, reason, memo, result
    });
    return result;
  });
});
