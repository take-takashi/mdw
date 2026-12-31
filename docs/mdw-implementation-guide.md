# MDW 実装ガイド（立ち上げ手順書）

Status: Draft（立ち上げ用） | 更新日: 2026-12-31 | 対象: 新リポジトリでの初回構築

---

本書は、新しいリポジトリで MDW をゼロから実装する際の一時的な立ち上げ手順書である。全タスクを一括で作らず、**Phase 1〜3 の縦切り** で順に動作確認しながら組み上げる。

---

## 1. 参照ドキュメントと読む順番

AI に実装を依頼する際は、次の 4 ファイルをこの順番で参照させる。

1. `mdw-prd.md` — 目的・原則・ワークフロー全体像・Non-Goals（Why / What）
2. `mdw-design.md` — ディレクトリ構成・I/O 契約・フロー制御・3 層キャッシュ・`MDW_*_CMD` 境界（How）
3. `mdw-templates.md` — Issue / PR / 根拠一式 / 作業メモ / 敵対レビュー / 停止コメントの型
4. `mdw-implementation-guide.md` — 本書（実装順序と各 Phase の完了条件）

---

## 2. 開発リポジトリの初期セットアップ方針

MDW 自身を開発・検証するリポジトリでは、初回に次のツールと設定を用意する。

### `mise` によるツール管理
- リポジトリ直下の `mise.toml` で `node`・`fnox`・`age` を管理する（例: `mise use node@22 fnox age` または `node@24`）。
- Linux で `fnox proxy run --sandbox` を使う場合は、OS パッケージとして `bubblewrap`（`bwrap`）を導入する（macOS は標準の `sandbox-exec` を使用）。
- この `mise.toml` は **MDW 開発リポジトリ側のみ** の設定である。`mdw:init` が導入先プロジェクトの `mise.toml` や Node.js バージョン指定を上書きしない非侵襲原則は維持する。

### Node.js と `.mts` ネイティブ実行
- Node.js の組み込み型ストリッピング（`22.18+` または `24.2+`）を使い、ビルド・トランスパイル・外部ランナー（`tsx` 等）なしで `.mts` を直接実行する（公開タスクの先頭に `#!/usr/bin/env node`）。
- 実行時変換が必要な TypeScript 独自構文（`enum`、`namespace`、コンストラクタのパラメータプロパティ等）は使わない。型だけの import には `import type`、相対 import には必ず `.mts` 拡張子を付ける。
- 単体テストも Node.js 標準の `node --test`（`node:test` + `node:assert/strict`）を使う。

### `fnox` + `age` の初期セットアップ
- `age-keygen` で秘密鍵を生成し、**リポジトリ外の安全な場所**（例: `~/.config/fnox/age.txt`）へ保存する（Git 管理しない）。
- リポジトリの `fnox.toml` に `[providers.age]`（公開鍵 `recipients` と `key_file`）および `[proxy]`（`sandbox = true` 等）を設定し、必要なトークンは `fnox set` で暗号化保存する。
- 個人の `.mdw/models.local.env`（Git 管理外）で `MDW_<PROVIDER>_CMD="fnox proxy run --sandbox -- <cli>"` と必要な `MDW_<PROVIDER>_ARGS` を指定し、実行時は `fnox exec -- mise run mdw:flow:auto --issue <N>` で起動する。

---

## 3. 実装時の厳守ルール（ブレ防止）

- **ゼロ依存・非侵襲導入**: Node.js 標準 API のみを使い、外部 npm パッケージを追加しない。導入先の `mise.toml`、`AGENTS.md`、ルート `.gitignore` を勝手に書き換えない。
- **公開範囲の制御**: 公開タスクの `.mts` ファイルにのみ実行権限を付ける。`_lib/` と `prompts/` には実行権限を付けず、`mise tasks ls` に露出させない。
- **関数的タスク構造**: 各タスクは `export async function run(options): Promise<TaskResult>` を公開し、末尾に `if (isMainModule(import.meta))` の CLI 入口を置く。ワークフロー（`flow/auto.mts`）は工程ごとの関数呼び出しを直前コメント付きで並べ、読めば実行順・分岐が分かる形にする。
- **書き込み境界**: AI CLI の書き込み先は対象 worktree 内のみ。`.mdw/runs/<issue>/` へのファイル保存はすべて MDW（Node.js）本体が行う。
- **作らないもの（Non-Goals）**: 難易度ティア（`low` / `medium` / `high`）、`mdw:triage`、`skip_docs` 設定フラグ、`mdw:human:check`、Input ラベル、AI CLI の Write / Read-only モード分岐、OS サンドボックス内蔵、ADR 管理。

