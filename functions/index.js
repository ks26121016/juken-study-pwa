const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { createHash } = require("node:crypto");
const { defineSecret } = require("firebase-functions/params");

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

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


// Original character roster for the family gacha.
// Rates: N 70%, R 25%, SR 4%, SSR 1%.
// Duplicate cards are converted to rarity-based collection points.
const GACHA_CARDS = [
  { id: "mame-maru", name: "まめまる", rarity: "N", title: "はじまりのタネ", emoji: "🌱", description: "小さな一歩を応援する、芽吹きの精霊。" },
  { id: "pika-piyo", name: "ぴかぴよ", rarity: "N", title: "ひらめきのヒヨコ", emoji: "🐥", description: "ひらめくたびに頭のランプが光る。" },
  { id: "kumo-n", name: "くもすけ", rarity: "N", title: "ふわふわ雲使い", emoji: "☁️", description: "つまずいた心をふわっと軽くする。" },
  { id: "tsubu", name: "つぶりん", rarity: "N", title: "まんまる探検家", emoji: "🐢", description: "あせらず一歩ずつ進む努力家。" },
  { id: "mori-kko", name: "モリッコ", rarity: "N", title: "森のきき耳", emoji: "🍄", description: "小さな発見を見逃さない森の住人。" },
  { id: "hoshi-ne", name: "ほしね", rarity: "N", title: "星くず拾い", emoji: "⭐", description: "夜空から知恵のかけらを集めている。" },
  { id: "ao-penguin", name: "アオペン", rarity: "R", title: "氷の記録係", emoji: "🐧", description: "覚えたことを氷のノートに記録する。" },
  { id: "ruru", name: "ルルリス", rarity: "R", title: "風読みのリス", emoji: "🐿️", description: "風向きから次の冒険を予想する。" },
  { id: "denki-neko", name: "デンキーニャ", rarity: "R", title: "電光の発明家", emoji: "🐈", description: "しっぽの電気で不思議な道具を発明。" },
  { id: "sango", name: "サンゴロウ", rarity: "R", title: "深海の案内人", emoji: "🪸", description: "海の底に眠る秘密を知っている。" },
  { id: "luna-dragon", name: "ルナドラ", rarity: "SR", title: "月光の守護竜", emoji: "🐉", description: "努力を重ねる人の道を月明かりで照らす。" },
  { id: "solaris", name: "ソラリス", rarity: "SSR", title: "太陽の創世鳥", emoji: "🪽", description: "新しい可能性を世界に生み出す伝説の鳥。" },
  { id: "dog-001", name: "ワンたろう", rarity: "R", title: "元気な探検隊長", emoji: "🐕", description: "好奇心旺盛で、どんな場所にも元気に飛び込む探検家。" },
  { id: "mouse-001", name: "チュウまる", rarity: "SR", title: "星降る森の魔法使い", emoji: "🐭", description: "星の魔法を使って、仲間を助ける小さな魔法使い。" },
  { id: "cat-001", name: "まんまるネコ", rarity: "N", title: "びっくりブーツ", emoji: "🐱", description: "黄色いブーツをはいた、いつも元気なまんまるネコ。" },
  { id: "cat-002", name: "タワーネコ", rarity: "R", title: "のびのび長身", emoji: "🐈", description: "どこまでも背が伸びる、不思議な体のネコ。" },
  { id: "cat-003", name: "ネコ騎士", rarity: "R", title: "どんぐりの盾", emoji: "🛡️", description: "どんぐりの盾と小さな剣で仲間を守る騎士。" },
  { id: "cat-004", name: "ノッポネコ", rarity: "R", title: "見晴らし担当", emoji: "🦵", description: "長い脚で遠くの景色まで見渡す見張り役。" },
  { id: "cat-005", name: "ネコ横綱", rarity: "SR", title: "満腹の横綱", emoji: "🍲", description: "土俵に立てば無敵。おなかも強さも横綱級。" },
  { id: "cat-006", name: "ネコ忍者", rarity: "SR", title: "影走り", emoji: "🥷", description: "音もなく現れて、するりと消える忍びの達人。" },
  { id: "cat-007", name: "ネコ女王", rarity: "SR", title: "気高き王冠", emoji: "👑", description: "気品と優しさでネコの国をまとめる女王。" },
  { id: "cat-008", name: "メカネコ", rarity: "SSR", title: "鋼鉄の発明王", emoji: "🤖", description: "歯車仕掛けのボディで、どんな難問も解決する。" },
  { id: "cat-009", name: "天使ネコ", rarity: "SSR", title: "祝福の翼", emoji: "😇", description: "小さな翼で舞い降り、幸運とひらめきを届ける。" },
  { id: "cat-010", name: "ネコ神様", rarity: "UR", title: "銀河の創造主", emoji: "🌌", description: "星々を従え、宇宙のすみずみまで見守る伝説の神。" }
];
const RARITY_POINTS = { N: 5, R: 15, SR: 50, SSR: 200, UR: 1000 };
const RARITY_WEIGHT = { N: 70, R: 25, SR: 4, SSR: 0.9, UR: 0.1 };

function chooseGachaCard(forceRare, cards = GACHA_CARDS) {
  const pool = forceRare
    ? cards.filter((card) => card.rarity === "SR" || card.rarity === "SSR" || card.rarity === "UR")
    : cards;
  const total = pool.reduce((sum, card) => sum + RARITY_WEIGHT[card.rarity] / cards.filter((x) => x.rarity === card.rarity).length, 0);
  let roll = Math.random() * total;
  for (const card of pool) {
    roll -= RARITY_WEIGHT[card.rarity] / cards.filter((x) => x.rarity === card.rarity).length;
    if (roll < 0) return card;
  }
  return pool[pool.length - 1];
}


/**
 * Parent-only manual collection point adjustment.
 * Every adjustment is appended to an immutable audit log in the family gacha namespace.
 */
