import { statSync } from 'node:fs';
import { join } from 'node:path';

export function readme_report(_args, context) {
  const filePath = join(context.projectRoot, 'README.md');
  const stats = statSync(filePath);
  return { length: stats.size };
}
