/**
 * Cleanroom Differential Scoring Verification:
 * Cross-checks Futari's Rust/WASM scorer (`mahjong-core`) against the independent
 * MIT-licensed `@kobalab/majiang-core` across diverse Tsumo, closed Ron, Double Riichi,
 * Kiriage Mangan, Chiitoitsu, Kokushi, and Yakuman hands.
 *
 * Usage:
 *   npm run test:diff   (requires built WASM in `apps/web/src/wasm/`)
 *
 * Exit codes:
 *   0  All test cases matched identically.
 *   1  Mismatch or missing WASM build.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(path.join(rootDir, 'apps', 'web', 'package.json'));
const Majiang = require('@kobalab/majiang-core');

const wasmJsPath = path.join(rootDir, 'apps', 'web', 'src', 'wasm', 'mahjong_wasm.js');
const wasmBinPath = path.join(rootDir, 'apps', 'web', 'src', 'wasm', 'mahjong_wasm_bg.wasm');

const wasmMod = await import(pathToFileURL(wasmJsPath).href);
const wasmBytes = fs.readFileSync(wasmBinPath);
await wasmMod.default({ module_or_path: wasmBytes });
wasmMod.init_engine();

const TEST_CASES = [
  // { hand, win, dora, riichi, doubleRiichi, ippatsu, haitei, dealer, kiriage, tsumo }
  {
    hand: '123m45556p234678s',
    win: '6s',
    dora: '1z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Pinfu Tsumo 2h 20f dealer
  {
    hand: '123m45556p234678s',
    win: '6s',
    dora: '1z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: false,
    tsumo: true,
  }, // Pinfu Tsumo 2h 20f child
  {
    hand: '123m45556p234678s',
    win: '6s',
    dora: '1z',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: false,
    tsumo: false,
  }, // Closed Ron Riichi Pinfu 2h 30f child
  {
    hand: '1133m5577p99s1133z',
    win: '3z',
    dora: '2z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Chiitoi Tsumo 3h 25f
  {
    hand: '1133m5577p99s1133z',
    win: '3z',
    dora: '2z',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: false,
    tsumo: false,
  }, // Chiitoi Closed Ron 3h 25f child
  {
    hand: '223344m556677p88s',
    win: '4m',
    dora: '1z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Ryanpeikou + Pinfu + Tanyao + Tsumo
  {
    hand: '223344m567p234s88p',
    win: '6p',
    dora: '9s',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // 4h 30f Tenhou (11700)
  {
    hand: '223344m567p234s88p',
    win: '6p',
    dora: '9s',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: true,
    tsumo: true,
  }, // 4h 30f Kiriage (12000)
  {
    hand: '234m234p234s678p55m',
    win: '6p',
    dora: '1z',
    riichi: true,
    ippatsu: true,
    haitei: false,
    dealer: true,
    kiriage: true,
    tsumo: true,
  }, // Sanshoku + Pinfu + Tanyao + Riichi + Ippatsu + Tsumo
  {
    hand: '234m234p234s678p55m',
    win: '6p',
    dora: '1z',
    riichi: true,
    doubleRiichi: true,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: true,
    tsumo: false,
  }, // Double Riichi Closed Ron
  {
    hand: '123456789m234s55p',
    win: '5p',
    dora: '9p',
    riichi: true,
    ippatsu: false,
    haitei: true,
    dealer: false,
    kiriage: false,
    tsumo: true,
  }, // Ittsu + Riichi + Tsumo + Haitei
  {
    hand: '111m999m111p999p55z',
    win: '5z',
    dora: '1m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Suuankou Tanki
  {
    hand: '123m789m123p789s11z',
    win: '7m',
    dora: '7z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Chanta + Tsumo
  {
    hand: '123m789m123p789s99p',
    win: '7m',
    dora: '7z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Junchan + Tsumo
  {
    hand: '222m444p666s888m55p',
    win: '5p',
    dora: '1z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Suuankou Tanki tanyao
  {
    hand: '1112345678999m5m',
    win: '5m',
    dora: '1z',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Junsei Chuuren
  {
    hand: '19m19p19s12345677z',
    win: '7z',
    dora: '2m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Kokushi 13-wait
  {
    hand: '234m406p234s567m88s',
    win: '6p',
    dora: '4p',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: true,
    tsumo: true,
  }, // Akadora + Dora + Riichi + Tsumo + Tanyao + Pinfu
  {
    hand: '111z234m567p234s99m',
    win: '9m',
    dora: '1m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Double East (2 han) + Tsumo
  {
    hand: '555z666z77z234m567p',
    win: '7z',
    dora: '1m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
  }, // Shousangen + Haku + Hatsu + Tsumo
  {
    hand: '111m222p333s444s77z',
    win: '7z',
    dora: '9m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
    doubleYakuman: true,
  }, // Suuankou Tanki Double Yakuman
  {
    hand: '111m222p333s444s77z',
    win: '4s',
    dora: '9m',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: false,
    tsumo: false,
  }, // Shanpon Ron -> Sanankou + Toitoi (not Suuankou!) + open triplet fu
  {
    hand: '11z234m567p222s456s',
    win: '3m',
    dora: '9p',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
    doubleWind4Fu: true,
  }, // Double East pair (4fu) + 222s ankou (4fu) + kanchan (2fu) + tsumo (2fu) = 32 -> 40fu
  {
    hand: '11z234m567p222s456s',
    win: '3m',
    dora: '9p',
    riichi: true,
    ippatsu: false,
    haitei: false,
    dealer: true,
    kiriage: false,
    tsumo: true,
    doubleWind4Fu: false,
  }, // Double East pair (2fu) + 222s ankou (4fu) + kanchan (2fu) + tsumo (2fu) = 30fu
  {
    hand: '123m456p789s234p99m',
    win: '3m',
    dora: '8p',
    riichi: false,
    ippatsu: false,
    haitei: true,
    dealer: false,
    kiriage: false,
    tsumo: false,
  }, // Houtei Raoyui (last discard Ron, penchan wait so Houtei is the only yaku)
  {
    hand: '123m456p789s234p99m',
    win: '3m',
    dora: '8p',
    riichi: false,
    ippatsu: false,
    haitei: false,
    dealer: false,
    kiriage: false,
    tsumo: false,
    expectNull: true,
  }, // Yakuless closed Ron (penchan wait, no Pinfu/Tanyao) -> null
];

function mpszToKobalab(handMpsz, winMpsz, isTsumo) {
  const suits = { m: [], p: [], s: [], z: [] };
  let digits = [];
  for (const ch of handMpsz) {
    if (ch >= '0' && ch <= '9') digits.push(ch);
    else if (suits[ch]) {
      suits[ch].push(...digits);
      digits = [];
    }
  }
  const winSuit = winMpsz[1];
  const winDig = winMpsz[0];
  const idx = suits[winSuit].indexOf(winDig);
  if (idx >= 0) suits[winSuit].splice(idx, 1);
  let paistr = '';
  for (const s of ['m', 'p', 's', 'z']) {
    if (suits[s].length > 0) paistr += s + suits[s].join('');
  }
  const shoupai = Majiang.Shoupai.fromString(paistr);
  if (isTsumo) {
    shoupai.zimo(winSuit + winDig);
  }
  return shoupai;
}

function toKobalabPai(mpsz) {
  return mpsz[1] + mpsz[0];
}

let passed = 0;
for (const tc of TEST_CASES) {
  const handTiles = wasmMod.parse_mpsz_js(tc.hand);
  const winTile = wasmMod.parse_mpsz_js(tc.win)[0];
  const doraInd = wasmMod.parse_mpsz_js(tc.dora)[0];

  const rules = {
    preset: 'custom',
    mode: 'normal',
    max_turns: 18,
    round_wind: 'east',
    seat_wind: tc.dealer ? 'east' : 'south',
    akadora: true,
    kiriage_mangan: tc.kiriage,
    kazoe_yakuman: true,
    double_yakuman: Boolean(tc.doubleYakuman),
    ippatsu: true,
    double_riichi: true,
    haitei: true,
    uradora: false,
    double_wind_pair_4fu: tc.doubleWind4Fu !== false,
    tenpai_exact_without_replacement: true,
  };

  const futari = wasmMod.score_hand_js({
    hand14: handTiles,
    win_tile: winTile.kind,
    dora_indicators: [doraInd.kind],
    uradora_indicators: [],
    is_riichi: tc.riichi,
    is_double_riichi: Boolean(tc.doubleRiichi),
    is_ippatsu: tc.ippatsu,
    is_haitei: tc.haitei,
    is_tenhou: false,
    is_tsumo: tc.tsumo,
    rules,
  });

  const shoupai = mpszToKobalab(tc.hand, tc.win, tc.tsumo);
  const ronPai = tc.tsumo ? null : `${toKobalabPai(tc.win)}+`;
  const kRule = Majiang.rule({
    切り上げ満貫あり: tc.kiriage,
    ダブル役満あり: Boolean(tc.doubleYakuman),
    役満の複合あり: true,
    連風牌は2符: tc.doubleWind4Fu === false,
  });
  const kRes = Majiang.Util.hule(shoupai, ronPai, {
    rule: kRule,
    zhuangfeng: 0,
    menfeng: tc.dealer ? 0 : 1,
    hupai: {
      lizhi: tc.doubleRiichi ? 2 : tc.riichi ? 1 : 0,
      yifa: tc.ippatsu,
      haidi: tc.haitei ? (tc.tsumo ? 1 : 2) : 0,
      qianggang: false,
      lingshang: false,
      tianhu: 0,
    },
    baopai: [toKobalabPai(tc.dora)],
    fubaopai: null,
    jicun: { changbang: 0, lizhibang: 0 },
  });

  if (tc.expectNull) {
    if (futari !== null && futari !== undefined) {
      console.error(`Expected null (yakuless) on ${tc.hand}, got Futari=${JSON.stringify(futari)}`);
      process.exit(1);
    }
    if (kRes && kRes.defen > 0) {
      console.error(`Expected yakuless (0 pts) on ${tc.hand}, got Kobalab=${JSON.stringify(kRes)}`);
      process.exit(1);
    }
    passed++;
    continue;
  }

  if (!futari || !kRes) {
    console.error(
      `Mismatch null on ${tc.hand}: futari=${Boolean(futari)}, kobalab=${Boolean(kRes)}`,
    );
    process.exit(1);
  }
  const kYakuman = kRes.damanguan ?? 0;
  const hanFuMismatch = kYakuman === 0 && (futari.han !== kRes.fanshu || futari.fu !== kRes.fu);
  if (futari.points !== kRes.defen || futari.yakuman_mult !== kYakuman || hanFuMismatch) {
    console.error(
      `SCORE MISMATCH on ${tc.hand} (win ${tc.win}, tsumo=${tc.tsumo}, dealer=${tc.dealer}, kiriage=${tc.kiriage}):\n` +
        `  Futari:  ${futari.points} (${futari.han}h ${futari.fu}f, ym=${futari.yakuman_mult}) yaku=${JSON.stringify(futari.yaku)}\n` +
        `  Kobalab: ${kRes.defen} (${kRes.fanshu}h ${kRes.fu}f, ym=${kYakuman}) yaku=${JSON.stringify(kRes.hupai)}`,
    );
    process.exit(1);
  }
  passed++;
}

console.log(
  `[diff-scoring] ${passed}/${TEST_CASES.length} diverse Riichi hands (Tsumo + Closed Ron + Double Riichi) matched @kobalab/majiang-core 100% identically!`,
);
