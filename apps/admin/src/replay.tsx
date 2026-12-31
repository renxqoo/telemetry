import { useEffect, useState } from 'react';
import {
  useApp,
  useData,
  Result,
  Panel,
  DataTable,
  Filters,
  Button,
  Empty,
  Choice,
} from './common';
import { useEditor } from './editor';
import { encode, pick, type Row } from './model';
import { useQuery } from '@tanstack/react-query';

export function Replays() {
  const { scope, filters, service, go, can, project, select } = useApp();
  const { error_id, id } = filters;
  const locate = useData('replays/locate', { ...scope, error_id }, !!error_id && !!service);
  const items = useData(
    'replays',
    { ...scope, ...pick(filters, 'user_id session_id account_id after') },
    !!service && !error_id && !id,
  );
  if (!service)
    return (
      <Panel name="选择回放服务" note="选择服务后可按用户、会话或异常定位。">
        <div className="row">
          {project.services.map((s) => (
            <Button key={s} variant="outline" onClick={() => select(s)}>
              {s}
            </Button>
          ))}
        </div>
        {!project.services.length && <Empty text="当前项目没有可用服务" />}
      </Panel>
    );
  if (id) return <Player id={id} offset={Number(filters.offset ?? 0)} />;
  return (
    <>
      <Filters
        value={filters}
        fields="user_id account_id session_id error_id"
        apply={(v) => go('replays', v)}
      />
      <Panel name="会话回放" note="指定服务内的有效录制 · 按会话或用户定位">
        {error_id ? (
          <Result value={locate}>
            {(r) =>
              r.status === 'matched' ? (
                <Button onClick={() => go('replays', { id: r.replay_id, offset: r.offset_ms })}>
                  定位到异常前后 · {r.offset_ms} ms
                </Button>
              ) : (
                <Empty text={'无法定位 · ' + r.reason} />
              )
            }
          </Result>
        ) : (
          <Result value={items}>
            {(d) => (
              <>
                <DataTable
                  rows={d.items}
                  cols="started_at replay_id user_id duration_ms frame_count ended"
                  open={(r) => go('replays', { id: r.replay_id })}
                />
                {d.next_after && (
                  <Button onClick={() => go('replays', { ...filters, after: d.next_after })}>
                    下一页
                  </Button>
                )}
              </>
            )}
          </Result>
        )}
      </Panel>
      {can('delete:replays') && <small>打开具体录制可按权限删除。</small>}
    </>
  );
}
function elapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return (
    [Math.floor(seconds / 60), seconds % 60].map((v) => String(v).padStart(2, '0')).join(':') +
    '.' +
    Math.floor((ms % 1000) / 100)
  );
}
function Player({ id, offset }: { id: string; offset: number }) {
  const { scope, project, session, request, go, can } = useApp();
  const { editor, edit } = useEditor();
  const [speed, set] = useState('1'),
    [position, seek] = useState(offset),
    [playing, play] = useState(false);
  const path = 'replays/' + encode(id);
  const data = useQuery({
    queryKey: [session.id, project.id, path, scope],
    queryFn: async ({ signal }) => {
      const frames: Row[] = [];
      let cursor: number | null | undefined;
      let expected = 0,
        missing = false;
      do {
        const page = await request(
          path,
          { ...scope, after_seq: cursor },
          'GET',
          undefined,
          undefined,
          signal,
        );
        for (const chunk of page.chunks) {
          if (chunk.seq !== expected) missing = true;
          expected = chunk.seq + 1;
          frames.push(...chunk.frames);
        }
        if (page.next_after_seq != null && page.next_after_seq <= (cursor ?? -1))
          throw new Error('回放分片顺序异常');
        cursor = page.next_after_seq;
      } while (cursor != null);
      return { frames, missing };
    },
  });
  const frames = data.data?.frames ?? [];
  const end = frames.at(-1)?.t ?? 0;
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => seek((t) => Math.min(end, t + 50 * Number(speed))), 50);
    return () => clearInterval(timer);
  }, [playing, end, speed]);
  useEffect(() => {
    if (position >= end) play(false);
  }, [position, end]);
  const navigation = frames.findLast((f) => f.type === 'navigate' && f.t <= position);
  const visibility = frames.findLast(
    (f) => ['hidden', 'visible'].includes(f.type) && f.t <= position,
  );
  const frame = frames.findLast(
    (f) => f.type === 'layout' && f.t <= position && f.t >= (navigation?.t ?? 0),
  );
  const pointer = frames.findLast(
    (f) => (f.type === 'move' || f.type === 'click') && f.t <= position && f.t >= frame?.t,
  );
  const scroll = frames.findLast((f) => f.type === 'scroll' && f.t <= position && f.t >= frame?.t);
  return (
    <Panel
      name={frame?.webp ? '脱敏界面回放' : '布局轮廓回放'}
      tools={
        <Button variant="outline" onClick={() => go('replays')}>
          返回
        </Button>
      }
    >
      <Result value={data}>
        {(d) => (
          <>
            {d.missing && <p className="warn">缺少分片，时间线可能不完整</p>}
            {visibility?.type === 'hidden' ? (
              <Empty text="页面在后台" />
            ) : frame ? (
              <svg viewBox={'0 0 ' + frame.width + ' ' + frame.height} className="replay">
                {frame.webp && (
                  <image
                    href={'data:image/webp;base64,' + frame.webp}
                    width={frame.width}
                    height={frame.height}
                    preserveAspectRatio="none"
                  />
                )}
                {frame.boxes.map((b: Row, i: number) => (
                  <rect
                    key={i}
                    x={b.x + (scroll && !b.fixed ? frame.scroll_x - scroll.x : 0)}
                    y={b.y + (scroll && !b.fixed ? frame.scroll_y - scroll.y : 0)}
                    width={b.w}
                    height={b.h}
                    rx={b.radius ?? 3}
                    fill={
                      b.kind === 'masked'
                        ? '#374152'
                        : b.tone != null
                          ? 'rgb(' +
                            [16, 4, 1].map((k) => (Math.floor(b.tone / k) % 4) * 85).join(',') +
                            ')'
                          : b.kind === 'button'
                            ? '#5397ee'
                            : b.kind === 'link'
                              ? '#39a396'
                              : b.kind === 'heading'
                                ? '#7b96af'
                                : '#c9d6e6'
                    }
                    stroke="#fff"
                  />
                ))}
                {pointer && (
                  <circle
                    cx={pointer.x}
                    cy={pointer.y}
                    r={pointer.type === 'click' ? 13 : 7}
                    fill="#ef5455"
                  />
                )}
              </svg>
            ) : (
              <Empty text="当前位置没有可用布局" />
            )}
            {frame && (
              <small>
                {frame.webp
                  ? '录制时的公开界面 · 未公开的文字与敏感区域已遮挡'
                  : '此帧仅保存了布局轮廓，无法恢复原始界面'}
              </small>
            )}
            <input
              aria-label="时间轴"
              type="range"
              min={0}
              max={end}
              value={Math.min(position, end)}
              aria-valuetext={elapsed(Math.min(position, end))}
              onChange={(e) => seek(Number(e.target.value))}
            />
            <div className="row">
              <Button
                variant="outline"
                size="sm"
                disabled={!position}
                onClick={() => seek(Math.max(0, Math.min(position, end) - 5000))}
              >
                后退 5 秒
              </Button>
              <Button
                disabled={!end}
                onClick={() => {
                  if (position >= end) seek(0);
                  play(!playing);
                }}
              >
                {playing ? '暂停' : '播放'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={position >= end}
                onClick={() => seek(Math.min(end, position + 5000))}
              >
                前进 5 秒
              </Button>
              <Choice value={speed} options={['0.5', '1', '2', '4']} label="倍速" onChange={set} />
              <small title={`${Math.min(position, end)} / ${end} ms`}>
                {elapsed(Math.min(position, end))} / {elapsed(end)}
              </small>
              <details>
                <summary>点击与切页</summary>
                <div className="row">
                  {frames
                    .filter((f) => f.type === 'click' || f.type === 'navigate')
                    .map((f, i) => (
                      <Button
                        key={i}
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          play(false);
                          if (f.type === 'navigate') {
                            const start = frames.indexOf(f);
                            const next = frames.find(
                              (item, index) =>
                                index > start &&
                                ['layout', 'navigate', 'hidden'].includes(item.type),
                            );
                            if (next?.type === 'layout') {
                              seek(next.t);
                              return;
                            }
                          }
                          seek(f.t);
                        }}
                      >
                        {elapsed(f.t)} · {f.type === 'click' ? '点击' : '切页'}
                      </Button>
                    ))}
                </div>
              </details>
              {can('delete:replays') && (
                <Button
                  variant="destructive"
                  onClick={() =>
                    edit({
                      name: '删除回放',
                      path,
                      query: scope,
                      method: 'DELETE',
                      danger: true,
                      after: () => go('replays'),
                    })
                  }
                >
                  删除回放
                </Button>
              )}
            </div>
          </>
        )}
      </Result>
      {editor}
    </Panel>
  );
}
