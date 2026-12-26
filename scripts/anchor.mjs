/**
 * 日次アンカー処理
 *
 *   1. J-Trustify の chain_state から鎖の頭を読む
 *   2. 正規化JSON仕様 v2 §6 のペイロードを組み立てる（件数は入れない・2026-12-24 の追記）
 *   3. そのファイルを OpenTimestamps に提出して .ots 証明を得る
 *   4. 過去の未確定証明を upgrade する（calendar 証明 → Bitcoin 確定証明）
 *   5. INDEX.md を作り直す
 *
 * コミットは GitHub Actions 側で行う。
 *
 * ★ この処理は J-Trustify 本体に一切影響しない。
 *   データベースへは読み取りのみ。書き込みはこのリポジトリへのコミットだけ。
 *   ジョブが落ちても発行・回答・記録の追記は影響を受けない。
 *
 * ★ 記録の件数は公開しない（タハさんの決定 2026-12-24・s245）。
 *   ペイロード・INDEX.md・このログのどれにも出さない（公開のリポジトリでは、実行のログも誰でも読める）。
 *   DB からも、件数の列は読まない（0047 で、公開の鍵では読めなくなる）。
 *
 * ★ 変化が無くても毎日刻む。
 *   「変化があった日だけ刻む」方式だと、直近の記録を削除されても次の
 *   アンカーまで痕跡が残らない。同じ頭を毎日刻んでおけば「その日時点で
 *   頭が X だった」という主張が積み上がり、後からの削除や切り詰めが
 *   矛盾として現れる。
 *
 * ★ 時刻証明は OpenTimestamps 公式 CLI（ots）に任せる（2026-09-23 裁定・案C）。
 *   以前は npm の javascript-opentimestamps を使っていたが、上流が 2022年で更新が
 *   止まっており、依存（request / web3 / lodash 3 / elliptic 3 など）に critical を
 *   含む脆弱性が15件あった。公式 CLI は Python 実装で保守が続いており、
 *   requirements.txt で版もファイルのハッシュも固定してある。
 *
 * ★ npm 依存はゼロ。
 *   鎖の頭の読み取りも Supabase の REST を fetch で直接叩く（anon キー・読み取りのみ）。
 *   このリポジトリに node_modules は要らない。
 *
 * ★ 失敗は必ず人に届く形にする。
 *   次のものは処理を止めずに続けるが「要確認」として集め、最後に
 *   ANCHOR_ALERTS_FILE へ書き出す。ワークフローはコミットの後でこの
 *   ファイルを見てジョブを失敗させ、GitHub の失敗通知を飛ばす。
 *     - OpenTimestamps への提出失敗（当日分・遅れて提出した分）
 *     - 証明が未確定のまま PENDING_ALERT_HOURS（既定48時間）を超えたもの
 *     - アンカーの日付に空きがある（定期実行が止まっていた可能性）
 *   処理を止めないのは、ペイロードと INDEX.md を先にコミットして残すため。
 *   定期実行そのものが止まった場合は、このジョブは走らないので気づけない。
 *   それは別リポジトリの見張り（status/last-run.json の鮮度を見る）が拾う。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync,
} from "node:fs";
import { join } from "node:path";

const CHAIN = "verification_logs/v2";
const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const ANCHORS = join(ROOT, "anchors");
const LAST_RUN = join(ROOT, "status", "last-run.json");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const ALERTS_FILE = process.env.ANCHOR_ALERTS_FILE || "";
const PENDING_ALERT_HOURS = Number(process.env.PENDING_ALERT_HOURS || 48);
const OTS = process.env.OTS_BIN || "ots";

// --- 要確認の集約 -----------------------------------------------

const alerts = [];
function alert(msg) {
  alerts.push(msg);
  console.log(`  ⚠ 要確認: ${msg}`);
}

/** 集めた要確認を書き出す。ワークフローはこれが空でなければジョブを失敗させる。 */
function flushAlerts() {
  if (ALERTS_FILE) writeFileSync(ALERTS_FILE, alerts.map((a) => a + "\n").join(""), "utf8");
  if (process.env.GITHUB_STEP_SUMMARY) {
    const body = alerts.length
      ? `## ⚠ 要確認 ${alerts.length} 件\n\n${alerts.map((a) => `- ${a}`).join("\n")}\n`
      : "## 問題なし\n";
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, body, "utf8");
  }
}