exports.adjustCollectionPoints = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  const delta = Number(request.data?.delta);
  const reason = String(request.data?.reason ?? "").trim();
  const memo = String(request.data?.memo ?? "").trim().slice(0, 200);
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 100000) {
    throw new HttpsError("invalid-argument", "ポイントは1〜100,000の整数で指定してください。");
  }
  if (!reason || reason.length > 60) {
    throw new HttpsError("invalid-argument", "調整理由を1〜60文字で入力してください。");
  }

  const rootRef = db.collection("families").doc(familyId);
  const memberRef = rootRef.collection("members").doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const role = String(memberSnap.data()?.role || "");
  if (!["owner", "member", "parent", "guardian"].includes(role)) {
    throw new HttpsError("permission-denied", "ポイント調整は保護者アカウントのみ実行できます。");
  }

  const stateRef = rootRef.collection("gacha").doc("state");
  const logRef = rootRef.collection("gacha").doc("pointHistory").collection("items").doc();
  return db.runTransaction(async (transaction) => {
    const stateSnap = await transaction.get(stateRef);
    const historyQuery = rootRef.collection("gacha").doc("pointHistory").collection("items")
      .orderBy("createdAt", "desc").limit(100);
    const historySnap = await transaction.get(historyQuery);
    const state = stateSnap.data() || {};
    const before = Number(state.collectionPoints || 0);
    const after = before + delta;
    if (after < 0) throw new HttpsError("failed-precondition", "ポイント残高が不足しています。");
    if (!Number.isSafeInteger(after)) throw new HttpsError("failed-precondition", "ポイント残高が上限を超えます。");

    transaction.set(stateRef, {
      collectionPoints: after,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    // Keep only the latest 100 manual adjustments. At 100 existing entries,
    // remove the oldest one in the same transaction as the new adjustment.
    if (historySnap.size >= 100) {
      transaction.delete(historySnap.docs[historySnap.docs.length - 1].ref);
    }
    transaction.create(logRef, {
      type: "manual-adjustment",
      delta,
      before,
      after,
      reason,
      memo,
      actorUid: uid,
      actorRole: role,
      createdAt: FieldValue.serverTimestamp()
    });
    return { before, after, delta, logId: logRef.id };
  });
});


/**
 * Parent-only manual family gacha ticket adjustment.
 * Ticket changes are recorded in a separate immutable family audit log.
 */
exports.adjustGachaTickets = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  const delta = Number(request.data?.delta);
  const reason = String(request.data?.reason ?? "").trim();
  const memo = String(request.data?.memo ?? "").trim().slice(0, 200);
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 100000) {
    throw new HttpsError("invalid-argument", "チケットは1〜100,000枚の整数で指定してください。");
  }
  if (!reason || reason.length > 60) {
    throw new HttpsError("invalid-argument", "調整理由を1〜60文字で入力してください。");
  }

  const rootRef = db.collection("families").doc(familyId);
  const memberRef = rootRef.collection("members").doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const role = String(memberSnap.data()?.role || "");
  if (!["owner", "member", "parent", "guardian"].includes(role)) {
    throw new HttpsError("permission-denied", "チケット調整は保護者アカウントのみ実行できます。");
  }

  const stateRef = rootRef.collection("gacha").doc("state");
  const historyCollection = rootRef.collection("gacha").doc("ticketHistory").collection("items");
  const logRef = historyCollection.doc();
  return db.runTransaction(async (transaction) => {
    const stateSnap = await transaction.get(stateRef);
    const historySnap = await transaction.get(historyCollection.orderBy("createdAt", "desc").limit(100));
    const state = stateSnap.data() || {};
    const before = Number(state.tickets || 0);
    const after = before + delta;
    if (after < 0) throw new HttpsError("failed-precondition", "チケット残高が不足しています。");
    if (!Number.isSafeInteger(after)) throw new HttpsError("failed-precondition", "チケット残高が上限を超えます。");

    transaction.set(stateRef, {
      tickets: after,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    if (historySnap.size >= 100) {
      transaction.delete(historySnap.docs[historySnap.docs.length - 1].ref);
    }
    transaction.create(logRef, {
      type: "manual-ticket-adjustment",
      delta,
      before,
      after,
      reason,
      memo,
      actorUid: uid,
      actorRole: role,
      createdAt: FieldValue.serverTimestamp()
    });
    return { before, after, delta, logId: logRef.id };
  });
});



/**
 * Parent-only manual adjustment of the pity counter (0..50).
 */
exports.adjustGachaPityCount = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  const delta = Number(request.data?.delta);
  const reason = String(request.data?.reason ?? "").trim();
  const memo = String(request.data?.memo ?? "").trim().slice(0, 200);
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 50) {
    throw new HttpsError("invalid-argument", "天井カウントは1〜50回の整数で指定してください。");
  }
  if (!reason || reason.length > 60) {
    throw new HttpsError("invalid-argument", "調整理由を1〜60文字で入力してください。");
  }

  const rootRef = db.collection("families").doc(familyId);
  const memberRef = rootRef.collection("members").doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const role = String(memberSnap.data()?.role || "");
  if (!["owner", "member", "parent", "guardian"].includes(role)) {
    throw new HttpsError("permission-denied", "天井カウントの調整は保護者アカウントのみ実行できます。");
  }

  const stateRef = rootRef.collection("gacha").doc("state");
  const historyCollection = rootRef.collection("gacha").doc("pityHistory").collection("items");
  const logRef = historyCollection.doc();
  return db.runTransaction(async (transaction) => {
    const stateSnap = await transaction.get(stateRef);
    const historySnap = await transaction.get(historyCollection.orderBy("createdAt", "desc").limit(100));
    const state = stateSnap.data() || {};
    const before = Number(state.pityCount || 0);
    const rawAfter = before + delta;
    if (rawAfter < 0) throw new HttpsError("failed-precondition", "天井カウントは0未満にできません。");
    // Crossing the 50-count threshold starts a new cycle at 1.
    const after = rawAfter > 50 ? 1 : rawAfter;

    transaction.set(stateRef, {
      pityCount: after,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    if (historySnap.size >= 100) {
      transaction.delete(historySnap.docs[historySnap.docs.length - 1].ref);
    }
    transaction.create(logRef, {
      type: "manual-pity-adjustment",
      delta,
      before,
      after,
      reason,
      memo,
      actorUid: uid,
      actorRole: role,
      createdAt: FieldValue.serverTimestamp()
    });
    return { before, after, delta, logId: logRef.id };
  });
});

/**
 * Reset only the family's owned character collection.
 * Tickets, points, pity count, draw history and adjustment history are preserved.
 */
exports.resetGachaCollection = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");

  const rootRef = db.collection("families").doc(familyId);
  const memberRef = rootRef.collection("members").doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const role = String(memberSnap.data()?.role || "");
  if (!["owner", "member", "parent", "guardian"].includes(role)) {
    throw new HttpsError("permission-denied", "図鑑のリセットは保護者アカウントのみ実行できます。");
  }

  const stateRef = rootRef.collection("gacha").doc("state");
  const collectionRef = rootRef.collection("gacha").doc("collection").collection("cards");
  const logRef = rootRef.collection("gacha").doc("collectionHistory").collection("items").doc();
  return db.runTransaction(async (transaction) => {
    // Reading state makes the reset serialize with draws, which also update this document.
    const stateSnap = await transaction.get(stateRef);
    const cardsSnap = await transaction.get(collectionRef);
    const deletedCount = cardsSnap.size;
    for (const cardDoc of cardsSnap.docs) transaction.delete(cardDoc.ref);

    transaction.set(stateRef, {
      collectionResetAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(logRef, {
      type: "collection-reset",
      deletedCount,
      actorUid: uid,
      actorRole: role,
      createdAt: FieldValue.serverTimestamp()
    });
    const state = stateSnap.data() || {};
    return {
      deletedCount,
      tickets: Number(state.tickets || 0),
      collectionPoints: Number(state.collectionPoints || 0),
      pityCount: Number(state.pityCount || 0),
      logId: logRef.id
    };
  });
});


