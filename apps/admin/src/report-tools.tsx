import { useState } from 'react';
import { BellPlus, ChartNoAxesCombined, BookmarkPlus, FolderPlus, Share2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button, Drawer, Input, useApp, Failure, useData, client } from './common';
import { compact } from './editor';
import { type Row, display, params } from './model';
import { reportQueries } from './bi-data';

function textField(form: FormData, key: string) {
  const v = form.get(key);
  return typeof v === 'string' ? v.trim() : '';
}
function boardLink(project: string, environment: string, id: string, range: Row) {
  return (
    window.location.origin +
    window.location.pathname +
    '#boards' +
    params({ project, environment, id, from: range.from, to: range.to })
  );
}
export function ShareBoard({ id }: { id: string }) {
  const { project, range, environment, notify } = useApp();
  const url = boardLink(project.id, environment, id, range);
  const [visible, show] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => show(true)}>
        <Share2 />
        分享看板
      </Button>
      {visible && (
        <Drawer
          name="分享看板"
          desc="链接保留当前时间范围。仅已登录且有权限的项目成员可以打开，数据按对方权限重新查询。"
          close={() => show(false)}
        >
          <Input aria-label="看板链接" readOnly value={url} onFocus={(e) => e.target.select()} />
          <Button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(url);
                notify('已复制分享链接');
                show(false);
              } catch {
                notify('请选中上方链接手动复制');
              }
            }}
          >
            复制分享链接
          </Button>
        </Drawer>
      )}
    </>
  );
}
export function SavePanel({ panel, disabled = false }: { panel: Row; disabled?: boolean }) {
  const [open, show] = useState(false);
  return (
    <>
      <Button variant="outline" disabled={disabled} onClick={() => show(true)}>
        <BookmarkPlus />
        保存到看板
      </Button>
      {open && <SaveDialog panel={panel} close={() => show(false)} />}
    </>
  );
}
function SaveDialog({ panel, close }: { panel: Row; close: () => void }) {
  const { session, project, range, service, environment, go, request, notify, zoom, filters } =
    useApp();
  const [target, setTarget] = useState('');
  const [visibility, share] = useState('private');
  const [busy, wait] = useState(false);
  const [error, fail] = useState<unknown>();
  const [search, type] = useState('');
  const boards = useQuery<Row>({
    queryKey: [session.id, project.id, 'boards', 'append', search],
    queryFn: ({ signal }) =>
      request(
        'boards',
        { limit: 100, q: search || undefined },
        'GET',
        undefined,
        undefined,
        signal,
      ),
  });
  const source = useData('boards/' + filters.board, {}, !!filters.board);
  function editable(b: Row) {
    return (
      b.owner === 'member:' + session.id &&
      (!b.definition.environment || b.definition.environment === environment) &&
      (b.definition.service ?? '') === service
    );
  }
  const original = source.data;
  const compatible = original && editable(original);
  const prior =
    compatible && original.version === filters.revision
      ? original.definition.panels[filters.index]
      : undefined;
  const eligible: Row[] = (boards.data?.items ?? []).filter(
    (b: Row) => editable(b) && b.definition.panels.length < 24,
  );
  const replacing = target === 'replace';
  const current = replacing
    ? prior
      ? original
      : undefined
    : eligible.find((b) => b.id === target);
  const minutes = Math.max(1, Math.round((Date.parse(range.to) - Date.parse(range.from)) / 60000));
  const shared = (target ? current?.definition.visibility : visibility) === 'project';
  return (
    <Drawer
      name="保存到看板"
      desc="保存后可在「自定义看板」打开，系统会根据指标和筛选条件重新计算。请勿在定义中填写敏感信息。"
      close={() => {
        if (!busy) close();
      }}
    >
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || (target && !current)) return;
          const form = new FormData(e.currentTarget);
          const title = textField(form, 'title');
          const name = textField(form, 'name');
          if (!title || (!target && !name)) {
            fail('请填写报告和看板名称');
            return;
          }
          const saved = compact({
            ...panel,
            title,
            description: textField(form, 'description'),
            style: (replacing && prior.style) || panel.style || 'line',
            width: (replacing && prior.width) || panel.width || 2,
            height: replacing ? prior.height : undefined,
          });
          const definition =
            current?.definition ?? compact({ name, minutes, visibility, service, panels: [] });
          wait(true);
          try {
            const result = await request(
              current ? 'boards/' + current.id : 'boards',
              {},
              target ? 'PATCH' : 'POST',
              {
                ...definition,
                environment,
                panels: replacing
                  ? definition.panels.map((p: Row, i: number) => (i === filters.index ? saved : p))
                  : [...definition.panels, saved],
              },
              current?.version,
            );
            await Promise.all(
              ['boards', 'boards/' + result.id].map((key) =>
                client.invalidateQueries({ queryKey: [session.id, project.id, key] }),
              ),
            );
            notify('报告已保存到 ' + definition.name);
            go('boards', { id: result.id });
            if (current && current.definition.minutes !== minutes)
              zoom({
                from: new Date(Date.parse(range.to) - definition.minutes * 60000).toISOString(),
                to: range.to,
              });
          } catch (err) {
            fail(err);
            wait(false);
          }
        }}
      >
        <label>
          报告名称
          <Input name="title" required maxLength={80} defaultValue={panel.title?.slice(0, 80)} />
        </label>
        <label>
          指标口径
          <textarea
            name="description"
            maxLength={400}
            rows={3}
            defaultValue={panel.description ?? ''}
            placeholder="说明统计范围、去重规则或业务含义"
          />
        </label>
        <div className="row">
          <FolderPlus size={16} />
          <b>保存位置</b>
          <small>
            {environment} · {service || '全部授权服务'}
          </small>
        </div>
        <Input
          aria-label="搜索可追加看板"
          placeholder="搜索本人名下相同范围的看板"
          value={search}
          onChange={(e) => {
            type(e.target.value);
            setTarget('');
          }}
        />
        <select aria-label="保存位置" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">创建新看板</option>
          {prior && (
            <option value="replace">
              更新原报告 · {original?.definition.name} / {prior.title}
            </option>
          )}
          {eligible.map((b) => (
            <option key={b.id} value={b.id}>
              追加到 {b.definition.name} ·{' '}
              {b.definition.visibility === 'project' ? '项目共享' : '私有'}
            </option>
          ))}
        </select>
        <Failure error={boards.error ?? source.error} />
        {compatible && !prior && (
          <p className="warn">原看板已变更，请重新打开后再更新原报告，或另存为新报告。</p>
        )}
        {!target ? (
          <>
            <label>
              看板名称
              <Input
                name="name"
                required
                maxLength={100}
                defaultValue={panel.title?.slice(0, 80)}
              />
            </label>
            <label>
              可见范围
              <select value={visibility} onChange={(e) => share(e.target.value)}>
                <option value="private">仅自己</option>
                <option value="project">项目共享</option>
              </select>
            </label>
          </>
        ) : (
          <small>沿用看板的时间窗口和共享范围</small>
        )}
        {shared && (
          <label className="row">
            <input type="checkbox" required />
            确认向有权限的项目同事共享筛选值与指标说明
          </label>
        )}
        <Failure error={error} />
        <Button disabled={busy || (!!target && !current)}>
          {busy ? '正在保存' : '保存并打开看板'}
        </Button>
      </form>
    </Drawer>
  );
}

