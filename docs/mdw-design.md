# MDW（mise dev workflows）基本設計書

Status: Draft（基本設計確定版） | 更新日: 2026-12-31 | 対応 PRD: `mdw-prd.md` | 対象: mise ファイルタスク基盤（Node.js 標準 API のみ）

---

## 1. 設計方針と前提

本設計書は、`mdw-prd.md` の要件を満たすための基本設計を定義する。次の 4 点を設計の前提とする。

- **ゼロ依存・非侵襲導入**: Node.js 標準 API のみで動作させ、外部 npm パッケージを追加しない。導入先の `mise.toml`、`AGENTS.md`、ルート `.gitignore` を勝手に書き換えず、Node.js のバージョン指定も強制しない。
- **関数的構成と名前空間分離**: 1 動作＝1 つの独立した `mise` タスク（部品）として設計する。単体部品は `mdw:<action>`、部品を並べて構成する合成ワークフローは `mdw:flow:<name>` の名前空間で分離する。Input ラベルは設けず、どの部品も単体で実行可能とする。
- **ESM `import` による合成**: 各タスク `.mts` は `export async function run(options)` を公開し、ワークフローから関数として `import`・呼び出しする。ファイル末尾の `if (isMainModule(import.meta))` により、mise や端末から直接実行されたときだけ CLI 引数を解釈して `run()` を起動する。各工程呼び出しの直前に役割コメントを書き、ワークフローファイルを読めば実行順・並列実行・分岐が一目で分かる構造を維持する。
- **外部サンドボックス前提の薄い境界**: OS サンドボックスや認証プロキシ（`fnox` + `age`、コンテナ、VM 等）は外部ツールへ委譲する。MDW 自身はサンドボックス設定や AI CLI の Write / Read-only モード分岐を持たず、素の AI CLI（または `MDW_*_CMD` で外から差し替えたラッパーコマンド）をフラットに呼び出す。

---

## 2. ディレクトリ構成とタスク一覧

公開タスクは `.mise/tasks/mdw/` 配下に配置する。内部ライブラリ（`_lib/`）および外出しプロンプト（`prompts/`）には実行権限を付けず、公開タスクの `.mts` ファイルのみに実行権限を付与することで、`mise tasks ls` に不要な内部ファイルが露出しないようにする。

```text
<project-root>/
├── .mise/
│   ├── conf.d/
│   │   └── mdw.toml                    # mdw:init が配置（任意の設定既定値・環境変数読込）
│   └── tasks/
│       └── mdw/
│           ├── README.md               # AI エージェント向け入口ガイド
│           ├── init.mts                # mdw:init（初期配置・環境診断）
│           ├── check.mts               # mdw:check（CLI・認証・設定確認）
│           ├── intent.mts              # mdw:intent（intent 更新手順の出力）
│           ├── interview.mts           # mdw:interview（壁打ちプロンプト／対話起動）
│           ├── issue/
│           │   └── new.mts             # mdw:issue:new（壁打ち・Issue 作成）
│           ├── worktree.mts            # mdw:worktree（作業用 worktree 準備）
│           ├── implement.mts           # mdw:implement（実装・テスト・作業メモ書込）
│           ├── docs.mts                # mdw:docs（事実ベースのドキュメント更新）
│           ├── evidence.mts            # mdw:evidence（立証役：根拠一式作成）
│           ├── pr.mts                  # mdw:pr（commit / push / PR 作成・更新）
│           ├── review.mts              # mdw:review（作業メモ非共有の並列レビュー）
│           ├── adversarial.mts         # mdw:adversarial（反証役：目的達成検証）
│           ├── merge.mts               # mdw:merge（PR マージ）
│           ├── cleanup.mts             # mdw:cleanup（worktree 後片付け）
│           ├── label.mts               # mdw:label（Issue ラベル更新）
│           ├── flow/
│           │   └── auto.mts            # mdw:flow:auto（標準自走ワークフロー）
│           ├── _lib/                   # 実行権限なし：内部共通ライブラリ
│           │   ├── agent-client.mts    # AI CLI フラット呼び出し・課金ガード
│           │   ├── cli.mts             # CLI 入口・stdout JSON / 終了コード制御
│           │   ├── config.mts          # .mdw/models.env 解決
│           │   ├── context.mts         # Layer 1-3 プロンプト構築・shared-context 生成
│           │   ├── root.mts            # 親リポジトリ root / .mdw/runs/<issue> 解決
│           │   ├── run-store.mts       # state.json や成果物 I/O・.gitignore 保護
│           │   └── git.mts             # git / gh コマンド実行ヘルパー
│           └── prompts/                # 実行権限なし：外出しプロンプト（Markdown）
│               ├── common.md           # Layer 1（完全静的・全 AI タスク共通）
│               ├── issue-new.md
│               ├── interview.md
│               ├── intent.md
│               ├── implement.md
│               ├── docs.md
│               ├── evidence.md
│               ├── adversarial.md
│               └── review/
│                   ├── common.md       # 並列レビュー共通（Layer 3 先頭）
│                   ├── security.md
│                   ├── architecture.md
│                   └── quality.md
├── .mdw/
│   ├── .gitignore                      # models.local.env と runs/ を除外
│   ├── models.env                      # 役割別プロバイダ・モデル・課金方式（共有可）
│   ├── models.local.env                # ローカル個人上書き（Git 管理外）
│   └── runs/                           # 実行時生成（内部にも .gitignore "*" を自動生成）
│       ├── .gitignore                  # "*"（自己無視の二重ガード）
│       └── <issue>/                    # Issue 単位の成果物・状態ディレクトリ
└── .worktree/                          # 作業用 worktree 配置先（自己無視 .gitignore を生成）
```

