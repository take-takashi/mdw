# MDW Tasks (`.mise/tasks/mdw/`)

MDW（mise dev workflows）の公開タスク群です。1 動作＝1 タスク（関数）として独立して実行でき、`_lib/` と `prompts/` には実行権限を付けていないため `mise tasks ls` には公開タスクのみが表示されます。

## 公開タスク一覧（全 16 タスク）

| タスク | 用途 | 主な引数 |
| --- | --- | --- |
| `mdw:init` | 初期設定ファイル（`.mise/conf.d/mdw.toml`, `.mdw/.gitignore`, `.mdw/models.env`）配置と環境診断 | `--dry-run`, `--force` |
| `mdw:check` | Node / git / gh / 設定値 / AI CLI 解決・課金ガード・`agy`（subscription 時）認証状態の診断 | `--role <role>` |
| `mdw:intent` | `docs/intent.md` 作成・更新手順のプロンプト出力 | `--json` |
| `mdw:interview` | 壁打ちプロンプト出力または対話 AI CLI 起動 | `--prompt`, `--topic <text>`, `--provider <name>`, `--json` |
| `mdw:issue:new` | Issue テンプレート出力または `mdw:issue:done` 付き起票 | `--prompt`, `--title <text>`, `--body` / `--body-file`, `--label`, `--dry-run`, `--json` |
| `mdw:label` | Issue の `mdw:*` ラベル遷移（非 `mdw:` ラベルは保持） | `--issue <N>` と `--set <label>` / `--wait` / `--clear-wait` |
| `mdw:worktree` | `.worktree/issue-<N>` の作成・再利用・セットアップ実行（既定は origin を優先） | `--issue <N>`, `--branch <name>`, `--base <ref>` |
| `mdw:implement` | 3 層プロンプトで AI CLI を呼び出し、実装と `worklog.md` 保存 | `--issue <N>` |
| `mdw:docs` | 実装結果と作業メモから事実ベースでドキュメント更新 | `--issue <N>` |
| `mdw:evidence` | 確定差分スナップショット固定と根拠一式（`evidence.md`）作成 | `--issue <N>`, `--test-cmd <cmd>` |
| `mdw:pr` | commit / push し、`evidence.md` と `worklog.md` を添付した PR 作成・更新 | `--issue <N>`, `--title <text>`, `--draft` |
| `mdw:review` | 作業メモ・`evidence.md` 非共有の 3 観点ブラインド並列レビュー（`review.json`） | `--issue <N>` |
| `mdw:adversarial` | 根拠一式と作業メモによる反証レビュー（`adversarial.json` + PR コメント投稿） | `--issue <N>`, `--pr <N>` |
| `mdw:merge` | 対象 PR をマージ | `--issue <N>` または `--pr <N>`, `--method <merge\|squash\|rebase>` |
| `mdw:cleanup` | マージ済み・クリーン確認後に worktree とローカル・リモートの作業ブランチを削除 | `--issue <N>` または `<worktreePath>`, `--force` |
| `mdw:flow:auto` | 標準自走ワークフロー（`worktree` → `implement` → `docs` → `evidence` → `pr` → `review` → `adversarial` → `merge` → `cleanup`） | `--issue <N>`, `--from <step>` |

## worktree のベースと後片付け

- `mdw:worktree` は新規作成時に `origin/HEAD`（未設定なら現在のブランチ、detached HEAD なら `main`）からベース名を決め、`git fetch -- origin refs/heads/<名前>` を試みます。手元に `origin/<名前>` があれば分岐元と差分計算の基準に使います。取得失敗時は警告を出し、手元の参照を使います。origin がなければローカルブランチを使います。親のブランチは更新しません。`--base` で指定したブランチやタグはそのまま使います。既存 worktree の再利用時は fetch せず、指定がなければ保存済みのベースを優先します。
- `mdw:cleanup` はローカルまたは origin のベースへのマージ、または PR の `MERGED` と作業ブランチ名・先端コミットの一致を確認します。worktree 削除後、ベース自身を除く作業ブランチをローカルから削除し、origin でも同じ先端の場合に削除します。`--issue` で再実行すると、worktree 削除後に残った未使用のローカル作業ブランチも同じ条件で処理します。リモートが削除済みでも完了し、確認・削除失敗時は警告を出して完了します。`--force` は未コミット変更とマージの確認を省略し、リモートブランチを残します。