/**
 * Reset the entire family gacha state: collection, tickets, points and pity.
 * Historical records remain as an audit trail; old draw results are hidden by collectionResetAt.
 */
exports.resetGachaAll = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");

  const rootRef = db.collection("families").doc(familyId);
  const memberRef = rootRef.collection("members").doc(uid);
  const memberSnap = await memberRef.get();
  if (!memberSnap.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  const role = String(memberSnap.data()?.role || "");
  if (!["owner", "member", "parent", "guardian"].includes(role)) {
    throw new HttpsError("permission-denied", "この家族データのメンバーのみ実行できます。");
  }

  const stateRef = rootRef.collection("gacha").doc("state");
  const collectionRef = rootRef.collection("gacha").doc("collection").collection("cards");
  const logRef = rootRef.collection("gacha").doc("collectionHistory").collection("items").doc();
  return db.runTransaction(async (transaction) => {
    const stateSnap = await transaction.get(stateRef);
    const cardsSnap = await transaction.get(collectionRef);
    const deletedCount = cardsSnap.size;
    for (const cardDoc of cardsSnap.docs) transaction.delete(cardDoc.ref);

    transaction.set(stateRef, {
      tickets: 0,
      collectionPoints: 0,
      pityCount: 0,
      dailyUniqueCorrectCount: 0,
      dailyDayKey: "",
      collectionResetAt: FieldValue.serverTimestamp(),
      fullResetAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(logRef, {
      type: "full-reset",
      deletedCount,
      actorUid: uid,
      actorRole: role,
      createdAt: FieldValue.serverTimestamp()
    });
    const state = stateSnap.data() || {};
    return {
      deletedCount,
      previousTickets: Number(state.tickets || 0),
      previousPoints: Number(state.collectionPoints || 0),
      previousPityCount: Number(state.pityCount || 0),
      logId: logRef.id
    };
  });
});




/**
 * Merge a legacy family's Gacha data into the current family.
 * Idempotent per source family: balances and owned counts are added only once.
 * Source data is never modified or deleted.
 */
exports.mergeFamilyGachaData = onCall({ region: REGION, timeoutSeconds: 540, memory: "1GiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const sourceFamilyId = String(request.data?.sourceFamilyId || "").trim();
  const targetFamilyId = String(request.data?.targetFamilyId || "").trim();
  if (!sourceFamilyId || !targetFamilyId || sourceFamilyId === targetFamilyId) {
    throw new HttpsError("invalid-argument", "移行元・移行先の家族IDを確認してください。");
  }
  if (sourceFamilyId.length > 128 || targetFamilyId.length > 128) {
    throw new HttpsError("invalid-argument", "家族IDが不正です。");
  }

  const sourceRoot = db.collection("families").doc(sourceFamilyId);
  const targetRoot = db.collection("families").doc(targetFamilyId);
  const [sourceMember, targetMember] = await Promise.all([
    sourceRoot.collection("members").doc(uid).get(),
    targetRoot.collection("members").doc(uid).get()
  ]);
  if (!sourceMember.exists || !targetMember.exists) {
    throw new HttpsError("permission-denied", "移行元と移行先の両方に、このGoogleアカウントで参加している必要があります。");
  }
  const allowedRoles = ["owner", "parent", "guardian"];
  if (!allowedRoles.includes(String(sourceMember.data()?.role || "")) ||
      !allowedRoles.includes(String(targetMember.data()?.role || ""))) {
    throw new HttpsError("permission-denied", "家族共有の保護者アカウントで実行してください。");
  }

  const migrationRef = targetRoot.collection("gacha").doc("migrations").collection("items").doc(sourceFamilyId);
  const prior = await migrationRef.get();
  if (prior.exists && prior.data()?.status === "completed") {
    return { success: true, alreadyCompleted: true, sourceFamilyId, targetFamilyId, message: "この移行元はすでに統合済みです。" };
  }

  const sourceGacha = sourceRoot.collection("gacha");
  const targetGacha = targetRoot.collection("gacha");
  const results = { catalogAdded: 0, collectionMerged: 0, historyCopied: 0, eventsCopied: 0 };
  const catalogSnap = await sourceGacha.doc("catalog").collection("cards").get();
  for (const sourceDoc of catalogSnap.docs) {
    const targetDoc = targetGacha.doc("catalog").collection("cards").doc(sourceDoc.id);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(targetDoc);
      if (!existing.exists) {
        tx.create(targetDoc, { ...sourceDoc.data(), migratedFromFamilyId: sourceFamilyId, migratedAt: FieldValue.serverTimestamp() });
        results.catalogAdded++;
      }
    });
  }

  const collectionSnap = await sourceGacha.doc("collection").collection("cards").get();
  for (const sourceDoc of collectionSnap.docs) {
    const targetDoc = targetGacha.doc("collection").collection("cards").doc(sourceDoc.id);
    const sourceData = sourceDoc.data() || {};
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(targetDoc);
      const current = existing.data() || {};
      const sources = Array.isArray(current.migrationSources) ? current.migrationSources : [];
      if (sources.includes(sourceFamilyId)) return;
      const sourceCount = Math.max(0, Number(sourceData.count || 0));
      tx.set(targetDoc, {
        ...sourceData,
        ...current,
        cardId: current.cardId || sourceData.cardId || sourceDoc.id,
        name: current.name || sourceData.name || "",
        rarity: current.rarity || sourceData.rarity || "N",
        count: Math.max(0, Number(current.count || 0)) + sourceCount,
        firstObtainedAt: current.firstObtainedAt || sourceData.firstObtainedAt || null,
        lastObtainedAt: current.lastObtainedAt || sourceData.lastObtainedAt || null,
        migrationSources: [...sources, sourceFamilyId],
        migratedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      results.collectionMerged++;
    });
  }

  const historyGroups = ["history", "pointHistory", "ticketHistory", "pityHistory", "collectionHistory", "events"];
  for (const group of historyGroups) {
    const snap = await sourceGacha.doc(group).collection("items").get();
    for (const sourceDoc of snap.docs) {
      const targetDoc = targetGacha.doc(group).collection("items").doc(sourceDoc.id);
      await db.runTransaction(async (tx) => {
        const existing = await tx.get(targetDoc);
        if (!existing.exists) {
          tx.create(targetDoc, { ...sourceDoc.data(), migratedFromFamilyId: sourceFamilyId });
          if (group === "events") results.eventsCopied++;
          else results.historyCopied++;
        }
      });
    }
  }

  const sourceStateSnap = await sourceGacha.doc("state").get();
  if (sourceStateSnap.exists) {
    const sourceState = sourceStateSnap.data() || {};
    const targetStateRef = targetGacha.doc("state");
    await db.runTransaction(async (tx) => {
      const targetStateSnap = await tx.get(targetStateRef);
      const targetState = targetStateSnap.data() || {};
      const sources = Array.isArray(targetState.migrationSources) ? targetState.migrationSources : [];
      if (sources.includes(sourceFamilyId)) return;
      const sourceDay = String(sourceState.dailyDayKey || "");
      const targetDay = String(targetState.dailyDayKey || "");
      const useSourceDay = sourceDay && sourceDay > targetDay;
      const sameDay = sourceDay && sourceDay === targetDay;
      tx.set(targetStateRef, {
        tickets: Math.max(0, Number(targetState.tickets || 0)) + Math.max(0, Number(sourceState.tickets || 0)),
        collectionPoints: Math.max(0, Number(targetState.collectionPoints || 0)) + Math.max(0, Number(sourceState.collectionPoints || 0)),
        uniqueCorrectCount: Math.max(0, Number(targetState.uniqueCorrectCount || 0)) + Math.max(0, Number(sourceState.uniqueCorrectCount || 0)),
        pityCount: Math.max(0, Number(targetState.pityCount || 0), Number(sourceState.pityCount || 0)),
        dailyDayKey: useSourceDay ? sourceDay : (targetDay || sourceDay),
        dailyUniqueCorrectCount: useSourceDay ? Number(sourceState.dailyUniqueCorrectCount || 0) :
          (sameDay ? Number(targetState.dailyUniqueCorrectCount || 0) + Number(sourceState.dailyUniqueCorrectCount || 0) : Number(targetState.dailyUniqueCorrectCount || 0)),
        migrationSources: [...sources, sourceFamilyId],
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
  }

  await migrationRef.set({
    sourceFamilyId,
    targetFamilyId,
    status: "completed",
    catalogAdded: results.catalogAdded,
    collectionMerged: results.collectionMerged,
    historyCopied: results.historyCopied,
    eventsCopied: results.eventsCopied,
    completedAt: FieldValue.serverTimestamp(),
    completedBy: uid
  }, { merge: true });
  return { success: true, alreadyCompleted: false, sourceFamilyId, targetFamilyId, ...results };
});


/** Parent-managed family character catalog. Images are stored in Firebase Storage by the client. */
exports.saveGachaCard = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid=request.auth.uid, familyId=String(request.data?.familyId||""), card=request.data?.card||{};
  if(!familyId) throw new HttpsError("invalid-argument","家族IDが必要です。");
  const name=String(card.name||"").trim(), title=String(card.title||"").trim(), image=String(card.image||"").trim();
  const rarity=String(card.rarity||""), id=String(card.id||"");
  if(!/^[a-z0-9][a-z0-9-]{1,79}$/.test(id)) throw new HttpsError("invalid-argument","キャラクターIDが不正です。");
  if(!name||name.length>40||!title||title.length>60||!image||image.length>2048) throw new HttpsError("invalid-argument","名前・称号・画像を確認してください。");
  if(!["N","R","SR","SSR","UR"].includes(rarity)) throw new HttpsError("invalid-argument","レアリティが不正です。");
  const root=db.collection("families").doc(familyId), member=await root.collection("members").doc(uid).get();
  if(!member.exists) throw new HttpsError("permission-denied","この家族データへの参加が確認できません。");
  if(!["owner","parent","guardian","member"].includes(String(member.data()?.role||""))) throw new HttpsError("permission-denied","保護者アカウントのみ登録できます。");
  const ref=root.collection("gacha").doc("catalog").collection("cards").doc(id);
  await ref.set({id,name,title,rarity,emoji:String(card.emoji||"✨").slice(0,8),description:String(card.description||"").slice(0,240),image,active:card.active!==false,updatedAt:FieldValue.serverTimestamp(),updatedBy:uid},{merge:true});
  return {success:true,id};
});


/** Delete a family-managed character from the draw catalog. Existing collections/history are intentionally retained. */
exports.deleteGachaCard = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = String(request.data?.familyId || "");
  const id = String(request.data?.id || "");
  if (!familyId) throw new HttpsError("invalid-argument", "家族IDが必要です。");
  if (!/^[a-z0-9][a-z0-9-]{1,79}$/.test(id)) {
    throw new HttpsError("invalid-argument", "キャラクターIDが不正です。");
  }
  const root = db.collection("families").doc(familyId);
  const member = await root.collection("members").doc(uid).get();
  if (!member.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");
  if (!["owner", "parent", "guardian", "member"].includes(String(member.data()?.role || ""))) {
    throw new HttpsError("permission-denied", "保護者アカウントのみ削除できます。");
  }
  const ref = root.collection("gacha").doc("catalog").collection("cards").doc(id);
  let disabled = false;
  if (GACHA_CARDS.some((card) => card.id === id)) {
    // Built-in characters remain defined in code but are disabled for future draws.
    await ref.set({ id, active: false, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid }, { merge: true });
    disabled = true;
  } else {
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "キャラクターが見つかりません。");
    await ref.delete();
  }
  // Remove the family's owned count as well, so the character disappears from the encyclopedia.
  const collectionRef = root.collection("gacha").doc("collection").collection("cards").doc(id);
  await collectionRef.delete();
  return { success: true, id, disabled, collectionDeleted: true };
});

