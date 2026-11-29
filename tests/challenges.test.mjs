import assert from "node:assert/strict";
import test from "node:test";
import { parseChallengeScore, parseChallengeRound, createChallengeUrl, compareChallengeScore, challengePrompt, nextRoundExperiment, createNativeShareData, describeRoundDelta, withoutChallengeParameters, layoutWriteDecision, savedRecord } from "../lib/challenges.js";

test("challenge score parser is strict, bounded and never interprets HTML or decimals", () => {
  assert.equal(parseChallengeScore("0"), 0);
  assert.equal(parseChallengeScore("1000"), 1000);
  for (const invalid of [null, undefined, 2, "", "-1", "1001", "01", "01.0", "2e2", "NaN", "Infinity", " 5", "5 ", "1\\n", "<img>", "２", "9999", "00"]) {
    assert.equal(parseChallengeScore(invalid), null, `incorrectly accepted ${String(invalid)}`);
  }
});

test("shared URLs preserve an exact layout and canonical score, dropping unrelated query and fragments", () => {
  const url = new URL(createChallengeUrl("https://pillb.github.io/gategame/?utm_campaign=abc#fragment", "G1.7.AA", 947));
  assert.equal(url.origin, "https://pillb.github.io");
  assert.equal(url.pathname, "/gategame/");
  assert.equal(url.searchParams.get("layout"), "G1.7.AA");
  assert.equal(url.searchParams.get("beat"), "947");
  assert.equal(url.searchParams.has("utm_campaign"), false);
  assert.equal(url.hash, "");
  for (const [code, score] of [["x", 50], ["G1.<img>", 50], ["G1", -1], ["G1", 1001], ["G1", 1.5], ["G1." + "A".repeat(2049), 50]]) {
    assert.throws(() => createChallengeUrl("https://pillb.github.io/gategame/", code, score), /no son válidos/i);
  }
  assert.throws(() => createChallengeUrl("javascript:alert(1)", "G1", 42), /no es válido/i);
});

test("new-round challenges preserve their deterministic schedule and reject incompatible rules", () => {
  assert.equal(parseChallengeRound(null, null), "classic", "old G1 challenges must still play");
  for (const round of ["r04", "r05"]) {
    const url = new URL(createChallengeUrl("https://pillb.github.io/gategame/?round=r05&rules=bad#frag", "G1.A", 923, round));
    assert.equal(url.searchParams.get("round"), round);
    assert.equal(url.searchParams.get("rules"), "waves-1");
    assert.equal(parseChallengeRound(url.searchParams.get("round"), url.searchParams.get("rules")), round);
    assert.match(createNativeShareData({score:923,processed:25,target:28,url:url.toString()}).text, /923 puntos/);
  }
  for (const [round, rules] of [["r04", null], ["r04", "other"], ["unknown", "waves-1"], ["classic", "waves-1"], [null, "waves-1"]]) {
    assert.equal(parseChallengeRound(round, rules), null, "Incompatible rule set was accepted");
  }
  assert.throws(() => createChallengeUrl("https://example.com", "G1", 900, "r39"), /no son válidos/i);
  const tampered = createChallengeUrl("https://example.com", "G1", 900, "r04").replace("waves-1", "waves-0");
  assert.throws(() => createNativeShareData({score:900,processed:25,target:28,url:tampered}), /corresponde/i);
});

test("challenge results distinguish win, tie and loss without rounding or data mutation", () => {
  assert.deepEqual(compareChallengeScore(949, 947), { outcome: "won", delta: 2, message: "¡Superaste el reto por 2 puntos!" });
  assert.equal(compareChallengeScore(947, 947).outcome, "tied");
  assert.equal(compareChallengeScore(946, 947).outcome, "missed");
  assert.equal(compareChallengeScore(1001, 947), null);
  assert.equal(compareChallengeScore(947.3, 947), null);
});

test("coaching uses observable variables, prioritizes repairs, and does not promise arbitrary points", () => {
  assert.match(nextRoundExperiment({ faultsLeft: 1, retries: 9 }), /supervisor/i);
  assert.match(nextRoundExperiment({ retries: 1 }), /reintentos/i);
  assert.match(nextRoundExperiment({ abandoned: 1 }), /abandonos/i);
  assert.match(nextRoundExperiment({ elapsed: 56 }), /tiempo final/i);
  assert.match(nextRoundExperiment({ queueSwitches: 35 }), /bono máximo/i);
  assert.match(nextRoundExperiment({ score: 900 }), /una sola cinta/i);
  assert.doesNotMatch(nextRoundExperiment({ score: 900 }), /garantiz|siempre|obtendrás/i);
});

