'use strict';
// インターホン留守応答 段階 1：SwitchBot ボットを Web Bluetooth で押す試験。段階 2：呼び出し音を聞く（chime.js）。段階 3：応答して声を出す。
// 仕様は 設計書.md 5.4。

const APP_VER = '2026-12-15-5';

// SwitchBot ボット（WoHand）の BLE
const SB_SERVICE = 'cba20d00-224d-11e6-9fb8-0002a5d5c51b';
const SB_TX = 'cba20002-224d-11e6-9fb8-0002a5d5c51b'; // 書き込み
const SB_RX = 'cba20003-224d-11e6-9fb8-0002a5d5c51b'; // 返事（通知）
const CMD_PRESS = new Uint8Array([0x57, 0x01, 0x00]);  // 押す

const REPLY_WAIT_MS = 3000;   // 返事を待つ時間
const CONNECT_TRIES = 3;      // つなぐのを試す回数
const IDLE_CLOSE_MS = 5000;   // 押したあと、つないだままにする時間（ハブも使えるように切る）

// ---- 記録 ----
const logEl = document.getElementById('log');
function log(msg, cls) {
  const li = document.createElement('li');
  const t = new Date().toLocaleTimeString('ja-JP');
  li.textContent = `${t}　${msg}`;
  if (cls) li.className = cls;
  logEl.prepend(li);
  while (logEl.children.length > 200) logEl.lastChild.remove();
}

// ---- ボット 1 台分 ----
class Bot {
  constructor(key, label) {
    this.key = key;
    this.label = label;
    this.device = null;
    this.tx = null;
    this.rx = null;
    this.waiter = null;
    this.idleTimer = null;
    this.busy = false;
  }

  get name() {
    return this.device ? (this.device.name || '名前なし') : '';
  }

