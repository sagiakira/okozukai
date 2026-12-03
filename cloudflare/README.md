# おこづかい帳(Cloudflare版)

家庭内版(1つ上のフォルダ)を Cloudflare Workers + D1 で動かすようにしたものです。PCの電源を切っていても使えます。
画面のファイル(`../public`)は家庭内版と共用です。

アドレス: <https://okozukai.homy-for-me.workers.dev>

## 合言葉の設定

端末ごとに最初の1回、家族の合言葉を入力します。合言葉が未設定の間は、誰も使えません。
このフォルダで次を実行して、12文字以上の合言葉を入力してください。

```
npx wrangler secret put FAMILY_CODE
```

合言葉を変えると、すべての端末で入力し直しになります(端末をなくした時はこれで締め出せます)。
合言葉はファイルに書いたり、GitHubに上げたりしないでください。

## 家庭内版との違い

- 自宅の外からもつながります。
- 日付は日本時間で数えます。
- データは Cloudflare に保存されます。**家庭内版のデータとは同期しません。** 公開後はこちらだけを使ってください。

## 変更を反映する

```
npm test
npm run deploy
```

`../public` や `../server.js` のルールを変えた時は、`src/worker.js` も合わせて直してから反映してください。

## バックアップと復元

D1 の Time Travel で、過去7日以内の状態に戻せます(無料プランの場合)。

```
npx wrangler d1 time-travel restore okozukai --timestamp=2026-12-03T21:00:00+09:00
```

手元に控えを残す時は `npx wrangler d1 export okozukai --remote --output=../data/cloud-backup.sql` を使います。
