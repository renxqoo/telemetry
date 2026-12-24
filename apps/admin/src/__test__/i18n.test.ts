import { describe, expect, it } from 'vitest';
import { setLocale, t, toggleLocale } from '../i18n';
import { enUS, zhCN, type MessageKey } from '../i18n/messages';
import { display } from '../model';

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

describe('Phase 3 Admin i18n deterministic bijection invariants', () => {
  it('enforces exact key-set and placeholder bijection between zh-CN and en-US catalogs', () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(enUS).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of zhKeys as MessageKey[]) {
      expect(zhCN[key].trim().length).toBeGreaterThan(0);
      expect(enUS[key].trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(zhCN[key])).toEqual(extractPlaceholders(enUS[key]));
    }
  });

  it('switches locale deterministically and formats numbers, booleans, and micro-USD accurately', () => {
    setLocale('zh-CN');
    expect(t('page.llm')).toBe('AI 观测');
    expect(t('status.window_limit', { days: 7 })).toBe('使用本地时区，时间窗最多 7 天。');
    expect(display(true)).toBe('是');
    expect(display(15850, 'cost_micro_usd')).toBe('$0.015850');

    expect(toggleLocale()).toBe('en-US');
    expect(t('page.llm')).toBe('AI Observability');
    expect(t('status.window_limit', { days: 7 })).toBe(
      'Uses local timezone; max window is 7 days.',
    );
    expect(display(true)).toBe('Yes');
    expect(display(false)).toBe('No');
    expect(display(null, 'success_rate')).toBe('—');
    expect(display(15850, 'cost_micro_usd')).toBe('$0.015850');
    setLocale('zh-CN');
  });
});