---

## 4. 縦切り実装フェーズ（Phase 1〜3）

各 Phase の完了条件を満たしてから次の Phase へ進む。

### Phase 1: 土台＋最小 1 本の疎通

- **実装対象**:
  - `_lib/`（`root.mts`, `run-store.mts`, `cli.mts`, `config.mts`, `git.mts`, `agent-client.mts`）
  - `init.mts`, `check.mts`, `label.mts`, `worktree.mts`, `implement.mts`, `cleanup.mts`
  - `flow/auto.mts`（Phase 1 の工程のみ呼ぶ骨格）
  - `prompts/common.md`, `prompts/implement.md`
- **完了条件**:
  - `mise tasks ls` に公開タスクのみが表示される（`_lib/` や `prompts/` が混ざらない）。
  - テスト Issue 1 件で `worktree` → `implement`（`worklog.md` 保存）→ `label` が通り、`.mdw/runs/<issue>/` と `.worktree/` がルート `.gitignore` を汚さず管理される。
  - `mdw:human:wait` による停止・再開（進行ラベル保持＋追加貼り、解除後の次工程再開）が動作する。
  - `MDW_<PROVIDER>_CMD` / `MDW_<ROLE>_CMD` の差し替え（`shell: true` なし）と、`BILLING=subscription` 時の API キー削除ガードが単体テストを通る。

### Phase 2: 入口と出口の完成

- **実装対象**:
  - `intent.mts`, `interview.mts`, `issue/new.mts`
  - `docs.mts`, `evidence.mts`, `pr.mts`, `merge.mts`
  - 対応プロンプト（`prompts/intent.md`, `interview.md`, `issue-new.md`, `docs.md`, `evidence.md`）
  - `flow/auto.mts` へ `docs` / `evidence` / `pr` / `merge` を接続
- **完了条件**:
  - `mdw-templates.md` 準拠の Issue を起票し、自走で実装 → docs 更新 → `evidence.md` 生成 → 表組なしの PR 作成（先頭「目的と達成結果」・任意「動作エビデンス」・末尾折りたたみ `worklog.md`）→ マージ → `cleanup` まで 1 周通る。
  - `docs.run()` を外したカスタムフロー（例: `flow/no-docs.mts`）を追加しても、フロー自身の `STEPS` 基準で再開判定が壊れない。

### Phase 3: 2 段階レビュー＋根本書き直しループ

- **実装対象**:
  - `_lib/context.mts` の `shared-context.md`（Layer 2 スナップショット固定・`MDW_DIFF_MAX_BYTES` 切り詰め）
  - `review.mts`（`Promise.allSettled` 3 並列）、`adversarial.mts`（反証・PR コメント投稿）
  - 対応プロンプト（`prompts/review/common.md`, `security.md`, `architecture.md`, `quality.md`, `prompts/adversarial.md`）
  - `flow/auto.mts` の `:ng` 差し戻し（`implement` へ戻す）と `MDW_MAX_REWRITES` 安全弁
- **完了条件**:
  - `evidence` → `review`（3 並列）→ `adversarial` の計 5 呼び出しで、プロンプト先頭（Layer 1 + Layer 2）がバイト単位で完全一致する。
  - `review` の入力に `worklog.md` および `evidence.md` が含まれないことをテストで確認できる。
  - `:ng` 時に該当ラベルを更新して `implement` へ戻り、`MDW_MAX_REWRITES` 超過で `mdw:human:wait` 停止・`pausedAt` 記録、解除後の再開で `rewriteCount` が `0` にリセットされる。

---

## 5. 着手プロンプト例

新しいリポジトリで AI に依頼する際は、次のプロンプトをそのまま使える。

```text
docs/mdw-prd.md / docs/mdw-design.md / docs/mdw-templates.md / docs/mdw-implementation-guide.md をこの順に読んでください。
まずは mdw-implementation-guide.md の「初期セットアップ方針」と「厳守ルール」に従い、Phase 1（土台＋最小 1 本の疎通）だけを実装してください。
Phase 1 の完了条件をすべて検証して結果を報告したうえで、Phase 2 へ進む前にいったん止まってください。
```