### タスク一覧

| タスク名 | ファイル | 種別 | 主な入力 | 出力 / 副作用 |
| --- | --- | --- | --- | --- |
| `mdw:init` | `init.mts` | 決定論 | `--dry-run`, `--force` | `.mise/conf.d/mdw.toml`, `.mdw/.gitignore`, `.mdw/models.env` 配置と環境診断 |
| `mdw:check` | `check.mts` | 決定論 | 任意で役割指定 | AI CLI・`gh`・`git`・設定値の疎通／認証確認 |
| `mdw:intent` | `intent.mts` | 決定論 | なし | `docs/intent.md` 更新手順を標準出力へ返す |
| `mdw:interview` | `interview.mts` | 対話 / 出力 | `--prompt` | 壁打ちプロンプト出力、または対話 CLI 起動 |
| `mdw:issue:new` | `issue/new.mts` | 対話 / 出力 | `--prompt`, テーマ文 | 壁打ちプロンプト出力、合意後に `gh issue create`（`mdw:issue:done` 付与） |
| `mdw:worktree` | `worktree.mts` | 決定論 | `--issue`, `--branch`, `--base` | `.worktree/` 作成、セットアップ実行、`state.json` へ `worktreePath` 記録 |
| `mdw:implement` | `implement.mts` | AI 推論 | `--issue`, `state.json` | worktree 内の実装・テスト実行、`worklog.md` 書込・更新 |
| `mdw:docs` | `docs.mts` | AI 推論 | `--issue`, `worklog.md` | 実装後の事実に基づくドキュメント更新（外す／差し替え可） |
| `mdw:evidence` | `evidence.mts` | AI（立証） | `--issue`, `shared-context.md`, テスト結果, `worklog.md` | `.mdw/runs/<issue>/evidence.md` 保存 |
| `mdw:pr` | `pr.mts` | 決定論 | `--issue`, `evidence.md`, `worklog.md` | commit / push、PR 作成・更新（根拠一式と作業メモを添付） |
| `mdw:review` | `review.mts` | AI 並列 | `--issue`, `shared-context.md`（作業メモ除外） | `.mdw/runs/<issue>/review.json` 保存（`done` / `ng`） |
| `mdw:adversarial` | `adversarial.mts` | AI（反証） | `--issue`, `shared-context.md`, `evidence.md`, `worklog.md` | `.mdw/runs/<issue>/adversarial.json` 保存、判定・理由を PR コメントへ投稿（`done` / `ng`） |
| `mdw:merge` | `merge.mts` | 決定論 | `--issue`, `--method` | 対象 PR のマージ実行 |
| `mdw:cleanup` | `cleanup.mts` | 決定論 | `--issue` / `<worktree>` | マージ済み確認後に worktree 削除（未マージ・未コミット時は停止） |
| `mdw:label` | `label.mts` | 決定論 | `--issue`, `--set` / `--wait` / `--clear-wait` | GitHub Issue の `mdw:*` ラベル更新（非 `mdw:` ラベルは保持） |
| `mdw:flow:auto` | `flow/auto.mts` | 合成フロー | `--issue`, `--from` | 標準ルートの順次・並列実行、`mdw:label` 更新、停止・再開制御 |

