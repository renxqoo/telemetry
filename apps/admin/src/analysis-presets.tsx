import { useState } from 'react';
import {
  ArrowRight,
  ChartColumn,
  MousePointerClick,
  Users,
  Layers3,
  Globe,
  Repeat2,
  GripVertical,
  WandSparkles,
} from 'lucide-react';
import { Button, Drawer } from './common';
import { type Row } from './model';
import { metrics } from './bi-data';

const reports = [
  {
    name: '事件热度',
    icon: MousePointerClick,
    note: '比较事件触发量与上期变化',
    metric: 'count',
    field: 'name',
  },
  {
    name: '用户覆盖',
    icon: Users,
    note: '比较不同服务的去重标识数',
    metric: 'unique_users',
    field: 'service',
  },
  {
    name: '使用频次',
    icon: Repeat2,
    note: '比较不同事件的每标识触发次数',
    metric: 'avg_per_user',
    field: 'name',
  },
  {
    name: '来源分布',
    icon: Globe,
    note: '对比浏览器与服务端上报量',
    metric: 'count',
    field: 'source',
  },
  {
    name: '版本对比',
    icon: Layers3,
    note: '按版本查看事件分布和变化',
    metric: 'count',
    field: 'release',
  },
  {
    name: '用户行为',
    icon: ChartColumn,
    note: '合并账号别名和已绑定设备，查看账号活动时间线',
    metric: 'count',
    field: 'account_id',
  },
];
export function Presets({ apply }: { apply: (patch: Row) => void }) {
  const [open, show] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => show(true)}>
        <WandSparkles />
        常用模板
      </Button>
      {open && (
        <Drawer
          name="常用分析模板"
          desc="仅调整指标与分组，保留事件、时间和已有筛选。"
          close={() => show(false)}
        >
          <div className="presets">
            {reports.map(({ name, note, metric, field, icon: Icon }) => (
              <button
                key={name}
                onClick={() => {
                  apply({ metric, group_by: [field], metric_property: '' });
                  show(false);
                }}
              >
                <Icon size={19} />
                <span>
                  <b>{name}</b>
                  <small>{note}</small>
                </span>
                <ArrowRight size={16} />
              </button>
            ))}
          </div>
        </Drawer>
      )}
    </>
  );
}
export const dragMetric = 'application/x-telemetry-metric';
export function MetricShelf({
  select,
  active,
  items,
  labels = metrics,
}: {
  select: (key: string) => void;
  active?: string;
  items: string[];
  labels?: Record<string, string>;
}) {
  return (
    <div className="metric-shelf">
      {items.map((key) => (
        <button
          key={key}
          type="button"
          aria-pressed={active === key}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(dragMetric, key);
            e.dataTransfer.effectAllowed = 'copy';
          }}
          onClick={() => select(key)}
        >
          <GripVertical size={12} />
          {labels[key]}
        </button>
      ))}
    </div>
  );
}
