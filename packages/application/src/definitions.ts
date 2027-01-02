import { pageEventRules } from './event-catalog.js';
import { publicPageUrl, pageRules, type VisitRules } from '../../protocol/src/page.js';
import { z } from 'zod';
import { isValidInstant, redactText, validPageField } from '../../protocol/src/index.js';
import type { AnalyticsGenericQuery } from '../../storage-contract/src/index.js';
import type { ProjectConfiguration } from './config.js';
import { HttpError } from './errors.js';

const name = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
const text = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((v) => !/[\p{Cc}<>]/u.test(v) && !redactText(v).redacted);
const pageNameFields = {
  environment: z.string().min(1).max(32),
  page_url: z.string().refine(publicPageUrl),
};
export const pageNames = z
  .array(z.strictObject({ ...pageNameFields, label: text }))
  .max(10000)
  .refine(
    (items) =>
      new Set(items.map((item) => JSON.stringify([item.environment, item.page_url]))).size ===
      items.length,
  );
export const renamePage = z.strictObject({
  ...pageNameFields,
  label: text.nullable(),
  expected_revision: z.int().positive(),
});
const content = z.string().refine((v) => validPageField('content_id', v));
const slot = '{content_id}';
function validTemplate(template: string, dynamic: boolean) {
  const url = URL.parse(template);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    return false;
  const parts = template.slice(url.origin.length).split('/');
  return (
    template.startsWith(url.origin + '/') &&
    parts.filter((p) => p === slot).length === Number(dynamic) &&
    parts.every((p) => p === slot || (/^[a-zA-Z0-9_.~-]*$/.test(p) && p !== '.' && p !== '..'))
  );
}
const page = z
  .strictObject({
    key: name,
    label: text,
    route: z
      .string()
      .regex(/^\/[a-zA-Z0-9_./:[\]-]{0,255}$/)
      .refine((v) => !redactText(v).redacted),
    dynamic: z.boolean().default(false),
    url_template: z.string().min(1).max(384).optional(),
    content_property: name.optional(),
    contents: z.record(content, text).default({}),
  })
  .refine((p) => !p.url_template || validTemplate(p.url_template, p.dynamic))
  .refine((p) => p.dynamic || (!p.content_property && !Object.keys(p.contents).length));
const goal = z
  .strictObject({
    key: name,
    label: text,
    owner: text,
    registration: name.optional(),
    entry: name,
    success: name,
    failure: name.optional(),
    service: name,
    join_property: name,
    window_seconds: z
      .int()
      .positive()
      .max(30 * 86400),
    ltv_days: z.int().positive().max(365).optional(),
    amount_property: name.optional(),
    currency_property: name.optional(),
    refund: name.optional(),
    refund_key: name.optional(),
  })
  .refine(
    (g) =>
      (!g.ltv_days || (!!g.registration && !!g.amount_property)) &&
      !!g.amount_property === !!g.currency_property &&
      !!g.refund === !!g.refund_key &&
      (!g.refund || !!g.amount_property) &&
      new Set([g.registration, g.entry, g.success, g.failure, g.refund].filter(Boolean)).size ===
        [g.registration, g.entry, g.success, g.failure, g.refund].filter(Boolean).length,
  );
