import { z } from 'zod';

const count = z.number().int().nonnegative();
const versioned = { job_id: z.uuid(), version: z.number().int().positive() };
export const analysisAlert = z.discriminatedUnion('kind', [
  z.object({ ...versioned, kind: z.literal('audience_change'), joined: count, departed: count }),
  z
    .object({
      ...versioned,
      kind: z.literal('data_quality'),
      alerts: count,
      recovered: z.literal(true).optional(),
    })
    .refine((s) => !s.recovered || s.alerts === 0),
]);
export type AnalysisAlert = z.infer<typeof analysisAlert>;
export function isAnalysisKind(kind: string): kind is AnalysisAlert['kind'] {
  return kind === 'audience_change' || kind === 'data_quality';
}
