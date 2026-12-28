"use strict";

const assert = require("node:assert/strict");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const projectId = process.env.GCLOUD_PROJECT || "demo-juken-study-pwa";
const authHost = "http://127.0.0.1:9099";
const functionsHost = "http://127.0.0.1:5001";
const familyId = "family_gacha_emulator_test";
const request = (n) => "request_emulator_test_" + n;

async function json(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

async function call(name, token, data) {
  const body = await json(`${functionsHost}/${projectId}/asia-northeast1/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ data })
  });
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}

async function main() {
  const auth = await json(`${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "gacha-emulator@example.test", password: "test-password-123", returnSecureToken: true })
  });
  const outsider = await json(`${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "gacha-outsider@example.test", password: "test-password-123", returnSecureToken: true })
  });
  const secondParent = await json(`${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "gacha-second-parent@example.test", password: "test-password-123", returnSecureToken: true })
  });
  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  await db.doc(`families/${familyId}/members/${auth.localId}`).set({
    uid: auth.localId, role: "owner", email: auth.email
  });
  await db.doc(`families/${familyId}/members/${secondParent.localId}`).set({
    uid: secondParent.localId, role: "member", email: secondParent.email
  });

  await assert.rejects(
    call("gachaAdjust", outsider.idToken, {
      familyId, requestId: request("outsider_adjust_123456"), kind: "tickets", delta: 5,
      reason: "保護者による追加", memo: "must be denied"
    }),
    /permission-denied|権限|denied/i,
    "non-members must not adjust family balances"
  );

  const adjustId = request("adjust_once_123456");
  const firstAdjust = await call("gachaAdjust", auth.idToken, {
    familyId, requestId: adjustId, kind: "tickets", delta: 1,
    reason: "保護者による追加", memo: "emulator test"
  });
  const repeatedAdjust = await call("gachaAdjust", auth.idToken, {
    familyId, requestId: adjustId, kind: "tickets", delta: 1,
    reason: "保護者による追加", memo: "emulator test"
  });
  assert.equal(firstAdjust.after, 1);
  assert.deepEqual(repeatedAdjust, firstAdjust, "repeated adjustment must be idempotent");

  const drawId = request("draw_once_12345678");
  const firstDraw = await call("gachaDraw", auth.idToken, { familyId, requestId: drawId });
  const repeatedDraw = await call("gachaDraw", auth.idToken, { familyId, requestId: drawId });
  assert.deepEqual(repeatedDraw, firstDraw, "repeated draw must return the original result");

  const state = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(state.tickets, 0, "one ticket must be consumed exactly once");
  assert.equal(state.drawCount, 1, "draw count must increase exactly once");
  assert.equal(state.owned.length, 1, "new character must be stored");
  await assert.rejects(
    call("gachaDraw", auth.idToken, { familyId, requestId: request("no_ticket_draw_123456") }),
    /チケット/,
    "draw must fail when no tickets remain"
  );

  await db.doc(`families/${familyId}/questions/question_test_123`).set({
    questionType: "word", answer: "東京", question: "日本の首都は？"
  });
  const wrongAnswer = await call("gachaVerifyLearningAnswer", auth.idToken, {
    familyId, requestId: request("wrong_answer_verify_123"), questionId: "question_test_123",
    submittedAnswer: "大阪"
  });
  assert.equal(wrongAnswer.verified, true);
  assert.equal(wrongAnswer.correct, false);
  const correctAnswer = await call("gachaVerifyLearningAnswer", auth.idToken, {
    familyId, requestId: request("correct_answer_verify_123"), questionId: "question_test_123",
    submittedAnswer: "東 京"
  });
  assert.equal(correctAnswer.verified, true);
  assert.equal(correctAnswer.correct, true);
  const repeatedAnswer = await call("gachaVerifyLearningAnswer", auth.idToken, {
    familyId, requestId: request("correct_answer_verify_123"), questionId: "question_test_123",
    submittedAnswer: "東 京"
  });
  assert.deepEqual(repeatedAnswer, correctAnswer, "repeated answer verification must be idempotent");
  let answerState = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(answerState.correctProgress, 1, "only one verified correct answer may advance progress");

  const duplicateCorrectAnswer = await call("gachaVerifyLearningAnswer", auth.idToken, {
    familyId, requestId: request("duplicate_correct_answer_123"), questionId: "question_test_123",
    submittedAnswer: "東京"
  });
  assert.equal(duplicateCorrectAnswer.correct, true);
  assert.equal(duplicateCorrectAnswer.progressCounted, false,
    "the same question may advance family progress only once per Japan-local day");
  answerState = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(answerState.correctProgress, 1, "duplicate correct answers must not inflate progress");

  for (let n = 2; n <= 5; n++) {
    const questionId = `question_test_${n}`;
    const answer = `答${n}`;
    await db.doc(`families/${familyId}/questions/${questionId}`).set({
      questionType: "word", answer, question: `テスト問題 ${n}`
    });
    const answerToken = n === 5 ? secondParent.idToken : auth.idToken;
    const verified = await call("gachaVerifyLearningAnswer", answerToken, {
      familyId, requestId: request(`correct_answer_${n}_verify_123`),
      questionId, submittedAnswer: answer
    });
    assert.equal(verified.correct, true);
    assert.equal(verified.progressCounted, true);
    assert.equal(verified.ticketsAwarded, n === 5 ? 1 : 0);
  }
  answerState = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(answerState.correctProgress, 0, "five correct answers reset progress to zero");
  assert.equal(answerState.correctAnswersTotal, 5, "all five unique correct answers are counted");
  assert.equal(answerState.tickets, 1, "five verified correct answers award exactly one ticket");

  const earnedTicketDraw = await call("gachaDraw", secondParent.idToken, {
    familyId, requestId: request("earned_ticket_draw_12345")
  });
  assert.ok(earnedTicketDraw.characterId, "the earned ticket can be used for a draw");
  answerState = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(answerState.tickets, 0, "earned ticket is consumed by the draw");

  const secondTicket = await call("gachaAdjust", auth.idToken, {
    familyId, requestId: request("second_ticket_adjust_123"), kind: "tickets", delta: 1,
    reason: "保護者による追加", memo: "concurrency test"
  });
  assert.equal(secondTicket.after, 1);

  const concurrent = await Promise.allSettled([
    call("gachaDraw", auth.idToken, { familyId, requestId: request("parallel_draw_request_1") }),
    call("gachaDraw", auth.idToken, { familyId, requestId: request("parallel_draw_request_2") })
  ]);
  assert.equal(concurrent.filter(x => x.status === "fulfilled").length, 1,
    "only one of two concurrent draws may consume the single ticket");
  assert.equal(concurrent.filter(x => x.status === "rejected").length, 1,
    "the other concurrent draw must be rejected");

  const finalState = (await db.doc(`families/${familyId}/gachaState/current`).get()).data();
  assert.equal(finalState.tickets, 0, "concurrent draws must not overdraw tickets");
  assert.equal(finalState.drawCount, 3, "only one concurrent draw may increment draw count");

  const events = await db.collection(`families/${familyId}/gachaEvents`).get();
  assert.equal(events.size, 12, "two adjustments, three draws and seven answer events must be stored");

  console.log("Firebase emulator integration tests passed: membership authorization, adjustment idempotency, draw idempotency, ticket consumption, empty balance rejection, concurrent draw protection, server-side answer verification, five-correct-answer ticket awards shared across two parent accounts, cross-account ticket draw, duplicate-answer protection, state and event persistence.");
  await app.delete();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
