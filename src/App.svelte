<script>
  import { onMount } from 'svelte';
  import { CharRain, stableLength, loudness } from './charRain.js';

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  // 止めるべきエラーと、その説明
  const ERRORS = {
    'not-allowed': 'マイクの使用が許可されていません。アドレスバー左のアイコンから許可してください。',
    'service-not-allowed': 'このブラウザでは音声認識サービスが使えません。Google Chrome か Edge で開いてください。',
    network: '音声認識サーバーに接続できません。Brave・Opera・Chromium などは非対応です。Google Chrome か Edge で開いてください。',
    'audio-capture': 'マイクが見つかりません。マイクの接続と OS の入力設定を確認してください。',
    'language-not-supported': '日本語の音声認識に対応していないブラウザです。',
  };

  let running = $state(false);
  let status = $state('待機中');
  let interim = $state('');
  let currentDb = $state(null);
  let volNote = $state('');

  let rec = null;
  let stream = null;
  let actx = null;
  let analyser = null;
  let buf = null;
  let raf = 0;

  /** 前の単語を落としてからの最大音量。単語ごとの文字の大きさに使う */
  let wmax = -Infinity;
  /** 今の文のうち、もう落とした文字数 */
  let dropped = 0;

  /** 文字を落とすキャンバス */
  let stage;
  /** @type {CharRain|null} */
  let rain = null;

  // 画面に出たら物理演算を始め、閉じるときに止める
  onMount(() => {
    rain = new CharRain(stage);
    return () => rain.destroy();
  });

  if (!SR) status = 'このブラウザは音声認識に未対応です(Google Chrome か Edge を使ってください)';
  else if (!window.isSecureContext)
    status = 'http://localhost か https で開いてください(IP アドレス指定だとマイクが使えません)';

  const fmt = (v) => (v == null ? '—' : v.toFixed(1));

  /** 音量メーターの長さ(0〜1)。文字の大きさと同じ基準で測る */
  let level = $derived(currentDb == null ? 0 : loudness(currentDb));

  /** タイトルの文字と、1文字ずつの色相と大きさ。隣どうしが似た色・大きさにならないよう並べる */
  const TITLE = [...'コエカタマリン'];
  const TITLE_HUES = [215, 5, 150, 40, 195, 340, 95];
  const TITLE_SIZES = [1.15, 0.85, 1.25, 0.9, 1.1, 0.8, 1.05];

  async function startVolume() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!running) {
        // 待っている間に止められた
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      actx = new AudioContext();
      await actx.resume();
      analyser = actx.createAnalyser();
      analyser.fftSize = 2048;
      buf = new Float32Array(analyser.fftSize);
      actx.createMediaStreamSource(stream).connect(analyser);
      volNote = '';
      tick();
    } catch {
      volNote = '(音量を測れませんでした)';
    }
  }

  function stopVolume() {
    cancelAnimationFrame(raf);
    stream?.getTracks().forEach((t) => t.stop());
    actx?.close();
    stream = actx = analyser = null;
    currentDb = null;
  }

  function tick() {
    if (!analyser) return;
    analyser.getFloatTimeDomainData(buf);
    let s = 0;
    for (const v of buf) s += v * v;
    const db = 20 * Math.log10(Math.sqrt(s / buf.length) || 1e-9);
    if (db > -70 && db > wmax) wmax = db;
    currentDb = db;
    raf = requestAnimationFrame(tick);
  }

  /**
   * 認識中のテキストから、単語の区切りが確定した部分を1文字ずつ落とす。
   * 文が確定したときは、残りの文字をすべて落とす。
   * @param {string} text 認識中または確定したテキスト
   * @param {boolean} final 文が確定したかどうか
   */
  function dropWords(text, final) {
    text = text.replace(/\s+/g, '');
    const end = final ? text.length : stableLength(text);
    if (end > dropped) {
      // 前の単語からこの単語までの最大音量で、文字の大きさを決める
      rain?.drop(text.slice(dropped, end), wmax > -Infinity ? wmax : null);
      wmax = -Infinity;
      dropped = end;
    }
    if (final) {
      dropped = 0;
      rain?.endPhrase();
    }
  }

  function start() {
    wmax = -Infinity;
    dropped = 0;
    rec = new SR();
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = true;

    let gotAudio = false;
    let emptyEnds = 0;
    let lastError = '';

    rec.onstart = () => {
      gotAudio = false;
    };
    rec.onaudiostart = () => {
      gotAudio = true;
      emptyEnds = 0;
      // 音声認識がマイクをつかんでから音量計測を始める(取り合い防止)
      if (!analyser && !stream) startVolume();
    };
    rec.onresult = (e) => {
      let it = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          dropWords(r[0].transcript, true);
        } else it += r[0].transcript;
      }
      interim = it;
      dropWords(it, false);
    };
    rec.onerror = (e) => {
      lastError = e.error + (e.message ? ` (${e.message})` : '');
      if (ERRORS[e.error]) {
        status = ERRORS[e.error];
        stop(false);
      }
    };
    // 無音などで自動終了したら少し待って再開する
    rec.onend = () => {
      if (!running) return;
      if (!gotAudio && ++emptyEnds >= 3) {
        status =
          '音声認識がマイク音声を受け取れずに止まりました' +
          (lastError ? `(エラー: ${lastError})` : '') +
          '。他のアプリやタブがマイクを使っていないか、Windows の「設定 > プライバシー > マイク」でブラウザが許可されているか、' +
          'Chrome の設定で正しいマイクが選ばれているか確認してください。';
        stop(false);
        return;
      }
      setTimeout(() => {
        if (running && rec) {
          try {
            rec.start();
          } catch {}
        }
      }, 300);
    };

    try {
      rec.start();
    } catch (e) {
      status = '音声認識を開始できませんでした: ' + (e?.message || e);
      return;
    }
    running = true;
    status = '認識中…話してください';
  }

  function stop(resetStatus = true) {
    running = false;
    if (interim) {
      // 確定前の文字も残す
      dropWords(interim, true);
      interim = '';
    }
    if (rec) {
      rec.onend = null;
      try {
        rec.stop();
      } catch {}
      rec = null;
    }
    stopVolume();
    if (resetStatus) status = '待機中';
  }

  function toggle() {
    running ? stop() : start();
  }

  /** 落ちている文字を消す */
  function clearAll() {
    dropped = 0;
    rain?.clear();
  }

  /** 文字入力欄の内容 */
  let typed = $state('');

  /**
   * 入力した文字を落とす。音量はないので中くらいの大きさにする。
   * @param {SubmitEvent} e フォームの送信イベント
   */
  function submitTyped(e) {
    e.preventDefault();
    const text = typed.trim();
    if (!text) return;
    rain?.drop(text, null);
    rain?.endPhrase();
    typed = '';
  }
