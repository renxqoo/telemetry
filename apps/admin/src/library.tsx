import { useState } from 'react';
import { Button, DataTable, Input, Panel, Result, useApp, usePage } from './common';
import { type Row } from './model';
import { behaviorSummary, behaviorTitles } from './behavior';
import { metrics, dimensions } from './bi-data';

export function Library() {
  const { environment, go, select, session } = useApp();
  const [search, type] = useState('');
  const [q, find] = useState('');
  const list = usePage('boards', { reports: environment, q: q || undefined });
  return (
    <Panel
      name="我的分析与共享指标"
      note="当前环境内可访问的看板定义。复用后可调整计算条件，原报告保持不变。"
      tools={<Button onClick={() => go('metric')}>新建组合指标</Button>}
    >
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          find(search.trim());
        }}
      >
        <Input
          placeholder="搜索指标、说明或所属看板"
          aria-label="搜索指标"
          value={search}
          maxLength={160}
          onChange={(e) => type(e.target.value)}
        />
        <Button variant="outline">搜索</Button>
      </form>
      <Result value={list}>
        {(d) => {
          const rows = d.items.flatMap((b: Row) =>
            b.definition.panels
              .filter(
                (p: Row) =>
                  (p.operating || p.analysis || p.query || p.formula) &&
                  (!q ||
                    [b.definition.name, p.title, p.description].some((text) =>
                      text?.toLowerCase().includes(q.toLowerCase()),
                    )),
              )
              .map((p: Row) => ({
                指标: p.title || metrics[p.query?.metric] || behaviorTitles[p.metric] || '组合指标',
                口径:
                  p.description ||
                  [
                    p.operating
                      ? '运营口径 V' + p.operating.definition_version
                      : p.formula
                        ? (
                            {
                              add: '加法',
                              subtract: '减法',
                              multiply: '乘法',
                              divide: '除法',
                            } as Row
                          )[p.formula.operation] +
                          ' · ' +
                          p.formula.terms.length +
                          ' 项'
                        : p.metric === 'pivot'
                          ? '交叉分析'
                          : p.query
                            ? metrics[p.query.metric]
                            : behaviorSummary(p.metric, p.analysis, {}),
                    p.query?.event_name,
                    p.query?.group_by?.map((k: string) => dimensions[k] ?? k).join(' × '),
                    p.unit,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                看板: b.definition.name,
                来源: b.owner === 'member:' + session.id ? '本人' : '项目共享',
                服务: b.definition.service ?? '全部授权服务',
                board: b.id,
                service: b.definition.service,
                panel: p,
              })),
          );
          return (
            <>
              <DataTable
                rows={rows}
                cols="指标 口径 看板 来源 服务"
                actions={(r) => (
                  <div className="row">
                    <Button variant="ghost" size="sm" onClick={() => go('boards', { id: r.board })}>
                      看板
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        select(r.service ?? '');
                        const p = r.panel;
                        if (p.operating) return go(p.metric, p.operating);
                        go(
                          p.analysis
                            ? p.metric
                            : p.formula
                              ? 'metric'
                              : p.metric === 'pivot'
                                ? 'pivot'
                                : 'analytics',
                          {
                            report: p.query,
                            formula: p.formula,
                            analysis: p.analysis,
                            unit: p.unit,
                            title: p.title,
                            description: p.description,
                          },
                        );
                      }}
                    >
                      复用
                    </Button>
                  </div>
                )}
              />
              {list.pager}
            </>
          );
        }}
      </Result>
    </Panel>
  );
}