---

## 3. タスク間 I/O と成果物ストレージ

### 3.1 親リポジトリ root の解決

成果物ディレクトリを親リポジトリ側に置くため、どの worktree 内からタスクを実行しても同じ場所を参照できるよう、共通ヘルパー `resolveMdwRoot(cwd)` で親 root を解決する。

1. 環境変数 `MDW_ROOT` が指定されていれば、その絶対パスを最優先で使う。
2. 未指定時は `git worktree list --porcelain` を実行し、先頭に現れる `worktree <path>` を親リポジトリ root として採用する。
3. フォールバックとして `git rev-parse --git-common-dir` の戻り値を `cwd` 基準で解決し、その親ディレクトリ（`dirname(resolve(cwd, commonDir))`）を返す。

### 3.2 成果物配置（`.mdw/runs/<issue>/`）と `.gitignore` 二重ガード

すべての実行時成果物と状態ファイルは、worktree の外にある親リポジトリの `.mdw/runs/<issue>/` に配置する。

- **ブラインド性の物理確保**: `worklog.md` や `evidence.md` が worktree 内に存在しないため、`mdw:review` の AI CLI が worktree 内を探索しても作業メモを読みにくく、誤って `git add` / コミットされる事故も防げる。
- **書き込み境界**: AI CLI の書き込み先は対象 worktree 内のみとし、`.mdw/runs/<issue>/` へのファイル保存はすべて MDW（Node.js）本体が行う。
- **非侵襲な `.gitignore` 二重ガード**:
  1. `mdw:init` が配置する `.mdw/.gitignore` に `models.local.env` と `runs/` を記載する。
  2. 実行時に `.mdw/runs/` を作成する際、`.mdw/runs/.gitignore` にも `*` を自動生成する（自分自身ごと無視するため、ルート `.gitignore` を一切編集せずに `git status` をクリーンに保てる）。

### 3.3 `.mdw/runs/<issue>/` のファイル定義

| ファイル | 生成・更新元 | 主な参照先 | 内容 |
| --- | --- | --- | --- |
| `state.json` | ワークフロー / `worktree` / `pr` | ワークフロー / 各タスク | `issue`, `branch`, `base`, `worktreePath`, `prNumber`, `prUrl`, `rewriteCount`, `pausedAt`, `updatedAt` |
| `shared-context.md` | `context.mts`（`evidence` 開始前＝評価フェーズ直前にスナップショット生成） | `evidence` / `review` / `adversarial` | Layer 2 共有文脈（`docs/intent.md` + Issue 本文 + 共有 unified diff）。再生成されない限りバイト単位で不変 |
| `worklog.md` | `implement`（書込・更新） | `docs` / `evidence` / `pr` / `adversarial`（※ `review` 禁止） | 実装経緯、変更方針、設計判断、検証結果、書き直し履歴、妥協点・未確認事項 |
| `evidence.md` | `evidence`（立証役） | `pr` / `adversarial`（※ `review` 禁止） | 受け入れ条件との対応表、差分要約、テスト結果、更新済み `docs`、妥協点・未確認点 |
| `review.json` | `review`（並列集約） | ワークフロー / `implement`（`:ng` 差し戻し時） | 観点ごとの指摘一覧（`findings`）、`limitations`、`fileCoverage`、`verdict`（`done` / `ng`） |
| `adversarial.json` | `adversarial`（反証役） | ワークフロー / PR コメント投稿 / `implement`（`:ng` 差し戻し時） | 目的達成の反証結果、指摘または通過理由（`rationale`）、`verdict`（`done` / `ng`） |

### 3.4 共通 I/O 契約（`TaskResult`）

全タスクは、人間向けの進捗・診断ログを `stderr` へ出力し、機械可読な結果を `run()` の戻り値および単体実行時の `stdout` 統一 JSON として返す。