export function Subscription({
  query,
  task,
  close,
}: {
  query?: Row;
  task?: { endpoint: string; body: Row };
  close: () => void;
}) {
  const { go, request, scope, range, session, project } = useApp();
  const [busy, wait] = useState(false);
  const [error, fail] = useState<unknown>();
  const [output, choose] = useState('summary');
  const days = session.report_retention_days;
  const [cadence, set] = useState(days > 1 ? '86400' : '3600');
  const minutes = (Date.parse(range.to) - Date.parse(range.from)) / 60000;
  const snapshot = task?.endpoint === 'audience' || !!task?.body.drilldown;
  const { detail, grouped, summary } = reportQueries(query ?? {}, range, scope);
  const path = task?.endpoint ?? 'query';
  const body = task
    ? task.body
    : output === 'summary'
      ? summary
      : output === 'detail'
        ? detail
        : grouped;
  return (
    <Drawer
      name={snapshot ? '保存为个人分群' : '订阅报告'}
      desc={
        snapshot
          ? `按相同条件重新计算全部匹配账号，最多 50,000 人。仅本人可见，有效期 ${days} 天。`
          : `立即计算首期，后续按周期滚动计算并推送至个人站内收件箱。有效期 ${days} 天，推送间隔须短于有效期。可在报告中心取消。`
      }
      close={() => {
        if (!busy) close();
      }}
    >
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const form = new FormData(e.currentTarget);
          const fields = compact({
            async: true,
            interval_seconds: snapshot ? '' : cadence === 'custom' ? form.get('seconds') : cadence,
            save_as: textField(form, 'name'),
          });
          wait(true);
          try {
            const job = await request('analytics/' + path, fields, 'POST', body);
            void client.invalidateQueries({ queryKey: [session.id, project.id, 'analytics/jobs'] });
            go('jobs', { id: job.id });
          } catch (err) {
            fail(err);
            wait(false);
          }
        }}
      >
        <div className="report-tip">
          <ChartNoAxesCombined size={18} />
          {snapshot && task ? (
            <>
              {display(task.body.from)} 至 {display(task.body.to)} ·{' '}
              {task.body.steps
                ? [...new Set(task.body.steps.map((s: Row) => s.service ?? '全部授权服务'))].join(
                    '、',
                  )
                : (task.body.service ?? '全部授权服务')}
            </>
          ) : (
            <>
              每期统计最近 {Math.round(minutes * 100) / 100} 分钟 ·{' '}
              {scope.service ?? '全部授权服务'}
            </>
          )}
        </div>
        {query && (
          <label>
            统计方式
            <select value={output} onChange={(e) => choose(e.target.value)}>
              <option value="summary">整窗汇总</option>
              <option value="detail">整体趋势</option>
              <option value="grouped">整窗分组（最多 200 组）</option>
            </select>
          </label>
        )}
        <label>
          {snapshot ? '分群标识' : '报告标识'}
          <Input
            name="name"
            aria-label={snapshot ? '分群标识' : '报告标识'}
            required={snapshot}
            maxLength={64}
            pattern="[a-z][a-z0-9_.\-]{0,63}"
            placeholder={snapshot ? '例如 paid_users' : '选填，例如 daily_orders'}
          />
          <small>小写字母开头，可用小写字母、数字、点、横线和下划线</small>
        </label>
        {!snapshot && (
          <label>
            推送周期
            <select aria-label="推送周期" value={cadence} onChange={(e) => set(e.target.value)}>
              <option value="">只执行一次，结果见报告中心</option>
              <option value="3600">每小时</option>
              {days > 1 && <option value="86400">每天</option>}
              {days > 7 && <option value="604800">每周</option>}
              <option value="custom">自定义间隔</option>
            </select>
          </label>
        )}
        {cadence === 'custom' && (
          <label>
            周期秒数
            <Input type="number" name="seconds" min={60} max={days * 86400 - 1} required />
          </label>
        )}
        <Failure error={error} />
        <Button disabled={busy}>
          <BellPlus />
          {busy ? '提交中' : snapshot ? '确认保存' : cadence ? '确认订阅' : '提交任务'}
        </Button>
      </form>
    </Drawer>
  );
}