  async pick(showAll) {
    // ボットは広告に名前を載せないことが多いので、SwitchBot の会社番号（0x0969）と
    // サービスデータ（新しい 0xfd3d・古い 0x0d00）でも絞り込む。
    const base = [{ services: [SB_SERVICE] }, { namePrefix: 'WoHand' },
                  { manufacturerData: [{ companyIdentifier: 0x0969 }] }];
    const withSvcData = base.concat([{ serviceData: [{ service: 0xfd3d }] },
                                     { serviceData: [{ service: 0x0d00 }] }]);
    let dev;
    if (showAll) {
      dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [SB_SERVICE] });
    } else {
      try {
        dev = await navigator.bluetooth.requestDevice({ filters: withSvcData, optionalServices: [SB_SERVICE] });
      } catch (e) {
        // serviceData の絞り込みが使えない古い Chrome では外して選び直す
        if (e.name !== 'TypeError') throw e;
        dev = await navigator.bluetooth.requestDevice({ filters: base, optionalServices: [SB_SERVICE] });
      }
    }
    if (this.device && this.device !== dev) this.close();
    this.device = dev;
    this.tx = this.rx = null;
    dev.addEventListener('gattserverdisconnected', () => {
      this.tx = this.rx = null;
    });
    localStorage.setItem('bot-name-' + this.key, this.name);
  }

  async connect() {
    if (this.device.gatt.connected && this.tx) return;
    // Windows などでは 1 回目の接続がよく失敗するので、少し待って 3 回までやり直す
    let server;
    for (let i = 1; ; i++) {
      try {
        server = await this.device.gatt.connect();
        if (i > 1) log(`${this.label}：${i} 回目でつながりました`);
        break;
      } catch (e) {
        if (i >= CONNECT_TRIES) throw e;
        log(`${this.label}：つなげませんでした（${i} 回目）。やり直します`);
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    const svc = await server.getPrimaryService(SB_SERVICE);
    this.tx = await svc.getCharacteristic(SB_TX);
    try {
      this.rx = await svc.getCharacteristic(SB_RX);
      this.rx.addEventListener('characteristicvaluechanged', (e) => {
        const v = new Uint8Array(e.target.value.buffer);
        if (this.waiter) { this.waiter(v); this.waiter = null; }
      });
      await this.rx.startNotifications();
    } catch (e) {
      this.rx = null; // 返事が読めなくても押すことはできる
    }
  }

  close() {
    clearTimeout(this.idleTimer);
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
    this.tx = this.rx = null;
  }

  // 押す。返事のコード（1 = 成功）か null（返事なし）を返す
  async press() {
    if (this.busy) throw new Error('前の操作が終わっていません');
    this.busy = true;
    clearTimeout(this.idleTimer);
    try {
      await this.connect();
      const reply = new Promise((resolve) => {
        this.waiter = resolve;
        setTimeout(() => { if (this.waiter === resolve) { this.waiter = null; resolve(null); } }, REPLY_WAIT_MS);
      });
      if (this.tx.properties.write) await this.tx.writeValueWithResponse(CMD_PRESS);
      else await this.tx.writeValueWithoutResponse(CMD_PRESS);
      const v = this.rx ? await reply : null;
      return v ? v[0] : null;
    } finally {
      this.busy = false;
      this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
    }
  }
}

const bots = {
  answer: new Bot('answer', 'ボット①〔応答〕'),
  unlock: new Bot('unlock', 'ボット②〔解錠〕'),
};

// ---- 画面 ----
function setState(section, text, cls) {
  const el = section.querySelector('.state');
  el.textContent = text;
  el.className = 'state' + (cls ? ' ' + cls : '');
}

function replyText(code) {
  if (code === null) return '返事なし（押せたかはボットで確かめてください）';
  if (code === 1) return '成功';
  return `失敗（返事のコード ${code}。ボットのパスワードや電池を確かめてください）`;
}

function setup() {
  document.getElementById('ver').textContent = `（版 ${APP_VER}）`;

  if (!('bluetooth' in navigator)) {
    document.getElementById('noBt').hidden = false;
  }

  document.querySelectorAll('section.bot').forEach((section) => {
    const bot = bots[section.dataset.bot];
    const pickBtn = section.querySelector('.pick');
    const pressBtn = section.querySelector('.press');

    const last = localStorage.getItem('bot-name-' + bot.key);
    if (last) setState(section, `前回は「${last}」を選びました。開くたびに選び直してください。`);

    pickBtn.addEventListener('click', async () => {
      if (!('bluetooth' in navigator)) return;
      try {
        await bot.pick(document.getElementById('showAll').checked);
        setState(section, `選びました：${bot.name}`, 'ok');
        pressBtn.disabled = false;
        log(`${bot.label} に「${bot.name}」を選びました`);
      } catch (e) {
        if (e.name === 'NotFoundError') return; // 選ぶ画面を閉じただけ
        setState(section, '選べませんでした', 'ng');
        log(`${bot.label} を選べませんでした：${e.message}`, 'ng');
      }
    });

    pressBtn.addEventListener('click', () => pressBot(section.dataset.bot));
  });

  setupChime();
  setupAnswer();
  log(`ページを開きました（版 ${APP_VER}）`);
}

// ボットを押して、結果を画面と記録に出す。押せたら true
async function pressBot(key) {
  const bot = bots[key];
  const section = document.querySelector(`section.bot[data-bot="${key}"]`);
  const pressBtn = section.querySelector('.press');
  if (!bot.device) { log(`${bot.label} はまだ選んでいないので押せません`, 'ng'); return false; }
  pressBtn.disabled = true;
  setState(section, 'つないで押しています…');
  const t0 = performance.now();
  try {
    const code = await bot.press();
    const ms = Math.round(performance.now() - t0);
    const ok = code === 1 || code === null;
    setState(section, `${replyText(code)}（${ms} ミリ秒）`, ok ? 'ok' : 'ng');
    log(`${bot.label}「${bot.name}」を押した：${replyText(code)}（${ms} ミリ秒）`, ok ? 'ok' : 'ng');
    return ok;
  } catch (e) {
    setState(section, `押せませんでした：${e.message}`, 'ng');
    log(`${bot.label}「${bot.name}」を押せませんでした：${e.message}`, 'ng');
    return false;
  } finally {
    pressBtn.disabled = false;
  }
}

// ---- 応答（段階 3） ----
// 呼び出し音を聞き取ったら、ボット①〔応答〕を押し、少し待って声を出す。
// 文言はこの端末の設定（localStorage）に置く。ここにあるのは最初に入れる見本（設計書 8 章）。
const ANSWER_KEY = 'intercom.answer';
const ANSWER_DEFAULT = {
  who: 'どちら様ですか',   // 応答したら最初に言うこと（見本）
  delay_sec: 1,            // 〔応答〕を押してから声を出すまで
  rate: 0.9,               // 話す速さ（1 がふつう）
  pitch: 1.0,              // 声の高さ
  volume: 1.0,             // 声の大きさ（0〜1。タブレットの音量も上げておく）
  hangup_sec: 0,           // 言い終えてから〔応答〕をもう一度押して切るまでの秒。0 なら押さない（親機の時間切れを待つ）
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadAnswerCfg() {
  try {
    const c = JSON.parse(localStorage.getItem(ANSWER_KEY));
    if (c && typeof c.who === 'string') return Object.assign({}, ANSWER_DEFAULT, c);
  } catch (e) { /* 壊れていたら見本 */ }
  return Object.assign({}, ANSWER_DEFAULT);
}

let answerCfg = loadAnswerCfg();
let answering = false;   // 応答の途中（その間の呼び出し音は無視する）

function jaVoice() {
  const vs = speechSynthesis.getVoices().filter((v) => /^ja/i.test(v.lang));
  return vs.find((v) => /google/i.test(v.name)) || vs.find((v) => v.localService) || vs[0] || null;
}
if ('speechSynthesis' in window) speechSynthesis.getVoices();  // 声の一覧を読み込ませておく

// 声を出す。言い終えたら（または 20 秒たったら）終わる
function speak(text) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) { log('この端末は読み上げが使えません', 'ng'); resolve(false); return; }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ja-JP';
    const v = jaVoice();
    if (v) u.voice = v;
    u.rate = Number(answerCfg.rate) || 1;
    u.pitch = Number(answerCfg.pitch) || 1;
    u.volume = Math.min(1, Math.max(0, Number(answerCfg.volume ?? 1)));
    let done = false;
    const end = (ok) => { if (!done) { done = true; resolve(ok); } };
    u.onend = () => end(true);
    u.onerror = (e) => { log(`声を出せませんでした：${e.error}`, 'ng'); end(false); };
    setTimeout(() => end(true), 20000);
    speechSynthesis.speak(u);
  });
}

