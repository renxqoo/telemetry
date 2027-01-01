import { EventPicker } from './event-picker';
import { ArrowUp, Plus, X, Equal, Divide, Calculator } from 'lucide-react';
import { Fields } from './editor';
import { Input, Button, Failure } from './common';
import { type Row, display } from './model';
import { eventLabel, metrics } from './bi-data';
import { MetricShelf, dragMetric } from './analysis-presets';

const counts = ['count', 'identified_count', 'unique_users'];
const formulaMetrics: Record<string, string> = { ...metrics, identified_count: '有标识的触发次数' };
const options = [...counts, 'sum', 'avg', 'min', 'max'];
const symbols: Record<string, string> = { add: '＋', subtract: '−', multiply: '×', divide: '÷' };
function describe(term: Row, labels: Record<string, string>) {
  return (
    term.events.map((v: string) => (v ? eventLabel(v, labels) : '未选事件')).join('、') +
    ' · ' +
    formulaMetrics[term.metric] +
    (term.property ? ' (' + term.property + ')' : '') +
    (term.filters?.length ? ' · ' + term.filters.length + ' 个条件' : '')
  );
}
export function FormulaFields({
  catalog,
  value,
  set,
}: {
  catalog: Row;
  value: Row;
  set: (v: Row) => void;
}) {
  const labels = catalog.event_labels ?? {};
  const names = Object.keys(catalog.events ?? {});
  const event = names[0] ?? '';
  const terms: Row[] = value.terms;
  if (
    !Array.isArray(terms) ||
    terms.some(
      (t) =>
        !t ||
        !Array.isArray(t.events) ||
        t.events.some((v: unknown) => typeof v !== 'string') ||
        !options.includes(t.metric) ||
        (t.property !== undefined && typeof t.property !== 'string'),
    )
  )
    return <Failure error="请在高级模式检查各项的事件和指标" />;
  function fields(events: string[]): string[] {
    return [
      ...new Set(
        events.flatMap((name) =>
          Object.entries(catalog.events?.[name] ?? {})
            .filter(([, f]) => (f as Row)?.type === 'number')
            .map(([key]) => 'prop.' + key),
        ),
      ),
    ];
  }
  function type(term: Row, metric: string) {
    const termCopy: Row = { ...term, metric };
    if (counts.includes(metric)) delete termCopy.property;
    else termCopy.property = term.property ?? fields(term.events)[0] ?? '';
    return termCopy;
  }
  function add(metric: string) {
    if (terms.length < 8) set({ ...value, terms: [...terms, type({ events: [event] }, metric)] });
  }
  return (
    <>
      <div className="between">
        <div className="row">
          <label>
            运算方式
            <select
              value={value.operation}
              onChange={(e) => set({ ...value, operation: e.target.value })}
            >
              <option value="add">相加 ＋</option>
              <option value="subtract">相减 −</option>
              <option value="multiply">相乘 ×</option>
              <option value="divide">相除 ÷</option>
            </select>
          </label>
          <label>
            统计时间
            <select
              value={value.time_field}
              onChange={(e) => set({ ...value, time_field: e.target.value })}
            >
              <option value="received_at">接收时间</option>
              <option value="occurred_at">发生时间</option>
            </select>
          </label>
        </div>
        <Button
          variant="outline"
          onClick={() =>
            set({
              ...value,
              operation: 'divide',
              terms: [
                { events: [event], metric: 'identified_count' },
                { events: [event], metric: 'unique_users' },
              ],
            })
          }
        >
          <Divide />
          每标识次数模板
        </Button>
      </div>
      <small>点击或拖入指标。运算从左到右，每项可以选择多个事件，标识在该项内去重。</small>
      <MetricShelf select={add} items={options} labels={formulaMetrics} />
      <div
        className="formula-list"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(dragMetric)) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          const k = e.dataTransfer.getData(dragMetric);
          if (options.includes(k)) add(k);
        }}
      >
        {terms.map((term, i) => {
          const name = '第 ' + (i + 1) + ' 项';
          const update = (v: Row) =>
            set({ ...value, terms: terms.map((t, j) => (j === i ? v : t)) });
          function changeEvents(events: string[]) {
            const next = { ...term, events };
            const props = fields(events);
            if (term.property && !props.includes(term.property))
              Object.assign(next, { property: props[0] ?? '' });
            update(next);
          }
          return (
            <div key={i} className="formula-term">
              <div className="row">
                <b className="term-index">
                  {i > 0 ? symbols[value.operation] + ' ' : ''}
                  {String.fromCharCode(65 + i)}
                </b>
                {term.events.map((n: string, j: number) => (
                  <div className="row" key={j}>
                    <EventPicker
                      name={name + ' 事件 ' + (j + 1)}
                      value={n}
                      catalog={catalog}
                      exclude={term.events}
                      change={(next) =>
                        changeEvents(
                          term.events.map((s: string, h: number) => (h === j ? next : s)),
                        )
                      }
                    />
                    {term.events.length > 1 && (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={'移除' + name + '事件 ' + (j + 1)}
                        onClick={() =>
                          changeEvents(term.events.filter((_: string, h: number) => j !== h))
                        }
                      >
                        <X />
                      </Button>
                    )}
                  </div>
                ))}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={term.events.length >= 32 || term.events.includes('')}
                  onClick={() => changeEvents([...term.events, ''])}
                >
                  <Plus />
                  合并事件
                </Button>
                <select
                  aria-label={name + ' 指标'}
                  value={term.metric}
                  onChange={(e) => update(type(term, e.target.value))}
                >
                  {options.map((k) => (
                    <option key={k} value={k}>
                      {formulaMetrics[k]}
                    </option>
                  ))}
                </select>
                {!counts.includes(term.metric) && (
                  <>
                    <Input
                      list={'properties' + i}
                      aria-label={name + ' 属性'}
                      placeholder="prop.amount"
                      value={term.property ?? ''}
                      onChange={(e) => update({ ...term, property: e.target.value })}
                    />
                    <datalist id={'properties' + i}>
                      {fields(term.events).map((p) => (
                        <option key={p} value={p} />
                      ))}
                    </datalist>
                  </>
                )}
                <div className="row term-actions">
                  <Button
                    disabled={!i}
                    variant="ghost"
                    size="icon"
                    aria-label={'上移' + name}
                    onClick={() => {
                      const next = terms.slice();
                      next.splice(i, 1);
                      next.splice(i - 1, 0, term);
                      set({ ...value, terms: next });
                    }}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    disabled={terms.length <= 1}
                    variant="ghost"
                    size="icon"
                    aria-label={'删除' + name}
                    onClick={() => set({ ...value, terms: terms.filter((_, j) => j !== i) })}
                  >
                    <X />
                  </Button>
                </div>
              </div>
              <details>
                <summary>筛选条件 · {term.filters?.length ?? 0}</summary>
                <Fields
                  parent="steps"
                  value={{ filters: term.filters ?? [] }}
                  set={(v) => update({ ...term, filters: v.filters ?? [] })}
                />
              </details>
            </div>
          );
        })}
        <Button variant="outline" disabled={terms.length >= 8} onClick={() => add('count')}>
          <Plus />
          添加指标或拖到这里
        </Button>
      </div>
      <div className="report-tip">
        <Calculator size={17} />
        {terms.map((t, i) => (
          <span key={i}>
            {i ? symbols[value.operation] + ' ' : ''}
            {describe(t, labels)}
          </span>
        ))}
      </div>
    </>
  );
}

export function FormulaResult({
  result,
  formula,
  labels = {},
  unit,
}: {
  result: Row;
  formula?: Row;
  labels?: Record<string, string>;
  unit?: string;
}) {
  return (
    <div className="formula-result">
      <strong>
        {display(result.value)} <small>{unit}</small>
      </strong>
      <div className="row">
        {result.terms.map((v: number | null, i: number) => (
          <span key={i}>
            {i > 0 && formula && <b>{symbols[formula.operation]}</b>}
            <span>
              <small>
                {formula ? describe(formula.terms[i], labels) : '第 ' + (i + 1) + ' 项'}
              </small>
              <b>{display(v)}</b>
            </span>
          </span>
        ))}
        {result.terms.length > 1 && (
          <>
            <Equal size={16} />
            <b>{display(result.value)}</b>
          </>
        )}
      </div>
      {result.value == null && <small>没有可计算的数值或除数为零</small>}
    </div>
  );
}
