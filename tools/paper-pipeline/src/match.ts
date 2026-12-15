/** タイトル・ファイル名・DOI の突き合わせ、業界候補の最長一致 */

import { isDummySciSpacePaste, looksLikeCitationTitle, looksLikeVenueLine, tldrUsable } from "./scispace-card.ts";

export function normalizeKey(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[()[\]{}「」『』【】]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

export function fileStem(filename: string): string {
  return filename.replace(/\.pdf$/i, "").trim();
}

export function fileNameToTitle(filename: string): string {
  return fileStem(filename)
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeDoi(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  const fromOrg = s.match(/(?:https?:\/\/)?(?:dx\.)?doi\.org\/(10\.[^\s?#]+)/i);
  if (fromOrg?.[1]) s = fromOrg[1];
  if (s.toLowerCase().startsWith("doi:")) s = s.slice(4).trim();
  s = s.replace(/[、,.\s）)'"\u201d]+$/u, "");
  const m = s.match(/\b(10\.\d{4,}\/[^\s)\],.;:<>'"\u201d\u2019]+)/i);
  return (m?.[1] ?? ( /^10\.\d{4,}\/\S+$/i.test(s) ? s : "")).replace(/[.,);:\]]+$/g, "");
}

export function titlesLikelySame(a: string, b: string): boolean {
  const na = normalizeKey(a);
  const nb = normalizeKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 12 && nb.includes(na)) return true;
  if (nb.length >= 12 && na.includes(nb)) return true;
  return false;
}

/** ファイル名そのものや数字IDだけのタイトルは、既存論文との照合に使わない */
export function titleUsableForExistingMatch(title: string, filename: string): boolean {
  const t = title.replace(/\.pdf$/i, "").trim();
  if (!t || t.length < 12) return false;
  const stem = fileStem(filename);
  if (t.toLowerCase() === stem.toLowerCase()) return false;
  if (/^[\d._-]+$/.test(t)) return false;
  if (looksLikeCitationTitle(t)) return false;
  if (looksLikeVenueLine(t)) return false;
  if (isDummySciSpacePaste(t)) return false;
  return true;
}

/** タイトルがファイル名のまま、または Files 原文が空なら SciSpace メタが未入り。TL;DR は見ない */
export function sciSpaceCardMetaIncomplete(state: {
  title: string;
  filename: string;
  filesPaste: string;
}): boolean {
  if (!titleUsableForExistingMatch(state.title, state.filename)) return true;
  if (!state.filesPaste.trim()) return true;
  return false;
}

/** TL;DR（説明）が未入り。メタ情報とは別 */
export function sciSpaceTldrIncomplete(tldr: string): boolean {
  return !tldrUsable(tldr);
}

export type ExistingPaper = {
  title: string;
  doi: string;
  filename?: string;
  id?: string;
  url?: string;
  paperDir?: string;
};

/** 論文 PDF の名称。パス・拡張子の有無・大小文字は同一とみなす */
export function normalizePdfFilename(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
  if (!base) return "";
  const lower = base.toLowerCase();
  return lower.endsWith(".pdf") ? lower : `${lower}.pdf`;
}

/** 既存論文かどうかは PDF ファイル名だけで判定する（タイトル・DOI は見ない） */
export function matchesExistingPaper(
  existing: ExistingPaper[],
  candidate: { title?: string; doi?: string; filename?: string },
): ExistingPaper | null {
  const want = candidate.filename ? normalizePdfFilename(candidate.filename) : "";
  if (!want) return null;
  return (
    existing.find((e) => e.filename && normalizePdfFilename(e.filename) === want) ?? null
  );
}

export function pickBestOption(options: string[], haystackRaw: string): string {
  const hay = normalizeKey(haystackRaw);
  let best = "";
  let bestLen = -1;
  for (const opt of options) {
    const key = normalizeKey(opt);
    if (!key || key.length < 2) continue;
    if (hay.includes(key) && key.length > bestLen) {
      best = opt;
      bestLen = key.length;
    }
  }
  return best;
}

const INDUSTRY_KEYWORDS: Record<string, string[]> = {
  "AI・データ": [
    "AI",
    "artificial intelligence",
    "machine learning",
    "neural network",
    "deep learning",
    "data science",
    "LLM",
    "large language model",
    "transformer",
    "generative AI",
    "computer vision",
    "reinforcement learning",
    "mechanistic interpretability",
    "chain of thought",
    "reasoning model",
    "steering vector",
    "statistics",
    "statistical learning",
    "人工知能",
    "機械学習",
    "深層学習",
    "データ分析",
    "データサイエンス",
    "大規模言語モデル",
    "生成AI",
    "統計",
  ],
  "IT・通信": [
    "software",
    "computer",
    "computer network",
    "network system",
    "network protocol",
    "network security",
    "wireless network",
    "internet",
    "telecom",
    "SmartNIC",
    "browser",
    "datacenter",
    "cloud computing",
    "cybersecurity",
    "operating system",
    "distributed system",
    "programming language",
    "programming languages",
    "software localization",
    "software localisation",
    "software internationalization",
    "software translation",
    "通信",
    "情報工学",
    "クラウド",
    "セキュリティ",
    "プログラミング言語",
    "ソフトウェアローカライゼーション",
    "ソフトウェア翻訳",
  ],
  "半導体・電子デバイス": [
    "semiconductor",
    "photonic",
    "optoelectronic",
    "display",
    "electronic device",
    "sensor device",
    "transistor",
    "FET",
    "MOSFET",
    "CMOS",
    "nanosheet",
    "gate-all-around",
    "GAA",
    "chiplet",
    "lithography",
    "wafer",
    "半導体",
    "光電融合",
    "光電子",
    "電子デバイス",
    "電子ペーパー",
    "ディスプレイ",
    "センサ素子",
    "トランジスタ",
    "ナノシート",
  ],
  "ロボティクス": [
    "robot",
    "ROS",
    "path tracking",
    "pure pursuit",
    "kinematics",
    "SLAM",
    "localization",
    "robot localization",
    "self-localization",
    "manipulator",
    "ロボット",
    "自己位置推定",
    "マニピュレータ",
  ],
  "モビリティ・交通": [
    "autonomous driving",
    "self-driving",
    "autonomous vehicle",
    "electric vehicle",
    "EV",
    "automotive",
    "railway",
    "aircraft",
    "aviation",
    "drone",
    "UAV",
    "traffic",
    "transportation",
    "mobility",
    "自動車",
    "自動運転",
    "電気自動車",
    "鉄道",
    "航空機",
    "ドローン",
    "モビリティ",
    "交通",
  ],
  "宇宙・天文": [
    "astronom",
    "cosmolog",
    "galaxy",
    "universe",
    "spacecraft",
    "spaceflight",
    "space exploration",
    "space telescope",
    "astrophysic",
    "black hole",
    "telescope",
    "planetary",
    "exoplanet",
    "Starship",
    "reusable rocket",
    "launch vehicle",
    "rocket launch",
    "space launch",
    "orbital launch",
    "rocket",
    "satellite",
    "宇宙",
    "宇宙開発",
    "ロケット",
    "人工衛星",
    "天文",
    "銀河",
    "ブラックホール",
  ],
  "エネルギー・資源": [
    "energy",
    "power grid",
    "power generation",
    "renewable",
    "battery",
    "lithium-ion",
    "nuclear power",
    "solar power",
    "wind power",
    "mineral resource",
    "エネルギー",
    "資源",
    "電力",
    "発電",
    "再エネ",
    "再生可能エネルギー",
    "蓄電池",
    "原子力",
    "鉱物資源",
  ],
  "環境・地球科学": [
    "climate change",
    "climate adaptation",
    "coral bleaching",
    "ecosystem",
    "biodiversity",
    "oceanograph",
    "marine",
    "meteorolog",
    "weather",
    "geolog",
    "geophysic",
    "earth science",
    "気候変動",
    "生態系",
    "海洋",
    "気象",
    "地質",
    "地球物理",
    "地球科学",
    "サンゴ白化",
  ],
  "建設・インフラ": [
    "construction",
    "civil engineering",
    "infrastructure",
    "urban planning",
    "building architecture",
    "建設",
    "建築",
    "土木",
    "都市計画",
    "インフラ",
  ],
  "医療・健康": [
    "medical",
    "health",
    "public health",
    "clinical",
    "patient",
    "mortality",
    "epidemiolog",
    "sleep duration",
    "heat stroke",
    "heatstroke",
    "disease",
    "therapy",
    "diagnosis",
    "hospital",
    "医療",
    "医学",
    "臨床",
    "公衆衛生",
    "疫学",
    "死亡率",
    "睡眠",
    "熱中症",
    "健康",
  ],
  "生命科学": [
    "biolog",
    "molecular biology",
    "cell biology",
    "cellular",
    "genom",
    "genetic",
    "protein",
    "DNA",
    "RNA",
    "生命科学",
    "生物",
    "遺伝子",
    "細胞",
    "分子生物",
  ],
  "農業・食品": [
    "agricultur",
    "agronomy",
    "crop",
    "farm",
    "livestock",
    "fishery",
    "aquaculture",
    "food",
    "農業",
    "農学",
    "畜産",
    "水産",
    "作物",
    "圃場",
    "食品",
  ],
  // theory / academic / 論文 / 研究 など、分野を特定しない語は含めない。
  "物理": [
    "physics",
    "theoretical physics",
    "particle physics",
    "relativity",
    "einstein",
    "schwarzschild",
    "gravitation",
    "quantum",
    "thermodynamic",
    "物理",
    "理論物理",
    "相対論",
    "量子",
  ],
  "数学": [
    "mathematic",
    "equation",
    "algebra",
    "geometry",
    "topology",
    "manifold",
    "moduli space",
    "number theory",
    "combinatorics",
    "数学",
    "純粋数学",
    "応用数学",
    "方程式",
    "モジュライ空間",
  ],
  "化学・素材": [
    "chemistry",
    "chemical",
    "chemical reaction",
    "reaction",
    "catalyst",
    "catalysis",
    "polymer",
    "materials science",
    "nanomaterial",
    "化学",
    "触媒",
    "高分子",
    "材料",
    "素材",
  ],
  "経済・金融": [
    "econom",
    "macroeconom",
    "microeconom",
    "finance",
    "financial",
    "bank",
    "investment",
    "insurance",
    "stock market",
    "financial market",
    "経済",
    "経済学",
    "金融",
    "投資",
    "保険",
  ],
  "経営・マーケティング": [
    "marketing",
    "omnichannel",
    "advertising",
    "advertisement",
    "Google Ads",
    "CMO",
    "franchise",
    "venture capital",
    "VC",
    "management strategy",
    "business strategy",
    "retail",
    "consumer behavior",
    "経営",
    "経営戦略",
    "マーケティング",
    "広告",
    "小売",
    "フランチャイズ",
    "オムニチャネル",
  ],
  "心理・人間科学": [
    "psycholog",
    "cognitive",
    "behavioral science",
    "behavioural science",
    "ergonomics",
    "human factors",
    "decision making",
    "decision-making",
    "mental workload",
    "ironies of automation",
    "time pressure",
    "心理",
    "心理学",
    "認知心理",
    "行動科学",
    "人間工学",
    "意思決定",
  ],
  "社会・政策・法": [
    "sociolog",
    "politic",
    "public policy",
    "social policy",
    "policy making",
    "legislation",
    "legal",
    "jurisprudence",
    "welfare",
    "labor",
    "labour",
    "社会学",
    "政治",
    "政策",
    "福祉",
    "労働",
    "法律",
    "法学",
  ],
  "防衛・安全保障": [
    "defense",
    "defence",
    "military",
    "national security",
    "security policy",
    "deterrence",
    "防衛",
    "軍事",
    "安全保障",
  ],
  "言語・教育": [
    "linguistic",
    "language",
    "education",
    "teaching",
    "pedagogy",
    "learning science",
    "natural language",
    "natural languages",
    "second language",
    "language acquisition",
    "言語",
    "言語学",
    "教育",
    "教育学",
    "学習科学",
    "語学",
    "授業",
    "自然言語",
  ],
  "音楽": [
    "music",
    "musical",
    "chord progression",
    "counterpoint",
    "chopin",
    "music theory",
    "music information retrieval",
    "音楽",
    "音楽理論",
    "作曲",
    "コード進行",
    "対位法",
  ],
  "メディア・エンタメ": [
    "broadcasting",
    "cinema",
    "film",
    "movie",
    "video game",
    "gaming",
    "journalism",
    "news media",
    "social media",
    "entertainment",
    "メディア",
    "エンタメ",
    "放送",
    "映画",
    "ゲーム",
    "ジャーナリズム",
  ],
  "スポーツ": [
    "sport",
    "athletic",
    "athlete",
    "physical training",
    "exercise",
    "soccer",
    "basketball",
    "baseball",
    "marathon",
    "スポーツ",
    "競技",
    "アスリート",
    "トレーニング",
  ],
};

/**
 * ロボティクス分野の localization（自己位置推定・環境推定）をソフトウェア翻訳（l10n）から区別する。
 */
export function matchesRoboticsLocalization(haystackRaw: string): boolean {
  if (!/\blocali[sz]ations?\b/i.test(haystackRaw)) return false;

  const isSoftwareContext =
    /\bsoftware\s+(?:[a-z-]+\s+){0,3}locali[sz]ations?\b/i.test(haystackRaw) ||
    /\blocali[sz]ations?\s+(?:of|in|for)\s+(?:[a-z-]+\s+){0,3}software\b/i.test(haystackRaw) ||
    /\b(?:ui|web|apps?|user interfaces?)\s+(?:[a-z-]+\s+){0,2}locali[sz]ations?\b/i.test(haystackRaw) ||
    /\blocali[sz]ations?\s+(?:of|in|for)\s+(?:[a-z-]+\s+){0,2}(?:ui|web|apps?|user interfaces?)\b/i.test(haystackRaw) ||
    /(?:ソフトウェア|アプリ|web|ui|ユーザーインターフェース).{0,20}(?:ローカライズ|ローカライゼーション|翻訳)/i.test(haystackRaw) ||
    /(?:ローカライズ|ローカライゼーション|翻訳).{0,20}(?:ソフトウェア|アプリ|web|ui)/i.test(haystackRaw);

  if (!isSoftwareContext) {
    return true;
  }

  // ソフトウェアが併記されていても、ロボットやSLAM・自律移動等のロボティクス文脈があれば自己位置推定として扱う
  const isRoboticsContext =
    /\b(?:robots?|robotic|slam|odometry|kinematics|autonomous vehicle|self-locali[sz]ations?|indoor locali[sz]ations?|mobile robot)\b/i.test(haystackRaw) ||
    /(?:ロボット|自己位置推定|自律移動)/i.test(haystackRaw);

  return isRoboticsContext;
}

/**
 * 自然言語・教育分野の language をプログラミング言語から区別する。
 */
export function matchesEducationLanguage(haystackRaw: string): boolean {
  if (!/\blanguages?\b/i.test(haystackRaw)) return false;

  // プログラミング・計算機言語の表現を取り除いた上で、自然言語・語学・教育の文脈としての language が残るか判定
  // machine learning 等の一般的な表現を壊さないよう、間に語を挟めるのは programming/scripting 等に限定する
  const stripped = haystackRaw
    .replace(
      /\b(?:programming|scripting|domain-specific)\s+(?:[a-z-]+\s+){0,2}languages?\b/gi,
      " ",
    )
    .replace(/\blanguages?\s+(?:for|in)\s+(?:programming|software|coding)\b/gi, " ")
    .replace(
      /\b(?:machine|assembly|markup|query|specification|hardware description|functional|object-oriented|imperative|declarative|typed|concurrent)\s+languages?\b/gi,
      " ",
    )
    .replace(/(?:プログラミング|プログラム|スクリプト|機械|問い合わせ)\s*言語/gu, " ");

  return /\blanguages?\b/i.test(stripped);
}

/**
 * 日本語の「言語」について、プログラミング言語を除外して自然言語・教育文脈か判定する。
 */
export function matchesEducationJapaneseLanguage(haystackRaw: string): boolean {
  if (!haystackRaw.includes("言語")) return false;

  const stripped = haystackRaw.replace(/(?:プログラミング|プログラム|スクリプト|機械|問い合わせ)\s*言語/gu, " ");
  return stripped.includes("言語");
}

/**
 * 日本語の「物理」について、地球物理や物理層など他分野の複合語を除外して判定する。
 */
export function matchesPhysicsJapanese(haystackRaw: string): boolean {
  if (!haystackRaw.includes("物理")) return false;
  const stripped = haystackRaw.replace(/(?:地球|生物)\s*物理|物理\s*(?:層|アドレス|メモリ|破壊|削除)/gu, " ");
  return stripped.includes("物理");
}

/**
 * 化学分野の reaction について、reaction time などの非化学用法を除外して判定する。
 */
export function matchesChemicalReaction(haystackRaw: string): boolean {
  if (!/\breactions?\b/i.test(haystackRaw)) return false;
  const stripped = haystackRaw.replace(
    /\b(?:reaction\s+times?|adverse\s+reactions?|chain\s+reactions?|emotional\s+reactions?)\b/gi,
    " ",
  );
  return /\breactions?\b/i.test(stripped);
}

/**
 * メディア・エンタメ分野の「ゲーム」について、ゲーム理論（経済・数学）を除外して判定する。
 */
export function matchesEntertainmentGame(haystackRaw: string): boolean {
  if (!haystackRaw.includes("ゲーム")) return false;
  const stripped = haystackRaw.replace(/ゲーム\s*理論/gu, " ");
  return stripped.includes("ゲーム");
}

/**
 * 生命科学分野の cellular について、cellular network 等の通信・計算機文脈を除外して判定する。
 */
export function matchesBiologyCellular(haystackRaw: string): boolean {
  if (!/\bcellular\b/i.test(haystackRaw)) return false;
  const stripped = haystackRaw.replace(
    /\bcellular\s+(?:networks?|communications?|systems?|automata|traffic|base\s+stations?|iot)\b/gi,
    " ",
  );
  return /\bcellular\b/i.test(stripped);
}

/**
 * メディア・エンタメ分野の film について、thin film 等の材料・半導体文脈を除外して判定する。
 */
export function matchesCinemaFilm(haystackRaw: string): boolean {
  if (!/\bfilms?\b/i.test(haystackRaw)) return false;
  const stripped = haystackRaw
    .replace(
      /\b(?:thin|thick|polymer|nano|optical|oxide|metal|carbon|piezoelectric|dielectric|ferroelectric|bio)[- ]films?\b/gi,
      " ",
    )
    .replace(/\bfilms?\s+(?:deposition|thickness|growth|fabrication|coating)\b/gi, " ");
  return /\bfilms?\b/i.test(stripped);
}

/**
 * モビリティ・交通分野の traffic について、network traffic 等の通信文脈を除外して判定する。
 */
export function matchesMobilityTraffic(haystackRaw: string): boolean {
  if (!/\btraffic\b/i.test(haystackRaw)) return false;
  const stripped = haystackRaw.replace(
    /\b(?:network|internet|packet|data|web|tcp|http|malicious|encrypted)\s+traffic\b/gi,
    " ",
  );
  return /\btraffic\b/i.test(stripped);
}

type IndustryKeywordMatcher = RegExp | ((haystackRaw: string) => boolean);

const INDUSTRY_WORD_PATTERNS: Record<string, IndustryKeywordMatcher> = {
  AI: /\bAI\b/i,
  LLM: /\bLLMs?\b/i,
  FET: /\bFETs?\b/i,
  GAA: /\bGAAs?\b/i,
  ROS: /\bROS\b/i,
  SLAM: /\bSLAM\b/i,
  EV: /\bEVs?\b/,
  UAV: /\bUAVs?\b/i,
  DNA: /\bDNA\b/i,
  RNA: /\bRNA\b/i,
  VC: /\bVCs?\b/,
  CMO: /\bCMOs?\b/,
  crop: /\bcrops?\b/i,
  farm: /\bfarm\w*\b/i,
  sport: /\bsports?\b/i,
  labor: /\blabors?\b/i,
  labour: /\blabours?\b/i,
  marine: /\bmarine\b/i,
  legal: /\blegal(?:ly|ity)?\b/i,
  rocket: /\brockets?\b/i,
  exercise: /\bexercises?\b/i,
  drone: /\bdrones?\b/i,
  bank: /\bbanks?\b/i,
  movie: /\bmovies?\b/i,
  gaming: /\bgaming\b/i,
  weather: /\bweather\b/i,
  retail: /\bretail\w*\b/i,
  localization: matchesRoboticsLocalization,
  language: matchesEducationLanguage,
  言語: matchesEducationJapaneseLanguage,
  物理: matchesPhysicsJapanese,
  reaction: matchesChemicalReaction,
  ゲーム: matchesEntertainmentGame,
  cellular: matchesBiologyCellular,
  film: matchesCinemaFilm,
  traffic: matchesMobilityTraffic,
};

export function isOtherIndustryValue(v: string): boolean {
  const t = v.trim();
  return !t || t === "その他" || t.startsWith("その他");
}

export type PaperIndustryMatch = {
  industry: string;
  score: number;
  matchedKeywords: string[];
};

/** 選択肢ごとにスコアと一致キーワードを計算し、スコア降順（同点は options 順）で返す。 */
export function matchPaperIndustries(options: string[], haystackRaw: string): PaperIndustryMatch[] {
  const seen = new Set<string>();
  const usable: string[] = [];
  for (const rawOpt of options) {
    const opt = rawOpt.trim();
    if (!seen.has(opt) && Object.hasOwn(INDUSTRY_KEYWORDS, opt)) {
      seen.add(opt);
      usable.push(opt);
    }
  }
  const hay = normalizeKey(haystackRaw);
  const results: PaperIndustryMatch[] = [];
  for (const opt of usable) {
    const keys = INDUSTRY_KEYWORDS[opt] ?? [];
    let score = 0;
    const matchedKeywords: string[] = [];
    for (const k of keys) {
      const nk = normalizeKey(k);
      // 略語や crop が cross / mail / microprocessor の一部に一致するのを避ける。
      // 文脈依存のキーワード（language, localization, 言語, 物理, reaction 等）は文脈判定を行う。
      const wordPattern = INDUSTRY_WORD_PATTERNS[k];
      let matches = false;
      if (typeof wordPattern === "function") {
        matches = wordPattern(haystackRaw);
      } else if (wordPattern) {
        matches = wordPattern.test(haystackRaw);
      } else {
        matches = Boolean(nk && hay.includes(nk));
      }
      if (matches) {
        score += nk.length;
        matchedKeywords.push(k);
      }
    }
    if (score > 0) {
      results.push({ industry: opt, score, matchedKeywords });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

/** 新しい選択肢から最も一致する業界を選ぶ。分野の根拠がなければ未選択にする。 */
export function pickPaperIndustry(options: string[], haystackRaw: string): string {
  return matchPaperIndustries(options, haystackRaw)[0]?.industry ?? "";
}
