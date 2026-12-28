const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { createHash } = require("node:crypto");

initializeApp();
const db = getFirestore();
const REGION = "asia-northeast1";

function japanDayKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function isCorrectAnswer(question, submittedAnswer) {
  const type = question.questionType || "word";
  const expected = String(question.answer ?? "");
  if (type === "choice") return String(submittedAnswer ?? "") === expected;
  if (type === "multi_choice") {
    if (!Array.isArray(submittedAnswer)) return false;
    const expectedItems = expected.split("|").map((value) => value.trim()).filter(Boolean).sort();
    const actualItems = submittedAnswer.map((value) => String(value).trim()).filter(Boolean).sort();
    return expectedItems.length === actualItems.length &&
      expectedItems.every((value, index) => value === actualItems[index]);
  }
  const normalize = (value) => String(value ?? "").trim().replace(/\s+/g, "");
  return normalize(submittedAnswer) === normalize(expected);
}

exports.recordCorrectAnswer = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");

  const uid = request.auth.uid;
  const questionId = String(request.data?.questionId ?? "");
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  const submittedAnswer = request.data?.submittedAnswer;

  if (!/^[A-Za-z0-9_-]{1,128}$/.test(questionId)) {
    throw new HttpsError("invalid-argument", "問題IDが不正です。");
  }

  if (!familyId) throw new HttpsError("failed-precondition", "家族共有を設定するとガチャの正解カウントを利用できます。");
  const memberRef = db.collection("families").doc(familyId).collection("members").doc(uid);
  const member = await memberRef.get();
  if (!member.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const rootRef = db.collection("families").doc(familyId);

  const questionSnap = await rootRef.collection("questions").doc(questionId).get();
  if (!questionSnap.exists || questionSnap.data()?._deleted === true) {
    throw new HttpsError("not-found", "採点対象の問題がクラウドに見つかりません。問題を同期してから再度お試しください。");
  }
  if (!isCorrectAnswer(questionSnap.data(), submittedAnswer)) {
    return { counted: false, reason: "incorrect" };
  }

  const dayKey = japanDayKey();
  const eventKey = createHash("sha256").update(dayKey + ":" + questionId).digest("hex");
  const eventRef = rootRef.collection("gacha").doc("events").collection("items").doc(eventKey);
  const stateRef = rootRef.collection("gacha").doc("state");

  return db.runTransaction(async (transaction) => {
    const eventSnap = await transaction.get(eventRef);
    const stateSnap = await transaction.get(stateRef);
    if (eventSnap.exists) {
      return { counted: false, ticketGranted: false, reason: "already-counted-today", dayKey };
    }

    const state = stateSnap.data() || {};
    const sameDay = state.dailyDayKey === dayKey;
    const dailyCount = sameDay ? Number(state.dailyUniqueCorrectCount || 0) : 0;
    const nextDailyCount = dailyCount + 1;
    const previousTickets = Number(state.tickets || 0);
    const ticketGranted = nextDailyCount % 5 === 0;

    transaction.create(eventRef, {
      questionId,
      dayKey,
      countedBy: uid,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.set(stateRef, {
      dailyDayKey: dayKey,
      dailyUniqueCorrectCount: nextDailyCount,
      uniqueCorrectCount: FieldValue.increment(1),
      tickets: previousTickets + (ticketGranted ? 1 : 0),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    return {
      counted: true,
      ticketGranted,
      dayKey,
      dailyUniqueCorrectCount: nextDailyCount,
      tickets: previousTickets + (ticketGranted ? 1 : 0)
    };
  });
});