```ts
export type TaskStatus = "done" | "ng" | "wait";

export interface TaskResult<T = Record<string, unknown>> {
  task: string;          // 例: "mdw:review"
  status: TaskStatus;    // done: 完了 / ng: 差し戻し / wait: 人間へ停止・引き渡し
  reason?: string;       // ng や wait の理由（Issue コメント・ログに使用）
  data?: T;              // 次工程が必要とする最小限の構造化データ
}
```

CLI 単体実行時の終了コード規約は次のとおりとする（ワークフローから `import` した場合は戻り値の `status` で直接分岐する）。

| `status` / 状況 | 終了コード | 意味 |
| --- | --- | --- |
| `done` | `0` | 工程が正常完了 |
| `ng` | `10` | レビュー／敵対レビューで差し戻しが必要 |
| `wait` | `20` | 判断不能・非収束・条件未達により人間待ちへ停止 |
| 引数不正・未捕捉例外 | `1` | 実行エラー（ワークフロー内では捕捉し、`mdw:human:wait` 停止へ変換） |

### 3.5 ラベル操作の独立タスク（`mdw:label`）

各工程タスクは GitHub ラベルを直接更新しない。ラベルの状態遷移は決定論タスク `mdw:label` に閉じ込め、ワークフローから明示的に呼び出す。

- **`--set mdw:<stage>:<status>`**: Issue に付いている既存の `mdw:*` 進行ラベル（`mdw:human:wait` を除く）を削除し、指定した 1 つへ置換する。`mdw:` で始まらない通常ラベル（`bug`, `enhancement` 等）は保持する。
- **`--wait`**: 直前の `mdw:*` 進行ラベルを **残したまま** `mdw:human:wait` を追加貼りする（計 2 つ）。
- **`--clear-wait`**: `mdw:human:wait` のみを削除する（直前の進行ラベルは維持）。

---

## 4. ワークフロー合成と停止・再開ロジック

### 4.1 `mdw:flow:auto` の構成イメージ

ワークフローファイルを読めば、実行順・並列実行・ラベル更新・差し戻し先が一目で分かるように、各工程呼び出しの直前に役割コメントを並べて記述する。

```ts
// .mise/tasks/mdw/flow/auto.mts（構成イメージ）
export const STEPS = [
  "worktree",
  "implement",
  "docs",
  "evidence",
  "pr",
  "review",
  "adversarial",
  "merge",
  "cleanup",
] as const;

export async function run(options: FlowOptions) {
  // 起動時に mdw:human:wait が残っていれば安全のため自走せず終了する。
  const state = await prepareFlowState(options.issue);
  if (state.hasWaitLabel) return { task: "mdw:flow:auto", status: "wait", reason: "mdw:human:wait が付与されています" };

  // pausedAt がある場合は人間が wait を解除して再開したため、書き直し回数をリセットする。
  if (state.pausedAt) resetRewriteCount(state);

  // --from 指定または Issue の進行ラベルを STEPS と照合し、再開する工程位置を決める。
  let index = resolveStartIndex(STEPS, state.progressLabel, options.from);

  while (index < STEPS.length) {
    const step = STEPS[index];
    const result = await executeStep(step, state); // switch で各タスクの run() を明示呼び出し

    if (result.status === "wait") {
      // 直前の進行ラベルを残したまま mdw:human:wait を追加貼りし、到達工程と理由を Issue に記録する。
      await pauseWithHumanWait(state, step, result.reason);
      return result;
    }

    if (result.status === "ng") {
      // review / adversarial の :ng ラベルを更新する。
      await label.run({ issue: state.issue, set: toLabel(step, "ng") });
      // 安全弁の上限超過なら人間待ちへ停止し、上限内なら implement から根本的に書き直す。
      if (state.rewriteCount >= maxRewrites()) {
        await pauseWithHumanWait(state, step, `書き直し上限（${maxRewrites()} 回）に到達: ${result.reason ?? ""}`);
        return { task: "mdw:flow:auto", status: "wait", reason: "書き直し回数が上限に到達しました" };
      }
      state.rewriteCount += 1;
      saveState(state);
      index = STEPS.indexOf("implement");
      continue;
    }

    // 完了した工程の進行ラベルへ置換して次工程へ進む。
    await label.run({ issue: state.issue, set: toLabel(step, "done") });
    index += 1;
  }

  return { task: "mdw:flow:auto", status: "done", data: { issue: state.issue, prUrl: state.prUrl } };
}
```

