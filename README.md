# TenkiTracker

高精度の天気・気圧トラッカー。マルチモデル予報のコンセンサス、AMeDAS実測によるバイアス補正、論文ベースの頭痛リスク予測、傘予報を1つのPWAにまとめたもの。

**アプリ:** https://moke-cloud.github.io/weather-tracker/

## 特徴

- **コンセンサス予報** — JMA MSM / ECMWF IFS / ICON / UKMO / GFS / GEM の6モデルを合成。直近7日の予報 (Open-Meteo Previous Runs API) と AMeDAS 実測を突き合わせ、モデルごとの偏りを引き、誤差の小さいモデルほど重くする。最新の実測との差も、先の時刻ほど弱めながら反映する。手法は過去データで比較して決めている (`npm run backtest`)
- **82メンバーアンサンブル** — ECMWF ENS 51 + NOAA GEFS 31。気圧の信頼帯 (P10-P90)・急降下確率・降水確率をメンバー分布から算出
- **頭痛リスク予測** — 6因子 (気圧変化率・絶対気圧・気温変化・湿度・前線通過・モデル不確実性) の論文ベース加重モデル。頭痛日記が5件以上たまると個人の感受性に合わせて重みを自動調整
- **傘予報** — 48時間の「いつからいつまで・どのレベルの傘が必要か」を時間帯レンジで表示
- **可用性** — APIはリトライ+タイムアウト付きで取得し、6モデル一括→個別モデル→最終取得キャッシュの順にフォールバック。1つのAPIが落ちてもアプリは動き続ける
- **PWA** — オフラインキャッシュ、頭痛リスクのバックグラウンド通知 (Chromium系)

## 公開API

計算結果 (47都道府県庁所在地のコンセンサス予報・頭痛リスク・傘予報) を静的JSONで公開しています。キー不要・CORS対応・定期更新 (GitHub Actions、約4時間ごと)。

```
https://moke-cloud.github.io/weather-tracker/api/v1/index.json
```

詳細は [API.md](./API.md) を参照。

## 開発

```bash
npm ci
npm run dev        # 開発サーバー
npm test           # ユニットテスト (vitest)
npm run build      # 型チェック + 本番ビルド + Service Worker ビルド
npm run build:api  # 公開API JSON生成 (dist/api/)
```

スタック: Vite 6 + React 19 + TypeScript + Tailwind CSS v4 + Recharts

## データソース

- [Open-Meteo](https://open-meteo.com/) — マルチモデル予報 (6モデル) / アンサンブル (ECMWF ENS + GEFS) / 大気質 (CC BY 4.0)
- 気象庁 AMeDAS — 10分間隔の実測値
