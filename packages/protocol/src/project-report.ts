import { z } from 'zod';

export const reportLateWindowMs = 7 * 86400000;
export const reportMaxPeriodMs = 31 * 86400000;

const text = z.string().min(1).max(512);
const cell = z.union([text, z.number(), z.null()]);
export const projectReport = z.strictObject({
  title: text,
  summary: z.array(z.tuple([text, cell])).max(24),
  notices: z.array(text).max(16),
  sections: z
    .array(
      z
        .strictObject({
          title: text,
          note: text.optional(),
          columns: z.array(text).min(1).max(24),
          rows: z.array(z.array(cell).max(24)).max(10000),
        })
        .refine((s) => s.rows.every((row) => row.length === s.columns.length)),
    )
    .min(1)
    .max(48),
});