> `executeStep` 内では各工程の直前にコメントを置き、`worktree.run(...)` → `implement.run(...)` → `docs.run(...)` → `evidence.run(...)` → `pr.run(...)` → `review.run(...)`（内部で `Promise.allSettled` 並列実行）→ `adversarial.run(...)` → `merge.run(...)` → `cleanup.run(...)` を明示的に呼び出す。

### 4.2 停止・再開フロー

```mermaid
flowchart TD
  START["起動: mdw:flow:auto --issue N"]
  CHK_WAIT{"mdw:human:wait あり?"}
  ABORT["自走せず安全終了（wait）"]
  CHK_PAUSE{"state.pausedAt あり?"}
  RESET["rewriteCount を 0 にリセット"]
  RESOLVE["進行ラベル / --from を STEPS と照合"]
  DONE_EXIT["全工程完了済みとして終了（done）"]
  EXEC["対象工程の run() を実行"]
  BRANCH{"戻り値 status"}
  LBL_DONE["mdw:label --set mdw:<step>:done"]
  NEXT{"次の工程あり?"}
  LBL_NG["mdw:label --set mdw:<step>:ng"]
  CHK_CAP{"rewriteCount >= MDW_MAX_REWRITES?"}
  INC["rewriteCount + 1 し implement へ戻す"]
  PAUSE["mdw:label --wait + pausedAt 保存 + Issue コメント"]

  START --> CHK_WAIT
  CHK_WAIT -->|"はい"| ABORT
  CHK_WAIT -->|"いいえ"| CHK_PAUSE
  CHK_PAUSE -->|"はい"| RESET
  CHK_PAUSE -->|"いいえ"| RESOLVE
  RESET --> RESOLVE
  RESOLVE -->|"cleanup:done"| DONE_EXIT
  RESOLVE -->|"開始工程あり"| EXEC
  EXEC --> BRANCH
  BRANCH -->|"done"| LBL_DONE
  LBL_DONE --> NEXT
  NEXT -->|"はい"| EXEC
  NEXT -->|"いいえ"| DONE_EXIT
  BRANCH -->|"ng"| LBL_NG
  LBL_NG --> CHK_CAP
  CHK_CAP -->|"いいえ"| INC
  INC --> EXEC
  CHK_CAP -->|"はい"| PAUSE
  BRANCH -->|"wait / 未捕捉例外"| PAUSE
```

### 4.3 停止・再開ルール詳細

| 起動時の状態（Issue ラベル / 引数） | 動作 |
| --- | --- |
| `mdw:human:wait` が付いている | 自走せず即座に `wait` 終了する（人間が論点を解消しラベルを外すまで再開しない）。 |
| `--from <step>` が指定されている | ラベル判定より優先して、指定した `<step>` から実行を開始する。 |
| `mdw:<step>:done` が `STEPS` に存在する | 該当 `<step>` の **次の工程** から再開する（`mdw:cleanup:done` なら完了済みとして終了）。 |
| `mdw:review:ng` または `mdw:adversarial:ng` | `implement` から再開し、指摘を踏まえて根本から書き直す。 |
| `mdw:issue:done` または `mdw:*` ラベルなし | `STEPS` の先頭（`worktree`）から開始する。 |
| `STEPS` にない進行ラベル（別フローの途中等） | 推測せず安全停止し、`--from <step>` の明示指定を促す。 |

