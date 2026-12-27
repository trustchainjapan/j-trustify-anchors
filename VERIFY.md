# 確認の手順

このリポジトリの記録を確かめるための手順です。

確認は2段階に分かれています。**前半（手順1〜3）は、当社に頼らずに、どなたでも実行できます。** 後半（手順4〜5）は、実際の記録との照合が必要な場合のもので、当社から記録をお受け取りいただく必要があります。

## 用意するもの

下の例は、Linux（Ubuntu 24.04）の端末で、上から順に実行する形で書いています。ほかの環境では、同じ働きのコマンドに読み替えてください。前半では git・curl・Python を、後半では Node.js を使います。

```bash
sudo apt update
sudo apt install -y git curl python3-venv nodejs
git clone https://github.com/trustchainjapan/j-trustify-anchors anchor-check
cd anchor-check
```

---

## 前半：外部の記録が本物であることを確かめる

ここで確かめられるのは「**この要約値が、この日時より前に存在していた**」ことです。あとの「日付を比べる」とあわせて、後から作り直した値かどうかを見分ける手がかりになります。

### 手順1 — ペイロードファイルを取得する

[INDEX.md](INDEX.md) から、時刻記録の状態が「確定」の日付を選び、その日付のペイロードファイルを開きます。

**確かめたい記録ができた日の、すぐ後の日付を選んでください。** 新しい日付だけを確かめると、その間に記録が作り直されていても分かりません。

```bash
cat anchors/2026/12/2026-12-26.json
```

ファイルの中身は次の形の1行です（改行も余分な空白も含みません）。

```
{"chain":"verification_logs/v2","head_hash":"…","period_end":"…"}
```

| 項目 | 意味 |
|---|---|
| `chain` | 記録の連なりの識別子 |
| `head_hash` | その時点での連なりの最新の値 |
| `period_end` | この値を読み出した日時（UTC） |

### 手順2 — ペイロードの要約値を計算する

ファイルの中身をそのまま SHA-256 にかけ、[INDEX.md](INDEX.md) の同じ日付の行にある「ペイロードの sha256」と一致することを確認します。

```bash
sha256sum anchors/2026/12/2026-12-26.json
```

### 手順3 — 時刻の記録を確認する

同じ場所にある `.ots` ファイルが、そのペイロードファイルの時刻記録です。OpenTimestamps のクライアントで読みます。

```bash
python3 -m venv ots-env
./ots-env/bin/pip install opentimestamps-client
./ots-env/bin/ots --no-bitcoin verify anchors/2026/12/2026-12-26.json.ots
```

次のように表示されます。`NNNNNN` は Bitcoin のブロックの番号、`xxxx…` は、そのブロックにあるはずの値です。

```
Not checking Bitcoin attestation; Bitcoin disabled
To verify manually, check that Bitcoin block NNNNNN has merkleroot xxxx…
```

番号が2つ以上表示されることがあります（提出先が複数あり、それぞれ別のブロックに取り込まれるため）。そのときは、**いちばん小さい番号で確かめてください。** 後の番号では、日付が実際より遅く出ます。

**ここまででは、まだ確認は終わっていません。** 表示された値が、本当に Bitcoin のそのブロックにあるかを、次の「軽い道」か「重い道」で確かめます。

- `File does not match original!` と表示される場合は、ペイロードファイルと時刻記録が合っていません
- `Pending confirmation in Bitcoin blockchain` だけが表示される場合は、提出は済んでいるものの、Bitcoin に取り込まれる前の状態です。取り込まれるまでは、この手順では確かめられません。日次の更新が確定分に差し替えますので、翌日以降にもう一度お試しください

#### 軽い道 — 公開されている参照先で照らす（数分）

Bitcoin のブロックを見られる公開のサイトで、その番号のブロックの値（merkle root）と日付を見ます。`NNNNNN` は、上で表示された番号に置き換えてください。

```bash
BLOCK=NNNNNN
for SITE in https://blockstream.info https://mempool.space; do
  HASH=$(curl -s "$SITE/api/block-height/$BLOCK")
  curl -s "$SITE/api/block/$HASH" | python3 -c 'import json,sys,time; b=json.load(sys.stdin); print(b["merkle_root"], time.strftime("%Y-%m-%d", time.gmtime(b["timestamp"])))'
done
```

出た値が `xxxx…` と同じなら、**そのファイルが、出た日付のころには存在していた**ことが確認できます。続けて、下の「日付を比べる」に進んでください。

**この道は、その参照先が正しい値を返すことを信じる前提です。** 上の2つは、当社とは関係のない第三者のサイトです。1つだけで見るより、2つで同じ値になることを見るほうが確かです。

#### 重い道 — 手元の Bitcoin Core で照らす（数日）

