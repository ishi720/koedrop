import Matter from 'matter-js';

const { Engine, Bodies, Body, Composite } = Matter;

/** 画面に残しておく文字の上限。超えたら古いものから消す */
const MAX_CHARS = 200;

/** 文字を1つずつ落とす間隔(ミリ秒) */
const DROP_INTERVAL = 90;

/** 音量を文字の大きさに変えるときの範囲(dBFS) */
const DB_MIN = -50;
const DB_MAX = -15;

/** 文字の大きさの範囲(px) */
const FONT_MIN = 24;
const FONT_MAX = 40;

/** 文字の形を調べるときの、マス目の細かさ(文字の大きさに対する割合) */
const GRID = 1 / 10;

/** 壁と床の厚さ(px)。速く落ちた文字がすり抜けないように厚めにする */
const WALL = 200;

/** 日本語を単語に分ける。未対応のブラウザでは null */
const segmenter = Intl.Segmenter ? new Intl.Segmenter('ja', { granularity: 'word' }) : null;

/**
 * 認識途中のテキストのうち、単語の区切りが確定した部分の長さを返す。
 * 最後の単語はまだ伸びるかもしれないので含めない。
 * @param {string} text 認識途中のテキスト
 * @returns {number} 確定した部分の文字数
 */
export function stableLength(text) {
  if (!segmenter) return 0;
  let last = 0;
  for (const s of segmenter.segment(text)) last = s.index;
  return last;
}

/**
 * 音量(dBFS)を 0〜1 の強さに直す。測れていないときは中くらいにする。
 * @param {number|null} db 音量
 * @returns {number} 0(小さい)〜1(大きい)
 */
export function loudness(db) {
  if (db == null) return 0.4;
  return Math.min(1, Math.max(0, (db - DB_MIN) / (DB_MAX - DB_MIN)));
}

/**
 * 文字を描くときのフォント。
 * @param {number} size 文字の大きさ(px)
 * @returns {string}
 */
const fontOf = (size) => `900 ${size}px system-ui, sans-serif`;

/**
 * 文字を固めて見せるための縁取りの太さ。当たり判定もこの太さを含めた形で作る。
 * @param {number} size 文字の大きさ(px)
 * @returns {number}
 */
const strokeOf = (size) => size * 0.12;

/**
 * 話した文字を、その文字の形のまま物理演算でキャンバスに落とす。
 */
export class CharRain {
  /**
   * @param {HTMLCanvasElement} canvas 描画先のキャンバス
   */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.engine = Engine.create({ enableSleeping: true });
    this.walls = [];
    this.timers = [];
    this.nextAt = 0; // 次の文字を落とす時刻
    this.cursor = null; // 次の文字を落とす横位置
    this.shapes = new Map(); // 文字の形のキャッシュ
    this.sprites = new Map(); // 描いた文字の画像のキャッシュ
    this.raf = 0;
    this.last = 0;

    this.loop = this.loop.bind(this);