// 応答の流れ。press=false なら声だけ
async function runAnswer(reason, press = true) {
  if (answering) { log(`${reason}：応答の途中なので無視しました`); return; }
  answering = true;
  const st = document.getElementById('anState');
  const t0 = performance.now();
  const sec = () => ((performance.now() - t0) / 1000).toFixed(1);
  try {
    log(`応答を始めます（${reason}）`, 'ok');
    if (press) {
      setState(st.parentElement, '〔応答〕を押しています…');
      if (!(await pressBot('answer'))) {
        setState(st.parentElement, '〔応答〕を押せなかったので、やめました', 'ng');
        log('〔応答〕を押せなかったので、応答をやめました', 'ng');
        return;
      }
    }
    await sleep((Number(answerCfg.delay_sec) || 0) * 1000);
    setState(st.parentElement, `「${answerCfg.who}」と言っています…`);
    log(`「${answerCfg.who}」と言います（${sec()} 秒）`);
    await speak(answerCfg.who);
    log(`言い終えました（${sec()} 秒）`);
    const h = Number(answerCfg.hangup_sec) || 0;
    if (press && h > 0) {
      setState(st.parentElement, `${h} 秒後に〔応答〕を押して切ります…`);
      await sleep(h * 1000);
      await pressBot('answer');
      log(`〔応答〕をもう一度押して切りました（${sec()} 秒）`);
    }
    setState(st.parentElement, `応答しました（${sec()} 秒）`, 'ok');
  } finally {
    answering = false;
  }
}

function setupAnswer() {
  const $ = (id) => document.getElementById(id);
  const showCfg = () => { $('anCfg').value = JSON.stringify(answerCfg, null, 2); };
  showCfg();
  $('anSpeak').addEventListener('click', () => { if (!answering) speak(answerCfg.who); });
  $('anRun').addEventListener('click', () => runAnswer('「応答を試す」ボタン'));
  $('anSave').addEventListener('click', () => {
    try {
      const c = JSON.parse($('anCfg').value);
      if (typeof c.who !== 'string' || !c.who.trim()) throw new Error('who（最初に言うこと）を入れてください');
      answerCfg = Object.assign({}, ANSWER_DEFAULT, c);
      localStorage.setItem(ANSWER_KEY, JSON.stringify(answerCfg));
      showCfg();
      log('応答の設定を保存しました');
    } catch (e) {
      log(`応答の設定を保存できませんでした：${e.message}`, 'ng');
    }
  });
  $('anReset').addEventListener('click', () => {
    answerCfg = Object.assign({}, ANSWER_DEFAULT);
    localStorage.removeItem(ANSWER_KEY);
    showCfg();
    log('応答の設定を見本に戻しました');
  });
}

// ---- 呼び出し音（段階 2） ----
const CHIME_KEY = 'intercom.chime';

