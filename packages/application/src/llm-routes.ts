import { z } from 'zod';
import { isValidInstant } from '../../protocol/src/index.js';
import type { LlmReportKind } from '../../storage-contract/src/console.js';
import type { OperationOptions, ProductAccess } from '../../storage-contract/src/index.js';
import type { CompiledAccount, Configuration } from './config.js';
import { pageFields, pageFor, parse, search } from './console-page.js';
import { HttpError } from './errors.js';
import { jsonResponse } from './http.js';
import type { ProductRoutesRuntime } from './product-routes.js';

const keyword = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.includes('\0'));
const option = keyword.optional();
const instant = z.string().refine(isValidInstant);
const querySchema = z.strictObject({
  environment: keyword,
  service: option,
  provider: option,
  model: option,
  api_key_id: option,
  ...pageFields,
  from: instant,
  to: instant,
  step: z.enum(['1m', '5m', '1h']).default('5m'),
});

const reportKinds: readonly LlmReportKind[] = ['overview', 'models', 'keys', 'fallbacks'];

type Auth = { configuration: Configuration; identity: CompiledAccount };

export function registerLlmRoutes(
  runtime: ProductRoutesRuntime,
  authorize: (req: Request, permissions: string[]) => Auth,
  build: (
    req: Request,
    c: Configuration,
    i: CompiledAccount,
    e: string,
    s?: string,
  ) => ProductAccess,
  run: <T>(
    request: Request,
    configuration: Configuration,
    fn: (op: OperationOptions) => Promise<T>,
  ) => Promise<T>,
) {
  const { app, store, cursorKeys, now } = runtime;
  const db = store.console;
  if (!db?.llmReport) return;

  for (const kind of reportKinds) {
    app.get('/v1/llm/' + kind, async (c) => {
      const req = c.req.raw;
      const { configuration, identity } = authorize(req, ['read:traces']);
      const q = parse(querySchema, search(req));
      const window = Date.parse(q.to) - Date.parse(q.from);
      if (window <= 0 || window > { '1m': 6, '5m': 24, '1h': 168 }[q.step] * 3600000)
        throw new HttpError('invalid_request');
      const access = build(req, configuration, identity, q.environment, q.service);
      const page = pageFor(cursorKeys, now, ['llm:' + kind, access.actorKeyId, access.jobScope], q);
      const result = await run(req, configuration, (op) =>
        db.llmReport!(kind, { ...q, offset: page.offset }, access, op),
      );
      return jsonResponse({
        from: q.from,
        to: q.to,
        step: q.step,
        partial: Date.parse(q.from) < now() - configuration.retention.trace_days * 86400000,
        ...result,
        ...(Array.isArray(result.items) && page.wrap(result.items)),
      });
    });
  }
}
