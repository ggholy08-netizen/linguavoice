// AI mentor (beta, paid): a live voice conversation with Gemini Live through our server.
// #/mentor. Screens: setup → live → summary. The paid key and the session rules stay on the server.
import { $, esc, AppError } from "../utils.js";
import { T, langName } from "../i18n.js";
import { store } from "../storage/settings.js";
import { BACKEND, fetchTimeout, api, postJSON } from "../net.js";
import { Recognition, missingFeatures } from "../speech/recognition.js";
import { Engine } from "../translation/translator.js";
import { pickLanguage, copyText } from "../ui/components.js";
import { toast } from "../ui/notifications.js";
import { MicStream, PcmPlayer } from "./live-audio.js";
import { L, UI, onUiLangSwitch } from "../i18n.js";

export const CROWN = '<svg class="crown-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8.5 7.5 12 12 5l4.5 7L21 8.5 19.2 18H4.8z" fill="currentColor"/><rect x="4.6" y="19" width="14.8" height="2.2" rx="1.1" fill="currentColor"/></svg>';

const M = {
  title: L("AI Ментор", "AI-ментор"),
  lead: L("Үйреніп жатқан тіліңізде ИИ-ментормен тікелей сөйлесіңіз: ол тыңдайды, жауап береді, қатеңізді түзетеді. Оны кез келген сәтте сөзін бөліп сөйлей бересіз.", "Разговаривайте с ИИ-ментором на изучаемом языке вживую: он слушает, отвечает и исправляет ошибки. Его можно перебить в любой момент."),
  beta: L("BETA · ақылы", "BETA · платно"),
  modes: {
    free: [L("Еркін әңгіме", "Свободный разговор"), L("Өзіңіз, мектеп, хобби туралы еркін сөйлесу", "Свободно о себе, школе, хобби")],
    correct: [L("Қатемді түзет", "Исправляй ошибки"), L("Әр сөйлемнен кейін ментор қатені түзетеді", "После каждой фразы ментор исправляет ошибки")],
    explain: [L("Сұрақ-жауап", "Вопрос-ответ"), L("Сөз, грамматика туралы сұраңыз — түсіндіреді", "Спрашивайте о словах и грамматике — объяснит")],
    exam: [L("Емтиханға дайындық", "Подготовка к экзамену"), L("Сөйлеу емтиханы сияқты сұрақтар мен кері байланыс", "Вопросы как на устном экзамене и разбор ответов")]
  },
  levels: { easy: L("Оңай", "Лёгкий"), medium: L("Орта", "Средний"), hard: L("Қиын", "Сложный") },
  state: { connecting: L("Қосылуда…", "Подключение…"), listening: L("Тыңдап тұрмын — сөйлей беріңіз", "Слушаю — говорите"), speaking: L("Ментор сөйлеп тұр", "Ментор говорит"), muted: L("Микрофон өшірулі", "Микрофон выключен"), thinking: L("Ойланып жатыр…", "Думает…") },
  err: {
    mentor_off: L("Ментор серверде әлі қосылмаған: Render-де MENTOR_ACCESS_CODE орнатылмаған.", "Ментор ещё не включён на сервере: на Render не задан MENTOR_ACCESS_CODE."),
    bad_code: L("Кіру коды қате немесе ескірген. Кодты қайта енгізіңіз.", "Код доступа неверный или устарел. Введите код ещё раз."),
    mentor_daily_limit: L("Бүгінгі ментор минуттары таусылды. Ертең қайта келіңіз.", "Минуты с ментором на сегодня закончились. Приходите завтра."),
    mentor_busy: L("Қазір ментормен тым көп адам сөйлесіп жатыр. Сәлден соң қайталаңыз.", "Сейчас с ментором говорит слишком много людей. Повторите чуть позже."),
    gemini_auth: L("Gemini Live кілті жарамсыз. Render-дегі GEMINI_LIVE_API_KEY-ді тексеріңіз.", "Ключ Gemini Live недействителен. Проверьте GEMINI_LIVE_API_KEY на Render."),
    gemini_model: L("Gemini Live моделі қолжетімсіз. Render-дегі GEMINI_LIVE_MODEL-ді тексеріңіз.", "Модель Gemini Live недоступна. Проверьте GEMINI_LIVE_MODEL на Render."),
    gemini_unavailable: L("Gemini Live уақытша жауап бермей тұр. Сәлден соң қайталаңыз.", "Gemini Live временно не отвечает. Повторите чуть позже."),
    rate_limited: L("Gemini Live лимиті бітті немесе сұраулар тым көп. Сәлден соң қайталаңыз.", "Лимит Gemini Live исчерпан или слишком много запросов. Повторите чуть позже."),
    server_misconfigured: L("Серверде Gemini кілті орнатылмаған.", "На сервере не задан ключ Gemini."),
    not_deployed: L("Сервер менторды әлі білмейді. Render-де серверді жаңартыңыз (Manual Deploy).", "Сервер ещё не знает о менторе. Обновите сервер на Render (Manual Deploy)."),
    lost: L("Сервермен байланыс үзілді.", "Связь с сервером прервалась."),
    bad_request: L("Баптаулар қате: екі түрлі тіл таңдаңыз.", "Ошибка настроек: выберите два разных языка.")
  },
  ends: {
    stopped: L("Сабақ аяқталды.", "Урок завершён."), time_limit: L("Бір сабақтың уақыты бітті.", "Время урока вышло."), server_time_limit: L("Gemini сессияның уақыты бітті.", "Сессия Gemini закончилась по времени."),
    server_closed: L("Gemini байланысты жапты.", "Gemini закрыл соединение."), client_left: L("Байланыс үзілді.", "Связь прервалась."), error: L("Қате болды.", "Произошла ошибка."), closed: L("Сабақ аяқталды.", "Урок завершён.")
  }
};
const errMsg = c => M.err[c] || T.err[c] || M.err.gemini_unavailable;
const fmt = s => `${Math.floor(s / 60)}:${String(Math.max(0, Math.floor(s % 60))).padStart(2, "0")}`;
const VOICE_LABEL = { Kore: L("Kore · әйел", "Kore · женский"), Aoede: L("Aoede · әйел", "Aoede · женский"), Leda: L("Leda · әйел", "Leda · женский"), Zephyr: L("Zephyr · әйел", "Zephyr · женский"),
  Puck: L("Puck · ер", "Puck · мужской"), Charon: L("Charon · ер", "Charon · мужской"), Fenrir: L("Fenrir · ер", "Fenrir · мужской"), Orus: L("Orus · ер", "Orus · мужской") };