    // キャンバスの大きさが変わったら、解像度と壁の位置を合わせる
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
  }

  /**
   * 止まっていた描画と物理演算を動かし始める。すでに動いていれば何もしない。
   */
  wake() {
    if (this.raf) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this.loop);
  }

  /**
   * キャンバスの表示サイズに合わせて、解像度と床・左右の壁を作り直す。
   */
  resize() {
    const { canvas } = this;
    const dpr = window.devicePixelRatio || 1;
    this.w = canvas.clientWidth;
    this.h = canvas.clientHeight;
    canvas.width = Math.round(this.w * dpr);
    canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    Composite.remove(this.engine.world, this.walls);
    const opt = { isStatic: true, friction: 0.8 };
    const { w, h } = this;
    this.walls = [
      Bodies.rectangle(w / 2, h + WALL / 2, w + WALL * 2, WALL, opt), // 床
      Bodies.rectangle(-WALL / 2, h / 2 - h, WALL, h * 4, opt), // 左の壁
      Bodies.rectangle(w + WALL / 2, h / 2 - h, WALL, h * 4, opt), // 右の壁
    ];
    Composite.add(this.engine.world, this.walls);
    // 寝ている文字も、床が動いたら起こす
    for (const b of this.chars()) Matter.Sleeping.set(b, false);
    // 解像度を変えるとキャンバスが消えるので、描き直す
    this.wake();
  }

  /**
   * 文字の形を、マス目に分けた長方形の集まりとして求める。
   * 塗られているマスを横につなげて、1行ごとに長方形にする。
   * @param {string} ch 文字
   * @param {number} size 文字の大きさ(px)
   * @returns {{x:number, y:number, w:number, h:number}[]} 文字の中心を原点とした長方形
   */
  shapeOf(ch, size) {
    const key = ch + size;
    if (this.shapes.has(key)) return this.shapes.get(key);

    // 文字を、描くときと同じ縁取りつきで小さなキャンバスに描く
    const box = Math.ceil(size * 1.5);
    const off = new OffscreenCanvas(box, box);
    const c = off.getContext('2d', { willReadFrequently: true });
    c.font = fontOf(size);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.lineJoin = 'round';
    c.lineWidth = strokeOf(size);
    c.strokeText(ch, box / 2, box / 2);
    c.fillText(ch, box / 2, box / 2);
    const data = c.getImageData(0, 0, box, box).data;

    // マスの中の塗られた割合が3割を超えたら、そのマスを文字の一部とみなす
    const cell = Math.max(3, Math.round(size * GRID));
    const cols = Math.floor(box / cell);
    const filled = (cx, cy) => {
      let n = 0;
      for (let y = cy * cell; y < (cy + 1) * cell; y++)
        for (let x = cx * cell; x < (cx + 1) * cell; x++) if (data[(y * box + x) * 4 + 3] > 128) n++;
      return n > cell * cell * 0.3;
    };

    const rects = [];
    for (let cy = 0; cy < cols; cy++) {
      let start = -1;
      for (let cx = 0; cx <= cols; cx++) {
        const on = cx < cols && filled(cx, cy);
        if (on && start < 0) start = cx;
        if (!on && start >= 0) {
          rects.push({ x: (start + cx) / 2 * cell - box / 2, y: (cy + 0.5) * cell - box / 2, w: (cx - start) * cell, h: cell });
          start = -1;
        }
      }
    }
    this.shapes.set(key, rects);
    return rects;
  }

  /**
   * 文字を順番待ちに入れて、1文字ずつ落とす。
   * @param {string} text 落とす文字列
   * @param {number|null} db その言葉を話していた間の最大音量(dBFS)
   */
  drop(text, db) {
    const k = loudness(db);
    // キャッシュが効くように、大きさは2px刻みにする
    const size = Math.round((FONT_MIN + (FONT_MAX - FONT_MIN) * k) / 2) * 2;
    // 小さい声は青、大きい声は赤にする
    const hue = Math.round(220 - 220 * k);

    for (const ch of text) {
      if (/\s/.test(ch)) continue;
      // 文の続きは右隣に落とし、右端まで来たら左端に戻す
      if (this.cursor == null || this.cursor + size > this.w) this.cursor = Math.random() * Math.min(80, this.w / 4);
      const x = this.cursor + size / 2;
      this.cursor += size * 0.9;

      const now = performance.now();
      this.nextAt = Math.max(this.nextAt, now) + DROP_INTERVAL;
      this.timers.push(setTimeout(() => this.addChar(ch, x, size, hue), this.nextAt - now));
    }
  }

  /**
   * 文が終わったら、次の文は新しい位置から落とす。
   */
  endPhrase() {
    this.cursor = null;
  }

  /**
   * 文字の形をした物体を1つ作って、画面の上から落とす。
   * @param {string} ch 文字
   * @param {number} x 横の中心位置
   * @param {number} size 文字の大きさ(px)
   * @param {number} hue 文字の色相
   */
  addChar(ch, x, size, hue) {
    const rects = this.shapeOf(ch, size);
    if (!rects.length) return; // 形のない文字は落とさない

    // 画面の上端から見切れないよう、文字全体がキャンバスに収まる位置から落とす
    const y = size;
    const parts = rects.map((r) => Bodies.rectangle(x + r.x, y + r.y, r.w, r.h));
    const body = Body.create({ parts, friction: 0.6, restitution: 0.1 });
    Body.setDensity(body, 0.002);

    // 物体の位置は重心なので、文字の中心とのずれを覚えておいて描くときに使う
    body.plugin.char = { ch, size, hue, dx: x - body.position.x, dy: y - body.position.y };
    Body.setAngle(body, (Math.random() - 0.5) * 0.4);
    Composite.add(this.engine.world, body);
    this.wake();

    // 多くなりすぎたら古い文字から消す
    const chars = this.chars();
    if (chars.length > MAX_CHARS) {
      Composite.remove(this.engine.world, chars.slice(0, chars.length - MAX_CHARS));
      // 下の文字が消えても上の文字が浮いたままにならないよう、止まっている文字を起こす
      for (const c of chars) Matter.Sleeping.set(c, false);
    }
  }

  /**
   * 文字の物体だけを、追加した順に返す。
   * @returns {Matter.Body[]}
   */
  chars() {
    return Composite.allBodies(this.engine.world).filter((b) => b.plugin.char);
  }

  /**
   * 物理演算を1ステップ進めて、文字を描く。
   * @param {number} t requestAnimationFrame の時刻
   */
  loop(t) {
    // タブが裏にあった後などに一気に進まないよう、1回に進める時間を抑える
    const dt = Math.min(t - (this.last || t), 1000 / 30) || 1000 / 60;
    this.last = t;
    Engine.update(this.engine, dt);
    this.draw();
    // 動いている文字がなくなったら、次に文字が来るまで休む。開いているだけで重くならないようにする
    this.raf = this.chars().some((b) => !b.isSleeping) ? requestAnimationFrame(this.loop) : 0;
  }

  /**
   * 固まった文字の画像を作る。毎フレーム文字を描くと重いので、一度描いたものを使い回す。
   * 濃い色の縁取りと、右下にずらした影で厚みを出す。
   * @param {string} ch 文字
   * @param {number} size 文字の大きさ(px)
   * @param {number} hue 文字の色相
   * @returns {OffscreenCanvas} 文字の中心が画像の中心になる画像
   */
  spriteOf(ch, size, hue) {
    const dpr = window.devicePixelRatio || 1;
    const key = `${ch}${size}/${hue}/${dpr}`;
    if (this.sprites.has(key)) return this.sprites.get(key);

    const box = Math.ceil(size * 1.5);
    const off = new OffscreenCanvas(Math.ceil(box * dpr), Math.ceil(box * dpr));
    const c = off.getContext('2d');
    c.scale(dpr, dpr);
    c.translate(box / 2, box / 2);
    c.font = fontOf(size);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.lineJoin = 'round';
    c.lineWidth = strokeOf(size);
    c.fillStyle = c.strokeStyle = `hsl(${hue} 60% 25%)`;
    c.strokeText(ch, size * 0.04, size * 0.06);
    c.fillText(ch, size * 0.04, size * 0.06);
    c.strokeStyle = `hsl(${hue} 65% 38%)`;
    c.strokeText(ch, 0, 0);
    c.fillStyle = `hsl(${hue} 75% 55%)`;
    c.fillText(ch, 0, 0);
    off.box = box;
    this.sprites.set(key, off);
    return off;
  }

  /**
   * すべての文字を、物理演算の位置と角度で描く。
   */
  draw() {
    const { ctx } = this;
    ctx.clearRect(0, 0, this.w, this.h);
    for (const b of this.chars()) {
      const { ch, size, hue, dx, dy } = b.plugin.char;
      const img = this.spriteOf(ch, size, hue);
      ctx.save();
      ctx.translate(b.position.x, b.position.y);
      ctx.rotate(b.angle);
      ctx.drawImage(img, dx - img.box / 2, dy - img.box / 2, img.box, img.box);
      ctx.restore();
    }
  }

  /**
   * 落ちている文字と、順番待ちの文字をすべて消す。
   */
  clear() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.nextAt = 0;
    this.cursor = null;
    Composite.remove(this.engine.world, this.chars());
    // 消えた文字の跡を描き直す
    this.wake();
  }

  /**
   * 描画と物理演算を止めて、後片付けをする。
   */
  destroy() {
    this.clear();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.observer.disconnect();
    Engine.clear(this.engine);
  }
}
