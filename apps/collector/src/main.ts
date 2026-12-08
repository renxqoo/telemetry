import { runServiceEntrypoint } from '../../../packages/application/src/runtime.js';
import { createPostgresStore } from '../../../packages/storage-postgres/src/index.js';
await runServiceEntrypoint('collector', createPostgresStore);