const DEF = { learn: "en", know: UI, // the interface language by default
  level: "easy", mode: "free", voice: "Kore", topic: "", half: true };
const opts = () => ({ ...DEF, ...store.get("mentor", {}) });
const saveOpts = patch => store.set("mentor", { ...opts(), ...patch });
const pass = () => store.get("mentorPass", null);

let live = null; // the running session
// switching the interface language reloads the page, which would cut a lesson short: ask first
onUiLangSwitch(() => !live || confirm(L("Ментормен сабақ тоқтатылады. Тілді ауыстыру керек пе?", "Урок с ментором будет остановлен. Сменить язык?")) ? undefined : false);

export const MentorView = {
  init() { /* rendered on demand */ },
  visible() { const v = document.querySelector('[data-view="mentor"]'); return v && !v.hidden; },
  busy() { return !!live; },

  route(r) {
    if (r !== "mentor") { this.stop("stopped"); return; }
    if (!live) this.renderSetup();
  },

  async status() {
    const r = await fetchTimeout(api("/api/mentor/status"), {}, 60000);
    if (r.status === 404) throw new AppError("not_deployed");
    return r.json();
  },

  async renderSetup(note) {
    const root = $("mentorRoot");
    const o = opts();
    root.innerHTML = `
      <div class="view-head mt-head"><h1>${esc(M.title)}</h1><span class="beta-chip">${CROWN}${esc(M.beta)}</span></div>
      <div class="card glass mt-hero">
        <div class="mt-orb small" aria-hidden="true"><i></i></div>
        <p>${esc(M.lead)}</p>
      </div>
      <div id="mtGate"><div class="g-loading" style="min-height:120px"><span class="spinner"></span></div></div>`;
    if (!BACKEND.ok) { $("mtGate").innerHTML = `<p class="mt-err">${esc(T.err[BACKEND.code] || T.err.config_missing)}</p>`; return; }
    let st;
    try { st = await this.status(); }
    catch (e) { if (!this.visible()) return; $("mtGate").innerHTML = `<p class="mt-err">${esc(errMsg(e.code))}</p><button class="btn" id="mtRetry">${L("Қайталау", "Повторить")}</button>`; $("mtRetry").onclick = () => this.renderSetup(); return; }
    if (!this.visible() || live) return;
    if (!st.enabled) { $("mtGate").innerHTML = `<p class="mt-err">${esc(errMsg(st.reason || "mentor_off"))}</p>`; return; }
    if (!pass()) return this.renderCode();
    const left = st.left_today_s || 0;
    $("mtGate").innerHTML = `
      ${note ? `<p class="mt-note" role="status">${esc(note)}</p>` : ""}
      <div class="card glass mt-setup">
        <div class="langrow">
          <button class="lang-btn" id="mtKnow"><small>${L("Мен білемін", "Я знаю")}</small><span>${esc(langName(o.know))}</span></button>
          <button class="swap" id="mtSwap" aria-label="${L("Тілдерді алмастыру", "Поменять языки")}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4 3 8l4 4"/><path d="M3 8h14"/><path d="m17 20 4-4-4-4"/><path d="M21 16H7"/></svg></button>
          <button class="lang-btn right" id="mtLearn"><small>${L("Үйренемін", "Изучаю")}</small><span>${esc(langName(o.learn))}</span></button>
        </div>
        <div class="mt-field"><span class="field-head">${L("Сабақ түрі", "Тип урока")}</span>
          <div class="mt-modes" role="radiogroup" aria-label="${L("Сабақ түрі", "Тип урока")}">${Object.entries(M.modes).map(([k, [t, d]]) =>
            `<button role="radio" data-mode="${k}" aria-checked="${o.mode === k}"><b>${esc(t)}</b><small>${esc(d)}</small></button>`).join("")}</div></div>
        <div class="mt-row">
          <div class="mt-field"><span class="field-head">${L("Деңгей", "Уровень")}</span>
            <div class="seg" id="mtLevel" role="group" aria-label="${L("Деңгей", "Уровень")}">${Object.entries(M.levels).map(([k, v]) => `<button data-l="${k}" aria-pressed="${o.level === k}">${v}</button>`).join("")}</div></div>
          <label class="mt-field"><span class="field-head">${L("Ментордың дауысы", "Голос ментора")}</span>
            <select id="mtVoice">${(st.voices || []).map(v => `<option value="${esc(v.name)}" ${v.name === o.voice ? "selected" : ""}>${esc(VOICE_LABEL[v.name] || v.name)}</option>`).join("")}</select></label>
        </div>
        <label class="mt-field"><span class="field-head">${L("Тақырып (міндетті емес)", "Тема (необязательно)")}</span>
          <input class="g-input one" id="mtTopic" maxlength="80" placeholder="${L("Мысалы: футбол, саяхат, болашақ мамандық", "Например: футбол, путешествия, будущая профессия")}" value="${esc(o.topic)}"></label>
        <label class="toggle small mt-half"><span>${L("Ментор сөйлегенде микрофонды өшіру", "Выключать микрофон, пока говорит ментор")}<small>${L("Динамиктен сөйлессеңіз қосулы қалдырыңыз. Құлаққаппен өшірсеңіз, ментордың сөзін дауыспен бөле аласыз.", "Через динамик оставьте включённым. В наушниках можно выключить — тогда ментора можно перебивать голосом.")}</small></span>
          <input type="checkbox" class="switch" id="mtHalf" ${o.half ? "checked" : ""}></label>
        <div class="mt-start">
          <button class="btn primary big" id="mtStart" ${left < 15 ? "disabled" : ""}>${L("Сабақты бастау", "Начать урок")}</button>
          <p class="help">${L("Бүгін қалды:", "Осталось сегодня:")} <b>${Math.floor(left / 60)} ${L("мин", "мин")}</b> ${L("· бір сабақ:", "· урок до")} ${Math.round((st.session_max_s || 480) / 60)} ${L("мин дейін", "мин")}</p>
        </div>
        <p class="help mt-privacy">${L("🔒 Дауысыңыз сервер арқылы Gemini Live-қа жіберіледі және ешқайда сақталмайды. Ментор — ИИ, ол қателесуі мүмкін.", "🔒 Голос передаётся через сервер в Gemini Live и нигде не сохраняется. Ментор — это ИИ, он может ошибаться.")} <button class="linkish" id="mtForget">${L("Кіру кодын ұмыту", "Забыть код доступа")}</button></p>
      </div>`;
    const keep = patch => { saveOpts(patch); this.renderSetup(); };
    $("mtKnow").onclick = () => pickLanguage({ title: L("Мен білетін тіл", "Язык, который я знаю"), current: o.know, onPick: c => keep(c === o.learn ? { know: c, learn: o.know } : { know: c }) });
    $("mtLearn").onclick = () => pickLanguage({ title: L("Үйренетін тіл", "Язык, который изучаю"), current: o.learn, onPick: c => keep(c === o.know ? { learn: c, know: o.learn } : { learn: c }) });
    $("mtSwap").onclick = () => keep({ know: o.learn, learn: o.know });
    document.querySelectorAll(".mt-modes button").forEach(b => b.onclick = () => {
      saveOpts({ mode: b.dataset.mode });
      document.querySelectorAll(".mt-modes button").forEach(x => x.setAttribute("aria-checked", String(x === b)));
    });
    document.querySelectorAll("#mtLevel button").forEach(b => b.onclick = () => {
      saveOpts({ level: b.dataset.l });
      document.querySelectorAll("#mtLevel button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    });
    $("mtVoice").onchange = e => saveOpts({ voice: e.target.value });
    $("mtTopic").oninput = e => saveOpts({ topic: e.target.value });
    $("mtHalf").onchange = e => saveOpts({ half: e.target.checked });
    $("mtForget").onclick = () => { store.set("mentorPass", null); this.renderSetup(); };
    $("mtStart").onclick = () => this.start();
  },

  renderCode(msg) {
    $("mtGate").innerHTML = `
      <form class="card glass mt-code" id="mtCodeForm">
        <p><b>${CROWN} ${L("Бета нұсқа.", "Бета-версия.")}</b> ${L("Ментор ақылы Gemini Live арқылы жұмыс істейді, сондықтан оны ашу үшін кіру коды керек. Кодты жоба авторынан сұраңыз.", "Ментор работает на платном Gemini Live, поэтому для доступа нужен код. Спросите его у автора проекта.")}</p>
        <label class="mt-field"><span class="field-head">${L("Кіру коды", "Код доступа")}</span>
          <input class="g-input one" id="mtCode" type="password" autocomplete="off" maxlength="100" required></label>
        ${msg ? `<p class="mt-err" role="alert">${esc(msg)}</p>` : ""}
        <button class="btn primary" type="submit">${L("Ашу", "Открыть")}</button>
      </form>`;
    $("mtCodeForm").onsubmit = async e => {
      e.preventDefault();
      const code = $("mtCode").value.trim();
      if (!code) return;
      try {
        const j = await postJSON("/api/mentor/unlock", { code }, undefined, 30000);
        store.set("mentorPass", j.token);
        toast(L("Ментор ашылды", "Ментор открыт"), { type: "success", ms: 1800 });
        this.renderSetup();
      } catch (err) { this.renderCode(errMsg(err.code)); }
    };
  },

  /* ---------------- the live session ---------------- */
  async start() {
    const problem = missingFeatures();
    if (problem) { toast(T.err[problem], { type: "error" }); return; }
    if (Recognition.active) Recognition.cancel();
    Engine.stopAudio();
    const o = opts();
    const s = live = { o, ws: null, mic: null, player: new PcmPlayer(), started: 0, maxS: 0, ended: false, transcript: [],
      cur: { user: null, ai: null }, raf: 0, tick: 0, micLevel: 0, muted: false, skipping: false, resumeT: 0 };
    s.player.unlock(); // inside the tap: lets iPhone play the mentor's voice
    this.renderLive();
    this.setState("connecting");
    s.player.onSpeaking = on => this.onSpeaking(on);

    let ws;
    try { ws = new WebSocket(BACKEND.base.replace(/^http/, "ws") + "/ws/mentor"); }
    catch { return this.fail("lost"); }
    ws.binaryType = "arraybuffer";
    s.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "start", token: pass(), learn: o.learn, know: o.know, level: o.level, mode: o.mode, voice: o.voice, topic: o.topic }));
    ws.onmessage = e => this.onMessage(s, e.data);
    ws.onclose = () => { if (live === s && !s.ended) this.finish(s, s.started ? "client_left" : null, s.started ? null : "lost"); };
    ws.onerror = () => {};
  },

  onMessage(s, data) {
    if (live !== s) return;
    if (data instanceof ArrayBuffer) {
      if (!s.skipping) s.player.push(data);
      return;
    }
    let m; try { m = JSON.parse(data); } catch { return; }
    switch (m.type) {
      case "ready": this.onReady(s, m); break;
      case "user": this.addText(s, "user", m.text); break;
      case "ai": if (!s.skipping) this.addText(s, "ai", m.text); break;
      case "interrupted": s.player.flush(); this.closeBubble(s, "ai"); break;
      case "turn_complete": s.skipping = false; s.cur = { user: null, ai: null }; break;
      case "time_warning": toast(`${L("Сабақтың соңына", "До конца урока")} ${m.left_s} ${L("секунд қалды", "с")}`, { ms: 3000 }); break;
      case "error": s.error = m.code; if (m.code === "bad_code") store.set("mentorPass", null); break;
      case "ended": this.finish(s, m.reason, s.error, m.left_today); break;
    }
  },

  async onReady(s, m) {
    s.started = performance.now(); s.maxS = m.max_s;
    s.tick = setInterval(() => this.updateClock(s), 500);
    this.updateClock(s);
    s.mic = new MicStream({
      onChunk: pcm => { if (s.ws && s.ws.readyState === 1) s.ws.send(pcm); },
      onLevel: lv => { s.micLevel = lv; }
    });
    try { await s.mic.start(); }
    catch (e) { toast(T.err[e.code] || T.err.mic_failed, { type: "error" }); this.setMuted(s, true, true); }
    if (live !== s) { s.mic && s.mic.stop(); return; }
    this.setState(s.player.speaking ? "speaking" : "listening");
    this.animate(s);
  },

  onSpeaking(on) {
    const s = live; if (!s || s.ended) return;
    clearTimeout(s.resumeT);
    if (s.o.half && s.mic) {
      if (on) { s.mic.setMuted(true); if (s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "audio_end" })); }
      // a short pause after the voice stops, so the tail of it is not picked up again
      else s.resumeT = setTimeout(() => { if (live === s) s.mic.setMuted(s.muted); }, 350);
    }
    if (!s.started) return;
    this.setState(on ? "speaking" : s.muted ? "muted" : "listening");
  },

  setMuted(s, muted, noMic) {
    s.muted = muted;
    if (s.mic && !(s.o.half && s.player.speaking)) s.mic.setMuted(muted);
    if (muted && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "audio_end" }));
    const b = $("mtMute"); if (b) { b.setAttribute("aria-pressed", String(muted)); b.classList.toggle("on", muted); if (noMic) b.disabled = true; }
    if (!s.player.speaking && s.started) this.setState(muted ? "muted" : "listening");
  },

  renderLive() {
    $("mentorRoot").innerHTML = `
      <div class="mt-live">
        <div class="mt-top">
          <span class="beta-chip">${CROWN}BETA</span>
          <span class="mt-pair">${esc(langName(live.o.know))} → ${esc(langName(live.o.learn))} · ${esc(M.modes[live.o.mode][0])}</span>
          <span class="mt-clock" id="mtClock" aria-label="${L("Қалған уақыт", "Осталось времени")}">--:--</span>
        </div>
        <button class="mt-orb" id="mtOrb" data-state="connecting" aria-label="${L("Ментордың сөзін тоқтату", "Остановить ментора")}"><i></i><b></b></button>
        <p class="mt-state" id="mtState" aria-live="polite"></p>
        <div class="mt-transcript" id="mtLog" aria-live="polite"></div>
        <form class="mt-bar" id="mtForm">
          <button type="button" class="icon-btn mt-mute" id="mtMute" aria-pressed="false" aria-label="${L("Микрофонды өшіру", "Выключить микрофон")}">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/><path class="slash" d="M4 4l16 16"/></svg></button>
          <input id="mtText" maxlength="500" placeholder="${L("Немесе жазыңыз…", "Или напишите…")}" autocomplete="off" aria-label="${L("Ментордың жазу", "Написать ментору")}">
          <button type="submit" class="icon-btn" id="mtSend" aria-label="${L("Жіберу", "Отправить")}" disabled><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg></button>
          <button type="button" class="btn danger mt-end" id="mtEnd">${L("Аяқтау", "Завершить")}</button>
        </form>
      </div>`;
    const s = live;
    $("mtEnd").onclick = () => this.stop("stopped");
    $("mtMute").onclick = () => this.setMuted(s, !s.muted);
    $("mtOrb").onclick = () => { if (s.player.speaking) { s.skipping = true; s.player.flush(); this.closeBubble(s, "ai"); } };
    const t = $("mtText"), send = $("mtSend");
    t.oninput = () => { send.disabled = !t.value.trim(); };
    $("mtForm").onsubmit = e => {
      e.preventDefault();
      const text = t.value.trim();
      if (!text || !s.ws || s.ws.readyState !== 1 || !s.started) return;
      s.player.flush(); s.skipping = false;
      s.ws.send(JSON.stringify({ type: "text", text }));
      this.closeBubble(s, "user"); this.addText(s, "user", text); this.closeBubble(s, "user");
      t.value = ""; send.disabled = true;
    };
  },

  setState(k) {
    const o = $("mtOrb"), st = $("mtState");
    if (o) o.dataset.state = k;
    if (st) st.textContent = M.state[k] || "";
  },

  updateClock(s) {
    const el = $("mtClock"); if (!el || !s.started) return;
    const left = s.maxS - (performance.now() - s.started) / 1000;
    el.textContent = fmt(Math.max(0, left));
    el.classList.toggle("low", left < 60);
  },

  animate(s) {
    const orb = $("mtOrb");
    const step = () => {
      if (live !== s || !orb.isConnected) return;
      const ai = s.player.level();
      const me = s.mic && !s.mic.muted ? s.micLevel : 0;
      orb.style.setProperty("--lv", Math.max(ai, me * 0.8).toFixed(3));
      s.raf = requestAnimationFrame(step);
    };
    s.raf = requestAnimationFrame(step);
  },

  addText(s, who, text) {
    if (!text) return;
    const log = $("mtLog"); if (!log) return;
    let b = s.cur[who];
    if (!b || !b.isConnected) {
      b = document.createElement("div");
      b.className = `mt-msg ${who}`;
      b.innerHTML = `<small>${who === "user" ? L("Сіз", "Вы") : L("Ментор", "Ментор")}</small><p></p>`;
      log.appendChild(b);
      s.cur[who] = b;
      s.transcript.push({ who, el: b });
    }
    const p = b.querySelector("p");
    p.textContent = (p.textContent + text).replace(/\s+/g, " ").replace(/^\s/, "");
    log.scrollTop = log.scrollHeight;
  },
  closeBubble(s, who) { s.cur[who] = null; },

  /* ---------------- ending ---------------- */
  stop(reason) {
    const s = live; if (!s) return;
    if (s.ws && s.ws.readyState === 1 && s.started) { try { s.ws.send(JSON.stringify({ type: "stop" })); } catch { /* */ } }
    this.finish(s, reason || "stopped");
  },

  fail(code) { const s = live; if (s) this.finish(s, null, code); },

  finish(s, reason, error, leftToday) {
    if (s.ended) return;
    s.ended = true;
    clearInterval(s.tick); clearTimeout(s.resumeT); cancelAnimationFrame(s.raf);
    s.mic && s.mic.stop();
    s.player.close();
    try { if (s.ws && s.ws.readyState <= 1) setTimeout(() => { try { s.ws.close(); } catch { /* */ } }, 1500); } catch { /* */ }
    if (live === s) live = null;
    const secs = s.started ? Math.round((performance.now() - s.started) / 1000) : 0;
    const lines = s.transcript.map(x => `${x.who === "user" ? L("Сіз", "Вы") : L("Ментор", "Ментор")}: ${x.el.querySelector("p").textContent}`).filter(l => !/: $/.test(l));
    if (!this.visible()) return;
    if (error && !s.started) {
      if (error === "bad_code") { this.renderSetup(); return; }
      $("mentorRoot").innerHTML = `<div class="card glass mt-sum"><p class="mt-err" role="alert">${esc(errMsg(error))}</p>
        <div class="g-actions"><button class="btn primary" id="mtAgain">${L("Қайталау", "Повторить")}</button></div></div>`;
      $("mtAgain").onclick = () => this.renderSetup();
      return;
    }
    $("mentorRoot").innerHTML = `
      <div class="card glass mt-sum">
        <div class="mt-orb small" aria-hidden="true"><i></i></div>
        <h2>${esc(error ? errMsg(error) : (M.ends[reason] || M.ends.closed))}</h2>
        <dl class="g-kv">
          <div><dt>${L("Ұзақтығы", "Длительность")}</dt><dd>${fmt(secs)}</dd></div>
          <div><dt>${L("Репликалар", "Реплики")}</dt><dd>${lines.length}</dd></div>
          ${leftToday != null ? `<div><dt>${L("Бүгін қалды", "Осталось сегодня")}</dt><dd>${Math.floor(leftToday / 60)} ${L("мин", "мин")}</dd></div>` : ""}
        </dl>
        ${lines.length ? `<details class="g-review" open><summary>${L("Әңгіме мәтіні", "Текст разговора")}</summary><div class="mt-transcript done">${s.transcript.map(x =>
          `<div class="mt-msg ${x.who}"><small>${x.who === "user" ? L("Сіз", "Вы") : L("Ментор", "Ментор")}</small><p>${esc(x.el.querySelector("p").textContent)}</p></div>`).join("")}</div></details>` : ""}
        <p class="help">${L("Мәтін тек осы бетте тұр: сақталмайды. Керек болса, көшіріп алыңыз.", "Текст есть только на этой странице и не сохраняется. Если нужно, скопируйте его.")}</p>
        <div class="g-actions">
          <button class="btn primary" id="mtAgain">${L("Жаңа сабақ", "Новый урок")}</button>
          ${lines.length ? `<button class="btn" id="mtCopy">${L("Мәтінді көшіру", "Скопировать текст")}</button>` : ""}
        </div>
      </div>`;
    $("mtAgain").onclick = () => this.renderSetup();
    const c = $("mtCopy"); if (c) c.onclick = () => copyText(lines.join("\n"));
    if (leftToday == null && s.started) { // the server counts the minutes; ask it how many are left
      setTimeout(() => this.status().then(st => {
        const kv = document.querySelector(".mt-sum .g-kv");
        if (kv && st.enabled) kv.insertAdjacentHTML("beforeend", `<div><dt>${L("Бүгін қалды", "Осталось сегодня")}</dt><dd>${Math.floor((st.left_today_s || 0) / 60)} ${L("мин", "мин")}</dd></div>`);
      }).catch(() => {}), 600);
    }
  }
};