const definition = z.strictObject({
  environment: z.string().min(1).max(32),
  pages: z.array(page).max(256).default([]),
  goals: z.array(goal).max(32).default([]),
  actions: z
    .record(name, z.enum(['action', 'diagnostic', 'logout', 'activation', 'registration']))
    .default({}),
  time_zone: z
    .string()
    .min(1)
    .max(64)
    .refine((timeZone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone });
        return true;
      } catch {
        return false;
      }
    })
    .default('UTC'),
  route_property: name.optional(),
  timeout_seconds: z.int().positive().max(86400).default(1800),
  grace_seconds: z.int().nonnegative().max(86400).optional(),
  min_coverage: z.number().min(0).max(1).optional(),
  engaged_seconds: z.int().positive().max(86400).optional(),
});
function unique(d: z.infer<typeof definition>) {
  return (
    d.goals.every((g) => !['diagnostic', 'logout'].includes(d.actions[g.entry] ?? '')) &&
    new Set(d.pages.map((p) => p.key)).size === d.pages.length &&
    new Set(d.pages.map((p) => p.route)).size === d.pages.length &&
    new Set(d.goals.map((g) => g.key)).size === d.goals.length
  );
}
export const publishDefinition = z.strictObject({ expected_revision: z.int().positive() });
export function publicMappings(d: z.infer<typeof definition>) {
  return d.pages.every((p) => {
    if (!p.url_template) return true;
    if (!p.dynamic) return publicPageUrl(p.url_template);
    return (
      publicPageUrl(p.url_template.replace(slot, 'a')) &&
      Object.keys(p.contents).every((id) => pageUrl(p, id) !== null)
    );
  });
}
export const definitionDraft = definition
  .extend(publishDefinition.shape)
  .refine(unique)
  .refine(publicMappings);
const saved = definition
  .extend({
    version: z.int().positive(),
    rules: pageEventRules(z.string().min(1).max(64)),
    author: z.string(),
    created_at: z.string().refine(isValidInstant),
    published_at: z.string().refine(isValidInstant).optional(),
    publisher: z.string().optional(),
  })
  .refine(unique);
export const definitionHistory = z
  .array(saved)
  .max(128)
  .refine((ds) => ds.every((d, i) => d.version > (ds[i - 1]?.version ?? 0)));
export type Definitions = z.infer<typeof definition> & {
  version: number;
  rules: VisitRules;
  names?: Record<string, string>;
};
export function pageHorizon(d: Definitions, goals = d.goals) {
  return Math.max(d.timeout_seconds, ...goals.map((g) => g.window_seconds));
}
type Page = Definitions['pages'][number];
export function pageUrl(page: Page, id: string | null) {
  if (!page.url_template) return null;
  if (page.dynamic && (!id || !Object.hasOwn(page.contents, id))) return null;
  const url = page.dynamic
    ? page.url_template.replace(slot, encodeURIComponent(id!))
    : page.url_template;
  return publicPageUrl(url) ? url : null;
}
export function resolveQueryPages(
  input: AnalyticsGenericQuery,
  project: ProjectConfiguration,
  environment: string,
): AnalyticsGenericQuery {
  if (!input.group_by?.includes('page_url') && !input.filters?.some((f) => f.field === 'page_url'))
    return input;
  const d = definitions(project, environment);
  const pages = d.pages;
  return {
    ...input,
    page_directory: {
      names: d.names,
      route_property: d.route_property,
      routes: Object.fromEntries(pages.map((p) => [p.route, p.key])),
      pages: Object.fromEntries(
        pages.map((p) => [
          p.key,
          {
            route: p.route,
            content_property: p.content_property,
            url: pageUrl(p, null),
            contents: p.url_template
              ? Object.fromEntries(Object.keys(p.contents).map((id) => [id, pageUrl(p, id)]))
              : {},
          },
        ]),
      ),
    },
  };
}
export function definitions(
  project: ProjectConfiguration,
  environment: string,
  version?: number,
): Definitions {
  const active = project.definitions?.findLast(
    (d) =>
      d.environment === environment &&
      d.published_at &&
      (version === undefined || version === d.version),
  );
  const names = Object.fromEntries(
    (project.page_names ?? [])
      .filter((n) => n.environment === environment)
      .map((n) => [n.page_url, n.label]),
  );
  if (active) return { ...active, names };
  if (version !== undefined && version !== 0) throw new HttpError('not_found');
  return {
    ...definition.parse({ environment }),
    names,
    version: 0,
    rules: pageRules(project.page_events),
  };
}
