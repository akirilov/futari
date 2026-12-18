# Futari Statistical Methodology & Model Calibration

This document is the single-source audit reference for every statistical model, rule adjustment, probability assumption, and empirical calibration constant used by **Futari's** solver (currently covering **Classic Solo**, **Realistic Mode**, and **3-Player Mahjong / Sanma**).

All constants documented here correspond directly to inline provenance comments in [`crates/mahjong-core/src/ev/`](../crates/mahjong-core/src/ev/), [`crates/mahjong-core/src/scoring.rs`](../crates/mahjong-core/src/scoring.rs), [`crates/mahjong-core/src/rules.rs`](../crates/mahjong-core/src/rules.rs), and [`crates/mahjong-core/src/yaku_odds/`](../crates/mahjong-core/src/yaku_odds/). A machine-readable archive of all collected Tenhou Houou reference figures and solver sensitivity benchmarks is stored in [`docs/data/houou_reference_stats.json`](data/houou_reference_stats.json).

---

## 1. Overview: Classic Solo vs. Realistic Mode

| Dimension | Classic Mode (`ev_model: solo`) | Realistic Mode (`ev_model: realistic_4p`) |
| --- | --- | --- |
| **Win Paths** | Self-draw (**Tsumo**) only | **Tsumo + Closed Ron** (competing-risks hazard split) |
| **Menzen Tsumo** | Always awarded on closed wins | Awarded on Tsumo only; **closed Ron requires a real yaku** (yakuless Dama Ron is rejected) |
| **Wait Quality** | All unseen waits equal (`1.00×`) | **Houou tile-class Ron weighting** (`0.80×` on `4–6` up to `1.75×` on guest winds); Tsumo stays `1.00×` |
| **Riichi Stick** | Ignored (`0` pt deposit cost) | **1,000-pt declaration risk** (`−1000 × (1 − P(win))`) |
| **Furiten** | Ignored by default (optional heuristic penalty `p / (1 − (1−p)^k)`) | **Natural Tsumo-only** (furiten tenpai sets Ron rate to `0`) |
| **Ippatsu** | 100% on next-turn Tsumo | **85% unbroken** by opponent calls (tunable); self-Kita cancels Ippatsu |
| **Round Length** | Full 18 turns | **Houou opponent-win cutoff hazard** (rounds end early when opponents win) |
| **Uradora** | Exact 5-bucket hypergeometric expectation | Exact 5-bucket hypergeometric expectation |
| **3P (Sanma) Support** | 108-tile wall, `1m→9m` dora wrap, Tsumo-loss, exact Kita (`北抜き`) DP | Same 3P rules + **2-opponent `k` scaling** & **3P Houou cutoff schedule** |

---

## 2. Realistic Mode Statistical Adjustments (4P & 3P)

### 2.1 Competing-Risks Tsumo / Ron Hazard Model (`k_riichi`, `k_dama`)

In real multi-player Mahjong, a tenpai hand wins either by self-draw (Tsumo) or off an opponent's discard (Ron). Because opponents fold against declared Riichi (and to a lesser extent against late Dama), opponent discards produce fewer wins per turn than naive uniform draws (`k = 4.0` in 4P, `k = 3.0` in 3P).

Futari models each remaining turn $j \in \{1, \dots, \text{rem}\}$ using an exact competing-risks hazard split with effective draw multiplier $k \ge 1.0$:

- Let $U$ be the total unseen winning tiles, $U_{\text{ron}} = \sum_{c} r_c \cdot w_{\text{ron}}(c)$ be the wait-weighted unseen Ron count, and $D_j$ be the remaining unseen wall count on step $j$ (decreasing without replacement when `tenpai_exact_without_replacement` is enabled).
- Single-draw Tsumo hit probability:
  $$p_t = \min\!\left(1,\; \frac{U}{D_j}\right)$$
- Opponent Ron draw multiplier: $m_{\text{ron}} = \max(0, k - 1)$ (set to $0$ when furiten or Ron is disabled).
- Single-turn combined Ron probability across opponents:
  $$p_r = 1 - \left(1 - \frac{U_{\text{ron}}}{D_j}\right)^{m_{\text{ron}}}$$
- Combined turn win probability:
  $$p_{\text{hit}} = 1 - (1 - p_t)(1 - p_r)$$
- Exact competing-risks Tsumo vs. Ron conditional shares (from continuous-time hazard rates $h_t = -\ln(1 - p_t)$ and $h_r = -m_{\text{ron}} \ln(1 - p_{r,\text{unit}})$):
  $$w_{\text{tsumo}} = \frac{h_t}{h_t + h_r}, \qquad w_{\text{ron}} = 1 - w_{\text{tsumo}}$$

For small $p$ with $w_{\text{ron}} = 1$, $w_{\text{tsumo}} \to 1 / k$ and $w_{\text{ron}} \to (k - 1) / k$.

#### Default Calibration & Sources

| Constant | 4P Default | 3P Scaled Default | Implied Tsumo / Ron Split | Source & Methodology |
| --- | --- | --- | --- | --- |
| `DEFAULT_REALISTIC_K_RIICHI` | **`2.2`** | **`1.80`** | 4P: ~45.5% Tsumo / 54.5% Ron<br>3P: ~55.6% Tsumo / 44.4% Ron | Calibrated to published Tenhou Houou (鳳凰卓, 7-dan+) 4P Riichi win splits (~45% Tsumo / ~55% Ron under active defense). 3P scales the opponent-draw term `(k − 1)` by `2/3` (`1 + 1.2 × 2/3 = 1.80`), aligning with Tenhou Houou Sanma (~50–55% Tsumo-leaning Riichi split). |
| `DEFAULT_REALISTIC_K_DAMA` | **`3.0`** | **`2.33`** | 4P: ~33.3% Tsumo / 66.7% Ron<br>3P: ~42.9% Tsumo / 57.1% Ron | Calibrated to published Tenhou Houou 4P Dama win splits (~33% Tsumo / ~67% Ron, as opponents fold less against silent tenpai). 3P scales `(k − 1)` by `2/3` (`1 + 2.0 × 2/3 = 2.33`). |

Both `k_riichi` and `k_dama` are user-tunable via named **Opponent Defense** presets in **Settings & Packs**. In 3P, the solver applies:
$$k_{3\text{P}} = \operatorname{clamp}\!\left(1 + (k_{4\text{P}} - 1)\cdot \frac{2}{3},\; 1.0,\; 3.0\right)$$
so switching `4P ↔ 3P` preserves the user's saved 4P preference while keeping 3P physically bounded at $\le 3.0$ (self + 2 opponents).

#### 4P Oya (Dealer) vs. Ko (Non-Dealer) Calibration (`realistic_seat_adjustments`)