test("deterministic same-layout replay is a tie, but improving the starting layout can win", () => {
  // Fixed seed + unchanged topology is deterministic: an exact replay cannot improve the score.
  assert.equal(challengePrompt(947, false, 947), "¡Empate! Igualaste la puntuación del desafío.");
  assert.match(challengePrompt(947, false), /cambia una cinta/i);
  // Changed layout MUST NOT disable the score target: optimization is the playable challenge.
  assert.match(challengePrompt(947, true), /Diseño ajustado.*947/i);
  assert.match(challengePrompt(947, true, 948), /Superaste el reto por 1 punto/i);
  assert.match(challengePrompt(947, true, 946), /faltaron 1 punto/i);
});

test("native sharing payload matches the challenge and never duplicates or leaks the URL in body", () => {
  const link = createChallengeUrl("https://pillb.github.io/gategame/?utm_source=social#secret", "G1.7.AA", 947);
  const payload = createNativeShareData({ score: 947, processed: 25, target: 28, url: link });
  assert.equal(payload.url, link);
  assert.equal(payload.title, "Gateflow · Reto entre amigos");
  assert.match(payload.text, /947 puntos/);
  assert.match(payload.text, /25 de 28/);
  assert.doesNotMatch(payload.text, /https?:|utm_|secret|correo|teléfono/i);
  assert.deepEqual(Object.keys(payload).sort(), ["text", "title", "url"]);
  assert.throws(() => createNativeShareData({ score: 948, processed: 25, target: 28, url: link }), /corresponde/i);
  assert.throws(() => createNativeShareData({ score: 947, processed: 29, target: 28, url: link }), /válida/i);
  assert.throws(() => createNativeShareData({ score: 947, processed: 25, target: 28, url: "javascript:alert(1)" }), /corresponde/i);
});

test("last-round feedback is exact, empathetic, seeded and never fabricates bonuses", () => {
  assert.deepEqual(describeRoundDelta(946, 947), {
    delta: 1, tone: "improved",
    text: "Mejoraste 1 punto frente al turno anterior. ¿Qué cinta hizo la diferencia?",
  });
  assert.equal(describeRoundDelta(947, 933).delta, -14);
  assert.match(describeRoundDelta(947, 933).text, /14 puntos menos/);
  assert.equal(describeRoundDelta(947, 947, true).tone, "tied");
  assert.match(describeRoundDelta(947, 947, true).text, /mismo diseño/i);
  assert.match(describeRoundDelta(947, 947, false).text, /Empataste/i);
  for (const [before, after] of [[-1, 20], [947.4, 947], [1000, 1001], [null, 10]]) {
    assert.throws(() => describeRoundDelta(before, after), /no son válidas/i);
  }
});

test("perfect-score challenges never promise an impossible >1000 victory", () => {
  const url=createChallengeUrl("https://pillb.github.io/gategame/","G1",1000,"r04");
  const text=createNativeShareData({score:1000,processed:25,target:28,url}).text;
  assert.match(text,/igualar.*1000/i);
  assert.doesNotMatch(text,/superar/i);
  assert.match(challengePrompt(1000,false),/igualar.*1000/i);
  assert.match(challengePrompt(1000,true,1000),/perfecto igualado/i);
  assert.match(challengePrompt(1000,true,999),/intenta igualar/i);
  assert.doesNotMatch(challengePrompt(1000,false),/superar los 1000/i);
  assert.match(nextRoundExperiment({score:1000}),/conservar.*1000/i);
  assert.equal(compareChallengeScore(1000,1000).outcome,"tied","A tie is honest, not a claimed win");
});

test("saved record is a strict integer, never a coerced or clamped corrupted value",()=>{
  for(const raw of ["1001","1.5","3e2"," 900","-1","NaN","Infinity",null])assert.equal(savedRecord(raw),0);
  assert.equal(savedRecord("947"),947);assert.equal(savedRecord("1000"),1000);
});
test("exiting or saving a challenge removes only its provenance",()=>{
  const url=new URL(withoutChallengeParameters("https://example.test/gategame/?layout=G1&beat=947&round=r04&rules=waves-1&utm_source=friend#board"));
  assert.equal(url.search,"?utm_source=friend");assert.equal(url.hash,"#board");assert.equal(url.pathname,"/gategame/");
  assert.equal(withoutChallengeParameters(url.href),url.href);
});
test("observed foreign layout blocks automatic overwrite, while equal writes are idempotent",()=>{
  assert.equal(layoutWriteDecision("A","A","B"),"write");
  assert.equal(layoutWriteDecision("A","B","C"),"conflict");
  assert.equal(layoutWriteDecision("A","B","B"),"synced");
  assert.equal(layoutWriteDecision("A",null,"B"),"conflict");
  assert.equal(layoutWriteDecision(null,null,"B"),"write");
});
