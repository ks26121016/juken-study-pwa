const assert = require("node:assert/strict");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const projectId = process.env.GCLOUD_PROJECT || "demo-juken-study-gacha";
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || "127.0.0.1:9099";
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST || "127.0.0.1:5001";
const region = "asia-northeast1";
const familyId = "ci-family-" + Date.now();

initializeApp({ projectId });
const db = getFirestore();

async function createUser(email) {
  const response = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "test-password-123", returnSecureToken: true })
    }
  );
  const data = await response.json();
  assert.equal(response.ok, true, JSON.stringify(data));
  return data;
}

async function callFunction(name, idToken, data) {
  const response = await fetch(
    `http://${functionsHost}/${projectId}/${region}/${name}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({ data })
    }
  );
  const body = await response.json();
  if (!response.ok || body.error) {
    const error = new Error(body.error?.message || `Callable ${name} failed: ${response.status}`);
    error.code = body.error?.status;
    throw error;
  }
  return body.result ?? body.data;
}

async function main() {
  const owner = await createUser(`owner-${Date.now()}@example.test`);
  const member = await createUser(`member-${Date.now()}@example.test`);
  const family = db.collection("families").doc(familyId);
  await family.set({ ownerUid: owner.localId });
  await family.collection("members").doc(owner.localId).set({ role: "owner" });
  await family.collection("members").doc(member.localId).set({ role: "member" });

  for (let i = 1; i <= 5; i += 1) {
    await family.collection("questions").doc(`question-${i}`).set({
      questionType: "word",
      answer: `answer-${i}`
    });
  }

  for (let i = 1; i <= 4; i += 1) {
    const result = await callFunction("recordCorrectAnswer", owner.idToken, {
      familyId, questionId: `question-${i}`, submittedAnswer: `answer-${i}`
    });
    assert.equal(result.counted, true);
    assert.equal(result.ticketGranted, false);
  }

  const fifth = await callFunction("recordCorrectAnswer", member.idToken, {
    familyId, questionId: "question-5", submittedAnswer: "answer-5"
  });
  assert.equal(fifth.counted, true);
  assert.equal(fifth.ticketGranted, true);
  assert.equal(fifth.tickets, 1);

  const duplicate = await callFunction("recordCorrectAnswer", owner.idToken, {
    familyId, questionId: "question-5", submittedAnswer: "answer-5"
  });
  assert.equal(duplicate.counted, false);
  assert.equal(duplicate.reason, "already-counted-today");

  const incorrect = await callFunction("recordCorrectAnswer", owner.idToken, {
    familyId, questionId: "question-1", submittedAnswer: "not-correct"
  });
  assert.equal(incorrect.counted, false);
  assert.equal(incorrect.reason, "incorrect");

  const draw = await callFunction("drawGacha", member.idToken, { familyId });
  assert.ok(draw.card?.id);
  assert.equal(draw.tickets, 0);

  const added = await callFunction("adjustCollectionPoints", member.idToken, {
    familyId, delta: 25, reason: "CI test addition", memo: "member role"
  });
  assert.equal(added.after, 25);

  const subtracted = await callFunction("adjustCollectionPoints", owner.idToken, {
    familyId, delta: -10, reason: "CI test subtraction"
  });
  assert.equal(subtracted.after, 15);

  await assert.rejects(
    callFunction("adjustCollectionPoints", owner.idToken, {
      familyId, delta: -100, reason: "Must reject negative balance"
    }),
    /ポイント残高が不足/
  );

  for (let i = 0; i < 101; i += 1) {
    await callFunction("adjustCollectionPoints", owner.idToken, {
      familyId, delta: 1, reason: `Retention test ${i}`
    });
  }
  const history = await family.collection("gacha").doc("pointHistory")
    .collection("items").get();
  assert.equal(history.size, 100, "point adjustment history should retain only 100 records");

  const ticketAdded = await callFunction("adjustGachaTickets", owner.idToken, {
    familyId, delta: 10, reason: "CI ticket addition", memo: "add tickets"
  });
  assert.equal(ticketAdded.before, 0);
  assert.equal(ticketAdded.after, 10);

  const ticketSubtracted = await callFunction("adjustGachaTickets", member.idToken, {
    familyId, delta: -4, reason: "CI ticket subtraction"
  });
  assert.equal(ticketSubtracted.before, 10);
  assert.equal(ticketSubtracted.after, 6);

  await assert.rejects(
    callFunction("adjustGachaTickets", owner.idToken, {
      familyId, delta: -100, reason: "Must reject negative ticket balance"
    }),
    /チケット残高が不足/
  );

  for (let i = 0; i < 101; i += 1) {
    await callFunction("adjustGachaTickets", owner.idToken, {
      familyId, delta: 1, reason: `Ticket retention test ${i}`
    });
  }
  const ticketHistory = await family.collection("gacha").doc("ticketHistory")
    .collection("items").get();
  assert.equal(ticketHistory.size, 100, "ticket adjustment history should retain only 100 records");

  const finalState = await family.collection("gacha").doc("state").get();
  assert.equal(finalState.data().tickets, 107);
  await family.collection("gacha").doc("state").set({
    tickets: 107, collectionPoints: 116, pityCount: 17
  }, { merge: true });
  await family.collection("gacha").doc("collection").collection("cards").doc("mame-maru").set({
    cardId: "mame-maru", name: "まめまる", count: 3
  });
  await family.collection("gacha").doc("collection").collection("cards").doc("pika-piyo").set({
    cardId: "pika-piyo", name: "ぴかぴよ", count: 1
  });

  const pityAdded = await callFunction("adjustGachaPityCount", owner.idToken, {
    familyId, delta: 5, reason: "CI pity addition"
  });
  assert.equal(pityAdded.before, 17);
  assert.equal(pityAdded.after, 22);
  const pitySubtracted = await callFunction("adjustGachaPityCount", member.idToken, {
    familyId, delta: -2, reason: "CI pity subtraction"
  });
  assert.equal(pitySubtracted.before, 22);
  assert.equal(pitySubtracted.after, 20);
  await family.collection("gacha").doc("state").set({ pityCount: 49 }, { merge: true });
  const pityWrapped = await callFunction("adjustGachaPityCount", owner.idToken, {
    familyId, delta: 2, reason: "CI pity wrap"
  });
  assert.equal(pityWrapped.before, 49);
  assert.equal(pityWrapped.after, 1, "pity count should restart at 1 after crossing 50");
  await assert.rejects(
    callFunction("adjustGachaPityCount", owner.idToken, {
      familyId, delta: -21, reason: "Must reject negative pity count"
    }),
    /0未満/
  );
  const pityHistory = await family.collection("gacha").doc("pityHistory")
    .collection("items").get();
  assert.equal(pityHistory.size, 3, "pity adjustments should create audit records");
  const pityState = await family.collection("gacha").doc("state").get();
  assert.equal(pityState.data().pityCount, 1);

  const reset = await callFunction("resetGachaCollection", owner.idToken, { familyId });
  assert.ok(reset.deletedCount >= 2, "reset should delete the seeded cards and the card earned by the test draw");
  assert.equal(reset.tickets, 107);
  assert.equal(reset.collectionPoints, 116);
  assert.equal(reset.pityCount, 1);

  const remainingCards = await family.collection("gacha").doc("collection")
    .collection("cards").get();
  assert.equal(remainingCards.size, 0, "collection reset should remove all owned character cards");
  const preservedState = await family.collection("gacha").doc("state").get();
  assert.equal(preservedState.data().tickets, 107, "reset must preserve tickets");
  assert.equal(preservedState.data().collectionPoints, 116, "reset must preserve points");
  assert.equal(preservedState.data().pityCount, 1, "reset must preserve pity count");
  const resetLogs = await family.collection("gacha").doc("collectionHistory")
    .collection("items").get();
  assert.equal(resetLogs.size, 1, "collection reset should create an audit log");
  assert.equal(resetLogs.docs[0].data().deletedCount, reset.deletedCount);
  console.log("PASS: family auth, ticket earning and draw, points/tickets adjustments, balance guards, bounded histories, and collection-only reset with preserved balances and pity");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
