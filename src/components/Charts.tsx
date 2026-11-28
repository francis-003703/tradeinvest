import { formatKES } from '../shared/finance.ts';

export function PortfolioPerformanceChart({
  data,
}: {
  data: Array<{ label: string; valueCents: number }>;
}) {
  if (data.length === 0) {
    return (
      <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-slate-200 dark:border-slate-800 text-sm text-slate-500 dark:text-slate-400">
        Make an M-Pesa deposit or investment to chart your KES portfolio curve.
      </div>
    );
  }

  const width = 640;
  const height = 210;
  const padX = 16;
  const padY = 20;
  const maxVal = Math.max(...data.map((d) => d.valueCents), 100);
  const minVal = 0;

  const points = data.map((d, i) => {
    const x =
      data.length === 1
        ? width / 2
        : padX + (i / (data.length - 1)) * (width - padX * 2);
    const y =
      height -
      padY -
      ((d.valueCents - minVal) / Math.max(1, maxVal - minVal)) * (height - padY * 2);
    return { x, y, ...d };
  });

  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaPath =
    points.length > 1
      ? `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${height - padY} L ${points[0].x.toFixed(1)} ${height - padY} Z`
      : '';

  return (
    <div className="w-full">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-56 w-full overflow-visible"
        role="img"
        aria-label="Portfolio performance in KES"
      >
        <defs>
          <linearGradient id="tiPerfGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#059669" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#059669" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {[0.25, 0.5, 0.75, 1].map((pct) => {
          const y = height - padY - pct * (height - padY * 2);
          return (
            <line
              key={pct}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              className="stroke-slate-200 dark:stroke-slate-800"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          );
        })}

        {areaPath && <path d={areaPath} fill="url(#tiPerfGrad)" />}
        {points.length > 1 && (
          <path
            d={linePath}
            fill="none"
            className="stroke-emerald-600 dark:stroke-emerald-400"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {points.map((p, idx) => (
          <g key={idx}>
            <circle
              cx={p.x}
              cy={p.y}
              r="3.5"
              className="fill-white stroke-emerald-600 dark:fill-slate-900 dark:stroke-emerald-400"
              strokeWidth="2"
            />
            <title>{`${p.label}: ${formatKES(p.valueCents)}`}</title>
          </g>
        ))}
      </svg>
      <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
        <span>{data[0]?.label}</span>
        <span>Peak: {formatKES(maxVal)}</span>
        <span>{data[data.length - 1]?.label}</span>
      </div>
    </div>
  );
}

const ALLOCATION_COLORS = [
  '#0F172A',
  '#059669',
  '#D97706',
  '#2563EB',
  '#475569',
];

export function AllocationChart({
  items,
}: {
  items: Array<{ category: string; amountCents: number }>;
}) {
  const total = items.reduce((sum, i) => sum + i.amountCents, 0);

  if (total === 0) {
    return (
      <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-slate-200 dark:border-slate-800 text-sm text-slate-500 dark:text-slate-400">
        No active investments allocated yet.
      </div>
    );
  }

  let cumulativePct = 0;
  const radius = 54;
  const circumference = 2 * Math.PI * radius;

  return (
    <div className="flex flex-col sm:flex-row items-center gap-6">
      <div className="relative h-40 w-40 shrink-0">
        <svg viewBox="0 0 140 140" className="h-full w-full -rotate-90">
          {items.map((item, idx) => {
            const pct = item.amountCents / total;
            const dash = pct * circumference;
            const offset = cumulativePct * circumference;
            cumulativePct += pct;
            return (
              <circle
                key={item.category}
                cx="70"
                cy="70"
                r={radius}
                fill="none"
                stroke={ALLOCATION_COLORS[idx % ALLOCATION_COLORS.length]}
                strokeWidth="18"
                strokeDasharray={`${dash} ${circumference}`}
                strokeDashoffset={-offset}
              />
            );
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Allocated
          </span>
          <span className="font-mono text-xs font-semibold text-slate-900 dark:text-white tabular-nums">
            {formatKES(total, { compact: true })}
          </span>
        </div>
      </div>

      <div className="w-full space-y-2.5">
        {items.map((item, idx) => {
          const pct = ((item.amountCents / total) * 100).toFixed(1);
          return (
            <div key={item.category} className="flex items-center justify-between gap-3 text-sm">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-sm"
                  style={{ backgroundColor: ALLOCATION_COLORS[idx % ALLOCATION_COLORS.length] }}
                />
                <span className="truncate text-slate-700 dark:text-slate-300">{item.category}</span>
              </div>
              <div className="shrink-0 text-right font-mono text-xs text-slate-900 dark:text-slate-100 tabular-nums">
                {formatKES(item.amountCents, { includeDecimals: false })} · {pct}%
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
