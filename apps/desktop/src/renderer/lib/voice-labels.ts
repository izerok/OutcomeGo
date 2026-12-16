import type { Locale } from "@outcomego/contracts/localization";
import type { VolcengineVoice } from "./volcengine-voices";

// Keep display aliases separate from the identifiers sent to speech providers.
const chineseVoiceNames: Readonly<Record<string, string>> = {
  // Gemini prebuilt voices, with tone descriptions from Google's speech generation guide.
  Zephyr: "西风 · 女声 · 明亮",
  Puck: "帕克 · 男声 · 轻快",
  Charon: "卡戎 · 男声 · 清晰讲解",
  Kore: "科蕾 · 女声 · 坚定有力",
  Fenrir: "芬里尔 · 男声 · 热情激昂",
  Leda: "莱达 · 女声 · 青春洋溢",
  Orus: "奥鲁斯 · 男声 · 坚定沉稳",
  Aoede: "奥伊黛 · 女声 · 轻松洒脱",
  Callirrhoe: "卡莉罗 · 女声 · 随和自然",
  Autonoe: "奥托诺伊 · 女声 · 明快",
  Enceladus: "恩塞拉多斯 · 男声 · 轻柔气声",
  Iapetus: "伊阿佩托斯 · 男声 · 清澈",
  Umbriel: "安布里尔 · 男声 · 随和",
  Algieba: "阿尔吉巴 · 男声 · 流畅",
  Despina: "德斯皮娜 · 女声 · 柔顺",
  Erinome: "埃里诺梅 · 女声 · 清晰",
  Algenib: "阿尔吉尼布 · 男声 · 沙哑",
  Rasalgethi: "拉萨盖蒂 · 男声 · 清晰讲解",
  Laomedeia: "拉奥梅狄娅 · 女声 · 欢快",
  Achernar: "阿切纳 · 女声 · 轻柔",
  Alnilam: "阿尔尼拉姆 · 男声 · 坚定",
  Schedar: "舍达尔 · 男声 · 平稳",
  Gacrux: "加克鲁斯 · 女声 · 成熟",
  Pulcherrima: "普尔切里玛 · 女声 · 直率",
  Achird: "阿奇尔德 · 男声 · 亲切",
  Zubenelgenubi: "祖本内尔格努比 · 男声 · 随性",
  Vindemiatrix: "温德米亚特里克斯 · 女声 · 温柔",
  Sadachbia: "萨达克比亚 · 男声 · 活泼",
  Sadaltager: "萨达尔塔格 · 男声 · 博学",
  Sulafat: "苏拉法特 · 女声 · 温暖",

  "aura-2-thalia-en": "塔莉娅 · 女声 · 清晰有活力",
  "aura-2-andromeda-en": "安德洛梅达 · 女声 · 轻松自然",
  "aura-2-apollo-en": "阿波罗 · 男声 · 自信随和",
  "aura-2-arcas-en": "阿尔卡斯 · 男声 · 流畅自然",
  "aura-2-asteria-en": "阿斯特里娅 · 女声 · 清晰自信",
  "aura-2-athena-en": "雅典娜 · 女声 · 冷静专业",
  "aura-2-hera-en": "赫拉 · 女声 · 温暖沉稳",
  "aura-2-luna-en": "露娜 · 女声 · 亲切自然",
  "aura-2-orion-en": "奥里昂 · 男声 · 平和有礼",
  "aura-2-orpheus-en": "俄耳甫斯 · 男声 · 专业自信",
  "aura-2-perseus-en": "珀尔修斯 · 男声 · 专业清晰",
  "aura-2-zeus-en": "宙斯 · 男声 · 低沉稳重",

  zf_001: "中文女声 001",
  zf_002: "中文女声 002",
  zf_003: "中文女声 003",
  zf_004: "中文女声 004",
  zm_001: "中文男声 001",
  zm_002: "中文男声 002",
  zm_003: "中文男声 003",
  zm_004: "中文男声 004",
  af_maple: "枫叶 · 美式英语女声",
  af_sol: "索尔 · 美式英语女声",
  bf_vale: "薇尔 · 英式英语女声",
  af_heart: "心语 · 美式英语女声",
  af_bella: "贝拉 · 美式英语女声",
  am_adam: "亚当 · 美式英语男声",

  zh_female_vv_uranus_bigtts: "薇薇 2.0",
  zh_female_yingyujiaoxue_uranus_bigtts: "蒂娜老师 2.0",
  en_male_tim_uranus_bigtts: "蒂姆",
  en_female_dacey_uranus_bigtts: "黛西",
  en_female_stokie_uranus_bigtts: "斯托基",
  ICL_uranus_en_female_charlie_tob: "查莉 2.0",
  ICL_uranus_en_male_ethan_tob: "伊森 2.0",
  ICL_uranus_en_male_alastor_tob: "阿拉斯托 2.0",
  ICL_uranus_en_male_chucky_tob: "恰吉 2.0",
  ICL_uranus_en_male_noah_tob: "诺亚 2.0",
  ICL_uranus_en_male_jigsaw_tob: "竖锯 2.0",
  ICL_uranus_en_male_clown_man_tob: "小丑 2.0",
  ICL_uranus_en_male_cartoon_chef_tob: "卡通厨师 2.0",
  ICL_uranus_en_male_frosty_man_tob: "雪人 2.0",
  ICL_uranus_en_male_the_grinch_tob: "格林奇 2.0",
  ICL_uranus_en_male_kevin_mccallister_tob: "凯文·麦卡利斯特 2.0",
  ICL_uranus_en_male_michael_tob: "迈克尔 2.0",
  ICL_uranus_en_male_big_boogie_tob: "大布吉 2.0",
  ICL_uranus_en_male_xavier_tob: "泽维尔 2.0",
  ICL_uranus_en_male_zayne_tob: "赞恩 2.0",
};

type Voice = { id: string; name: string };

export function voiceName(voice: Voice, locale: Locale): string {
  return locale === "zh-CN" && Object.hasOwn(chineseVoiceNames, voice.id)
    ? chineseVoiceNames[voice.id]!
    : voice.name;
}

export function voiceOptionLabel(voice: Voice, locale: Locale): string {
  if (locale === "zh-CN" || voice.name === voice.id) return voiceName(voice, locale);
  return `${voice.name} (${voice.id})`;
}

export function defaultVoiceLabel(label: string, voice: Voice | undefined, locale: Locale): string {
  if (!voice) return label;
  const name = voiceName(voice, locale);
  return locale === "zh-CN" ? `${label}（${name}）` : `${label} (${name})`;
}

export function volcengineVoiceLabel(voice: VolcengineVoice, locale: Locale): string {
  const name = voiceName(voice, locale);
  if (!voice.gender) return name;
  const gender = locale === "zh-CN" ? (voice.gender === "Female" ? "女声" : "男声") : voice.gender;
  return `${name} · ${gender}`;
}
