import { createInterface } from 'node:readline';
import { syntheticService } from './service.fixture.js';

// The simulated child gets no ambient app credentials or inherited shell.
if (Object.keys(process.env).some((name) => name !== '__CF_USER_TEXT_ENCODING'))
  process.exit(2);
const receive = syntheticService(process.argv[2], process.argv[3]);
createInterface({ input: process.stdin, crlfDelay: Infinity }).on(
  'line',
  async (line) => {
    const response = await receive(JSON.parse(line));
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  },
);
