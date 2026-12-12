import { afterEach } from 'vitest';
import { closeTestResources } from './helpers/app.js';

// Every test app / repo opened during a test is closed afterwards (its throwaway Postgres schema is dropped).
afterEach(async () => { await closeTestResources(); });