</script>


<main>
  <header class="hero">
    <h1 aria-label="コエカタマリン">
      {#each TITLE as ch, i}<span style:--h={TITLE_HUES[i]} style:--s={TITLE_SIZES[i]} aria-hidden="true">{ch}</span>{/each}
    </h1>
  </header>

  <section class="panel" aria-label="操作">
    <div class="controls">
      <button class="mic" class:on={running} onclick={toggle} disabled={!SR} aria-pressed={running}>
        {#if running}
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" /></svg>
          とめる
        {:else}
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="9" y="3" width="6" height="11" rx="3" />
            <path d="M6 11a6 6 0 0 0 12 0M12 17v4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
          話しはじめる
        {/if}
      </button>
      <button class="ghost" onclick={clearAll}>リセット</button>
    </div>

    <p class="status" class:live={running}><span class="dot" aria-hidden="true"></span>{status}</p>

    <div class="meter">
      <span class="label">音量</span>
      <div class="track" role="meter" aria-label="音量" aria-valuemin="0" aria-valuemax="1" aria-valuenow={level}>
        <div class="fill" style:clip-path="inset(0 {(1 - level) * 100}% 0 0)"></div>
      </div>
      <span class="db">{fmt(currentDb)} dB</span>
    </div>
    {#if volNote}<p class="note">{volNote}</p>{/if}
  </section>

  <div class="stage">
    <canvas bind:this={stage} aria-label="話した文字が固まって落ちる表示"></canvas>
    <p class="interim" class:show={interim} aria-live="polite">{interim}</p>
  </div>

  <form class="typing" onsubmit={submitTyped}>
    <input bind:value={typed} placeholder="文字を入力して落とす" aria-label="落とす文字" />
    <button>落とす</button>
  </form>
</main>

<style>
  :global(:root) {
    color-scheme: light dark;
    --bg: #f6f3ee;
    --surface: #fffdf9;
    --ink: #1f1d1a;
    --muted: #6f6a62;
    --line: #e6e0d6;
    --accent: hsl(352 70% 52%);
    --voice: linear-gradient(90deg, hsl(220 75% 55%), hsl(150 60% 45%) 35%, hsl(45 90% 52%) 65%, hsl(0 75% 55%));
    --shadow: 0 1px 2px rgb(60 40 20 / 0.06), 0 8px 24px rgb(60 40 20 / 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :global(:root) {
      --bg: #16151a;
      --surface: #1f1e24;
      --ink: #f1eee9;
      --muted: #a29d96;
      --line: #2f2d35;
      --accent: hsl(352 75% 62%);
      --shadow: 0 1px 2px rgb(0 0 0 / 0.3), 0 8px 24px rgb(0 0 0 / 0.25);
    }
  }
  :global(body) {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 16px/1.7 'Hiragino Maru Gothic ProN', 'BIZ UDPGothic', 'Yu Gothic UI', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    max-width: 760px;
    margin: auto;
    padding: 48px 20px 64px;
    display: grid;
    gap: 20px;
  }

  /* 見出し。声の大きさの色(青→赤)をそのままタイトルに使う */
  .hero {
    text-align: center;
    margin-bottom: 4px;
  }
  h1 {
    margin: 0;
    font-family: 'Noto Sans JP', 'Yu Gothic UI', 'Hiragino Kaku Gothic ProN', Meiryo, system-ui, sans-serif;
    font-size: clamp(34px, 8vw, 56px);
    font-weight: 900;
    letter-spacing: 0.06em;
    line-height: 1.2;
    /* ロゴとして見せるので、ドラッグで選択されないようにする */
    -webkit-user-select: none;
    user-select: none;
  }
  /* 1文字ずつ色と大きさを変える */
  h1 span {
    color: hsl(var(--h) 75% 55%);
    font-size: calc(var(--s) * 1em);
  }

  .panel {
    background: var(--surface);
    border: 1px solid var(--line);
    padding: 20px;
    box-shadow: var(--shadow);
    display: grid;
    gap: 14px;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }
  button {
    font: inherit;
    font-weight: 700;
    min-height: 44px;
    padding: 8px 20px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--ink);
    cursor: pointer;
    transition: transform 0.15s, background-color 0.2s, box-shadow 0.2s;
  }
  button:hover:not(:disabled) {
    transform: translateY(-1px);
  }
  button:active:not(:disabled) {
    transform: translateY(0);
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  button:focus-visible,
  input:focus-visible {
    outline: 3px solid color-mix(in srgb, var(--accent) 45%, transparent);
    outline-offset: 2px;
  }
  .mic {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-height: 52px;
    padding: 10px 26px 10px 20px;
    background: var(--accent);
    border-color: transparent;
    color: #fff;
    box-shadow: 0 6px 18px color-mix(in srgb, var(--accent) 35%, transparent);
  }
  .mic svg {
    width: 22px;
    height: 22px;
    fill: currentColor;
  }
  /* 認識中は、ボタンのまわりに波紋を出す */
  .mic.on {
    background: var(--ink);
    color: var(--bg);
    animation: ripple 1.6s ease-out infinite;
  }
  @keyframes ripple {
    from {
      box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 50%, transparent);
    }
    to {
      box-shadow: 0 0 0 14px transparent;
    }
  }
  .ghost {
    background: transparent;
    color: var(--muted);
  }
  .ghost:hover {
    color: var(--ink);
  }

  .status {
    margin: 0;
    font-size: 14px;
    color: var(--muted);
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--line);
    transform: translateY(-1px);
  }
  .status.live {
    color: var(--ink);
  }
  .status.live .dot {
    background: hsl(150 60% 45%);
    animation: blink 1.2s ease-in-out infinite;
  }
  @keyframes blink {
    50% {
      opacity: 0.3;
    }
  }

  /* 音量メーター。文字の色と同じ青→赤のグラデーション */
  .meter {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 13px;
    color: var(--muted);
  }
  .track {
    flex: 1;
    height: 8px;
    background: var(--line);
    overflow: hidden;
  }
  .fill {
    height: 100%;
    /* 色の帯は固定して見える範囲だけ変える。大きい声ほど赤まで届く */
    background: var(--voice);
    transition: clip-path 0.08s linear;
  }
  .db {
    min-width: 5.5em;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .note {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }

  .typing {
    display: flex;
    gap: 6px;
    padding: 6px;
    background: var(--surface);
    border: 1px solid var(--line);
    box-shadow: var(--shadow);
  }
  .typing input {
    flex: 1;
    min-width: 0;
    font: inherit;
    min-height: 44px;
    padding: 8px 18px;
    border: 0;
    background: transparent;
    color: var(--ink);
  }
  .typing input::placeholder {
    color: var(--muted);
  }
  .typing button {
    background: var(--ink);
    color: var(--bg);
    border-color: transparent;
  }

  /* 文字が落ちる舞台。方眼紙のような点線で、置き場らしさを出す */
  .stage {
    position: relative;
    height: 460px;
    overflow: hidden;
    background:
      radial-gradient(circle, color-mix(in srgb, var(--muted) 22%, transparent) 1px, transparent 1.5px) 0 0 / 22px 22px,
      var(--surface);
    border: 1px solid var(--line);
    box-shadow: inset 0 -40px 60px -40px color-mix(in srgb, var(--muted) 25%, transparent), var(--shadow);
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  /* 話している途中の文字。舞台の上に字幕のように重ねる */
  .interim {
    position: absolute;
    left: 50%;
    top: 16px;
    max-width: calc(100% - 32px);
    margin: 0;
    padding: 6px 18px;
    translate: -50% 0;
    background: color-mix(in srgb, var(--ink) 82%, transparent);
    color: var(--bg);
    font-size: 18px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    opacity: 0;
    transform: translateY(-6px);
    transition: opacity 0.2s, transform 0.2s;
  }
  .interim.show {
    opacity: 1;
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .mic.on,
    .status.live .dot {
      animation: none;
    }
    button,
    .fill,
    .interim {
      transition: none;
    }
  }
</style>
