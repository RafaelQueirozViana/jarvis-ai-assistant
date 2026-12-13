// Save tokens (store.mjs fitContext): one screenshot and short old results, the current request untouched.
import assert from 'node:assert/strict';
import { approxTokens, fitContext } from '../store.mjs';

const long = 'x'.repeat(8000);
const img = { type: 'image', mediaType: 'image/png', data: 'AA' };
const turn = (n) => [
  { role: 'user', content: `request ${n}` },
  { role: 'assistant', content: [{ type: 'tool_call', id: `t${n}`, name: 'take_screenshot', args: {} }] },
  { role: 'tool', content: [{ type: 'tool_result', toolCallId: `t${n}`, content: [{ type: 'text', text: long }, img] }] },
];
const history = [...turn(1), ...turn(2), ...turn(3)];
const images = (ms) => JSON.stringify(ms).split('"type":"image"').length - 1;

const full = fitContext(history, { budgetTokens: 120_000 });
const saved = fitContext(history, { budgetTokens: 32_000, saver: true });
assert.equal(images(full), 3);
assert.equal(images(saved), 1);
assert.ok(saved[2].content[0].content[0].text.length < 800, 'an old result keeps only its start');
assert.equal(saved[8].content[0].content[0].text, long, 'the current request is whole');
assert.equal(history[2].content[0].content[0].text, long, 'the history itself is not changed');
assert.ok(approxTokens(saved) < approxTokens(full) / 2);

console.log('saver tests: passed');
