import { createRequire } from "module";
const { createCrackDetector } = createRequire(import.meta.url)("./audio-crack.js");
const gate = createCrackDetector(() => {})._gate;
let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = got === want;
  console.log((ok ? "PASS" : "FAIL") + " " + name + " got=" + got);
  ok ? pass++ : fail++;
};
// Synthetic measurements at 30ms polls. floorAbs=1200, base=200.
const base = { base: 200, floorAbs: 1200 };
// Bat crack: huge HF band jump in one poll, impulse crest, fast decay.
const crack = { ...base, bandE: 9000, prevBandE: 300, hfRatio: 0.55,
                peak: 0.6, crest: 7, decayBandE: 1200 };
// Loud talking near mic: band energy high but ramps slowly, low crest,
// sustains at 90ms. This counted as swings before 2026-12-16.
const voice = { ...base, bandE: 6000, prevBandE: 4200, hfRatio: 0.4,
                peak: 0.35, crest: 2.6, decayBandE: 5200 };
// Shout / sharp syllable onset: fast-ish rise, still sustained + low crest.
const shout = { ...base, bandE: 8000, prevBandE: 1500, hfRatio: 0.45,
                peak: 0.5, crest: 3.0, decayBandE: 6000 };
// Net thud: LF dominant.
const thud = { ...base, bandE: 5000, prevBandE: 200, hfRatio: 0.12,
               peak: 0.4, crest: 6, decayBandE: 800 };
// Quiet crack (far mic / soft bat): lower energy, still transient-shaped.
const softCrack = { ...base, bandE: 1800, prevBandE: 250, hfRatio: 0.5,
                    peak: 0.08, crest: 5.5, decayBandE: 400 };

t("crack fires strict", gate(crack, "strict").fire, true);
t("voice rejected strict", gate(voice, "strict").fire, false);
t("voice rejected normal", gate(voice, "normal").fire, false);
t("voice rejected sensitive", gate(voice, "sensitive").fire, false);
t("shout rejected strict", gate(shout, "strict").fire, false);
t("thud rejected strict", gate(thud, "strict").fire, false);
t("soft crack rejected strict (floor)", gate(softCrack, "strict").fire, false);
t("soft crack fires sensitive", gate(softCrack, "sensitive").fire, true);
t("voice blocked by rise+crest+decay",
  gate(voice, "strict").blockedBy.join("+"), "rise+crest+decay");
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