参照先も信じずに確かめるには、ご自分の環境で Bitcoin Core を動かし、Bitcoin のデータをすべて取り込み終わってから、`--no-bitcoin` を付けずに実行します。

```
./ots-env/bin/ots verify anchors/2026/12/2026-12-26.json.ots
```

`Success! Bitcoin block NNNNNN attests existence as of YYYY-MM-DD` のように表示されれば確認できています。

**この道は、当社ではまだ実行していません。** 上の表示は、OpenTimestamps の説明によるものです。

**これは重い手順です。** bitcoin.org の案内では、最初に 700GB を超えるダウンロードと、少なくとも数日の時間がかかるとされています（保存する量は、設定で減らせます）。Bitcoin Core を動かしていない環境では、`Could not connect to Bitcoin node` と表示されて終わります。

#### 日付を比べる — いちばん大事な確認です

このリポジトリのファイルは当社が置いているので、ペイロードも時刻記録も、当社が差し替えることができます。**当社が変えられないのは、Bitcoin の側の日付だけです。** そこで、次の2つの日付を比べます。

- 手順1 で開いたペイロードの `period_end`（この値を読み出した日時・UTC）
- 「軽い道」か「重い道」で出た、Bitcoin のブロックの日付（UTC）

| ブロックの日付 | 分かること |
|---|---|
| `period_end` と同じ日か、次の日 | その値は、`period_end` のころに外部へ記録されたものです |
| `period_end` より何日も後 | **その値は、後から作られた疑いがあります。** 提出が遅れただけのこともありますが、どちらの場合も、言えるのは「ブロックの日付のころには存在していた」ことだけです |

---

## 後半：実際の記録と照合する

ここで確かめられるのは「**当社が示した記録が、外部に記録された値と整合している**」ことです。前半と組み合わせることで、記録が後から書き換えられていないことが確認できます。

この手順には、当社からお渡しするファイルが2つ必要です。**業務の記録なので、公開はしていません。** 当該のお取引の当事者（確認を発行したお客様、および確認にご回答いただいた取引先の方）からのご請求に応じて、確かめに必要な範囲の記録をお渡しします。

お渡しするのは、**その確認の最初の記録から、外部に値を記録したある日の、最後の記録まで**です。どの日付のペイロードまでお渡ししたかは、お渡しするときにお伝えします。**その日付が、確かめたい出来事（ご回答など）のすぐ後でないときは、すぐ後の日付のものをお求めください。** 後の日付だけで確かめると、その間に記録が作り直されていても分かりません。

| ファイル | 入っているもの |
|---|---|
| `chain-export.jsonl` | 出来事1件ごとの、番号・識別子・種類（発行・送信・開封・回答など）・日時と、短い付随情報。**間にある、ほかの確認の出来事も入ります**（後の記録の要約値が、前の記録を含めて計算されているため、外せません）。会社名・お名前・連絡先・依頼の文面は、どの出来事にも入っていません |
| `details.jsonl` | **その確認だけ**の内容（依頼の文面など）と、要約値の計算に混ぜたランダムな値 |

### 手順4 — ファイルを受け取る

`chain-export.jsonl` は1行1件で、各行は次の形です。

```json
{"seq":1,"canonical":"{…}","entry_hash":"…"}
```

`details.jsonl` は、内容のまとまりごとに1行です。

```json
{"name":"request_digest","canonical":"{…}"}
```

| `name` | 内容 |
|---|---|
| `request_digest` | 業務コード・確認の種類（`transaction_type`）・依頼の文面（`transaction_note`） |
| `issuer_digest` | 確認を発行した側の、お名前（`initiator_company`）・会社名（`initiator_org_name`）・メールアドレス |
| `recipient_digest` | 確認を受け取った側の、会社名・お名前・メールアドレス・電話番号。**発行したお客様にだけお渡しします**（お客様が登録された連絡先が入っているため） |

`canonical` は、要約値を計算したときの、そのままの文字列です。**この文字列をそのまま使ってください。** 一度 JSON として読み込んで書き出し直すと、環境によって文字の並びや表記が変わり、値が一致しなくなります。

### 手順5 — 計算し直して、照らす

お受け取りになった2つのファイルを、このリポジトリのフォルダに置いてから実行します。