- **ラベル命名の統一**: `toLabel(step, status)` は `STEPS` の各要素名をそのまま `mdw:<step>:<status>` へ対応付ける（例: `implement` → `mdw:implement:done`）。
- **`:ng` ループの安全弁**: 非収束時の無限ループ防止として `MDW_MAX_REWRITES`（既定 `3`）を持つ。上限到達時は `mdw:label --wait` と `state.json` への `pausedAt` 記録を行い、停止する。人間が `mdw:human:wait` を外して再開した際は `pausedAt` の存在を検知し、`rewriteCount = 0` にリセットして `pausedAt` を消去する。
- **停止時の Issue コメント記録**: `wait` 停止時は必ず「到達工程」「停止理由」「残論点（または参照すべき `.mdw/runs/<issue>/` ファイル名）」「再開手順（論点解消後に `mdw:human:wait` を外して再実行）」を Issue コメントへ投稿する。
- **プロジェクト別カスタマイズ（`docs` の除外・差し替え）**: `skip_docs` のような設定フラグは設けない。`docs/` を持たないプロジェクトや独自管理体系を持つプロジェクトでは、`flow/no-docs.mts`（`mdw:flow:no-docs`）のような別ワークフローファイルを用意し、`docs.run()` の呼び出しを外すか独自タスクへ差し替える。再開判定は各ワークフロー自身の `STEPS` 配列に照らすため、そのまま機能する。

---

## 5. プロンプト設計とプレフィックスキャッシュ最適化

### 5.1 3 層プロンプト構造

全 AI タスクのプロンプトはコードから外出しした Markdown で管理し、**Layer 1 → Layer 2 → Layer 3** の順で連結した単一テキストを標準入力（stdin）から AI CLI へ渡す。

```text
[Layer 1: 完全静的]
  .mise/tasks/mdw/prompts/common.md（全 AI タスク共通の行動規範・禁止事項）

[Layer 2: 同一変更内で不変の共有文脈（shared-context.md）]
  - docs/intent.md（存在する場合）
  - 対象 GitHub Issue 本文（受け入れ条件・testent）
  - 共有 unified diff（base...head）
  ※ 日時・UUID・実行回数などの変動文字列は一切含めない

[Layer 3: タスク／観点固有指示 ＋ 許可された動的入力]
  - タスク別プロンプト（並列レビューの場合は review/common.md + 各観点 .md）
  - 下表で許可された動的入力のみ
```

### 5.2 プレフィックスキャッシュ最大化の設計ポイント

並列レビューの観点別指示（`security.md` / `architecture.md` / `quality.md`）は Layer 1 や Layer 2 の前に置かず、**Layer 2 の後ろ（Layer 3 先頭）** に配置する。これにより、コード変更後の評価フェーズで発生する計 5 回の AI 呼び出し（`evidence` → `review` 3 並列 → `adversarial`）の間で、**Layer 1 + Layer 2 がバイト単位で完全一致**する。最もトークン量の大きい共有 diff までプレフィックスキャッシュが効き、`evidence` の実行が後続レビュー群のウォームアップにもなる。

> `implement` および `docs` はワークツリーを変更する前段タスクのため、`shared-context.md` は `docs` 完了後（`evidence` 開始前）に一度だけスナップショット生成して固定する。`:ng` で `implement` へ差し戻された場合は、次の `docs` 完了後にスナップショットを再生成する。

### 5.3 タスク別コンテキスト境界マトリクス

| タスク | Layer 2（`shared-context.md`） | Layer 3（指示 `.md`） | Layer 3 に渡す動的入力 | 禁止入力（非共有） | 出力先 |
| --- | --- | --- | --- | --- | --- |
| `implement` | `docs/intent.md` + Issue 本文（diff なし） | `implement.md` | 既存 `worklog.md`、`:ng` 時は `review.json` / `adversarial.json` | なし | worktree + `worklog.md` |
| `docs` | `docs/intent.md` + Issue 本文 + 実装直後 diff | `docs.md` | `worklog.md` | なし | worktree の対象 doc |
| `evidence` | 確定版 `shared-context.md` | `evidence.md` | テスト実行結果、`worklog.md` | なし | `evidence.md` |
| `review`（3 並列） | 確定版 `shared-context.md` | `review/common.md` + 各観点 `.md` | **なし** | **`worklog.md`、`evidence.md`** | `review.json` |
| `adversarial` | 確定版 `shared-context.md` | `adversarial.md` | `evidence.md`、`worklog.md` | なし | `adversarial.json` + PR コメント投稿 |

### 5.4 共有 diff サイズ上限

`shared-context.md` に埋め込む unified diff には上限 `MDW_DIFF_MAX_BYTES`（既定 `65536` バイト）を設ける。上限を超過した場合は変更ファイル一覧を先頭に残したうえで差分を切り詰め、切り詰めたファイル・範囲をメタ情報として Layer 3 に通知し、AI が `review.json` / `adversarial.json` の `limitations` に未確認範囲を記録できるようにする。