## よく使うコマンド例

```sh
mise tasks ls
mise run mdw:init --dry-run
mise run mdw:check
mise run mdw:intent
mise run mdw:interview --prompt "新機能の壁打ち"
mise run mdw:issue:new --prompt "サンプル機能"
mise run mdw:flow:auto --issue 42
mise run mdw:review --issue 42
mise run mdw:adversarial --issue 42
mise run mdw:cleanup --issue 42
```

## プレフィックスキャッシュとブラインド性・書き直し安全弁

- `mdw:evidence` 開始前に `shared-context.md`（Layer 2）をスナップショット固定し、`evidence` → `review`（3 並列）→ `adversarial` の計 5 呼び出しで Layer 1 + Layer 2 がバイト単位で完全一致します。
- `mdw:review` は `worklog.md` と `evidence.md` を一切読み込まず、差分とコードのみで検証します。
- `mdw:review` または `mdw:adversarial` が `:ng` を返した場合、`mdw:flow:auto` は `implement` へ戻して根本から書き直します。安全弁の上限（`MDW_MAX_REWRITES`、既定 `3`）を超えると `mdw:<step>:ng` を残したまま `mdw:human:wait` を付与して停止し、人間がラベルを外して再開すると `rewriteCount` が `0` にリセットされます。

## カスタムワークフロー例（`docs` の除外・差し替え）

設定フラグ（`skip_docs` 等）は設けません。`docs/` を使わないプロジェクトでは、`flow/auto.mts` が公開している `runFlow` を使って `docs.run()` を外した独自フロー（例: `flow/no-docs.mts`）を定義してください。再開判定は各フロー自身の `STEPS` 配列を基準に行われます。

## 設定ファイル

- `.mdw/models.env`: 共有既定の役割別プロバイダ・モデル・推論強度・課金方式（秘密情報は書かない）
- `.mdw/models.local.env`: 個人上書き（Git 管理外）。`MDW_<PROVIDER>_CMD="fnox proxy run --sandbox -- <cli>"` や `MDW_TEST_CMD`、`MDW_MERGE_METHOD` 等の設定にも使えます

### 推論強度（EFFORT）

`MDW_DEFAULT_EFFORT=low` で全体の既定値を指定し、`MDW_<ROLE>_EFFORT`（例 `MDW_IMPLEMENT_EFFORT=medium`）で役割ごとに上書きできます。`MDW_<ROLE>_<SUBROLE>_EFFORT`（例 `MDW_REVIEW_SECURITY_EFFORT=high`）が最優先です。

空文字・空白だけの設定は読み飛ばします。有効な設定がなければ CLI の既定値を使います。値は半角英数字で始め、以降は半角英数字、`-`、`_` が使えます。各 CLI が対応する値を指定してください。

`claude`、`codex`、`agy` のいずれでも、MDW は `--model`（指定時）の後、`MDW_*_ARGS` の前に `--effort <level>` を追加します。`mdw:check` はロールに適用される値がある場合に `agent:<role>` の詳細へ `effort=<level>` を表示し、形式に反する値（`review` のサブロール設定を含む）がある場合は診断 NG（`wait`）になります。

## I/O 契約と終了コード

- 進捗・診断ログは `stderr`、機械可読な JSON（`TaskResult`）は `stdout` に出力します（`mdw:intent`・`mdw:interview --prompt`・`mdw:issue:new --prompt` は既定で生 Markdown を `stdout` 出力、`--json` で JSON 出力）
- 終了コード: `0`（`done`）/ `10`（`ng`）/ `20`（`wait`）/ `1`（実行エラー）
- 実行時成果物は親リポジトリ側の `.mdw/runs/<issue>/` に保存され、`.mdw/runs/.gitignore` と `.worktree/.gitignore`（各 `*`）によりルート `.gitignore` を変更せずに無視されます