/**
 * 最終実行の記録。刻むものが無い日も含め、正常に最後まで走った実行のたびに書く。
 * 別リポジトリの見張りはこのファイルの鮮度で「定期実行が止まっていないか」を見る。
 */
function writeLastRun(outcome) {
  mkdirSync(join(ROOT, "status"), { recursive: true });
  writeFileSync(
    LAST_RUN,
    JSON.stringify({ last_run_utc: new Date().toISOString(), outcome, alerts: alerts.length }, null, 2) + "\n",
    "utf8",
  );
}

// --- 正規化（仕様 S-1〜S-9。ペイロードは3キーすべて文字列） --------

function jsonEscape(s) {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (cp === 8) out += "\\b";
    else if (cp === 9) out += "\\t";
    else if (cp === 10) out += "\\n";
    else if (cp === 12) out += "\\f";
    else if (cp === 13) out += "\\r";
    else if (cp < 32) out += "\\u" + cp.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}

/** キーは UTF-16 コード単位の昇順（JS の文字列比較がそのまま該当） */
function canonicalObject(obj) {
  return (
    "{" +
    [...Object.keys(obj)]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => jsonEscape(k) + ":" + jsonEscape(obj[k]))
      .join(",") +
    "}"
  );
}

/** T-2: UTC・小数第6位固定・末尾 Z */
function nowUtcMicros() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` +
    `.${p(d.getUTCMilliseconds(), 3)}000Z`
  );
}

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

const retry = async (label, fn, times = 3) => {
  let lastErr;
  for (let i = 1; i <= times; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.log(`  ${label} 失敗 (${i}/${times}): ${e.message}`);
      if (i < times) await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
  throw lastErr;
};

// --- 自己診断（DB もネットワークも使わない）---------------------
//
// 正規化JSON仕様 v2（2026-12-24 追記: ペイロードから件数を外した）のテストベクタ V6 を再現できるかを確かめる。
// ペイロードの組み立てが仕様からずれると、刻んだ値の意味が失われる。
// CI で毎回走らせておけば、ずれたまま本番に出ることを防げる。
// 鎖の名前は CHAIN 定数から組み立てるので、定数と仕様のずれもここで検出できる。

if (process.argv.includes("--selftest")) {
  const V6_CANONICAL =
    '{"chain":"verification_logs/v2","head_hash":"d1362c4e4c1bbc66ff80caff8ab53d31123347fffcb818e446181a89d14de430","period_end":"2026-09-15T14:59:59.999999Z"}';
  const V6_SHA256 = "79e1d2e3836610fe6abd1b7c93f1ac5484ce0740c4d3ac133461cbe30b247fcc";

  const got = canonicalObject({
    chain: CHAIN,
    head_hash: "d1362c4e4c1bbc66ff80caff8ab53d31123347fffcb818e446181a89d14de430",
    period_end: "2026-09-15T14:59:59.999999Z",
  });
  const gotSha = sha256Hex(Buffer.from(got, "utf8"));

  const okCanon = got === V6_CANONICAL;
  const okSha = gotSha === V6_SHA256;

  console.log("=== 自己診断: 凍結テストベクタ V6 ===");
  console.log(`  正規形  : ${okCanon ? "✓ 一致" : "✗ 不一致"}`);
  if (!okCanon) {
    console.log(`    期待: ${V6_CANONICAL}`);
    console.log(`    実際: ${got}`);
  }
  console.log(`  SHA-256 : ${okSha ? "✓ 一致" : "✗ 不一致"}`);
  if (!okSha) {
    console.log(`    期待: ${V6_SHA256}`);
    console.log(`    実際: ${gotSha}`);
  }

  const nowStr = nowUtcMicros();
  const okTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(nowStr);
  console.log(`  時刻書式: ${okTime ? "✓" : "✗"} ${nowStr}`);

  process.exit(okCanon && okSha && okTime ? 0 : 1);
}

// --- OpenTimestamps 公式 CLI の呼び出し -------------------------

function runOts(args) {
  const r = spawnSync(OTS, args, { encoding: "utf8", timeout: 180000 });
  if (r.error) throw new Error(`ots を実行できません: ${r.error.message}`);
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** .ots の中身を数える。カレンダーの証明が何件あるか／Bitcoin で確定しているか。 */
function otsInfo(otsPath) {
  if (!existsSync(otsPath)) return { exists: false, pending: 0, confirmed: false };
  const { code, out } = runOts(["info", otsPath]);
  if (code !== 0) return { exists: true, unreadable: true, pending: 0, confirmed: false, out };
  return {
    exists: true,
    pending: (out.match(/PendingAttestation/g) ?? []).length,
    confirmed: /BitcoinBlockHeaderAttestation/.test(out),
    out,
  };
}

/**
 * 提出して、カレンダーの証明が1件以上入ったことを確かめる。入らなければ例外。
 * ★ 「提出した」だけでは足りない。証明が空の .ots が残ると、以後その日は
 *   再提出されないまま永久に未確定になる（旧実装で実際に起きうる状態だった）。
 */
function stampChecked(jsonPath) {
  const otsPath = `${jsonPath}.ots`;
  if (existsSync(otsPath)) unlinkSync(otsPath);
  const { code, out } = runOts(["stamp", jsonPath]);
  const info = otsInfo(otsPath);
  if (!info.exists || info.pending === 0) {
    if (existsSync(otsPath)) unlinkSync(otsPath); // 中身の無い証明は残さない
    const detail = out.trim().split("\n").slice(-3).join(" / ") || `終了コード ${code}`;
    throw new Error(`カレンダーからの証明が1つも得られませんでした（${detail}）`);
  }
  return info.pending;
}

/** 未確定の証明を確定証明に差し替える。ots が作るバックアップ(.bak)は残さない。 */
function upgrade(otsPath) {
  const before = otsInfo(otsPath);
  if (before.confirmed) return { changed: false, confirmed: true };
  const { out } = runOts(["upgrade", otsPath]);
  for (const bak of [`${otsPath}.bak`, `${otsPath}.ots.bak`]) {
    if (existsSync(bak)) unlinkSync(bak);
  }
  const after = otsInfo(otsPath);
  return { changed: after.confirmed && !before.confirmed, confirmed: after.confirmed, out };
}

/** ファイル名（YYYY-MM-DD.json）の日付と period_end から、ペイロードの時刻を得る。 */
function payloadTime(jsonPath, bytes) {
  try {
    const t = Date.parse(JSON.parse(bytes.toString("utf8")).period_end);
    if (!Number.isNaN(t)) return t;
  } catch {
    /* 壊れていてもファイル名で代用する */
  }
  const m = jsonPath.match(/(\d{4}-\d{2}-\d{2})\.json$/);
  return m ? Date.parse(`${m[1]}T00:00:00Z`) : Date.now();
}

/** anchors 配下の .json を列挙する */
function listAnchors() {
  const out = [];
  if (!existsSync(ANCHORS)) return out;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".json")) out.push(p);
    }
  };
  walk(ANCHORS);
  return out.sort();
}

// --- 1. 鎖の頭を読む -------------------------------------------

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("SUPABASE_URL / SUPABASE_ANON_KEY が設定されていません");
  process.exit(1);
}

console.log("=== 0. 道具の確認 ===");
{
  const v = runOts(["--version"]);
  if (v.code !== 0) {
    console.error(`OpenTimestamps CLI を実行できません: ${v.out.trim()}`);
    process.exit(1);
  }
  console.log(`  ${v.out.trim()}`);
}

console.log("\n=== 1. 鎖の頭を読む ===");

const state = await retry("chain_state の読み取り", async () => {
  const url = `${SUPABASE_URL.replace(/\/$/, "")}/rest/v1/chain_state?select=chain,started_at,head_hash&chain=eq.${encodeURIComponent(CHAIN)}`;
  const r = await fetch(url, {
    // 公開の鍵は apikey の見出しだけで送る（新しい型の公開の鍵 sb_publishable_… は JWT ではないので Authorization: Bearer に
    // 入れない・Supabase の公式の資料 api-keys の Known limitations・k 指示 11/26-⑩）。古い型の anon の鍵でも apikey だけで読める
    headers: { apikey: SUPABASE_ANON_KEY, Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const rows = await r.json();
  if (!Array.isArray(rows)) throw new Error("想定外の応答です");
  return rows[0] ?? null;
});

if (!state) {
  console.error(`chain_state に ${CHAIN} がありません`);
  process.exit(1);
}

console.log(`  開始    : ${state.started_at ?? "未開始"}`);
console.log(`  head_hash: ${state.head_hash ?? "—"}`);

if (!state.started_at || !state.head_hash) {
  console.log("\n鎖がまだ開始していないか、記録が1件もありません。刻むものがないので終了します。");
  writeLastRun("nothing_to_anchor");
  flushAlerts();
  process.exit(0);
}

// --- 2. ペイロードを組み立てる ---------------------------------

console.log("\n=== 2. ペイロード ===");
const periodEnd = nowUtcMicros();
const canonical = canonicalObject({
  chain: CHAIN,
  head_hash: state.head_hash,
  period_end: periodEnd,
});
const payload = Buffer.from(canonical, "utf8");
console.log(`  ${canonical}`);
console.log(`  SHA-256: ${sha256Hex(payload)}`);

const dateStr = periodEnd.slice(0, 10);
const [yy, mm] = dateStr.split("-");
const dir = join(ANCHORS, yy, mm);
const jsonPath = join(dir, `${dateStr}.json`);

// --- 3. 今日の分を刻む -----------------------------------------

console.log("\n=== 3. 今日の分 ===");
if (existsSync(jsonPath)) {
  console.log(`  ${dateStr} は既に存在します。上書きしません。`);
} else {
  // 前回のアンカーから日付が空いていないか（定期実行が止まっていた・飛んだ可能性）。
  // 記録に穴は開かない（翌日の頭が過去を含む）が、止まっていたこと自体は人が知るべき。
  const prev = listAnchors()
    .map((p) => p.match(/(\d{4}-\d{2}-\d{2})\.json$/)?.[1])
    .filter((d) => d && d < dateStr)
    .sort()
    .pop();
  if (prev) {
    const gapDays = Math.round((Date.parse(`${dateStr}T00:00:00Z`) - Date.parse(`${prev}T00:00:00Z`)) / 864e5);
    if (gapDays > 1) {
      alert(`前回のアンカー（${prev}）から ${gapDays} 日空いています。定期実行が止まっていた可能性があります`);
    }
  }

  mkdirSync(dir, { recursive: true });
  // ★ ファイルの中身は正規形そのもの（改行も付けない）。
  //   こうしておくと、刻んだ対象＝仕様のペイロードそのものになり、
  //   標準の ots ツールでそのまま検証できる。
  writeFileSync(jsonPath, payload);
  console.log(`  書き込み: anchors/${yy}/${mm}/${dateStr}.json (${payload.length} バイト)`);

  try {
    const n = await retry("OpenTimestamps への提出", async () => stampChecked(jsonPath));
    console.log(`  書き込み: ${dateStr}.json.ots（カレンダーの証明 ${n} 件）`);
  } catch (e) {
    // ★ 提出に失敗してもペイロードは残す。証明は翌日以降のジョブが取りに行く。
    //   ただし黙らない。要確認として集め、ジョブを失敗させて人に知らせる。
    console.log("    ペイロードは残してあります。証明は次回のジョブで取得を試みます。");
    alert(`${dateStr} 分を OpenTimestamps に提出できませんでした（${e.message}）`);
  }
}

// --- 4. 未確定の証明を upgrade する ------------------------------

console.log("\n=== 4. 未確定の証明を upgrade ===");

let upgraded = 0;
let stampedLate = 0;
let pending = 0;
let confirmed = 0;
const nowMs = Date.now();

for (const jp of listAnchors()) {
  const op = `${jp}.ots`;
  const bytes = readFileSync(jp);
  const name = jp.replace(ROOT, "");
  const ageHours = (nowMs - payloadTime(jp, bytes)) / 36e5;

  let info = otsInfo(op);
  if (info.exists && info.unreadable) {
    alert(`${name}.ots を読み取れません（ots info が失敗）`);
    pending++;
    continue;
  }
  // 既存の .ots が中身の無い証明なら、無いものとして扱う
  if (info.exists && info.pending === 0 && !info.confirmed) {
    console.log(`  ${name}: 証明が空なので提出し直します`);
    info = { exists: false };
  }

  if (!info.exists) {
    try {
      const n = await retry("遅れて提出", async () => stampChecked(jp));
      stampedLate++;
      console.log(`  ${name}: 証明が無かったので提出しました（カレンダーの証明 ${n} 件）`);
    } catch (e) {
      if (!jp.endsWith(`${dateStr}.json`)) alert(`${name} は証明が無く、提出し直しても失敗しました（${e.message}）`);
    }
    continue;
  }

  const up = upgrade(op);
  if (up.changed) {
    upgraded++;
    console.log(`  ${name}: 確定証明に差し替えました`);
  }
  if (up.confirmed) {
    confirmed++;
  } else {
    pending++;
    // ★ 通常は数時間〜1日で確定する。確定しないまま放置されるのは静かな失敗なので知らせる。
    if (ageHours > PENDING_ALERT_HOURS) {
      alert(`${name} が ${Math.floor(ageHours)} 時間たっても未確定のままです（基準 ${PENDING_ALERT_HOURS} 時間）`);
    }
  }
}

console.log(`  確定: ${confirmed} 件 / 未確定: ${pending} 件 / 今回差し替え: ${upgraded} 件 / 遅れて提出: ${stampedLate} 件`);

// --- 5. INDEX.md を作り直す ------------------------------------

console.log("\n=== 5. INDEX.md ===");

const rows = [];
for (const jp of listAnchors()) {
  const bytes = readFileSync(jp);
  const canon = bytes.toString("utf8");
  let headHash = "—";
  try {
    const o = JSON.parse(canon);
    headHash = o.head_hash ?? "—";
  } catch {
    /* 壊れていても一覧には出す */
  }
  const info = otsInfo(`${jp}.ots`);
  const status = !info.exists
    ? "証明なし"
    : info.unreadable
      ? "読み取り不能"
      : info.confirmed
        ? "確定"
        : info.pending > 0
          ? "未確定"
          : "証明なし";
  const rel = `anchors${jp.slice(ANCHORS.length)}`.replace(/\\/g, "/"); // リポジトリの名前にも「anchors」が入るので、字では探さない
  rows.push({ date: rel.slice(-15, -5), rel, headHash, sha: sha256Hex(bytes), status });
}
rows.reverse();

// 開始時点は README・VERIFY から参照する。表は新しい順なので「最初の行」では分からない（k 12/24-㉘ ■1）
const startedAt = `${new Date(state.started_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const index = `# 記録一覧

J-Trustify の記録の要約を、日次で外部の公開台帳に記録しています。
各行の \`sha256\` は、そのペイロードファイル自体のハッシュ値です。

確認の手順は [VERIFY.md](VERIFY.md) を参照してください。

連なりの開始: ${startedAt}（これより前の記録は対象外です）

全 ${rows.length} 日分

| 日付 (UTC) | 連なりの最新の値 (head_hash) | ペイロードの sha256 | 時刻記録の状態 |
|---|---|---|---|
${rows
  .map(
    (r) =>
      `| [${r.date}](${r.rel}) | \`${r.headHash}\` | \`${r.sha}\` | ${r.status} |`, // 値は全部の字を出す（VERIFY 手順2 で比べる）
  )
  .join("\n")}

「時刻記録の状態」が「未確定」の行は、提出済みで確定待ちの状態です。
日次の更新で、自動で確定分に差し替えます。
`;

writeFileSync(join(ROOT, "INDEX.md"), index, "utf8");
console.log(`  ${rows.length} 件で作り直しました`);

writeLastRun(alerts.length ? "anchored_with_alerts" : "anchored");
flushAlerts();

console.log(alerts.length ? `\n完了（要確認 ${alerts.length} 件。ジョブは失敗として報告されます）。` : "\n完了。");