function loadChimeCfg() {
  try {
    const c = JSON.parse(localStorage.getItem(CHIME_KEY));
    if (c && Array.isArray(c.tones) && c.tones.length >= 2 && Array.isArray(c.gaps) && c.gaps.length === c.tones.length - 1) return c;
  } catch (e) { /* 壊れていたら初めの値 */ }
  return JSON.parse(JSON.stringify(CHIME_DEFAULT));
}

function setupChime() {
  const $ = (id) => document.getElementById(id);
  const sec = $('chime');
  const startBtn = $('chStart'), stopBtn = $('chStop');
  const tones = [...sec.querySelectorAll('.tone')];
  let cfg = loadChimeCfg();
  let listener = null;
  let count = 0;
  let wake = null;

  const showCfg = () => { $('chCfg').value = JSON.stringify(cfg, null, 2); };
  const showTones = () => tones.forEach((el, i) => {
    el.hidden = i >= cfg.tones.length;
    el.textContent = `${i + 1} 音目 ${Math.round(cfg.tones[i] || 0)} Hz`;
  });
  showCfg();
  showTones();

  const keepAwake = async () => {
    try { if ('wakeLock' in navigator && listener) wake = await navigator.wakeLock.request('screen'); } catch (e) { /* できなくても続ける */ }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && listener) keepAwake();
  });

  const onHit = (quiet) => {
    if (quiet) { log(`呼び出し音をまた聞き取りました（${CHIME_COOLDOWN_SEC} 秒以内なので反応しません）`); return; }
    count += 1;
    $('chCount').textContent = count;
    log('呼び出し音を聞き取りました', 'ok');
    sec.classList.add('hit');
    setTimeout(() => sec.classList.remove('hit'), 3000);
    if ($('chPress').checked) runAnswer('呼び出し音');
  };
  const onFrame = ({ f, ratio, lit, step }) => {
    tones.forEach((el, i) => {
      el.classList.toggle('on', !!lit[i]);
      el.classList.toggle('done', i < step);
    });
    $('chPeak').textContent = ratio > 5 ? `いちばん強い音：${f.toFixed(1)} Hz（とがり ${Math.round(ratio)}）` : 'いちばん強い音：―';
  };

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    // Chrome は、一度ボタンを押したときに声を出しておかないと、あとで自動では声を出せないことがある
    if ('speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
    try {
      listener = new ChimeListener(cfg, onHit, onFrame);
      await listener.start();
      const rate = listener.inRate === CH_RATE ? '' : `（マイク ${listener.inRate} Hz を 16000 Hz にそろえています）`;
      setState(sec, '聞いています' + rate, 'ok');
      log('呼び出し音を聞き始めました：' + cfg.tones.map((f) => `${f} Hz`).join(' → '));
      stopBtn.disabled = false;
      keepAwake();
    } catch (e) {
      listener = null;
      startBtn.disabled = false;
      setState(sec, `聞き始められませんでした：${e.message}`, 'ng');
      log(`呼び出し音を聞き始められませんでした：${e.name} ${e.message}`, 'ng');
    }
  });

  const stop = () => {
    if (listener) listener.stop();
    listener = null;
    if (wake) { wake.release().catch(() => {}); wake = null; }
    startBtn.disabled = false;
    stopBtn.disabled = true;
    tones.forEach((el) => el.classList.remove('on', 'done'));
    setState(sec, '止まっています');
  };
  stopBtn.addEventListener('click', () => { stop(); log('呼び出し音を聞くのを止めました'); });

  $('chTest').addEventListener('click', () => {
    playTestChime(cfg);
    log('試しの音を鳴らしました（チャイムに似せた音）');
  });

  $('chSave').addEventListener('click', () => {
    try {
      const c = JSON.parse($('chCfg').value);
      if (!Array.isArray(c.tones) || c.tones.length < 2 || !Array.isArray(c.gaps) || c.gaps.length !== c.tones.length - 1) {
        throw new Error('tones は 2 つ以上、gaps は tones より 1 つ少なくしてください');
      }
      cfg = c;
      localStorage.setItem(CHIME_KEY, JSON.stringify(cfg));
      showTones();
      if (listener) stop();
      log('呼び出し音の設定を保存しました。「聞き始める」で聞き直してください');
    } catch (e) {
      log(`設定を保存できませんでした：${e.message}`, 'ng');
    }
  });
  $('chReset').addEventListener('click', () => {
    cfg = JSON.parse(JSON.stringify(CHIME_DEFAULT));
    localStorage.removeItem(CHIME_KEY);
    showCfg();
    showTones();
    if (listener) stop();
    log('呼び出し音の設定を初めの値に戻しました');
  });
}

setup();