- **Gate:** `EvOptions.realistic_seat_adjustments` (default `true` in Realistic 4P; toggleable in **Settings & Packs**; inactive in 3P Sanma until verified 3P Oya/Ko splits are available).
- **Source & Methodology:** From a 2.5M-hanchan Tenhou Houou 4P dataset, Oya Riichi wins `48.5%` (`25.6%` Tsumo / `22.9%` Ron → `52.8%` Tsumo share → `k ≈ 1.90`) because opponents fold tighter against `1.5×` dealer payouts, while Ko Riichi wins `50.1%` (`~43.1%` Tsumo share → `k ≈ 2.30`). Similarly, Oya faces three non-dealers (~60% combined opponent win share) vs. Ko facing one dealer + two non-dealers (~66%).
- **Exact Mean-Preserving Split (`0.25 × Oya + 0.75 × Ko = 1.00`):**
  - **`k_riichi` opponent multiplier `(k − 1)`:** Oya `× 0.75` (`1.90` at default `2.2`), Ko `× 13/12` (`2.30` at default `2.2`).
  - **4P Cutoff Hazard:** Oya `× 0.90` (`[0.90%, 4.05%, 7.65%, 9.45%]`, 18-turn survival `32.8%`), Ko `× 31/30` (`[1.03%, 4.65%, 8.78%, 10.85%]`, 18-turn survival `27.6%`).
  - Across 778 dealt mid-game hands in `mahjong-core` ([`houou_reference_stats.json`](data/houou_reference_stats.json)), the two Oya effects largely offset in raw EV (`−35.9 pts` / `−3.0%` SD `1.8%` for Oya; `+10.3 pts` / `+1.7%` SD `1.1%` for Ko) while shifting borderline Oya Riichi vs. Dama spots toward Dama (`−61.8 pts` avg, larger on high-value Oya Dama hands).

---

### 2.2 Houou Tile-Class Ron Weighting (`wait_ron_weight`)

- **Gate:** `EvOptions.realistic_wait_weights` (default `true` in Realistic mode; toggleable in **Settings & Packs**).
- **Why:** Treating every unseen tile as equally likely to be dealt in by Ron undervalues terminal/honor waits (`1/9`, guest winds, yakuhai) and overvalues middle-tile waits (`4/5/6` kanchan/shanpon).
- **Source & Methodology:** Derived from published Tenhou Houou wait-tile breakdowns across millions of Riichi hands (e.g., *Modern Mahjong Theory* / Houou wait-tile analysis):
  - **Tsumo rate per unseen copy is strictly flat (`1.00×`)** across all tile classes (purely proportional to remaining wall count).
  - **Ron rate varies strongly by tile utility and opponent folding:** inner simples (`4/5/6`, ~4.6% Ron) are retained longest and folded hardest, terminals (`1/9`, ~9.5% Ron) are discarded ~2× as often, and honors (`1z–7z`, ~12.5–14.2%+ Ron, highest for non-value guest winds) are discarded ~2.5–3× as often.
  - Multipliers are normalized so a typical Houou wait mix (heavily weighted toward `3–7` ryanmen) averages `~1.00×`, preserving overall `k_riichi` / `k_dama` calibration.

| Tile Class | Ron Multiplier (`wait_ron_weight`) | Tsumo Multiplier |
| --- | --- | --- |
| Inner simples (`4`, `5`, `6`) | **`0.80×`** | `1.00×` |
| Middle-outer simples (`3`, `7`) | **`0.95×`** | `1.00×` |
| Outer simples (`2`, `8`) | **`1.08×`** | `1.00×` |
| Terminals (`1`, `9`) | **`1.35×`** | `1.00×` |
| Value honors (dragons, round wind, seat wind) | **`1.45×`** | `1.00×` |
| Guest (non-value) winds | **`1.75×`** | `1.00×` |

Each wait tile's Ron score expectation is weighted proportionally by `(remaining_copies × wait_ron_weight(kind))`, while Tsumo score expectation remains weighted strictly by `remaining_copies`.

---

### 2.3 1,000-pt Riichi Declaration Stick Cost (`RIICHI_STICK_COST`)

- **Constant:** `RIICHI_STICK_COST = 1000.0` (applied in Realistic mode only, both 4P and 3P).
- **Formula:**
  $$\text{EV}_{\text{net}}(\text{Riichi}) = \text{EV}_{\text{gross}}(\text{Riichi}) - 1000 \cdot \bigl(1 - P(\text{win})\bigr)$$
- **Methodology:**
  - Winning a Riichi hand recovers your own 1,000-pt stick (net `0` stick change); failing to win forfeits the 1,000-pt deposit.
  - Inside `eval_hand_13` (future turns where you have not yet declared Riichi), a negative net Riichi EV is floored at `0.0` because a rational player would decline to declare Riichi rather than pay 1,000 pts for negative EV (e.g., Turn 17 dead/weak wait).
  - At the root **Riichi vs. Dama** comparison (`evaluate_riichi_decision_with_kita`) and for root tenpai discards, the full net EV is shown (allowing negative EV if declaring Riichi on Turn 17 is strictly losing), while `avg_win_score` recovers the true **gross** average winning payout:
    $$\text{avg\_win\_score} = \frac{\text{EV}_{\text{net}} + 1000 \cdot (1 - P(\text{win}))}{P(\text{win})}$$

---

### 2.4 Unbroken Ippatsu Rate (`DEFAULT_REALISTIC_IPPATSU_KEEP`)

- **Constant:** `DEFAULT_REALISTIC_IPPATSU_KEEP = 0.85` (user-tunable: `75%`–`100%`).
- **Source & Methodology:**
  - In 4P, calibrated to published Tenhou Houou statistics (~15–20% Ippatsu rate on Riichi wins, corresponding to ~15% probability that an opponent Chii/Pon/Kan breaks Ippatsu within the first orbit).
  - On turn `j = 1` after Riichi, expected score blends `0.85 × score(ippatsu) + 0.15 × score(no_ippatsu)`.
  - In 3P, `0.85` is retained as the shared tunable default rather than eyeballing an unverified 3P-specific break rate (there is no Chii in 3P, but opponents call Pon and Kita frequently). **Self-Kita canceling your own Ippatsu** (i.e., self-Kita + Rinshan Kaihou never stacking with Ippatsu) is modeled explicitly by exact rules.

---

### 2.5 Opponent-Win Round Cutoff Hazard

In real games, hands rarely reach Turn 18 because an opponent wins first and terminates the round. After each turn `t` (`1..=18`) in which the player has not yet won, the DP multiplies remaining survival by `(1 − h(t))`:

| Table Turn | 4P Cutoff `h_4p(t)` | 3P Cutoff `h_3p(t)` |
| --- | --- | --- |
| Turns `1–4` | `0.010` (1.0% / turn) | `0.015` (1.5% / turn) |
| Turns `5–8` | `0.045` (4.5% / turn) | `0.045` (4.5% / turn) |
| Turns `9–12` | `0.085` (8.5% / turn) | `0.075` (7.5% / turn) |
| Turns `13–18` | `0.105` (10.5% / turn) | `0.085` (8.5% / turn) |

#### Derivation & Target Metrics (Tenhou Houou 7-dan+)

