import type { AnalyticsSales } from "../types";

const money = (value: number) =>
  new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 0,
    notation: "compact",
  }).format(value);

const dateLabel = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-NG", { day: "numeric", month: "short" }).format(date);
};

export default function RevenueChart({ sales }: { sales: AnalyticsSales }) {
  const points = sales.results.slice(-14);
  const peak = Math.max(0, ...points.map((point) => Number(point.revenue) || 0));
  const total = points.reduce((sum, point) => sum + (Number(point.revenue) || 0), 0);

  if (!points.length) {
    return <div className="revenue-empty">No reporting periods are available in this window.</div>;
  }

  return (
    <section className="revenue-visual" aria-label="Collected revenue by reporting period">
      <div className="revenue-summary">
        <div>
          <span>Across {points.length} periods</span>
          <strong>{money(total)}</strong>
        </div>
        <div className="revenue-peak">
          <span>Highest period</span>
          <strong>{money(peak)}</strong>
        </div>
      </div>
      <div className="revenue-bars" role="img" aria-label={points.map((point) => `${dateLabel(point.period_start)}: ${money(Number(point.revenue) || 0)}`).join("; ")}>
        {points.map((point) => {
          const value = Math.max(0, Number(point.revenue) || 0);
          const height = peak > 0 ? Math.max(value > 0 ? 5 : 0, (value / peak) * 100) : 0;
          return (
            <div className="revenue-bar-column" key={point.period_start} title={`${point.period_start}: ${money(value)}`}>
              <div className="revenue-bar-track">
                <i className="revenue-bar-fill" style={{ height: `${height}%` }} />
              </div>
              <span>{dateLabel(point.period_start)}</span>
            </div>
          );
        })}
      </div>
      <p className="revenue-chart-note">Only successfully collected revenue is included. Empty periods are shown as zero.</p>
      <ul className="sr-only">
        {points.map((point) => (
          <li key={point.period_start}>{dateLabel(point.period_start)}: {money(Number(point.revenue) || 0)}, {point.successful_transactions} successful transactions.</li>
        ))}
      </ul>
    </section>
  );
}
