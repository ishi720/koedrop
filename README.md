# コエカタマリン

話した言葉が一文字ずつ固まって、物理演算で落ちてきます。文字入力からも落とせます。

## 起動方法

```sh
npm install
npm run dev
```

## メモ

- 音声認識はブラウザの Web Speech API(`ja-JP`)を使っています。Chrome / Edge 推奨。
- 音量は dBFS(0 が最大、マイナスほど小さい)。マイクや OS の設定で値が変わります。
- マイクは `localhost` か HTTPS でしか使えません。