exports.drawGacha = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
  const uid = request.auth.uid;
  const familyId = request.data?.familyId ? String(request.data.familyId) : "";
  if (!familyId) throw new HttpsError("failed-precondition", "家族共有を設定してください。");

  const memberRef = db.collection("families").doc(familyId).collection("members").doc(uid);
  const member = await memberRef.get();
  if (!member.exists) throw new HttpsError("permission-denied", "この家族データへの参加が確認できません。");

  const rootRef = db.collection("families").doc(familyId);
  const stateRef = rootRef.collection("gacha").doc("state");
  const drawRef = rootRef.collection("gacha").doc("history").collection("items").doc();
  const catalogSnap = await rootRef.collection("gacha").doc("catalog").collection("cards").get();
  const catalogOverrides = new Map(catalogSnap.docs.map((doc) => [doc.id, { id: doc.id, ...doc.data() }]));
  const drawBuiltIn = GACHA_CARDS.map((base) => ({ ...base, ...(catalogOverrides.get(base.id) || {}), id: base.id }))
    .filter((card) => card.active !== false);
  const customCards = catalogSnap.docs.map((doc) => ({ id: doc.id, ...doc.data() }))
    .filter((card) => !GACHA_CARDS.some((base) => base.id === card.id) && card.active !== false);
  const drawCards = [...drawBuiltIn, ...customCards];
  if (!drawCards.length) throw new HttpsError("failed-precondition", "排出対象のキャラクターがありません。");
  const card = chooseGachaCard(false, drawCards);

  return db.runTransaction(async (transaction) => {
    const stateSnap = await transaction.get(stateRef);
    const state = stateSnap.data() || {};
    const tickets = Number(state.tickets || 0);
    if (tickets < 1) throw new HttpsError("failed-precondition", "ガチャチケットがありません。");

    const pity = Number(state.pityCount || 0);
    const guaranteed = pity >= 49;
    const resultCard = guaranteed ? chooseGachaCard(true, drawCards) : card;
    const collectionRef = rootRef.collection("gacha").doc("collection").collection("cards").doc(resultCard.id);
    const collectionSnap = await transaction.get(collectionRef);
    const existingCount = Number(collectionSnap.data()?.count || 0);
    const duplicate = collectionSnap.exists;
    const pointsEarned = duplicate ? RARITY_POINTS[resultCard.rarity] : 0;
    const nextPity = resultCard.rarity === "SR" || resultCard.rarity === "SSR" || resultCard.rarity === "UR" ? 0 : pity + 1;

    transaction.set(stateRef, {
      tickets: tickets - 1,
      pityCount: nextPity,
      collectionPoints: FieldValue.increment(pointsEarned),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(collectionRef, {
      cardId: resultCard.id,
      name: resultCard.name,
      rarity: resultCard.rarity,
      count: existingCount + 1,
      firstObtainedAt: collectionSnap.data()?.firstObtainedAt || FieldValue.serverTimestamp(),
      lastObtainedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.create(drawRef, {
      cardId: resultCard.id,
      name: resultCard.name,
      rarity: resultCard.rarity,
      emoji: resultCard.emoji,
      duplicate,
      pointsEarned,
      guaranteed,
      drawnBy: uid,
      createdAt: FieldValue.serverTimestamp()
    });

    return {
      card: resultCard,
      duplicate,
      pointsEarned,
      tickets: tickets - 1,
      pityCount: nextPity,
      collectionPoints: Number(state.collectionPoints || 0) + pointsEarned
    };
  });
});


/**
 * Copy legacy family question images directly inside Cloud Storage.
 * This avoids browser download/CORS failures on mobile Safari.
 * Source files are never deleted and existing target files are never overwritten.
 */
exports.recoverFamilyQuestionImages = onCall(
  { region: REGION, timeoutSeconds: 540, memory: "1GiB" },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Googleログインが必要です。");
    const uid = request.auth.uid;
    const sourceFamilyId = String(request.data?.sourceFamilyId || "");
    const targetFamilyId = String(request.data?.targetFamilyId || "");
    if (!sourceFamilyId || !targetFamilyId) {
      throw new HttpsError("invalid-argument", "旧共有先と現在の共有先を確認してください。");
    }
    const allowedId = /^[A-Za-z0-9_-]{6,64}$/;
    if (!allowedId.test(sourceFamilyId) || !allowedId.test(targetFamilyId)) {
      throw new HttpsError("invalid-argument", "共有先IDが不正です。");
    }

    const sourceMember = await db.collection("families").doc(sourceFamilyId).collection("members").doc(uid).get();
    const targetMember = await db.collection("families").doc(targetFamilyId).collection("members").doc(uid).get();
    if (!sourceMember.exists || !targetMember.exists) {
      throw new HttpsError("permission-denied", "旧共有先と現在の共有先の両方に参加しているアカウントでログインしてください。");
    }

    const bucket = getStorage().bucket();
    const prefixes = [
      { label: "旧共有先", prefix: "families/" + sourceFamilyId + "/questions/" },
      { label: "個人領域", prefix: "users/" + uid + "/questions/" }
    ];
    const candidates = new Map();
    const scanCounts = {};
    for (const item of prefixes) {
      const [files] = await bucket.getFiles({ prefix: item.prefix });
      let count = 0;
      for (const file of files) {
        const relative = file.name.slice(item.prefix.length);
        const parts = relative.split("/");
        if (parts.length !== 2 || !/^[A-Za-z0-9_-]{1,128}$/.test(parts[0]) ||
            !/^image(?:-[2-5])?\.webp$/i.test(parts[1])) continue;
        count++;
        if (!candidates.has(relative) || item.label === "旧共有先") {
          candidates.set(relative, { file, location: item.label });
        }
      }
      scanCounts[item.label] = count;
    }

    let copied = 0, already = 0, failed = 0;
    const failures = [];
    const highestByQuestion = new Map();
    for (const [relative, candidate] of candidates.entries()) {
      const targetFile = bucket.file("families/" + targetFamilyId + "/questions/" + relative);
      const parts = relative.split("/");
      const questionId = parts[0];
      const imageName = parts[1];
      const imageNumber = imageName === "image.webp" ? 1 : Number(imageName.match(/^image-([2-5])\.webp$/i)?.[1] || 0);
      try {
        const [exists] = await targetFile.exists();
        if (exists) already++;
        else { await candidate.file.copy(targetFile); copied++; }
        if (imageNumber) highestByQuestion.set(questionId, Math.max(highestByQuestion.get(questionId) || 0, imageNumber));
      } catch (error) {
        failed++;
        if (failures.length < 5) failures.push((error.code ? String(error.code) + ": " : "") + (error.message || String(error)));
      }
    }

    const targetQuestions = db.collection("families").doc(targetFamilyId).collection("questions");
    let batch = db.batch(), batchCount = 0;
    for (const [questionId, imageCount] of highestByQuestion.entries()) {
      batch.set(targetQuestions.doc(questionId), { hasImage: true, imageCount }, { merge: true });
      batchCount++;
      if (batchCount === 400) { await batch.commit(); batch = db.batch(); batchCount = 0; }
    }
    if (batchCount) await batch.commit();

    return {
      success: true,
      sourceFileCount: candidates.size,
      oldFamilyFileCount: scanCounts["旧共有先"] || 0,
      personalFileCount: scanCounts["個人領域"] || 0,
      copied, already, failed,
      questionsUpdated: highestByQuestion.size,
      failures
    };
  }
);


/**
 * Daily server-side backup of question images.
 * Keeps 30 days of dated snapshots in the same Storage bucket.
 * Source files are never changed. Same-day retries are idempotent.
 */
// Force a fresh deployment so Firebase reconciles the Cloud Scheduler trigger.
exports.backupQuestionImagesDaily = onSchedule(
  { schedule: "30 3 * * *", timeZone: "Asia/Tokyo", region: REGION, timeoutSeconds: 540, memory: "1GiB", retryCount: 3 },
  async () => {
    const bucket = getStorage().bucket();
    const dayKey = japanDayKey();
    // One daily backup set for question images and family Gacha character images.
    const backupRoot = "backups/question-images/" + dayKey + "/";
    const sourcePrefixes = ["families/", "users/"];
    let scanned = 0, backedUp = 0, alreadyBackedUp = 0, failed = 0;
    let questionImagesScanned = 0, gachaImagesScanned = 0;
    let questionImagesBackedUp = 0, gachaImagesBackedUp = 0;
    let questionImagesAlreadyBackedUp = 0, gachaImagesAlreadyBackedUp = 0;
    const failures = [];

    for (const sourcePrefix of sourcePrefixes) {
      const [files] = await bucket.getFiles({ prefix: sourcePrefix });
      for (const sourceFile of files) {
        const name = sourceFile.name;
        if (name.startsWith("backups/")) continue;
        const isQuestionImage = /^(families|users)\/[^/]+\/questions\/[^/]+\/image(?:-[2-5])?\.webp$/i.test(name);
        const isGachaCharacterImage = /^families\/[^/]+\/gacha\/characters\/[^/]+\.(?:webp|png|jpe?g)$/i.test(name);
        if (!isQuestionImage && !isGachaCharacterImage) continue;
        scanned++;
        if (isQuestionImage) questionImagesScanned++;
        if (isGachaCharacterImage) gachaImagesScanned++;
        const destination = bucket.file(backupRoot + name);
        try {
          const [exists] = await destination.exists();
          if (exists) {
            alreadyBackedUp++;
            if (isQuestionImage) questionImagesAlreadyBackedUp++;
            if (isGachaCharacterImage) gachaImagesAlreadyBackedUp++;
            continue;
          }
          await sourceFile.copy(destination);
          backedUp++;
          if (isQuestionImage) questionImagesBackedUp++;
          if (isGachaCharacterImage) gachaImagesBackedUp++;
        } catch (error) {
          failed++;
          if (failures.length < 5) failures.push((error.code ? String(error.code) + ": " : "") + (error.message || String(error)));
        }
      }
    }

    // Keep a rolling 30-day window. Only backup objects are eligible for cleanup.
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    const cutoffKey = japanDayKey(cutoff);
    const [backupFiles] = await bucket.getFiles({ prefix: "backups/question-images/" });
    let deletedOldBackups = 0;
    for (const file of backupFiles) {
      const match = file.name.match(/^backups\/question-images\/(\d{4}-\d{2}-\d{2})\//);
      if (match && match[1] < cutoffKey) {
        try { await file.delete(); deletedOldBackups++; }
        catch (error) {
          failed++;
          if (failures.length < 5) failures.push((error.code ? String(error.code) + ": " : "") + (error.message || String(error)));
        }
      }
    }

    await db.collection("systemBackups").doc("questionImages").set({
      lastRunAt: FieldValue.serverTimestamp(),
      backupDate: dayKey,
      scanned,
      backedUp,
      alreadyBackedUp,
      failed,
      deletedOldBackups,
      retentionDays: 30,
      questionImagesScanned,
      questionImagesBackedUp,
      questionImagesAlreadyBackedUp,
      gachaImagesScanned,
      gachaImagesBackedUp,
      gachaImagesAlreadyBackedUp,
      failures
    }, { merge: true });
    console.log("Daily image backup (questions + Gacha)", {
      dayKey, scanned, backedUp, alreadyBackedUp, failed, deletedOldBackups,
      questionImagesScanned, questionImagesBackedUp, questionImagesAlreadyBackedUp,
      gachaImagesScanned, gachaImagesBackedUp, gachaImagesAlreadyBackedUp
    });
  }
);


/**
 * AI scoring for explicitly parent-enabled written questions.
 * AI scores are stored separately from binary correctness and do not affect Gacha.
 */
exports.gradeWrittenAnswer = onCall(
 { region: REGION, timeoutSeconds: 90, secrets: [OPENAI_API_KEY] },
 async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "AI採点にはGoogleログインが必要です。");
  if (request.data?.aiGrading !== true) throw new HttpsError("permission-denied", "AI採点対象として指定されていません。");
  const question=String(request.data?.question||"").trim().slice(0,3000);
  const referenceAnswer=String(request.data?.referenceAnswer||"").trim().slice(0,1500);
  const explanation=String(request.data?.explanation||"").trim().slice(0,3000);
  const submittedAnswer=String(request.data?.submittedAnswer||"").trim().slice(0,5000);
  const familyId=String(request.data?.familyId||"").trim();
  if(!question||!referenceAnswer||!submittedAnswer)throw new HttpsError("invalid-argument","問題・模範解答・入力した解答を確認してください。");
  if(familyId){const member=await db.collection("families").doc(familyId).collection("members").doc(request.auth.uid).get();if(!member.exists)throw new HttpsError("permission-denied","この家族共有への参加が確認できません。")}
  const schema={type:"object",additionalProperties:false,properties:{score:{type:"integer",minimum:0,maximum:10},feedback:{type:"string"}},required:["score","feedback"]};
  let response;
  try{
   response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{Authorization:"Bearer "+OPENAI_API_KEY.value(),"Content-Type":"application/json"},body:JSON.stringify({model:"gpt-6.3-astra",store:false,max_output_tokens:1000,input:[{role:"user",content:[{type:"input_text",text:"あなたは日本の小学生向け中学受験教材の採点者です。記述解答を10点満点の整数で採点してください。重要な内容・因果関係・条件が含まれていれば表現の違いは許容し、重要要素の欠落や誤りは減点します。部分点を適切に与え、解答にない内容を推測して加点しないでください。講評は日本語で、できている点・不足点・改善点を説明してください。\\n【問題】"+question+"\\n【模範解答】"+referenceAnswer+"\\n【解説】"+explanation+"\\n【受験者の解答】"+submittedAnswer}]}],text:{format:{type:"json_schema",name:"written_answer_grade",strict:true,schema}}})});
  }catch(error){console.error("AI written grading request failed:",error);throw new HttpsError("unavailable","AI採点サービスに接続できませんでした。")}
  const body=await response.json().catch(()=>({}));
  if(!response.ok){console.error("AI grading API error",response.status);throw new HttpsError(response.status===429?"resource-exhausted":"unavailable","AI採点に失敗しました。時間をおいて再度お試しください。")}
  const output=(body.output||[]).filter(x=>x.type==="message").flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text||"").join("\\n");
  let result;try{result=JSON.parse(output)}catch(e){throw new HttpsError("data-loss","AI採点結果を読み取れませんでした。")}
  const score=Number(result.score);if(!Number.isInteger(score)||score<0||score>10)throw new HttpsError("data-loss","AI採点結果の点数が不正です。");
  return {score,feedback:String(result.feedback||"").slice(0,3000)};
 }
);


