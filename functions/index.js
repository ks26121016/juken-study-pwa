const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const OpenAI = require("openai");

admin.initializeApp();
const db = admin.firestore();
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const DAILY_REQUEST_LIMIT = 20;
const DAILY_QUESTION_LIMIT = 100;

const questionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["questionType", "question", "options", "answer", "explanation"],
        properties: {
          questionType: { type: "string", enum: ["word", "choice"] },
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          answer: { type: "string" },
          explanation: { type: "string" }
        }
      }
    }
  }
};

function cleanString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function normalize(value) {
  return String(value || "").toLowerCase().replace(/[\s　、。，．・「」『』（）()]/g, "");
}

async function consumeDailyQuota(uid, count) {
  const day = new Date().toISOString().slice(0, 10);
  const ref = db.collection("aiUsage").doc(uid + "_" + day);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.exists ? snapshot.data() : {};
    const requests = Number(current.requests || 0);
    const questions = Number(current.questions || 0);
    if (requests >= DAILY_REQUEST_LIMIT || questions + count > DAILY_QUESTION_LIMIT) {
      throw new HttpsError("resource-exhausted", "AI出題の日次利用上限に達しました。明日もう一度お試しください。");
    }
    transaction.set(ref, {
      uid,
      day,
      requests: requests + 1,
      questions: questions + count,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

exports.generateStudyQuestions = onCall({
  region: "us-central1",
  secrets: [OPENAI_API_KEY],
  timeoutSeconds: 120,
  memory: "512MiB",
  maxInstances: 3,
  enforceAppCheck: false
}, async request => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "AI出題を利用するにはGoogleログインが必要です。");
  }

  const data = request.data || {};
  const grade = cleanString(data.grade, 8);
  const subject = cleanString(data.subject, 8);
  const session = cleanString(data.session, 40);
  const topic = cleanString(data.topic, 100);
  const difficulty = cleanString(data.difficulty, 12);
  const questionType = cleanString(data.questionType, 12);
  const material = cleanString(data.material, 14000);
  const extraInstruction = cleanString(data.extraInstruction, 1000);
  const count = Number(data.count);
  const referenceQuestions = Array.isArray(data.referenceQuestions)
    ? data.referenceQuestions.slice(0, 15).map(item => ({
        question: cleanString(item && item.question, 500),
        answer: cleanString(item && item.answer, 200),
        questionType: cleanString(item && item.questionType, 20),
        options: Array.isArray(item && item.options) ? item.options.slice(0, 6).map(x => cleanString(x, 100)) : []
      }))
    : [];

  if (!["小4", "小5", "小6"].includes(grade)) throw new HttpsError("invalid-argument", "学年を確認してください。");
  if (!["理科", "社会"].includes(subject)) throw new HttpsError("invalid-argument", "科目は理科または社会を選択してください。");
  if (!session || !topic) throw new HttpsError("invalid-argument", "回・教材区分と単元を入力してください。");
  if (!["標準", "応用", "難関"].includes(difficulty)) throw new HttpsError("invalid-argument", "難易度を確認してください。");
  if (!["choice", "word", "mixed"].includes(questionType)) throw new HttpsError("invalid-argument", "問題形式を確認してください。");
  if (!Number.isInteger(count) || count < 5 || count > 20) throw new HttpsError("invalid-argument", "問題数は5〜20問にしてください。");
  if (material.length < 80) throw new HttpsError("invalid-argument", "教材本文を80文字以上入力してください。");

  await consumeDailyQuota(request.auth.uid, count);

  const openai = new OpenAI({ apiKey: OPENAI_API_KEY.value() });
  const prompt = [
    "あなたは日本の中学受験（四谷大塚の小学生向け教材を想定）の理科・社会の問題作成者です。",
    "必ず提供された教材本文を出題根拠にしてください。教材に書かれていない知識を正解の根拠にしてはいけません。",
    "教材本文に根拠がない場合は、その内容を問う問題を作らず、教材に明記された範囲から作成してください。",
    "参考問題は既出問題の確認用です。問題文・数値・問い方をコピーせず、同じ知識を別の角度から問う新しい問題を作ってください。",
    "各問題は単独で意味が通じるようにし、曖昧な表現や複数の正解が成立する問いを避けてください。",
    "choiceは必ず異なる選択肢を4つ作り、answerはoptionsのうち1つと完全一致させてください。誤答選択肢はもっともらしくても、教材の記述に照らして明確に誤りと判定できるものにしてください。",
    "questionTypeがchoiceなら全問をchoice、wordなら全問をwordにしてください。mixedならchoiceとwordをほぼ半数ずつ含めてください。",
    "wordは短く明確な答えにし、optionsは空配列にしてください。",
    "explanationには正解の理由を教材の内容に沿って説明してください。根拠が弱い補足知識を追加しないでください。",
    "同じ論点・同じ問い方の重複を避け、知識確認だけでなく因果関係・比較・資料の読み取りにつながる問いも適度に含めてください。",
    "問題は日本語で、小学生が理解できる表現にしてください。"
  ].join("\n");

  const input = {
    grade, subject, session, topic, difficulty, questionType, count,
    material,
    extraInstruction,
    referenceQuestions
  };

  try {
    const response = await openai.responses.create({
      model: "gpt-4.1-mini",
      input: [
        { role: "system", content: prompt },
        { role: "user", content: "次の条件で新しい問題を" + count + "問作成してください。出力は指定JSONスキーマに厳密に従ってください。\n" + JSON.stringify(input) }
      ],
      text: {
        format: {
          type: "json_schema",
          name: "study_questions",
          strict: true,
          schema: questionSchema
        }
      }
    });

    const parsed = JSON.parse(response.output_text || "{}");
    const generated = parsed.questions;
    if (!Array.isArray(generated) || generated.length !== count) {
      throw new Error("生成問題数が指定と一致しません。");
    }

    const seen = new Set(referenceQuestions.map(item => normalize(item.question)));
    const validated = generated.map((item, index) => {
      const type = item.questionType;
      const question = cleanString(item.question, 500);
      const answer = cleanString(item.answer, 200);
      const explanation = cleanString(item.explanation, 1200);
      const options = Array.isArray(item.options) ? item.options.map(x => cleanString(x, 120)).filter(Boolean) : [];
      const key = normalize(question);
      if (!question || !answer || !explanation || !key || seen.has(key)) {
        throw new Error("空欄または重複した問題が含まれています。");
      }
      if ((questionType === "choice" && type !== "choice") || (questionType === "word" && type !== "word")) {
        throw new Error("指定した問題形式と異なる問題が生成されました。");
      }
      seen.add(key);
      if (type === "choice" && (options.length !== 4 || new Set(options).size !== 4 || !options.includes(answer))) {
        throw new Error("選択問題の選択肢または正解の形式が不正です。");
      }
      if (type === "word" && options.length !== 0) {
        throw new Error("一問一答の選択肢は空である必要があります。");
      }
      return { grade, subject, session, topic, questionType: type, question, options, answer, explanation };
    });

    if (questionType === "mixed") {
      const hasChoice = validated.some(item => item.questionType === "choice");
      const hasWord = validated.some(item => item.questionType === "word");
      if (!hasChoice || !hasWord) throw new Error("ミックス形式には選択問題と一問一答の両方が必要です。");
    }

    logger.info("AI study questions generated", {
      uid: request.auth.uid,
      subject,
      grade,
      count: validated.length
    });
    return { questions: validated };
  } catch (error) {
    logger.error("AI question generation failed", { message: error.message, uid: request.auth.uid });
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "問題の生成または検証に失敗しました。教材の範囲を確認して再試行してください。");
  }
});