---

## 6. AI CLI 呼び出しと外部環境との境界

### 6.1 単一のフラット呼び出し（モード分岐なし）

外部サンドボックス＋worktree によって実行範囲が隔離されている前提のため、MDW 側では Write / Read-only の CLI フラグ分岐や独自コマンド許可リストを持たない。全 AI タスクは共通関数 `invokeAgent` を通じて、プロバイダ別の基本コマンド（または `MDW_*_CMD` で差し替えたコマンド）へ 3 層プロンプトを stdin で渡し、stdout のテキストを受け取る。

```ts
export interface InvokeAgentInput {
  role: "implement" | "docs" | "evidence" | "review" | "adversarial";
  subRole?: "security" | "architecture" | "quality";
  prompt: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutSeconds?: number;
}
```

| プロバイダ | 基本コマンド | コマンド差し替え環境変数（任意） | モデル指定フラグ | 追加引数環境変数（任意） |
| --- | --- | --- | --- | --- |
| `claude` | `claude -p` | `MDW_CLAUDE_CMD` | `--model <model>` | `MDW_CLAUDE_ARGS` |
| `codex` | `codex exec` | `MDW_CODEX_CMD` | `--model <model>` | `MDW_CODEX_ARGS` |
| `agy` | `agy --input-format stream-json --output-format stream-json` | `MDW_AGY_CMD` | `--model <model>` | `MDW_AGY_ARGS` |

- **コマンド解決優先度**: `MDW_<ROLE>_<SUBROLE>_CMD` > `MDW_<ROLE>_CMD` > `MDW_<PROVIDER>_CMD` > プロバイダ既定コマンド
- **引数組み立て順**: 解決したコマンド文字列（空白・クォートを考慮してトークン分割）の末尾に、`MODEL` 指定時の `--model <model>` と `MDW_<PROVIDER>_ARGS`（および任意で `MDW_<ROLE>_ARGS`）のトークンを追加する。`fnox proxy run --sandbox -- claude -p` のようなラッパー指定時も、末尾に追加された引数がそのまま対象 CLI へ渡る。
- **`shell: true` 禁止**: 分割済み配列 `[executable, ...args]` を `spawn(executable, args, { shell: false })` で直接起動し、シェル解釈によるコマンドインジェクションを防ぐ。
- **`agy` の標準入出力プロトコル**: `agy -p` はプロンプトを引数として受け取り stdin を読まないため、巨大な 3 層プロンプトを argv 長制限なしに渡せる `agy --input-format stream-json --output-format stream-json` を既定とする。`invokeAgent` が NDJSON `user` イベント送信と `result.response` 抽出を吸収する。

> 各 CLI の正確な非対話・自動承認フラグはバージョンによって変わるため、MDW 本体に固定のサンドボックス回避フラグを埋め込まず、環境固有フラグが必要な場合は `MDW_<PROVIDER>_ARGS`（空白区切り等）で外から注入できる逃げ道を設ける。インストール版の疎通可否は `mdw:check` で検証する。

### 6.2 フラットな役割別設定（`.mdw/models.env`）

難易度ティア（`low` / `medium` / `high`）や自動トリアージは設けない。`.mdw/models.env`（共有既定）と `.mdw/models.local.env`（個人上書き・Git 管理外）で、役割ごとの `PROVIDER` / `MODEL` / `BILLING`（および任意の `CMD` / `ARGS` / `EFFORT`）のみを管理する。

```dotenv
# .mdw/models.env（秘密情報は書かない）
MDW_DEFAULT_PROVIDER=claude
# MDW_DEFAULT_MODEL=            # 未指定なら CLI 側の既定モデルに委譲
MDW_DEFAULT_BILLING=subscription

# 役割別の上書き（必要な項目のみ指定）
# MDW_IMPLEMENT_PROVIDER=claude
# MDW_IMPLEMENT_MODEL=
# MDW_DOCS_PROVIDER=claude
# MDW_EVIDENCE_PROVIDER=claude
# MDW_REVIEW_PROVIDER=codex
# MDW_REVIEW_SECURITY_MODEL=
# MDW_ADVERSARIAL_PROVIDER=claude

# コマンド差し替え・追加引数（通常は .mdw/models.local.env に設定）
# MDW_CLAUDE_CMD="fnox proxy run --sandbox -- claude -p"
# MDW_IMPLEMENT_CMD=
# MDW_CLAUDE_ARGS=

# 実行時制御
MDW_MAX_REWRITES=3
MDW_DIFF_MAX_BYTES=65536
```

