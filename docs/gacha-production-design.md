# ガチャ本番版 実装設計（開発ブランチ）

## 安全方針
- 体験版 `preview/gacha-phone-demo` は変更しない。
- 本番版の開発は `gacha-production-dev` で行い、main / GitHub Pages へは自動公開しない。
- なんでもスタディの既存データ（`users/{uid}/questions`、`users/{uid}/logs`、`families/{familyId}/questions`、`families/{familyId}/logs`）には読み書きしない。
- ガチャ専用データは `families/{familyId}/gachaState/current` と `families/{familyId}/gachaEvents/{eventId}` に分離する。
- クライアントからガチャ残高・抽選結果・履歴を直接書き込ませず、Cloud Functions のトランザクションで更新する。
- 家族IDは既存アプリの `jukenStudy.familyId` を利用する。ただし、関数側でログインユーザーの家族メンバー資格を必ず検証する。

## データモデル案

### families/{familyId}/gachaState/current
- tickets: number
- correctProgress: number（0〜4）
- drawCount: number
- points: number
- owned: string[]（キャラクターID）
- updatedAt: server timestamp

### families/{familyId}/gachaEvents/{eventId}
- type: `draw` / `ticket_progress` / `point_adjustment`
- actorUid: 認証ユーザーUID
- createdAt: server timestamp
- typeごとの変更内容（before / delta / after、結果キャラID、レアリティ等）

## 操作と整合性
- 抽選：サーバー側で乱数を生成し、Firestore transaction 内でチケット消費・抽選回数・所持キャラ・重複ポイント・履歴を一括更新する。
- ポイント調整：保護者メンバーのみ。理由必須、残高マイナス禁止、監査ログを同じ transaction で記録する。
- 正解数からのチケット付与：本体の採点結果を安全に検証できる接続方式を確認してから実装する。クライアントが「正解した」と申告するだけのAPIは不正利用可能なため採用しない。
- 同期：Firestore listener で自動反映。手動同期ボタンは設けない。通信失敗時は状態表示と再試行を用意する。

## Firebase セキュリティ
- ガチャ用ドキュメントは家族メンバーに read のみ許可し、client write は拒否する。
- Cloud Functions の Admin SDK だけが更新する。
- 既存の questions / logs ルールは変更しない。ガチャ用ルールは専用パスに限定して追加する。

## 公開手順
1. 開発ブランチでFunctionsとルールを実装・テスト。
2. Firebase Emulator で、未ログイン・別家族・非メンバー・同時抽選・残高不足・不正調整を検証。
3. Firebase本番へ適用する前に既存ルールとの差分と課金プラン（Cloud Functions利用条件）を確認。
4. 体験版を維持したまま、本番版専用URLで段階公開。
5. 問題DB・学習ログDBへの書き込みがないことを確認してから家族利用を開始。

## 現時点の未確定事項
- チケット獲得条件（現行体験版は5問正解で1枚）を、本体の採点結果とどのように結び付けるか。
- キャラクター図鑑・抽選確率・50回目SR以上確定などの最終仕様。
- 保護者2アカウントの両方にポイント調整権限を与えるか（現行の家族メンバー構成から判断）。
- Cloud Functionsを利用するためのFirebaseプロジェクト課金プランとデプロイ権限。

## 本番デプロイの安全ゲート（準備済み・未実行）
- `.github/workflows/deploy-gacha-functions-production.yml` は `workflow_dispatch` 専用。通常のpushではデプロイしない。
- 実行には入力 `confirm_production_deploy=true` が必要。
- GitHubのEnvironment `firebase-production` に承認者による必須レビューを設定すること。
- 同EnvironmentのSecret `FIREBASE_SERVICE_ACCOUNT_JSON` に、対象Firebaseプロジェクトへの必要最小限の権限を持つサービスアカウントJSONを登録すること。
- Firebaseプロジェクト `juken-study-pwa` がCloud Functionsを利用できる課金プラン（通常Blaze）であることをFirebase Consoleで確認すること。
- このワークフローはCloud Functionsのみをデプロイし、FirestoreルールやHosting/Pagesは変更しない。
- ワークフローを追加しただけではデプロイされない。課金条件・権限・本番テストの確認が終わるまで実行しない。
