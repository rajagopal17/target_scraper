// Copies non-TS runtime assets (SQL migrations) into dist/.
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/db/migrations', { recursive: true });
cpSync('src/db/migrations', 'dist/db/migrations', { recursive: true });
// Topics have their own migrations, applied only by the topics container.
mkdirSync('dist/topics/migrations', { recursive: true });
cpSync('src/topics/migrations', 'dist/topics/migrations', { recursive: true });
console.log('assets copied');