- **解決優先度（層）**: 実行時環境変数 > `.mdw/models.local.env` > `.mdw/models.env`
- **解決優先度（キー）**: `PROVIDER` / `MODEL` / `BILLING` は `MDW_<ROLE>_<SUBROLE>_<FIELD>` > `MDW_<ROLE>_<FIELD>` > `MDW_DEFAULT_<FIELD>`、`CMD` は `MDW_<ROLE>_<SUBROLE>_CMD` > `MDW_<ROLE>_CMD` > `MDW_<PROVIDER>_CMD` > プロバイダ既定コマンド
- `MODEL` 未指定時は `--model` フラグ自体を渡さず、各 CLI の既定モデルへ委譲する。

### 6.3 課金ガード（意図しない API 課金防止）

- **`BILLING=subscription`（既定）**: 子プロセスへ渡す環境変数から、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY` を明示的に削除して起動し、サブスク契約環境への API キー混入を防ぐ。
- **`BILLING=api`**: 対象プロバイダに対応する API キー環境変数が存在しない場合は、AI CLI を起動せずエラーで早期終了する。

### 6.4 外部サンドボックスとの接続範囲

- **推奨構成（`fnox exec` ＋ `MDW_*_CMD` による AI CLI 単位の隔離）**:
  - `.mdw/models.local.env` に `MDW_<PROVIDER>_CMD="fnox proxy run --sandbox -- <cli>"`（または役割別 `MDW_<ROLE>_CMD`）を設定し、実行時は `fnox exec -- mise run mdw:flow:auto --issue 42` で起動する。
  - この構成により、MDW（Node.js）本体が親リポジトリ側の `.mdw/runs/<issue>/`・worktree 管理・`git` / `gh` 操作を担い、各 AI CLI の書き込み境界を **対象 worktree 内のみ** に限定できる（ブラインド性と機密隔離の両立）。
- **代替構成（コンテナ・VM 等で MDW 全体を隔離する場合）**:
  - コンテナや VM で MDW 全体を外から包む場合は、`MDW_*_CMD` を未指定のまま素の AI CLI を起動できる。この場合は環境内から親リポジトリ全体（`.git/`、`.worktree/`、`.mdw/runs/`）へアクセスできる必要がある。

---

## 7. 次フェーズの詳細化・検証項目

本設計書では全体アーキテクチャと境界を確定した。実装着手前〜実装時に、次の 5 点を詳細化・技術検証する。

1. **成果物テンプレートと JSON スキーマ**: `worklog.md`、`evidence.md`、`review.json`（`findings` / `limitations` / `fileCoverage` / `verdict`）、`adversarial.json`（`rationale` / `verdict`）の具体スキーマと必須フィールド定義。
2. **worktree ライフサイクル詳細**: `MDW_WORKTREE_SETUP_CMD` による依存セットアップ、失敗時に worktree を残す診断方針、`mdw:cleanup` で削除を許可する生成物パス（`MDW_WORKTREE_CLEANUP_IGNORED` 等）のルール。
3. **`fnox` + `age` 技術スパイク**: `fnox exec` と `MDW_<PROVIDER>_CMD="fnox proxy run --sandbox -- <cli>"` を組み合わせた構成における、macOS Keychain 遮断下でのサブスク認証 AI CLI・`gh` の動作検証、および各 CLI の非対話実行に必要な `MDW_<PROVIDER>_ARGS` 実例の確認。
4. **`mdw:init` / `mdw:check` の詳細仕様**: 初期化時の既存ファイル保護（非破壊・`--force` 挙動）と、各 AI CLI バージョン／認証／親 root 解決のチェック項目。
5. **事後確認向けの補助出力拡張**: PR 本文添付に加えて、将来的にショート動画などの確認用成果物を生成・添付するための拡張フック設計。
