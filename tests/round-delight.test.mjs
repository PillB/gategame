import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ROUNDS, arrivalAt, canRemoveLiveBelt, formatTickClock, getRound, paceClockCaption, scoredElapsed, upcomingWave, sessionPhase, flightBoardState } from "../lib/rounds.js";

const document = readFileSync(new URL("../docs/DELIGHT_LEDGER.md", import.meta.url), "utf8");

function rows(section, nextSection, prefix) {
  const block = document.split(section)[1]?.split(nextSection)[0];
  assert.ok(block, `Missing section ${section}`);
  return block.split("\n").filter((line) => new RegExp(`^\\| ${prefix}\\d{2} \\|`).test(line))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

test("every proposed complication has a specific surprise, agency, reward and negative oracle", () => {
  const candidates = rows("## Las 24 complicaciones", "## Campaña R04", "M");
  assert.equal(candidates.length, 24);
  assert.deepEqual(candidates.map((cells) => cells[0]), Array.from({length:24},(_,i)=>`M${String(i+1).padStart(2,"0")}`));
  for (const [id, surprise, choice, falsifier] of candidates) {
    for (const [name, text] of [["surprise",surprise],["agency/payoff",choice],["falsifier",falsifier]]) {
      assert.ok(text.length >= 30 && !/\b(TODO|TBD|pendiente)\b/i.test(text), `${id} missing ${name}`);
    }
  }
});

test("all 36 future rounds include a distinct scene, meaningful intervention and payoff", () => {
  const campaign = rows("## Campaña R04", "## Criterios de aceptación", "R");
  assert.equal(campaign.length, 36);
  assert.deepEqual(campaign.map((cells)=>cells[0]), Array.from({length:36},(_,i)=>`R${String(i+4).padStart(2,"0")}`));
  for (const [id, scene, choice, payoff] of campaign) {
    for (const [name, text] of [["scene",scene],["choice",choice],["payoff",payoff]]) {
      assert.ok(text.length >= 25 && !/\b(TODO|TBD|pendiente)\b/i.test(text), `${id} missing ${name}`);
    }
  }
  assert.deepEqual(ROUNDS.filter((item)=>item.id!=="classic").map((item)=>item.id.toUpperCase()),["R04","R05","R06"]);
});

test("arrival scenes are honest: count, timestamp, order and versioned mission IDs", () => {
  assert.equal(getRound("unreleased").id,"classic");
  assert.equal(arrivalAt("classic",0),0);
  assert.equal(arrivalAt("classic",27),27*.72);
  assert.equal(arrivalAt("r04",28),null);
  assert.equal(upcomingWave("r04",0)?.at,11);
  for (const round of ROUNDS.filter((item)=>item.id!=="classic")) {
    assert.equal(round.arrivals.length,28);
    assert.equal(round.waves.reduce((acc,wave)=>acc+wave.count,0),28);
    assert.ok(round.arrivals.every((at,index)=>index===0||at>round.arrivals[index-1]));
    let i = 0;
    for (const wave of round.waves) {
      assert.ok(wave.surprise.length>25 && wave.label.length>9);
      assert.equal(round.arrivals[i],wave.at,`${round.id} advertised landing does not match spawn`);
      i+=wave.count;
    }
    assert.equal(i,28);
  }
});

test("scheduled idle gaps do not silently penalize mission pace scoring", () => {
  assert.equal(scoredElapsed("classic", 42.9), 42.9);
  const r04Offset = arrivalAt("r04",27)-arrivalAt("classic",27);
  const r05Offset = arrivalAt("r05",27)-arrivalAt("classic",27);
  assert.ok(r04Offset>15 && r05Offset<0,"Missions must actually differ in arrival cadence");
  assert.ok(Math.abs(scoredElapsed("r04",59.2)-(59.2-r04Offset))<1e-9);
  assert.ok(Math.abs(scoredElapsed("r05",39.3)-(39.3-r05Offset))<1e-9);
  assert.ok(scoredElapsed("r04",5)>=0,"Pre-arrival time can never create negative score time");
  assert.throws(()=>scoredElapsed("r04",-1),/inválido/i);
  assert.match(paceClockCaption("r05",0),/ajuste \+6[,.]28 s.*meta/,
    "A pre-start scoring offset must not pretend six seconds have elapsed");
  assert.match(paceClockCaption("r04",0),/ajuste −15[,.]48 s.*meta/);
  assert.match(paceClockCaption("r05",0.1),/puntuable 00:06.*meta/);
  assert.equal(paceClockCaption("classic",0),"meta ≤ 00:55");
  assert.match(paceClockCaption("r06",0),/ajuste −16[,.]48 s/);
});

test("new mission labels and messages remain in Spanish and accessible without color or audio", () => {
  for (const round of ROUNDS.filter((item)=>item.id!=="classic")) {
    const messages = [round.title,round.badge,round.story,round.decision,round.payoff,
      ...round.waves.flatMap((wave)=>[wave.label,wave.surprise])];
    for (const message of messages) {
      assert.doesNotMatch(message,/\b(flight|round|queue|next|start|finish|waiting|score)\b/i);
      assert.ok(/[\p{L}]/u.test(message),`Message is icon-only: ${message}`);
      assert.ok(message.length >= 10,`Uninformative mission cue: ${message}`);
    }
  }
});

// Active shift faults may visually open/rotate a belt that still exists in
// the original layout. Spending the respiro on that invisible base edge must
// not claim to open a new corridor, nor consume the player's sole edit.
test("R06 only permits spending respiro on a belt currently visible", () => {
  const original = [{ from: "4:9", to: "5:9" }, { from: "6:9", to: "7:9" }];
  assert.equal(canRemoveLiveBelt(original,original,"4:9","5:9"),true);
  assert.equal(canRemoveLiveBelt(original,original,"5:9","4:9"),true);
  assert.equal(canRemoveLiveBelt(original,original.slice(1),"4:9","5:9"),false,
    "An open-belt fault cannot consume the one-time removal");
  assert.equal(canRemoveLiveBelt(original,[{from:"4:9",to:"4:10"}],"4:9","5:9"),false,
    "A rotated-belt fault cannot consume the one-time removal");
  assert.equal(canRemoveLiveBelt(original,original,"4:9","6:9"),false,
    "A pair that was never linked cannot consume the edit");
});

test("visible clock agrees with deterministic tenths at flight and respiro boundaries", () => {
  // Independent integer tick oracle; this deliberately uses repeated 0.1s
  // additions like the REAL engine, rather than clean i / 10 values.
  let elapsed = 0;
  for (let tick = 0; tick <= 1200; tick += 1) {
    const expected = `${String(Math.floor(tick / 600)).padStart(2, "0")}:${String(Math.floor(tick / 10) % 60).padStart(2, "0")}`;
    assert.equal(formatTickClock(elapsed), expected, `clock drift at tick ${tick}: ${elapsed}`);
    if ([70, 90, 110, 140, 220, 270, 330, 340, 600].includes(tick)) {
      assert.equal(formatTickClock(elapsed), expected, `advertised flight / mechanic boundary ${tick}`);
    }
    elapsed += 0.1;
  }
  assert.throws(() => formatTickClock(-0.1), /inválido/i);
  assert.throws(() => formatTickClock(NaN), /inválido/i);
  assert.equal(formatTickClock(59.99999999999), "01:00");
  assert.equal(formatTickClock(59.98), "00:59", "display correction must not round real hundredths");
  // A scored clock is a separate view and must use exactly the same formatter.
  const r05Offset = arrivalAt("r05", 27) - arrivalAt("classic", 27);
  assert.match(paceClockCaption("r05", 60 + r05Offset - 1e-12), /puntuable 01:00/);
});

test("a started turn paused before the first tick is still locked", () => {
  for (const [running,started,elapsed,finished,expected] of [
    [false,false,0,false,"editing"], [true,true,0,false,"running"],
    [false,true,0,false,"paused"], [true,true,0.1,false,"running"],
    [false,true,0.1,false,"paused"], [false,true,60,true,"finished"],
    [false,false,0,false,"editing"],
  ]) assert.equal(sessionPhase({running,started,elapsed,finished}),expected);
});

test("flight indicators follow actual first passenger and not floating point boundaries", () => {
  for (const round of ROUNDS.filter(x=>x.waves.length)) {
    let spawned=0, time=0;
    assert.equal(flightBoardState(round.id,0,0).landedCount,0);
    for (let tick=1;tick<=400;tick++) {
      time+=0.1;
      while(spawned<round.arrivals.length&&time+1e-9>=round.arrivals[spawned])spawned++;
      const expected=round.waves.filter(w=>tick>=Math.max(1,Math.ceil(w.at*10))).length;
      const state=flightBoardState(round.id,time,spawned);
      assert.equal(state.landedCount,expected,`${round.id} tick ${tick}`);
      assert.equal(state.last,round.waves[expected-1]??null);
      assert.equal(state.next,round.waves[expected]??null);
    }
  }
  assert.equal(flightBoardState("classic",0,0).next,null);
});
