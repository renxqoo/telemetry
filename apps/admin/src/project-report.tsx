import { useState } from 'react';
import './styles/operating.css';
import { DataTable, Empty, Panel, Result, useApp, useData } from './common';

type Cell = string | number | null;
interface Report {
  title: string;
  summary: [string, Cell][];
  notices: string[];
  sections: { title: string; note?: string; columns: string[]; rows: Cell[][] }[];
}

function ReportContent({ report }: { report: Report }) {
  return (
    <>
      <Panel name={report.title}>
        <div className="op-stats">
          {report.summary.map(([label, value], i) => (
            <div key={i}>
              <small>{label}</small>
              <strong>{value ?? '—'}</strong>
            </div>
          ))}
        </div>
        {report.notices.map((notice, i) => (
          <p key={i} className="warn">
            {notice}
          </p>
        ))}
      </Panel>
      {report.sections.map(({ title, note, columns, rows }, i) => {
        const headers = Object.fromEntries(columns.map((label, index) => ['c' + index, label]));
        return (
          <Panel key={i} name={title} note={note}>
            {rows.length ? (
              <DataTable
                labelCell={(value) =>
                  typeof value === 'number' || typeof value === 'string' ? String(value) : '—'
                }
                headers={headers}
                cols={Object.keys(headers).join(' ')}
                rows={rows.map((row) =>
                  Object.fromEntries(row.map((cell, index) => ['c' + index, cell])),
                )}
              />
            ) : (
              <Empty />
            )}
          </Panel>
        );
      })}
    </>
  );
}

export default function ProjectReport() {
  const { environment, range } = useApp();
  const [includeLate, setIncludeLate] = useState(true);
  const result = useData('analytics/project-report', {
    environment,
    ...range,
    ...(!includeLate && { as_of: range.to }),
  });
  return (
    <>
      <label className="row">
        <input
          type="checkbox"
          checked={includeLate}
          onChange={(e) => setIncludeLate(e.target.checked)}
        />
        包含统计期结束后补到的事件
      </label>
      <Result value={result}>
        {(data) =>
          data.report ? (
            <>
              {data.as_of && <p>入库截止 {new Date(data.as_of).toLocaleString()}</p>}
              {Date.parse(data.as_of) < Date.parse(range.to) && (
                <p className="warn">所选结束时间晚于服务器当前时间，统计期已截至入库截止时间。</p>
              )}
              {data.outside_retention && (
                <p className="warn">所选时段超出事件保留期限，部分数据可能已过期。</p>
              )}
              {data.excluded && (
                <p className="bi-notice">
                  报表载入前已排除 · 自动化 {data.excluded.automated} 条 · 测试 {data.excluded.test}{' '}
                  条 · 内部 {data.excluded.internal} 条（含补传读取期）
                </p>
              )}
              <ReportContent report={data.report} />
            </>
          ) : (
            <Empty text="当前项目和环境未配置报表" />
          )
        }
      </Result>
    </>
  );
}
