import type { Row } from './model';

export const activationSteps = [
  { title: '注册成功', event: 'user_registered' },
  { title: '创建 API 密钥', event: 'api_key_created' },
  { title: '收到 API 请求', event: 'api_request_received' },
];

type Step = { title: string; event?: string };

export const funnelTemplates: Record<string, Step[]> = {
  注册: [{ title: '开始注册', event: 'registration_started' }, activationSteps[0]!],
  激活: [activationSteps[0]!, { title: '首次有效使用' }],
  购买: [
    { title: '查看商品' },
    { title: '开始结账', event: 'checkout_started' },
    { title: '支付成功' },
  ],
  'API 激活': activationSteps,
  充值到账: [
    { title: '点击充值入口', event: 'recharge_entry_clicked' },
    { title: '选择金额', event: 'recharge_amount_selected' },
    { title: '选择支付方式', event: 'payment_method_selected' },
    { title: '开始结账', event: 'checkout_started' },
    { title: '充值到账', event: 'recharge_credited' },
  ],
};

export function matchEvents(steps: Step[], catalog: Row, observed?: Row[]) {
  const available = new Set([
    ...Object.keys(catalog.events ?? {}),
    ...(observed ?? []).map((r) => r.value),
  ]);
  return steps.map(({ event }) => (event && available.has(event) ? event : ''));
}