/**
 * Generate study questions from user-supplied textbook photos.
 * The OpenAI credential is held in Firebase Secret Manager and never sent to clients.
 */
exports.generateQuestionsFromImages = onCall(
  { region: REGION, timeoutSeconds: 180, memory: "1GiB", secrets: [OPENAI_API_KEY] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "AI生成にはGoogleログインが必要です。");

    const uid = request.auth.uid;
    const grade = String(request.data?.grade || "");
    const subject = String(request.data?.subject || "");
    const session = String(request.data?.session || "").trim().slice(0, 40);
    const topic = String(request.data?.topic || "").trim().slice(0, 100);
    const difficulty = String(request.data?.difficulty || "標準");
    const gradingMode = String(request.data?.gradingMode || "mixed");
    const count = Number(request.data?.count);
    const images = Array.isArray(request.data?.images) ? request.data.images : [];

    if (!["小4", "小5", "小6"].includes(grade)) {
      throw new HttpsError("invalid-argument", "学年を選択してください。");
    }
    if (!["理科", "社会", "国語", "算数", "その他"].includes(subject)) {
      throw new HttpsError("invalid-argument", "科目を選択してください。");
    }
    if (!session) throw new HttpsError("invalid-argument", "回・区分を入力してください。");
    if (!["基礎", "標準", "応用"].includes(difficulty)) throw new HttpsError("invalid-argument", "出題難易度を選択してください。");
    if (!["mixed", "ai_written"].includes(gradingMode)) throw new HttpsError("invalid-argument", "問題形式の指定が不正です。");
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new HttpsError("invalid-argument", "生成数は1〜50問で指定してください。");
    }
    if (images.length < 1 || images.length > 8) {
      throw new HttpsError("invalid-argument", "教材画像は1〜8枚で指定してください。");
    }

    const familyId = String(request.data?.familyId || "").trim();
    if (familyId) {
      const member = await db.collection("families").doc(familyId)
        .collection("members").doc(uid).get();
      if (!member.exists) {
        throw new HttpsError("permission-denied", "この家族共有への参加が確認できません。");
      }
    }

    let totalPayloadChars = 0;
    const validatedImages = images.map((image, index) => {
      const dataUrl = String(image?.dataUrl || "");
      const name = String(image?.name || ("教材画像" + (index + 1))).slice(0, 100);
      if (!/^data:image\/(?:webp|jpeg|jpg|png);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
        throw new HttpsError("invalid-argument", "教材画像" + (index + 1) + "の形式が不正です。");
      }
      if (dataUrl.length > 1100000) {
        throw new HttpsError("invalid-argument", "教材画像" + (index + 1) + "が大きすぎます。画像を圧縮して再度お試しください。");
      }
      totalPayloadChars += dataUrl.length;
      return { dataUrl, name };
    });
    if (totalPayloadChars > 8500000) {
      throw new HttpsError("invalid-argument", "画像データの合計が大きすぎます。画像の枚数を減らしてください。");
    }

    const apiKey = OPENAI_API_KEY.value();
    if (!apiKey) {
      throw new HttpsError("failed-precondition", "OpenAI APIキーがFirebaseに設定されていません。管理者による初期設定が必要です。");
    }

    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              topic: { type: "string" },
              difficulty: { type: "string", enum: ["基礎", "標準", "応用"] },
              source_image_regions: { type: "array", items: { type: "object", additionalProperties: false, properties: { kind: { type: "string", enum: ["diagram", "text"] }, image_index: { type: "integer" }, x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } }, required: ["kind", "image_index", "x", "y", "width", "height"] } },
              mask_regions: { type: "array", items: { type: "object", additionalProperties: false, properties: { image_index: { type: "integer" }, x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } }, required: ["image_index", "x", "y", "width", "height"] } },
              question_type: { type: "string", enum: ["word", "choice", "multi_choice"] },
              question: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              answer: { type: "string" },
              explanation: { type: "string" },
              source_image_indexes: { type: "array", items: { type: "integer" } }
            },
            required: ["topic", "difficulty", "source_image_regions", "mask_regions", "question_type", "question", "options", "answer", "explanation", "source_image_indexes"]
          }
        }
      },
      required: ["questions"]
    };

    const content = [{
      type: "input_text",
      text:
        "あなたは日本の中学受験に精通した教材編集者です。添付された" + images.length +
        "枚の教材写真だけを根拠に、" + grade + "向けの" + subject + "の問題を正確に" + count + "問作成してください。\n" +
        "回・区分：" + session + "\n" +
        "単元指定：" + (topic || "未指定。単元名を作らず、空欄のままにする") + "\n" +
        "出題難易度：" + difficulty + "\n" +
        "生成形式：" + (gradingMode === "ai_written" ? "AI採点対象の記述問題のみ" : "記述・選択を混在してよい") + "\n\n" +
        "作成ルール：\n" +
        (gradingMode === "ai_written" ? "最優先：すべての問題を記述式（question_typeは必ずword）にする。選択肢を使う問題、選択肢から選ばせる問題、穴埋めで選択肢を提示する問題は作らない。児童が自分の言葉で答えを記述でき、模範解答と採点観点を明確にできる設問にする。answerには模範解答を、explanationには採点の根拠を含める。\n" : "") +
        "1. 写真内の文章・図・表・グラフを注意深く読み、教材に書かれている事実から出題する。\n" +
        "2. 読み取れない文字・数値・図の関係を推測で補わない。根拠が不足する内容は問題にしない。\n" +
        "3. 指定された出題難易度を厳守する。基礎は重要語句・基本知識、標準は標準的な理解・活用、応用は複数知識を組み合わせる思考問題とする。\n" +
        "4. 同じ知識を問う問題の重複を避け、幅広い重要事項を問う。\n" +
        "4. 問題文は自分の言葉で作成し、教材本文を長くそのまま転載しない。\n" +
        "5. question_typeは記述ならword、単一選択ならchoice、複数選択ならmulti_choiceとする。\n" +
        "6. choiceのoptionsは2〜5個。answerは選択肢と完全一致させる。multi_choiceのanswerは正解を|で連結する。\n" +
        "7. wordではoptionsを空配列にする。answerは採点可能な簡潔な正解にする。\n" +
        "8. explanationには、なぜその答えになるかを小学生にも分かるように説明する。\n" +
        "9. source_image_indexesには、その問題を解くために参照する画像番号を1から始まる整数で指定する。\n" +
        "10. 重要：問題を作るための情報源として、画像内の文章・本文・説明文・見出し・注釈・図表のラベルや数値をすべて注意深く読み取って活用する。文章を読み飛ばしたり、文章情報を問題作成から除外してはいけない。source_image_regionsは演習画面に表示する画像の指定専用であり、文章を読まないという意味ではない。ここには図・表・グラフ・模式図・地図・写真など、解答時にも見せるべき非文章資料だけをdiagramとして指定する。本文・文章・説明文の範囲はtextとして指定するか、表示不要なら指定しない。図表と文章が同じ画像にある場合は図表部分だけをdiagramとして切り抜き、文章部分を含めない。読めない文字や数値は推測せず、その情報に依存する問題を作らない。座標は画像全体に対する0〜1の正規化座標で、x,yは左上、width,heightは範囲の幅と高さ。\n" +
        "11. mask_regionsには、演習用に表示するdiagram領域の中で、正解や解答の手掛かりになる文字・語句だけを隠す矩形を指定する。図中の名称、地名、凡例の項目名、写真内ラベルなどが対象。図形・線・棒・色・矢印・目盛り・数値など解答に必要な構造情報は隠さない。隠す語句がなければ空配列。座標は元画像全体に対する0〜1の正規化座標で、x,yは左上、width,heightは範囲の幅と高さ。文字だけを過不足なく囲む。\\n" +
        "11. topicは指定された単元名をそのまま返す。未指定の場合は空文字にし、単元を新しく作らない。difficultyは指定された値をそのまま返す。\n" +
        "12. 指定数ちょうど" + count + "問を出力する。前置きや後書きは出力しない。\n\n" +
        "画像番号とファイル名：\n" +
        validatedImages.map((image, index) => (index + 1) + ": " + image.name).join("\n")
    }];
    validatedImages.forEach((image, index) => {
      content.push({ type: "input_text", text: "これは教材画像" + (index + 1) + "です。" });
      content.push({ type: "input_image", image_url: image.dataUrl, detail: "high" });
    });

    let apiResponse;
    try {
      apiResponse = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gpt-6.3-astra",
          store: false,
          reasoning: { effort: "low" },
          max_output_tokens: Math.min(30000, 1200 + count * 550),
          input: [{ role: "user", content }],
          text: {
            format: {
              type: "json_schema",
              name: "juken_study_questions",
              strict: true,
              schema
            }
          }
        })
      });
    } catch (error) {
      console.error("OpenAI API connection failed:", error);
      throw new HttpsError("unavailable", "AIサービスに接続できませんでした。時間をおいて再度お試しください。");
    }

    const responseBody = await apiResponse.json().catch(() => ({}));
    if (!apiResponse.ok) {
      const apiMessage = String(responseBody?.error?.message || "");
      console.error("OpenAI Responses API error:", apiResponse.status, apiMessage.slice(0, 500));
      if (apiResponse.status === 401) {
        throw new HttpsError("failed-precondition", "OpenAI APIキーが無効です。APIキー設定を確認してください。");
      }
      if (apiResponse.status === 429) {
        throw new HttpsError("resource-exhausted", "AI APIの利用上限または利用枠に達しました。OpenAIの利用状況を確認してください。");
      }
      throw new HttpsError("unavailable", "AI問題生成に失敗しました（APIエラー " + apiResponse.status + "）。時間をおいて再度お試しください。");
    }

    const outputText = (responseBody.output || [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content || [])
      .filter((part) => part.type === "output_text")
      .map((part) => part.text || "")
      .join("\n");
    if (!outputText) {
      console.error("OpenAI response did not contain output text:", responseBody.status);
      throw new HttpsError("unavailable", "AIから問題データを受け取れませんでした。画像を分けて再度お試しください。");
    }

    let parsed;
    try {
      parsed = JSON.parse(outputText);
    } catch (error) {
      console.error("OpenAI structured output JSON parse failed:", error);
      throw new HttpsError("data-loss", "AIの問題データを読み取れませんでした。もう一度生成してください。");
    }

    const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
    if (questions.length !== count) {
      throw new HttpsError("data-loss", "AIが" + count + "問を生成できませんでした（生成数：" + questions.length + "問）。問題数を減らして再度お試しください。");
    }
    const sanitized = questions.map((question, index) => {
      const type = ["word", "choice", "multi_choice"].includes(question.question_type)
        ? question.question_type : "word";
      const options = Array.isArray(question.options)
        ? question.options.map((value) => String(value).trim()).filter(Boolean).slice(0, 8)
        : [];
      const answer = String(question.answer || "").trim();
      const text = String(question.question || "").trim();
      const explanation = String(question.explanation || "").trim();
      if (!text || !answer) {
        throw new HttpsError("data-loss", "生成された" + (index + 1) + "問目の問題文または正解が空欄です。");
      }
      if (type !== "word" && options.length < 2) {
        throw new HttpsError("data-loss", "生成された" + (index + 1) + "問目の選択肢が不足しています。");
      }
      const sourceIndexes = Array.isArray(question.source_image_indexes)
        ? [...new Set(question.source_image_indexes.map(Number).filter((value) =>
            Number.isInteger(value) && value >= 1 && value <= images.length))]
        : [];
      const regions = Array.isArray(question.source_image_regions) ? question.source_image_regions.map((region) => ({ kind: String(region.kind || "text"), image_index: Number(region.image_index), x: Number(region.x), y: Number(region.y), width: Number(region.width), height: Number(region.height) })).filter((region) => ["diagram", "text"].includes(region.kind) && Number.isInteger(region.image_index) && region.image_index >= 1 && region.image_index <= images.length && [region.x, region.y, region.width, region.height].every(Number.isFinite) && region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0 && region.x + region.width <= 1.001 && region.y + region.height <= 1.001).slice(0, 5) : [];
      const masks = Array.isArray(question.mask_regions) ? question.mask_regions.map((region) => ({ image_index: Number(region.image_index), x: Number(region.x), y: Number(region.y), width: Number(region.width), height: Number(region.height) })).filter((region) => Number.isInteger(region.image_index) && region.image_index >= 1 && region.image_index <= images.length && [region.x, region.y, region.width, region.height].every(Number.isFinite) && region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0 && region.x + region.width <= 1.001 && region.y + region.height <= 1.001).slice(0, 30) : [];
      return {
        topic,
        difficulty,
        source_image_regions: regions,
        mask_regions: masks,
        question_type: type,
        question: text.slice(0, 3000),
        options,
        answer: answer.slice(0, 1000),
        explanation: explanation.slice(0, 3000),
        source_image_indexes: sourceIndexes
      };
    });

    const inputTokens = Number(responseBody.usage?.input_tokens || 0);
    const outputTokens = Number(responseBody.usage?.output_tokens || 0);
    const estimatedCostUsd = (inputTokens * 1 + outputTokens * 5) / 1000000;
    const monthKey = japanDayKey().slice(0, 7);
    const usageRef = familyId
      ? db.collection("families").doc(familyId).collection("aiUsage").doc(monthKey)
      : db.collection("users").doc(uid).collection("aiUsage").doc(monthKey);
    const monthlyUsage = await db.runTransaction(async (transaction) => {
      const usageSnap = await transaction.get(usageRef);
      const previous = usageSnap.data() || {};
      const next = {
        month: monthKey,
        requests: Number(previous.requests || 0) + 1,
        inputTokens: Number(previous.inputTokens || 0) + inputTokens,
        outputTokens: Number(previous.outputTokens || 0) + outputTokens,
        estimatedCostUsd: Number(previous.estimatedCostUsd || 0) + estimatedCostUsd,
        updatedAt: FieldValue.serverTimestamp()
      };
      transaction.set(usageRef, next, { merge: true });
      return {
        requests: next.requests,
        estimatedCostUsd: next.estimatedCostUsd
      };
    });
    return {
      questions: sanitized,
      model: "gpt-6.1-terra",
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd,
        month: monthKey,
        monthlyRequests: monthlyUsage.requests,
        monthlyEstimatedCostUsd: monthlyUsage.estimatedCostUsd
      }
    };
  }
);
