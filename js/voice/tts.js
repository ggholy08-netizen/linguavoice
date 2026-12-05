// Edge TTS voices: the live list from the backend, per-language choice, gender / accent filtering.
import { fetchTimeout, api, BACKEND } from "../net.js";
import { AppError } from "../utils.js";
import { prefs, savePref } from "../storage/settings.js";
import { T } from "../i18n.js";
import { toast } from "../ui/notifications.js";
import { bus } from "../state.js";
import { L } from "../i18n.js";

// Display names for accents (locale region), Kazakh.
const REGION = {
  US: L("АҚШ", "США"), GB: L("Ұлыбритания", "Великобритания"), AU: L("Австралия", "Австралия"), CA: L("Канада", "Канада"), IN: L("Үндістан", "Индия"), IE: L("Ирландия", "Ирландия"), NZ: L("Жаңа Зеландия", "Новая Зеландия"),
  ZA: L("Оңтүстік Африка", "ЮАР"), SG: L("Сингапур", "Сингапур"), PH: L("Филиппин", "Филиппины"), KE: L("Кения", "Кения"), NG: L("Нигерия", "Нигерия"), TZ: L("Танзания", "Танзания"), HK: L("Гонконг", "Гонконг"),
  KZ: L("Қазақстан", "Казахстан"), RU: L("Ресей", "Россия"), TR: L("Түркия", "Турция"), UZ: L("Өзбекстан", "Узбекистан"), DE: L("Германия", "Германия"), AT: L("Австрия", "Австрия"), CH: L("Швейцария", "Швейцария"),
  FR: L("Франция", "Франция"), BE: L("Бельгия", "Бельгия"), ES: L("Испания", "Испания"), MX: L("Мексика", "Мексика"), AR: L("Аргентина", "Аргентина"), CO: L("Колумбия", "Колумбия"), US_es: L("АҚШ", "США"),
  PT: L("Португалия", "Португалия"), BR: L("Бразилия", "Бразилия"), CN: L("Қытай", "Китай"), TW: L("Тайвань", "Тайвань"), JP: L("Жапония", "Япония"), KR: L("Корея", "Корея"), SA: L("Сауд Арабиясы", "Саудовская Аравия"),
  EG: L("Мысыр", "Египет"), AE: L("БАӘ", "ОАЭ"), IT: L("Италия", "Италия"), NL: L("Нидерланд", "Нидерланды"), UA: L("Украина", "Украина"), PL: L("Польша", "Польша"), IR: L("Иран", "Иран"), PK: L("Пәкістан", "Пакистан")
};

export const Voices = {
  list: [], defaults: {}, withVoices: null, loaded: false,
  async load() {
    if (!BACKEND.ok) return;
    try {
      const r = await fetchTimeout(api("/api/voices"), {}, 75000);
      if (!r.ok) throw new AppError("voices_unavailable");
      const j = await r.json();
      this.list = j.voices || []; this.defaults = j.defaults || {};
      this.withVoices = new Set(j.languages_with_voices || []);
      this.loaded = true;
    } catch (e) {
      this.withVoices = null;
      if (e.code !== "backend_unreachable" && e.code !== "no_internet") toast(T.err.voices_unavailable, { type: "error", ms: 4500 });
    }
    bus.emit("voices");
  },
  /** true when Edge TTS has a voice for this language (or when the list is unknown). */
  hasVoice(code) { return !this.withVoices || this.withVoices.has(code); },
  forLang(code) {
    const pref = code === "no" ? ["nb", "nn", "no"] : [code];
    return this.list.filter(v => pref.includes(v.locale.split("-")[0].toLowerCase()));
  },
  gendersFor(code) {
    const g = new Set(this.forLang(code).map(v => (v.gender || "").toLowerCase()));
    return { female: g.has("female"), male: g.has("male") };
  },
  name(v) { return v.id.split("-").slice(2).join("-").replace(/Neural$/, "") || v.id; },
  region(locale) { const r = (locale.split("-")[1] || "").toUpperCase(); return REGION[r] || r; },
  genderWord(v) { return /female/i.test(v.gender) ? T.female : /male/i.test(v.gender) ? T.male : ""; },
  label(v) { const g = this.genderWord(v); return `${this.name(v)}${g ? " · " + g : ""}`; },
  chosen(code) {
    const v = prefs.voices[code];
    return v && (this.list.length === 0 || this.list.some(x => x.id === v)) ? v : "auto";
  },
  choose(code, voiceId) { savePref("voices", { ...prefs.voices, [code]: voiceId }); },
  /** <select> markup: "auto" + voices grouped by accent, filtered by gender. */
  optionsHTML(code, gender, esc) {
    const all = this.forLang(code);
    const vs = gender === "all" ? all : all.filter(v => (v.gender || "").toLowerCase() === gender);
    const defV = all.find(v => v.id === this.defaults[code]);
    let html = `<option value="auto">${esc(T.autoVoice)}${defV ? " — " + esc(this.label(defV)) + " (" + esc(this.region(defV.locale)) + ")" : ""}</option>`;
    const groups = new Map();
    for (const v of vs) { if (!groups.has(v.locale)) groups.set(v.locale, []); groups.get(v.locale).push(v); }
    for (const [loc, items] of groups) {
      html += `<optgroup label="${esc(this.region(loc))} · ${esc(loc)}">` +
        items.map(v => `<option value="${esc(v.id)}">${esc(this.label(v))}</option>`).join("") + "</optgroup>";
    }
    return html;
  }
};
