# 家族共有ガチャ：デプロイ前チェックと公開手順

この機能は PR #18 のブランチ `feature/family-gacha-foundation` にあります。マージ・Firebaseデプロイ前に、必ず以下を確認してください。

## 現在の実装

- 正解カウント：家族単位・問題ID単位・日本時間の日付単位で重複を防止
- チケット：同じ日のユニーク正解5問ごとに1枚。未使用分は翌日以降に繰り越し
- ガチャ：Cloud Functions側で抽選・チケット減算・履歴保存・所持数更新を実施
- 天井：SR/SSRが出ないまま49回続いた場合、次回をSR以上確定
- 図鑑：12体のSVG画像を同梱。高精細WebP版は別ZIPにあり、まだアプリには組み込まれていない

## デプロイ前の確認

1. Firebase Consoleで対象プロジェクトが `juken-study-pwa` であることを確認する。
2. Cloud FunctionsでNode.js 20ランタイムが利用可能であることを確認する。
3. Firebaseの課金プラン・Functions利用条件を確認する。
4. Firestoreの現在のルールをバックアップする。今回の `firestore.rules` は既存ルール全体を含むため、部分追加ではなく全体置換になる。
5. 既存ユーザーの家族共有データとメンバー文書が想定どおりであることを確認する。

## 実機テスト環境（本番に接続しない）

### 1. PC側の準備

Node.js 20を用意し、リポジトリのルートで実行します。

```bash
cd functions
npm install
npm run lint
cd ..
npx firebase-tools@latest emulators:start --project demo-juken-study-pwa --only auth,firestore,functions,storage
```

初回はFirebase CLIとFunctionsの依存パッケージがインストールされます。Emulator UIは `http://localhost:4000` で確認できます。起動中はこのターミナルを閉じないでください。

### 2. PCとスマートフォンを同じWi-Fiに接続

別のターミナルでリポジトリのルートからWebサーバーを起動します。

```bash
python3 -m http.server 8000 --bind 0.0.0.0
```

PCのローカルIPアドレスを確認し、PCとスマートフォンのブラウザで次のURLを開きます。

```text
http://PCのローカルIP:8000/?emulator=1
```

例：`http://192.168.1.20:8000/?emulator=1`

スマートフォンから接続できない場合は、PCのファイアウォールでTCP 8000、4000、5001、8080、9099、9199を許可してください。会社・学校など端末間通信を遮断するWi-Fiではなく、自宅など同一LAN内で試してください。

### 3. テスト用アカウントと家族データ

1. 画面上部に赤い「テスト環境（Firebase Emulator）」表示があることを確認します。表示がなければログインせず、URLの `?emulator=1` を確認してください。
2. Googleログインを押し、Firebase Authentication Emulatorのテスト用ログイン画面でテストユーザーを作成します。実際のGoogleアカウントや本番認証は使いません。
3. アプリの家族共有メニューからテスト用の家族を作成し、必要ならもう一方の保護者もEmulator上でログインして参加させます。
4. 問題管理からテスト用の問題を5問以上登録し、クラウド同期が完了したことを確認します。
5. 5問を正解し、ガチャ券が1枚増えることを確認します。PCとスマホの両方で同じ家族データが見えることも確認します。

このモードではFirebaseプロジェクトIDを `demo-juken-study-pwa` に切り替え、Auth・Firestore・Functions・StorageをPC上のEmulatorに接続します。本番の `juken-study-pwa` には接続しません。通常利用時はURLから `?emulator=1` を外してください。

### 4. 実機テスト項目

- [ ] PCとスマートフォンの両方でテスト環境の赤い表示が出る
- [ ] PCで作った家族・問題がスマートフォンにも同期される
- [ ] 正解した問題が家族単位で1回だけカウントされる
- [ ] 同じ問題を別の保護者アカウントで正解しても二重カウントされない
- [ ] 5問目の正解でチケットが1枚付与される
- [ ] スマートフォンでガチャを引くと、PC側のチケット・図鑑・履歴にも反映される
- [ ] チケットが0枚の状態ではガチャを引けない
- [ ] 画面を再読み込みしても結果が維持される


## デプロイ手順（本番反映前に内容を再確認）

```bash
firebase login
firebase use juken-study-pwa
firebase deploy --only functions:recordCorrectAnswer,functions:drawGacha,functions:adjustCollectionPoints
firebase deploy --only firestore:rules
```

FunctionsとFirestore Rulesは別々にデプロイし、各コマンドの結果を確認してください。ルール変更により既存の読み書き権限が変わる可能性があるため、Rulesのデプロイは特に慎重に行ってください。

## 動作確認チェックリスト

- [ ] 家族共有に参加している保護者アカウントでログインできる
- [ ] 家族共有に参加していないアカウントからCallableを実行すると拒否される
- [ ] クラウド上の問題に対する正解だけがカウントされる
- [ ] 同じ問題を同じ日に家族の別アカウントで正解しても二重カウントされない
- [ ] 家族全体のユニーク正解が5問に達するとチケットが1枚増える
- [ ] 日付が変わると当日進捗が0に戻り、チケット残高は維持される
- [ ] チケット0枚では抽選できない
- [ ] 抽選時にチケットが1枚だけ減り、履歴と図鑑が更新される
- [ ] 同一カードの2枚目以降は所定ポイントが加算される
- [ ] 50回目の抽選でSR以上が確定する
- [ ] owner と member の両方の保護者アカウントでポイント調整できる
- [ ] 非家族メンバー・未ログインユーザーのポイント調整が拒否される
- [ ] PCとスマートフォンの両方で図鑑・履歴・結果画像が表示される

## 未対応・注意事項

- 高精細WebP画像はZIP内の `assets/gacha/*.webp` に収録。GitHubブランチへの追加と `gachaCatalog.image` の拡張子変更が済むまではSVGを使用する。
- ポイント交換、複数回まとめ引き、管理者向け補正機能は未実装。
- Emulator設定と実機テスト手順を追加済み。Emulatorの起動・実際のPC/スマートフォン接続テストは、利用者のPC上での実行が必要。
- 本番デプロイ前に、CallableのApp Check導入や不正呼び出し対策を検討する。
