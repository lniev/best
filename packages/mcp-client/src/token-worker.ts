import { parentPort } from 'node:worker_threads';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';

const encoding = new Tiktoken(ranks);
const MAX_CHUNK = 2048;

function countTokens(text: string): number {
  let total = 0;
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + MAX_CHUNK, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    total += encoding.encode(text.slice(start, end), [], []).length;
    start = end;
  }
  return total;
}

parentPort?.on('message', ({ id, text }: { id: number; text: string }) => {
  let count: number | undefined;
  try {
    count = countTokens(text);
  } catch {
    count = undefined;
  }
  parentPort?.postMessage({ id, count });
});