```bash
# 記録の要約値とつながりを計算し直し、ペイロードの head_hash と、確認の内容の要約値に照らす
node -e '
const fs=require("fs"),c=require("crypto");
const sha=s=>c.createHash("sha256").update(Buffer.from(s,"utf8")).digest("hex");
const read=f=>fs.readFileSync(f,"utf8").split("\n").filter(Boolean).map(l=>JSON.parse(l));
const [rec,det,pay]=process.argv.slice(1);
const p=JSON.parse(fs.readFileSync(pay,"utf8"));
const rows=[];let prev=null,ng=0,at=null;
for(const e of read(rec)){
  const h=sha(e.canonical),o=JSON.parse(e.canonical),b=rows.at(-1);
  if(h!==e.entry_hash){console.log("不一致 seq="+o.seq);ng++;}
  if(b?o.prev_hash!==prev:o.seq==="1"&&o.prev_hash!==null){console.log("連結が切れている seq="+o.seq);ng++;}
  if(b&&BigInt(o.seq)!==BigInt(b.seq)+1n){console.log("番号が続いていない seq="+o.seq);ng++;}
  if(h===p.head_hash)at=o.seq;
  prev=h;rows.push(o);
}
console.log(ng===0?`連なり: ${rows[0].seq} 番から ${rows.at(-1).seq} 番まで、${rows.length} 件で一致`:`連なり: ${ng} 件の問題`);
console.log(at!==null?`外部の値: ${at} 番の記録と一致`:"外部の値: 一致しない（同じ値の記録が、受け取ったファイルにない）");
const meta=o=>JSON.parse(o.metadata||"{}");
for(const d of read(det)){
  const h=sha(d.canonical),hit=rows.filter(o=>meta(o)[d.name]===h);
  const all=hit.length?rows.filter(o=>o.code_id===hit[0].code_id&&meta(o)[d.name]):[];
  console.log(hit.length&&hit.length===all.length?`内容 ${d.name}: ${hit.map(o=>o.event_type+"（"+o.seq+" 番）").join("・")} と一致`:`内容 ${d.name}: 不一致`);
  for(const [k,v] of Object.entries(JSON.parse(d.canonical)))if(k!=="salt"&&k!=="kind")console.log("    "+k+": "+JSON.stringify(v));
}
' chain-export.jsonl details.jsonl anchors/2026/12/2026-12-26.json
```

次の4つがそろえば、確認は完了です。

1. 「連なり」が一致している
2. 「外部の値」が一致していて、手順3 で日付も合っている
3. 「内容」が、どれも一致している
4. **「内容」の下に出た字が、お手元の控え（確認のメールなど）と同じ**

これで、表示された範囲の記録と、発行のときと回答のときの確認の内容が、外部に記録した時点から書き換えられていないことが分かります。

「外部の値: 一致しない」と表示されたときは、お渡しのときにお伝えした日付のペイロードで試したかを、先に見てください。ほかの日付では、範囲が違うので一致しないことがあります。**お伝えした日付のペイロードでもこう表示されるときは、記録は外部の値と合っていません。**

「内容」が出ない・足りないときは、当社にお尋ねください。個人情報の消去のご依頼などで、すでに消した内容は、お渡しできません。

---

## 何が言えて、何が言えないか

この仕組みで確認できるのは、**外部に記録した時点までの記録と、発行のときと回答のときの確認の内容が、後から書き換えられていないこと**です。

確認できないこともあります。

- **記録された内容が事実かどうか**は、この仕組みでは分かりません。確かめられるのは「その内容がその時点で記録されていた」ことだけです。
- **誰が書いたか**は、この仕組みでは示せません。本人性を示すものではありません。
- **値が1つだけだったか**は、時刻の記録だけでは分かりません。当社が前もって、中身の違う値を2通り作り、両方に時刻の記録を付けておくことは、できてしまいます。当社以外の方が、このリポジトリの写しを早くから持っていれば、差し替えたときに、写しと食い違います。
- **お渡しした範囲より前のこと**は、確かめられません。前の記録が抜けていないか、書き換えられていないかは、お渡しした記録からは分かりません。
- **消した内容**は、確かめられません。消去のご依頼などで消したのか、当社がお出ししていないだけなのかも、要約値からは分かりません。
- **確認の有効期限と、画面やメールの決まった文**は、要約値の計算に入っていません。
- **連なりに入っているのは、確認の発行・送信・開封・回答などの、出来事の記録**です。規約への同意の記録と、当社の運営の操作の記録は入っていません。
- **接続元の IP アドレスと端末の情報**も、計算に入っていません。個人情報の消去のご依頼に応じられるようにするためです。
- **連なりを開始する前の記録**は対象外です。開始時点は [INDEX.md](INDEX.md) の「連なりの開始」に書いてあります。
- **まだ外部に記録していない分**（最後の更新より後の記録）は、次の更新まで、書き換えがあってもこの仕組みでは分かりません。更新は1日1回です。

正規形の作り方（項目・並び順・文字の扱い・日時の書式）は仕様として固定してあり、変更する場合は連なりの識別子を変えて別の連なりとして開始します。既存の記録を作り直すことはしません。

## お問い合わせ

- https://trustchainjapan.com
