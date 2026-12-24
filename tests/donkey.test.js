// Donkey Test questions and scoring (plain Node): `npm test`.
import assert from 'assert';
import { QUESTIONS, TOPICS, scoreTest, splitCards } from '../js/donkey-data.js';
import { newDeck } from '../js/cards.js';

const deck = new Set(newDeck());
const BOARD_CARDS = { Preflop: 0, Flop: 3, Turn: 1, River: 1 };
const STREETS = Object.keys(BOARD_CARDS);

assert.deepStrictEqual(QUESTIONS.map((q) => q.n), Array.from({ length: 52 }, (_, i) => i + 1));

for (const q of QUESTIONS) {
  const at = `question ${q.n}`;
  assert(TOPICS.includes(q.topic), `${at}: topic`);
  assert(q.game && q.why, `${at}: game and explanation`);
  assert(q.streets || q.ask, `${at}: something to answer`);
  assert(q.options.length >= 2 && q.options.length <= 7, `${at}: 2-7 options (one key each)`);
  assert(new Set(q.options).size === q.options.length, `${at}: options differ`);
  assert(Number.isInteger(q.key) && q.key >= 1 && q.key <= q.options.length, `${at}: key is an option`);
  if (q.hero) assert.strictEqual(splitCards(q.hero).length, 2, `${at}: two hole cards`);
  const streets = q.streets || [];
  assert.deepStrictEqual(streets.map((s) => s[0]), STREETS.slice(0, streets.length), `${at}: streets in order`);
  for (const [name, cards] of streets) assert.strictEqual(splitCards(cards).length, BOARD_CARDS[name], `${at}: ${name} cards`);
  const cards = [q.hero, ...streets.map((s) => s[1])].flatMap(splitCards);
  assert(cards.every((c) => deck.has(c)), `${at}: real cards`);
  assert.strictEqual(new Set(cards).size, cards.length, `${at}: no card twice`);
}

const perfect = Object.fromEntries(QUESTIONS.map((q) => [q.n, q.key]));
let s = scoreTest(perfect);
assert.strictEqual(s.right, 52);
assert.deepStrictEqual(s.missed, []);
assert.strictEqual(s.topics.reduce((a, t) => a + t.total, 0), 52);

// A wrong answer and a skipped one both miss; only an answered one can be a disputed miss.
const [a, b] = QUESTIONS.filter((q) => q.disputed);
const { [b.n]: skipped, ...rest } = perfect;
s = scoreTest({ ...rest, [a.n]: (a.key % a.options.length) + 1 });
assert.deepStrictEqual(s.missed, [a.n, b.n]);
assert.strictEqual(s.answered, 51);
assert.strictEqual(s.missedDisputed, 1);

console.log('donkey test: questions and scoring ok');
