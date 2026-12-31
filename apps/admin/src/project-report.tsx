import './styles/operating.css';
import { DataTable, Empty, Panel, Result, useApp, useData } from './common';

type Cell = string | number | null;
interface Report {
  title: string;
  summary: [string, Cell][];
  notices: string[];
  sections: { title: string; note?: string; columns: string[]; rows: Cell[][] }[];
}

export function ReportContent({ report }: { report: Report }) {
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
                headers={headers}
                cols={Object.keys(headers).join(' ')}
                rows={rows.map((row) =>
                  Object.fromEntries(row.map((cell, index) => ['c' + index, cell ?? '—'])),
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
  const result = useData('analytics/project-report', { environment, ...range });
  return (
    <Result value={result}>
      {(data) =>
        data.report ? (
          <>
            {data.as_of && <p>入库截止 {new Date(data.as_of).toLocaleString()}</p>}
            {data.outside_retention && (
              <p className="warn">所选时段超出事件保留期限，部分数据可能已过期。</p>
            )}
            <ReportContent report={data.report} />
          </>
        ) : (
          <Empty text="当前项目和环境未配置报表" />
        )
      }
    </Result>
  );
}