- **4-Player (`houou_opponent_cutoff_hazard`):**
  - Target metrics: ~22% win rate per player (~66% combined 3-opponent win share), ~16% exhaustive draw rate, ~Turn 11–12 average winning turn.
  - Cumulative 18-turn survival if the player never wins:
    $$(1 - 0.01)^4 (1 - 0.045)^4 (1 - 0.085)^4 (1 - 0.105)^6 \approx 0.288$$
    (~71.2% cutoff conditioned on player not winning; ~66% unconditional opponent win share when the player wins ~22% of hands).
- **3-Player Sanma (`houou_sanma_opponent_cutoff_hazard`):**
  - Target metrics: ~28–29% win rate per player (**~57% combined 2-opponent win share** — lower than 4P's ~66% because only 2 opponents compete), ~10–15% exhaustive draw rate, ~Turn 10.5–11.5 average winning turn.
  - Early turns (`1–4`) have higher hazard (`1.5%` vs `1.0%`) due to faster 108-tile tenpai, while later turns (`9–18`) have lower hazard (`7.5%`/`8.5%`) reflecting 2 opponents instead of 3.
  - Cumulative 18-turn survival if the player never wins:
    $$(1 - 0.015)^4 (1 - 0.045)^4 (1 - 0.075)^4 (1 - 0.085)^6 \approx 0.336$$
    (~66.4% cutoff conditioned on player not winning; ~57% unconditional opponent win share when the player wins ~28% of hands).

---

### 2.6 Furiten Handling

- **Realistic Mode (`realistic_furiten: true`):** Exact rule behavior — if any of your tenpai winning tiles (even a 0-remaining dead wait tile) is in your discard river, your hand is marked furiten (`is_furiten = true`) and opponent Ron is disabled (`ron_mult = 0.0`), leaving Tsumo-only wins. The DP propagates `furiten_tenpai_prob` backward across 0–3 shanten so discards that lead to likely-furiten tenpai paths receive `F` / `F XX%` badges and accurate EV penalties.
- **Classic Solo Mode (`furiten_mode: penalize`, optional):** When enabled in Classic Solo mode, applies a saturation-aware multiplier to furiten tenpai branches:
  $$\text{ratio}(p, k) = \frac{p}{1 - (1 - p)^k}$$
  with heuristic default `DEFAULT_FURITEN_K = 3.0` (`2.0` = heavy Riichi folding, `3.0` = typical defense, `4.0` = naive 4-player with zero folding). As $p \to 0$, $\text{ratio} \to 1 / k$; for wide waits (large $p$), saturation prevents collapsing the EV unrealistically to $1/k$.

---

### 2.7 Exact 5-Bucket Hypergeometric Uradora (`scoring.rs`)

When Riichi is declared and `rules.uradora` is enabled, Futari computes the **exact** expected score over the unseen uradora indicator tile by grouping all 34 tile kinds into 5 buckets based on how many copies of the resulting dora tile appear in the winning hand (0, 1, 2, 3, or 4 — plus any `kita_dora` when the indicator is `3z` West in 3P). This matches brute-force enumeration over every unseen indicator tile to floating-point precision while running in $O(1)$ per winning hand.

---

## 3. 3-Player Mahjong (Sanma / 三人麻雀) Rules & Engine Details

### 3.1 Wall Composition & Turn Count
- **Standard 3P Deck (`PracticeMode::Normal`, `sanma: true`):** **108 tiles** (27 kinds × 4 copies). Tiles `2m` through `8m` (including red `0m`) are removed; `1m`, `9m`, `1p–9p`, `1s–9s`, and `1z–7z` remain.
- **Red Fives (Akadora):** Two red fives (`0p` and `0s`) when `rules.akadora` is enabled (`0m` does not exist).
- **Turn Count:** In a 3-player game, $108 - 14\text{ (dead wall)} - 39\text{ (3×13 dealt)} = 55\text{ live tiles}$, giving $55 / 3 \approx 18.3$ draws per player. `max_turns = 18` therefore applies naturally to both 4P and 3P, with 4 dead-wall `rinshan_draws` reserved when Kita is enabled.
- **Single-Suit Practice Modes in 3P:**
  - **Chinitsu (36)** switches from Manzu to **Pinzu (`1p–9p`, with `0p`)** since Manzu only has `1m` and `9m`.
  - **Honitsu (64)** switches to **Pinzu (`1p–9p`) + all 7 honors (`1z–7z`)**, with Kita enabled.
  - **Kokushi (52)** remains all 13 terminals & honors (`1m, 9m, 1p, 9p, 1s, 9s, 1z–7z`).

### 3.2 Dora Indicator Wrap (`1m → 9m`)
- In 3P (`indicator_to_dora_for(ind, true)`), a **`1m` dora or uradora indicator wraps directly to `9m`** (skipping the absent `2m–8m`), and a `9m` indicator wraps back to `1m`. All Pinzu, Souzu, wind, and dragon wraps are unchanged.

### 3.3 Tsumo-Loss (*Tsumo-zon* / ツモ損) Payouts
Standard Tenhou / Mahjong Soul 3-player scoring uses **Tsumo-loss** (no North player to pay the third share):
- Let $a$ be the standard base points (`fu × 2^(han + 2)`, capped at Mangan/Haneman/Baiman/Sanbaiman/Yakuman).
- **Ron:** Identical to 4P (`ceil100(6a)` for dealer, `ceil100(4a)` for non-dealer).
- **Dealer Tsumo:** `2 × ceil100(2a)` (instead of `3 × ceil100(2a)` in 4P).
- **Non-Dealer Tsumo:** `ceil100(2a) + ceil100(a)` (instead of `ceil100(2a) + 2 × ceil100(a)` in 4P).

For example, a non-dealer Mangan Tsumo pays `4,000 + 2,000 = 6,000 pts` (vs. `8,000 pts` on Ron or in 4P), and a dealer Mangan Tsumo pays `2 × 4,000 = 8,000 pts` (vs. `12,000 pts` on Ron or in 4P).

### 3.4 Seats & Match Progression
- Only 3 seats exist: **East (Dealer)**, **South**, and **West** (North is never a seat wind in 3P, so `4z` is never a seat-wind yakuhai).
- **Tonpuu:** 3 hands (`E1–E3`: East → West → South).
- **Hanchan:** 6 hands (`E1–S3`: East/South rounds, 3 seats each).
- **Random Mode:** Draws uniformly from `{East, South}` round wind × `{East, South, West}` seat wind.

### 3.5 Kita (`北抜き`) Rules & Exact EV Modeling
Enabled by default in 3P (`rules.sanma_kita = true`, toggleable in **Settings & Packs**; automatically inactive in Chinitsu where `4z` is absent):

- **Game Mechanics:**
  - Extracting a North (`4z`) tile places it in the **Kita zone**, adds **+1 Dora** (does **not** count as a yaku on its own), and draws a replacement tile from the dead wall (`rinshan_draws`) **without advancing the turn counter**.
  - Winning on the replacement draw awards **`Yaku::RinshanKaihou` (+1 han)** and does **not** stack with Ippatsu or Haitei.
  - **Dora / Uradora Stacking:** If a dora or uradora indicator is **`3z` (West)**, making `4z` (North) the dora tile, every extracted Kita tile counts for **an additional +1 dora** (stacking with the Kita dora itself).
  - Under Riichi, drawing a non-winning `4z` extracts Kita automatically (canceling Ippatsu if still on the first orbit).
  - The classic `Z` auto-discard-honor hotkey skips `4z` whenever Kita is enabled.
- **Exact EV Solver Integration (`ev/analyze.rs`, `ev/solver.rs`):**
  - **Root Action (`kita_candidate`):** Whenever you hold `4z` with Kita enabled, Futari computes the exact EV of calling Kita immediately (expectation over every unseen replacement tile — including immediate `Rinshan Kaihou` Tsumo wins and `eval_hand_13` continuation at the **same** remaining turn count with `kita_dora + 1`) and ranks the **`Kita (北)`** row directly alongside all discard candidates in **What to Discard?**.
  - **Future Kita Free-Reroll (`eval_hand_13`):** At every future turn in the DP when drawing `4z`, the solver evaluates both extracting Kita (free replacement draw at the same `rem` with `kita_dora + 1`) and keeping/discarding `4z`, taking `max(call_kita, keep_north)` so hands that need `4z` (e.g., Kokushi, Chiitoitsu, Tsuuiisou) keep it while normal hands get the exact EV uplift of future Kita draws.
  - **Tenpai / Riichi Kita Recursion (`eval_tenpai_riichi_gross`):** While tenpai and not waiting on `4z`, drawing `4z` recursively folds in immediate Rinshan Kaihou Tsumo plus continuation at `kita_dora + 1` (at most 4 levels deep).

### 3.6 Yaku & Hand Editor Adjustments
- **`Sanshoku Doujun`** is impossible in 3P (since `2m–8m` are removed) and is flagged immediately as incompatible in **"What are the odds...?"**.
- **Hand Editor** hides `2m–8m` and `0m` from the tile palette in 3P and rejects MPSZ / `.hmr` imports containing `2m–8m`.
- **Analytics & COM Benchmarks:** Every `HandRecord` stores `sanma: bool` and `kita_count: u8`. **Detailed Analysis** includes a `Players: All / 4P / 3P` filter, and **COM Simulation** benchmarks are keyed separately for `4p` and `3p`.

---

## 4. Closed Kan (`Ankan` / 暗槓) & Exact Kandora/Uradora EV Model

Enabled by default in Mahjong Soul & Tenhou presets (`rules.ankan = true`; OFF in Classic HMR v1.52 parity, toggleable in **Settings & Packs**; inactive in Kokushi Musou):

- **Game Mechanics & Scoring (`shanten.rs`, `scoring.rs`, `sim.rs`):**
  - Locking 4 copies of a tile as a Closed Kan preserves full closed (*menzen*) status, shrinks the active hand by 3 tiles (`4 - k` melds + 1 pair), awards closed Kan fu (`+16` fu for simples, `+32` fu for terminals/honors), blocks `Pinfu`, `Chiitoitsu`, `Kokushi`, and `Chuuren Poutou`, counts as a concealed triplet (`Ankou`) toward `Sanankou` / `Suuankou` / `Toitoi` / `Yakuhai`, and enables **`Sankantsu`** (2 han, 3 Kans) and **`Suukantsu`** (Yakuman, 4 Kans).
  - All **4 copies** of every locked Ankan tile count toward visible Dora and Uradora (and any red five inside the Kan remains tracked in `akadora`).
  - Following Tenhou / Mahjong Soul rules, Ankan flips the next **Kandora indicator immediately before the dead-wall Rinshan draw** (up to 4 Kans in 4P/3P/Honitsu, capped to 1 in 36-tile Chinitsu so `max_turns` is preserved). Winning on the Rinshan draw awards `Yaku::RinshanKaihou` (+1 han) and suppresses Ippatsu.
- **Exact Multivariate Hypergeometric Kandora / Uradora EV (`scoring.rs`, `ev/analyze.rs`, `ev/dama_dp.rs`):**
  - `expected_score_with_unknown_indicators` partitions the unseen wall into 5 buckets `[0..=4]` by how many copies of each candidate dora tile exist in the player's winning hand (including 4 copies per locked Ankan and 3P Kita stacking) and enumerates the exact multivariate hypergeometric distribution over `K ∈ 0..=6` unknown indicators:
    - **Pre-flip Ankan evaluation** (deciding whether to declare Ankan from `D` currently visible indicators):
      - **Dama win:** `K = 1` unknown indicator (the unflipped Kandora).
      - **Riichi win (with `rules.uradora`):** `K = 1 + (D + 1) = D + 2` unknown indicators (`1` unflipped Kandora + `D + 1` unflipped Uradora — e.g., **3 unknown indicators** on the 1st Kan).
    - **Post-flip continuation** (after the new Kandora indicator is revealed):
      - **Dama win:** `D + 1` known visible Dora indicators, `K = 0` unknown.
      - **Riichi win:** `D + 1` known visible Dora indicators, `K = D + 1` unknown Uradora (**2 known + 2 ura** after 1 Kan).
  - Root Ankan (`ankan_candidates`) evaluates immediate Rinshan Kaihou Tsumo plus post-Rinshan optimal continuation on the same turn and ranks directly alongside discards (and 3P Kita) in **What to Discard?**.
- **Riichi Okuri-kan Legality (`is_valid_riichi_ankan`):**
  - Under Riichi, calling Ankan on a newly drawn 4th tile is permitted only when it preserves **both** the exact winning wait set (`W_before == W_after`) **and** strict meld decomposition invariance (every standard winning decomposition for every wait `w ∈ W_before` must isolate the quad tile as a triplet, matching Tenhou / Mahjong Soul rules and rejecting hands like `22234` + `2` or `111234` + `1`).
  - `evaluate_riichi_ankan_decision` compares gross Ankan EV (immediate Rinshan without Ippatsu + post-Rinshan Riichi tenpai with `D + 2` unknown indicators) against gross Tsumogiri EV without deducting a second 1,000-pt Riichi stick.

---

## 5. Dynamic Dama / Pure Dama DP, Unified Tegawari Budgets & Classic Isolation

### 5.1 Dynamic Dama vs. Pure Dama (`ev/dama_dp.rs`, `ev/explain.rs`)
At any tenpai state (`shanten == 0`), staying Dama allows both winning immediately (when the hand has a valid non-Riichi yaku) **and** drawing into a better wait or higher-value yaku on future turns:
- **Optimal Dama (`allow_riichi = true`):** At every future turn in `eval_dama_dp`, the player may win on a wait tile, tsumogiri, or perform a tenpai-to-tenpai tegawari swap (up to `MAX_DAMA_TEGAWARI_DEPTH = 2` swaps; tsumogiri does not consume depth) and then choose `max(static_dama, immediate_riichi)` for the resulting tenpai shape. Non-tenpai `eval_hand_13` also picks `max(riichi, static_dama)` when entering tenpai in Realistic mode so future-tenpai hands never suffer forced -EV Riichi declarations.
- **Pure Dama (`allow_riichi = false`):** Uses the identical `eval_dama_dp` recursion and `MAX_DAMA_TEGAWARI_DEPTH = 2` upgrade model, but forbids declaring Riichi on all future turns. This cleanly separates *"stay Dama permanently to protect win rate"* from *"stay Dama temporarily to upgrade and then Riichi"*, while guaranteeing the dominance invariant `Optimal Dama EV >= Pure Dama EV`.
- **Exact DP-Propagated Explanations (`explain_discard_yaku_with_pure_dama`):** Propagates probability mass through the exact same DP policy (including dynamic Dama, Pure Dama, Kita, and Ankan branches) so hoverable **Avg Win** yaku breakdowns and **Tenpai %** wait breakdowns satisfy `Win% × Avg Win − Expected Riichi Stick == EV`.

### 5.2 Unified Root & Advance Tegawari Budgets (`ev/furiten.rs`)
To guarantee monotone dominance across candidate discards (e.g., cutting an isolated guest wind over prematurely breaking a pair), `root_tegawari_budget` and `advance_tegawari_budget` enforce a single consistent coupon rule:
- **Standard mode (`improve_1shanten = true`, `allow_tegawari = false`):** Root 1-shanten receives budget `1`; root 2-shanten receives budget `1` (used at most once for a `2 → 2` shape improvement, dropping to `0` on advancing to 1-shanten).
- **Deep Tegawari (`allow_tegawari = true`):** Root 1-shanten receives budget `2`; root 2-shanten receives budget `1` carried forward via `cur_budget.min(1)` when advancing `2 → 1`.

### 5.3 Compile-Time Classic Solo Isolation & HMR v1.52 Faithfulness (`ev/calibration.rs`, `modeCapabilities.ts`)
`EvModelConfig` separates `ClassicSolo { furiten_mode, furiten_k }` from `Realistic { ... }` as a tagged Rust enum. Every `EvModel::Solo` evaluation reads **only** `ClassicSolo` fields, never applies `realistic_*` Ron/cutoff/wait-weight/seat-adjustment multipliers or the 1,000-pt Riichi stick, and disables Closed Kan (`Ankan`) evaluation so Classic HMR behavior remains bit-for-bit invariant against Realistic-mode extensions. In addition, Classic Solo uses HMR v1.52's strictly shanten-advancing DP (`improve_1shanten = false` unless **Deep Tegawari** is explicitly enabled) and assumes auto-Riichi on Tenpai (hiding the automatic Riichi/Dama split table while keeping the manual **"Riichi?"** judgment modal available on demand).

---

## 6. Open-Meld Scoring, Open-Hand EV & Call Judgment (`meld.rs`, `scoring.rs`, `ev/open.rs`)

Phase 1 of the multi-player engine extends `mahjong-core` to score and evaluate open hands (`Chi`, `Pon`, `Daiminkan`, `Kakan`, plus closed `Ankan`) under 4P and 3P Sanma rules while keeping **Classic Solo (`EvModel::Solo`)** completely isolated.

### 6.1 Exact Open-Meld Rules & Scoring (`meld.rs`, `scoring.rs`)
- **Open vs. Closed Status:** `Chi`, `Pon`, `Daiminkan`, and `Kakan` set `is_open = true`; only `Ankan` preserves closed (*menzen*) status.
- **Yaku & Kuisagari:** Opening a hand disables closed-only yaku (`MenzenTsumo`, `Riichi`, `DoubleRiichi`, `Ippatsu`, `Pinfu`, `Iipeikou`, `Ryanpeikou`, `Chiitoitsu`, `Kokushi`, `Chuuren`, `Suuankou`), applies `-1` han *kuisagari* to `SanshokuDoujun`, `Ittsu`, `Chanta`, `Junchan`, `Honitsu`, and `Chinitsu`, gates open `Tanyao` on `rules.kuitan`, and rejects yakunashi open wins (`score_hand_with_melds` returns `None`, contributing `0` win probability/EV on normal turns).
- **Fu & Swap-Calling (`Kuikae`):** Open triplets award `+2`/`+4` fu, open Kans `+8`/`+16` fu, and any 0-extra-fu open Ron applies the standard Japanese `30`-fu *kuipinfu* floor. `CalledMeld::kuikae_forbidden_mask` enforces exact Mahjong Soul / Tenhou swap-calling restrictions (forbidding same-tile discard after `Pon`/`Chi` and suji-swap discards on ryanmen `Chi`) whenever `rules.kuikae_allowed == false`.

### 6.2 Probability-Conserving Opponent Call Offers (`ev/open.rs`)
Inside `OpenEvSolver::eval_hand_open`, each turn runs a 4-substep Bellman transition (`Shimocha Pon → Toimen Pon → Kamicha Pon/Chi → Self Draw` in 4P; `Shimocha Pon → Kamicha Pon → Self Draw` with no `Chi` in 3P Sanma). Because every opponent discards exactly one tile per turn, the probability that an opponent's discard is unseen tile kind $k$ is modeled by the exact probability-conserving normalized distribution using our published Houou tile-class weights $w_{\text{ron}}(k)$:
$$p_{\text{opp}}(k) = \frac{\text{wall}[k] \cdot w_{\text{ron}}(k)}{\sum_{j=0}^{33} \text{wall}[j] \cdot w_{\text{ron}}(j)}, \qquad \sum_{k=0}^{33} p_{\text{opp}}(k) = 1$$
At each substep, a call is taken if and only if its post-call continuation net of marginal multi-meld defense shrinkage beats passing (`max(call_ev - pen, pass_ev)`), guaranteeing probability conservation and monotonicity with zero arbitrary discard-rate scaling constants. `eval_hand_open` also supports bounded same-shanten open tegawari (`root_open_tegawari_budget`: `1` at 1-shanten in Standard mode; `2` at 1-shanten and `1` at 2-shanten in Deep Tegawari) for both same-shanten `Pon`/`Chi` pivots (e.g., Honitsu/Toitoi conversions) and connected/Dora/red-five self-draw pivots, while always preserving tsumogiri (`stay_eval`) so tegawari is strictly monotone.

### 6.3 Multi-Meld Open-Tenpai Ron Multiplier (`effective_k_open`)
Opponents fold progressively tighter as visible open melds raise perceived tenpai probability, moderated by open hands' lower average value relative to Riichi. Anchored to published Tenhou Houou 4P (2016–2020) Turn-8 open-hand tenpai probabilities (`HOUOU_OPEN_TENPAI_PROB_T8 = [0.0, 0.268, 0.533, 0.885, 0.950]`) and the non-dealer open-to-Riichi average win value ratio (`HOUOU_OPEN_TO_RIICHI_VALUE_RATIO = 3788 / 6650 ≈ 0.570`):
$$k_{\text{open}}(m) = k_{\text{dama}} - p_{\text{tenpai,T8}}(m) \cdot \frac{3788}{6650} \cdot \max(0,\, k_{\text{dama}} - k_{\text{riichi}})$$
At 4P defaults (`k_dama = 3.0`, `k_riichi = 2.2`), this yields `k_open = 2.88` (1 call, `65.3%` Ron), `2.76` (2 calls, `63.8%` Ron), and `2.60` (3 calls, `61.5%` Ron). In 3P Sanma, both `k_dama` and `k_riichi` apply the standard `2/3` two-opponent scaling first.

### 6.4 Hand-Shrinkage Defense Penalty (`DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY`)
When evaluating `Pass` vs. `Call` in `evaluate_call_decision`, opening/shrinking the closed hand (`13 → 10 → 7 → 4 → 1` tiles) reduces defensive safe-tile buffer. Anchored to published Tenhou Houou 4P (2016–2020) Riichi-defense deal-in rates (`8.3%` at 0 calls vs. `14.7%` at 2 calls, `+6.4%` delta), 3-opponent Riichi exposure (`~43%` from `~18.5%` per-player Riichi rate), and weighted Houou Riichi deal-in cost (`0.75 × 6650 + 0.25 × 9975 ≈ 7481 pts`):
$$\Delta\text{Loss}_{\text{Riichi},\,0\to 2} = 0.43 \times (0.147 - 0.083) \times 7481 \approx 206\text{ pts}$$
Adding non-Riichi opponent open-hand threat (`~33%` call rate, `~4260` weighted payout, `~94 pts`) yields `~300 pts` cumulative at 2 calls. Reflecting Houou findings that 1 call preserves most defensive flexibility while 2–4 calls sharply deplete safe tiles, Futari uses the convex cumulative curve `[0, 120, 300, 520, 780]` pts (marginal `120 / 180 / 220 / 260`). The marginal penalty is applied both on immediate calls in `evaluate_call_decision` AND on future open-call transitions inside `OpenEvSolver::eval_hand_open` (telescoping cleanly with zero double-counting while tracking `call_defense_cost` separately so gross `avg_win_score` remains exact), and is overridable via `CallEvalOptions::defense_penalty_override` so live table safety models (`safety.rs`) can substitute exact threat-based defense costs.

### 6.5 Discard Safety & Push/Fold Engine (`safety.rs`)
`safety.rs` exposes an extensible `SafetyModel` trait with a pure-Rust `<1 ms` default implementation (`HououBayesianSafetyModel`) combining exact deterministic checks with published Tenhou Houou deal-in and open-tenpai statistics:

1. **Deterministic Rules (`0.0%` deal-in):**
   - **Genbutsu:** Any tile in the opponent's river or discarded by any seat after their Riichi declaration (`0.0%`, Riichi furiten).
   - **Dead Honor:** All 4 copies accounted for across table + player's hand (`0.0%`).
   - **4th-tile Kabe (`No-Chance`):** Seeing all 4 copies of a connecting tile (`low + 1` or `low + 2`) sets that ryanmen suji weight to `0.0` and removes impossible kanchan/penchan slots.
2. **Slot-Level Bayesian Suited-Tile Model (Published Houou Anchors):**
   - `HOUOU_RIICHI_RYANMEN_SHARE = 0.59` (published Houou ~59% ryanmen/sanmenchan wait share) distributes across all remaining live weighted suji (`18` total in 4P, `12` in 3P Sanma; each suji has weight `1.0` live, `0.5` one-chance, `0.0` passed or kabe-blocked), automatically reproducing exponential danger scaling as live suji shrink late-game.
   - Added to published Houou per-rank non-ryanmen baselines (`HOUOU_NON_RYANMEN_BASE_BY_RANK`: `1/9 = 2.6%`, `2/8 = 4.3%`, `3/7 = 5.2%`, `4/5/6 = 3.0%`), matching published mid-game Houou tables at `~12` live suji (`1/9 = 6.3%`, `2/8 = 7.5%`, `3/7 = 9.9%`, `4/5/6 = 11.9%`, katasuji `~8.5%`, double-suji `~3.0%`, suji `2/8 = 4.5%`, suji `3/7 = 5.4%`, one-chance `~7.0–7.6%`).
3. **Honor Deal-In Rates (`HOUOU_HONOR_DEAL_IN_BY_VISIBLE`):**
   - Directly from published Houou *kire* tables: `0` visible (`5.55%`), `1` visible (`2.55%`), `2` visible tanki-only (`0.45%`), `3+` visible (`0.0%`), modulated by Yakuhai value (`1.15×` / `0.85×`) and detected flush/dora status.
4. **Opponent Threat & Flush Detection (`OpponentThreat`):**
   - Riichi `tenpai_prob = 1.0`, expected cost `6,650` (Ko) / `9,500` (Oya).
   - Open opponent `tenpai_prob` linearly interpolated from published NPMahjong Houou (2016–2020) Turn 6 / 8 / 12 × 1 / 2 / 3-call tables; base cost `3,788` (Ko) / `5,682` (Oya), scaled for visible meld dora/akadora and detected `Honitsu`/`Chinitsu` flushes.
5. **Push / Fold Evaluation (`evaluate_push_fold`):**
   - Compares `net_push_ev = offense_ev − immediate_deal_in_loss − future_push_loss − passive_loss_if_no_win` against `fold_ev = −immediate_loss(d_safe) − passive_loss_on_fold` (including exact seat-dependent Tsumo payment shares and noten bappu expectation), issuing `Push` (`>+150`), `Fold` (`<-150`), or `Borderline` verdicts.

---

## 7. Known Modeling Scope & Deliberate Simplifications

While Phase 1 (open-meld scoring & open-call EV) and Phase 2 (discard safety & push/fold) are now active in `mahjong-core`, the following items remain pending subsequent phases (`game4p.rs`, `bot.rs`, `log.rs`, UI integration):

1. **Solo Mode Integration:** Solo Realistic Mode's `analyze_discards` still evaluates pure offensive hand EV; live multi-player safety & push/fold coaching activates in Phase 3/5 (`game4p.rs`, `bot.rs`, `Table4pView`, `LogReviewView`).
2. **Opponent Kandora / Kan-Uradora Risk on Ankan:** Solo Realistic Mode models only *your* hand's expected payout on Ankan, not opponent Kandora buff risk.
3. **Solo Yaku Odds (`yaku_odds`):** Still models closed (*menzen*) play (plus 3P Kita).
4. **Honba Counters & Riichi Stick Carryover (`Kyoutaku`):** Solo EV hand scoring assumes `0` honba and `0` prior table Riichi sticks.
5. **3P Oya vs. Ko Calibration:** 4P applies exact mean-preserving Oya/Ko calibration (`realistic_seat_adjustments`), while 3P Sanma remains seat-agnostic until verified 3P Houou Oya/Ko splits are available.

---

## 8. Quick Reference: All Statistical Constants

| Symbol | Default | File | Purpose |
| --- | --- | --- | --- |
| `RIICHI_STICK_COST` | `1000.0` | `crates/mahjong-core/src/ev/calibration.rs` | Riichi deposit lost on non-winning Riichi hands (`-1000 * (1 - P(win))`) |
| `DEFAULT_REALISTIC_K_RIICHI` | `2.2` (Oya `1.9` / Ko `2.3` in 4P; `1.80` in 3P) | `crates/mahjong-core/src/ev/calibration.rs` | Effective draw factor under Riichi (Houou Tsumo/Ron split) |
| `OYA_K_RIICHI_OPP_SCALE` / `KO_K_RIICHI_OPP_SCALE` | `0.75` / `13/12` (`1.0833`) | `crates/mahjong-core/src/ev/calibration.rs` | Mean-preserving 4P Oya/Ko multipliers on `(k_riichi - 1)` |
| `OYA_CUTOFF_SCALE` / `KO_CUTOFF_SCALE` | `0.90` / `31/30` (`1.0333`) | `crates/mahjong-core/src/ev/calibration.rs` | Mean-preserving 4P Oya/Ko multipliers on opponent-win cutoff hazard |
| `DEFAULT_REALISTIC_K_DAMA` | `3.0` (4P) / `2.33` (3P) | `crates/mahjong-core/src/ev/calibration.rs` | Effective draw factor under Dama (Houou Tsumo/Ron split) |
| `DEFAULT_REALISTIC_IPPATSU_KEEP` | `0.85` | `crates/mahjong-core/src/ev/calibration.rs` | Probability Ippatsu survives opponent calls on turn 1 after Riichi |
| `houou_opponent_cutoff_hazard` | `[0.01, 0.045, 0.085, 0.105]` | `crates/mahjong-core/src/ev/calibration.rs` | 4P Houou per-turn opponent-win cutoff (turns 1–4, 5–8, 9–12, 13–18) |
| `houou_sanma_opponent_cutoff_hazard` | `[0.015, 0.045, 0.075, 0.085]` | `crates/mahjong-core/src/ev/calibration.rs` | 3P Houou Sanma per-turn opponent-win cutoff (turns 1–4, 5–8, 9–12, 13–18) |
| `wait_ron_weight` | `0.80 / 0.95 / 1.08 / 1.35 / 1.45 / 1.75` | `crates/mahjong-core/src/ev/calibration.rs` | Houou tile-class relative Ron multipliers (`4–6`, `3/7`, `2/8`, `1/9`, value honors, guest winds) |
| `DEFAULT_FURITEN_K` | `3.0` | `crates/mahjong-core/src/ev/calibration.rs` | Heuristic opponent draw factor for optional Classic Solo furiten penalty |
| `MAX_DAMA_TEGAWARI_DEPTH` | `2` | `crates/mahjong-core/src/ev/dama_dp.rs` | Max tenpai-to-tenpai tegawari swaps modeled inside `eval_dama_dp` |
| `HOUOU_OPEN_TENPAI_PROB_T8` | `[0.0, 0.268, 0.533, 0.885, 0.950]` | `crates/mahjong-core/src/ev/open.rs` | Published Houou Turn-8 open-hand tenpai probability by open meld count (`0..=4`) |
| `HOUOU_OPEN_TO_RIICHI_VALUE_RATIO` | `3788 / 6650` (`0.5696`) | `crates/mahjong-core/src/ev/open.rs` | Published Houou non-dealer open vs. Riichi average payout ratio used in `effective_k_open` |
| `DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY` | `[0, 120, 300, 520, 780]` pts | `crates/mahjong-core/src/ev/open.rs` | Cumulative convex hand-shrinkage defense penalty anchored to published Houou `0→2` call Riichi deal-in jump (`8.3%→14.7%`) |
| `HOUOU_RIICHI_RYANMEN_SHARE` | `0.59` | `crates/mahjong-core/src/safety.rs` | Published Houou fraction of Riichi hands waiting on ryanmen/sanmenchan (renormalized across live suji) |
| `HOUOU_HONOR_DEAL_IN_BY_VISIBLE` | `[5.55%, 2.55%, 0.45%, 0.0%]` | `crates/mahjong-core/src/safety.rs` | Published Houou honor deal-in rates vs. Riichi by visible copies (`0 / 1 / 2 / 3+`) |
| `HOUOU_NON_RYANMEN_BASE_BY_RANK` | `2.6% / 4.3% / 5.2% / 3.0%` | `crates/mahjong-core/src/safety.rs` | Published Houou non-ryanmen deal-in baseline by rank (`1/9`, `2/8`, `3/7`, `4/5/6`) |
| `HOUOU_KO_RIICHI_AVG_COST` / `HOUOU_OYA_RIICHI_AVG_COST` | `6,650` / `9,500` pts | `crates/mahjong-core/src/safety.rs` | Published Houou average Riichi deal-in payouts (non-dealer / dealer) |
| `HOUOU_KO_OPEN_AVG_COST` / `HOUOU_OYA_OPEN_AVG_COST` | `3,788` / `5,682` pts | `crates/mahjong-core/src/safety.rs` | Published Houou average open-hand payouts (non-dealer / dealer) |
| `HOUOU_SOTOGAWA_EARLY_*` / `HOUOU_SOTOGAWA_MID_*` | `0.55×/0.75×` (T1–4), `0.72×/0.86×` (T5–6) | `crates/mahjong-core/src/safety.rs` | Published Houou early-row Sotogawa (外側) ryanmen & narrow-wait risk discounts outside pre-Riichi `2/3/4` or `6/7/8` discards (excludes early `5` per Chanta/ura-suji data) |

---

## 9. Multi-Player 4P & 3P (Sanma) Engine, Table-Aware EV, Bots & Log Branching

### 9.1 4-Player & 3-Player (Sanma) State Machine & Conservation Invariants (`game4p.rs`)

`RoundState` and `MatchState` implement deterministic, serializable 4-player and 3-player Sanma Riichi Mahjong rules (Mahjong Soul & Tenhou presets, configurable in Settings) verified by 500-round fuzz tests for BOTH 4P and 3P:
- **Exact physical tile conservation:** `live_tiles_remaining() + 14 (dead wall) + sum(hands + melds + kita_tiles + uncalled rivers) == 136` (4P) or `108` (3P Sanma, dropping `2m..=8m` and supporting up to 8 combined Kita + Kan replacement draws while keeping the 14-tile dead wall strictly disjoint) on every state transition.
- **Zero-sum point conservation:** `sum(seat.score) + riichi_sticks * 1,000 == N * starting_score` (`100,000` in 4P default, `105,000` in 3P default) across Tsumo (including exact 3P Tsumo-loss: dealer collects `2 × ceil_100(2·base)`, non-dealer collects `ceil_100(2·base) + ceil_100(base)`), Single/Double Ron (`atamahane` when `double_ron == false`), Pao (Daisangen/Daisuushii full Tsumo liability & 50/50 Ron split), Noten Bappu (`3,000` in 4P; configurable `2,000` default in 3P), Nagashi Mangan, and Riichi declarations (cancelled if declaration tile is Ron'd).
- **Complete 4P & 3P rules:** Exact `Ron > Pon/Daiminkan > Chi` priority (Chii disabled in 3P), Kita (`北抜き`) extraction with configurable Chankan Ron (`sanma_kita_chankan`), temporary & permanent Riichi furiten, `kuikae` swap-calling bans, Kandora timing (immediate on Ankan; post-discard on Daiminkan/Kakan; no Kandora on Kita), standard abortive draws (`Kyuushu Kyuuhai`, `Suukaikan`, plus 4P-only `Suufon Renda`, `Suucha Riichi`, `Sanchahou`), `renchan`, `tobi`, `Shaa-nyuu`, and All-Last `agari-yame`/`tenpai-yame`.

### 9.2 Table-Aware EV Weighting (`RoundState::build_table_ev_options`)

While Solo Trainer (`EvModel::Solo` / Realistic solo) uses static tile-class Ron multipliers (`wait_ron_weight`), live `vs. COM` play and `Log Review` inject live public table information into the analytical DP solver (`EvOptions::table_ron_weights` & `EvOptions::table_cutoff_bonus`, strictly ignored in Classic Solo):
- **Unique Seat Wind (*Jikaze*) vs. Shared Yakuhai:** When `seat_wind != round_wind`, opponents treat our seat wind as a valueless guest wind (*otakaze*) and discard it more freely (`1.18×` when 0-visible and 0 opponents in Riichi; `1.12×` when 1+ visible; drops to `0.80×` if 0-visible against an opponent Riichi). Shared yakuhai (`round_wind`, dragons) and opponents' unique seat winds start at `0.88×` when 0-visible (opponents hold pairs/triplets) and rise to `1.08×` once 1+ copy is visible (*1-kire* release).
- **Active Opponent Riichi Genbutsu Boost vs. Live Fold Discount:** Tiles already in an active Riichi opponent's genbutsu set receive a `1.45×` Ron multiplier in 4P (`1.25×` in 3P) because remaining folding players preferentially dump safe genbutsu (*dema-agari* trap waits). Conversely, non-genbutsu live dora (`0.78×`), middle `4/5/6` (`0.82×`), and 0-visible honors (`0.84×`) are discounted while opponents fold. Every per-tile multiplier is clamped to `[0.55, 1.65]`.
- **Active Threat Cutoff Bonus (`table_cutoff_bonus`):** Adds `+0.045`/turn per active opponent in Riichi (reflecting Houou ~50% Riichi win rate over ~8 remaining turns above baseline background cutoff) and `+0.020`/turn (`+0.035` for 3+ melds) per non-Riichi opponent with `>= 2` open melds, capped at `0.14`/turn.
- **Match-Aware Dealer `renchan` Equity (`table_renchan_bonus`):** Adds `+1,000` pts/win in 4P (`+1,200` pts/win in 3P) inside DP `expected_score` decisions when `seat == dealer` and `realistic_seat_adjustments` is enabled (suppressed for non-dealers, Classic Solo, and All-Last / sudden-death sole-1st `agari-yame` seats `>= return_score`), reflecting the continuation value of retaining the 1.5× Dealer seat (`+300` honba + Dealer seat equity) while keeping reported `avg_win_score` strictly equal to the pure winning hand score.

### 9.3 Analytical Bot Policy (`bot.rs`)

- **`HououAnalyticalBot`** delegates offense, Riichi vs. Dama, Kita extraction, Riichi Okuri-kan, open-hand continuation, and Chii/Pon/Daiminkan decisions directly to Phase 1's analytical EV solvers (`ev/analyze.rs`, `ev/dama_dp.rs`, `ev/open.rs`) conditioned on `build_table_ev_options`, and delegates defense/folding directly to Phase 2's `HououBayesianSafetyModel` and `evaluate_push_fold` (`safety.rs`) under strict information hiding (public table state + own closed hand only).
- **`FastBot`** provides a sub-millisecond ukeire + Bayesian safety policy for rapid 500+ round 4P & 3P fuzzing, empirical log branch rollouts, and casual opponents.

### 9.4 Client-Side Log Replay & What-If Branching (`log.rs`)

- Supports strictly local client-side parsing of **MJAI JSONL** (both 4P and 3P with `nukidora` Kita events), **Tenhou JSON (`tenhou.net/6` / Mahjong Soul converter format)**, and **Tenhou `.mjlog` XML** (no scraping or third-party archive redistribution).
- Reconstructs exact `Wall136` snapshots (`136` tiles in 4P, `108` tiles in 3P) at every decision point (`replay_kyoku_snapshots`), overlays the full Solo-parity `TableCoachPanel` (including `MoveComparisonPopover`, `AvgWinPopover`, `TenpaiWaitPopover`, and `UkeirePopover`), supports interactive branching into `Table4pView` (preserving original wall OR deterministically reshuffling only unseen wall tiles), and runs N-trial empirical Monte Carlo rollouts (`rollout_log_branch`).

### 9.5 Plausible Preceding-Round Score Simulator (`simulate_preceding_rounds`)

When starting a `vs. COM` practice round past East 1 (e.g., `Random` or `Fixed` wind mode with `Simulated` scores), `game4p::simulate_preceding_rounds` rapidly generates a plausible score, `honba`, and `riichi_sticks` table state from East 1 to the target kyoku in `< 5 µs` without dealing full walls:
- **Outcome shares (Tenhou Houou 4P / 3P):** 4P uses `84%` Win (`60%` Ron / `40%` Tsumo), `15%` Exhaustive Draw (`0..=4` tenpai weighted `[10, 38, 36, 14, 2]`), and `1%` Abortive Draw. 3P Sanma uses `87%` Win (`47%` Ron / `53%` Tsumo with exact 3P Tsumo-loss), `12.5%` Exhaustive Draw (`0..=3` tenpai weighted `[14, 46, 34, 6]`), and `0.5%` Abortive Draw.
- **Oya weighting & score brackets:** Current dealer wins at `1.25×` per-seat Ko rate (matching Houou `oya_vs_ko` ~26.5% vs. ~18.5%), settles exact Oya `1.5×` payouts across 7 empirical base-point brackets (`240..=4000`, `1,000`–`16,000` Ko / `1,500`–`24,000` Oya), and advances `renchan` / `honba` (capped at 3 consecutive repeats per kyoku) and `riichi_sticks` carryover on draws.
- **Strict conservation & tobi guard:** Retries if any seat busts below `0` before reaching the target kyoku and guarantees `sum(scores[..n]) + riichi_sticks * 1,000 == N * starting_score` on every generated state.
