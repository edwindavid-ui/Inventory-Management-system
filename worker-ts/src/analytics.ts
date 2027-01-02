import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
type Sql = ReturnType<typeof database>;

async function tenantRows<T>(
  c: Ctx,
  query: (sql: Sql, tenantId: number) => any,
): Promise<T[]> {
  const identity = c.get("identity");
  const sql = c.get("db");
  const result = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(identity.tenantId)}, true)`,
    query(sql, identity.tenantId),
  ]);
  return (result[1] ?? []) as T[];
}

function integerParam(
  c: Ctx,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number | null {
  const raw = c.req.query(name);
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function utcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function utcDayStart(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

function addUtcDays(value: Date, days: number): Date {
  const result = new Date(value);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function average(values: number[]): number {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

function sampleDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = average(values);
  const variance = values.reduce((total, value) => total + (value - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export async function analyticsDashboard(c: Ctx) {
  const threshold = integerParam(c, "low_stock_threshold", 5, 1, 100);
  if (threshold === null) return c.json({ detail: "low_stock_threshold must be between 1 and 100" }, 422);

  const productMetrics = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT
      COUNT(p.id)::int AS product_count,
      COALESCE(SUM(p.quantity::numeric * p.price::numeric), 0) AS inventory_valuation,
      COUNT(p.id) FILTER (WHERE p.quantity <= ${threshold} AND p.quantity > 0)::int AS low_stock_count,
      COUNT(p.id) FILTER (WHERE p.quantity <= 0)::int AS out_of_stock_count,
      (SELECT COUNT(*)::int FROM customers cu WHERE cu.tenant_id = ${tenantId}) AS customer_count
    FROM products p
    WHERE p.tenant_id = ${tenantId}
  `);
  const orderRows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT status, payment_status, COUNT(*)::int AS count
    FROM orders
    WHERE tenant_id = ${tenantId}
    GROUP BY status, payment_status
  `);
  const paymentMetrics = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT
      COALESCE(SUM(amount) FILTER (
        WHERE status = 'success'
          AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND created_at < (date_trunc('day', NOW() AT TIME ZONE 'UTC') + INTERVAL '1 day') AT TIME ZONE 'UTC'
      ), 0) AS today_revenue,
      COUNT(id) FILTER (
        WHERE status = 'success'
          AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND created_at < (date_trunc('day', NOW() AT TIME ZONE 'UTC') + INTERVAL '1 day') AT TIME ZONE 'UTC'
      )::int AS successful_payment_transactions,
      COUNT(id) FILTER (WHERE status = 'failed')::int AS failed_payment_transactions,
      (
        SELECT COUNT(*)::int FROM (
          SELECT order_id
          FROM payment_transactions
          WHERE tenant_id = ${tenantId} AND status = 'success'
          GROUP BY order_id HAVING COUNT(*) > 1
        ) duplicate_orders
      ) AS duplicate_successful_orders
    FROM payment_transactions
    WHERE tenant_id = ${tenantId}
  `);

  const ordersByStatus: Record<string, number> = {};
  let outstandingOrders = 0;
  let cancelledOrders = 0;
  let cancelledPaidOrders = 0;
  for (const row of orderRows) {
    const count = Number(row.count ?? 0);
    ordersByStatus[String(row.status)] = (ordersByStatus[String(row.status)] ?? 0) + count;
    if (row.payment_status !== "paid" && row.status !== "cancelled") outstandingOrders += count;
    if (row.status === "cancelled") {
      cancelledOrders += count;
      if (row.payment_status === "paid") cancelledPaidOrders += count;
    }
  }

  const product = productMetrics[0] ?? {};
  const payment = paymentMetrics[0] ?? {};
  return c.json({
    as_of: new Date().toISOString(),
    today: {
      revenue: Number(payment.today_revenue ?? 0),
      successful_payment_transactions: Number(payment.successful_payment_transactions ?? 0),
    },
    inventory: {
      product_count: Number(product.product_count ?? 0),
      inventory_valuation_at_current_sale_prices: Number(product.inventory_valuation ?? 0),
      low_stock_count: Number(product.low_stock_count ?? 0),
      out_of_stock_count: Number(product.out_of_stock_count ?? 0),
      low_stock_threshold: threshold,
    },
    customers: { total: Number(product.customer_count ?? 0) },
    orders: {
      by_status: ordersByStatus,
      outstanding_payment_orders: outstandingOrders,
      cancelled_orders: cancelledOrders,
      cancelled_paid_orders_requiring_refund_review: cancelledPaidOrders,
      failed_payment_transactions: Number(payment.failed_payment_transactions ?? 0),
      orders_with_multiple_successful_payments: Number(payment.duplicate_successful_orders ?? 0),
    },
    notes: [
      "Inventory valuation uses current product selling prices, not purchase cost.",
      "Revenue is based only on successful order-payment transactions.",
    ],
  });
}

export async function salesHistory(c: Ctx) {
  const period = c.req.query("period") ?? "day";
  if (!["day", "week", "month", "year"].includes(period)) {
    return c.json({ detail: "period must be day, week, month, or year" }, 422);
  }
  const days = integerParam(c, "days", 30, 1, 730);
  if (days === null) return c.json({ detail: "days must be between 1 and 730" }, 422);
  const now = new Date();
  const start = utcDayStart(addUtcDays(now, -(days - 1)));
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT
      to_char(date_trunc(${period}::text, created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS period_start,
      COALESCE(SUM(amount), 0) AS revenue,
      COUNT(id)::int AS successful_transactions,
      COUNT(DISTINCT order_id)::int AS paid_orders
    FROM payment_transactions
    WHERE tenant_id = ${tenantId} AND status = 'success'
      AND created_at >= ${start.toISOString()}::timestamptz
      AND created_at <= ${now.toISOString()}::timestamptz
    GROUP BY 1 ORDER BY 1
  `);
  const results = rows.map(row => ({
    period_start: String(row.period_start),
    revenue: round(Number(row.revenue ?? 0)),
    successful_transactions: Number(row.successful_transactions ?? 0),
    paid_orders: Number(row.paid_orders ?? 0),
  }));
  return c.json({
    period,
    requested_days: days,
    from: utcDate(start),
    to: utcDate(now),
    results,
    total_revenue: round(results.reduce((total, row) => total + row.revenue, 0)),
    data_points: results.length,
  });
}

export async function productPerformance(c: Ctx) {
  const limit = integerParam(c, "limit", 10, 1, 100);
  if (limit === null) return c.json({ detail: "limit must be between 1 and 100" }, 422);
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT oi.product_id, p.name AS product_name,
      COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
      COALESCE(SUM(oi.quantity::numeric * oi.unit_price::numeric), 0) AS gross_sales
    FROM order_items oi
    JOIN orders o ON o.tenant_id = oi.tenant_id AND o.id = oi.order_id
    JOIN products p ON p.tenant_id = oi.tenant_id AND p.id = oi.product_id
    WHERE oi.tenant_id = ${tenantId} AND o.payment_status = 'paid'
    GROUP BY oi.product_id, p.name
    ORDER BY SUM(oi.quantity) DESC, oi.product_id DESC
    LIMIT ${limit}
  `);
  return c.json({
    basis: "all-time paid order items",
    products: rows.map(row => ({
      product_id: Number(row.product_id),
      product_name: row.product_name,
      units_sold: Number(row.units_sold ?? 0),
      gross_sales: round(Number(row.gross_sales ?? 0)),
    })),
  });
}

export async function businessRecommendations(c: Ctx) {
  const threshold = integerParam(c, "low_stock_threshold", 5, 1, 100);
  if (threshold === null) return c.json({ detail: "low_stock_threshold must be between 1 and 100" }, 422);
  const lowStock = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT id, name, quantity FROM products
    WHERE tenant_id = ${tenantId} AND quantity <= ${threshold}
    ORDER BY quantity ASC, id ASC LIMIT 20
  `);
  const paymentCounts = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT (
      SELECT COUNT(*)::int FROM (
        SELECT order_id FROM payment_transactions
        WHERE tenant_id = ${tenantId} AND status = 'success'
        GROUP BY order_id HAVING COUNT(*) > 1
      ) duplicates
    ) AS duplicate_success_count,
    COUNT(*) FILTER (WHERE status = 'cancelled' AND payment_status = 'paid')::int AS cancelled_paid,
    COUNT(*) FILTER (WHERE payment_status <> 'paid' AND status <> 'cancelled')::int AS outstanding
    FROM orders WHERE tenant_id = ${tenantId}
  `);
  const recommendations: any[] = lowStock.map(product => ({
    type: "restock",
    priority: Number(product.quantity) <= 0 ? "high" : "medium",
    product_id: Number(product.id),
    product_name: product.name,
    current_quantity: Number(product.quantity),
    reason: Number(product.quantity) <= 0
      ? "No stock is currently available."
      : `Stock is at or below the configured threshold of ${threshold}.`,
  }));
  const counts = paymentCounts[0] ?? {};
  const duplicateCount = Number(counts.duplicate_success_count ?? 0);
  const cancelledPaid = Number(counts.cancelled_paid ?? 0);
  const outstanding = Number(counts.outstanding ?? 0);
  if (duplicateCount) recommendations.push({
    type: "duplicate_payment_review",
    priority: "critical",
    count: duplicateCount,
    reason: "Multiple successful payment transactions exist for the same order; reconcile duplicate charges and refunds.",
  });
  if (cancelledPaid) recommendations.push({
    type: "refund_review",
    priority: "high",
    count: cancelledPaid,
    reason: "These cancelled orders have successful payments and require refund reconciliation.",
  });
  if (outstanding) recommendations.push({
    type: "payment_follow_up",
    priority: "medium",
    count: outstanding,
    reason: "These non-cancelled orders are not marked as paid; confirm payment status before fulfilment.",
  });
  if (!recommendations.length) recommendations.push({
    type: "maintain",
    priority: "low",
    reason: "No low-stock products or outstanding non-cancelled orders were found in the current tenant data.",
  });
  return c.json({ recommendations });
}

export async function customerPerformance(c: Ctx) {
  const limit = integerParam(c, "limit", 20, 1, 100);
  if (limit === null) return c.json({ detail: "limit must be between 1 and 100" }, 422);
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT o.customer_id, o.customer_name, o.customer_email,
      COUNT(DISTINCT o.id)::int AS paid_orders,
      COALESCE(SUM(pt.amount), 0) AS total_revenue
    FROM orders o
    JOIN payment_transactions pt ON pt.tenant_id = o.tenant_id AND pt.order_id = o.id
    WHERE o.tenant_id = ${tenantId} AND pt.status = 'success' AND o.payment_status = 'paid'
    GROUP BY o.customer_id, o.customer_name, o.customer_email
    ORDER BY SUM(pt.amount) DESC, o.customer_id DESC
    LIMIT ${limit}
  `);
  const customers = rows.map(row => ({
    customer_id: Number(row.customer_id),
    customer_name: row.customer_name,
    customer_email: row.customer_email,
    paid_orders: Number(row.paid_orders ?? 0),
    total_revenue: round(Number(row.total_revenue ?? 0)),
    customer_type: Number(row.paid_orders ?? 0) >= 2 ? "repeat" : "one_time",
  }));
  return c.json({
    basis: "successful order-payment transactions",
    top_customers: customers,
    repeat_customers_in_result: customers.filter(item => item.customer_type === "repeat").length,
  });
}

export async function categoryPerformance(c: Ctx) {
  const limit = integerParam(c, "limit", 20, 1, 100);
  if (limit === null) return c.json({ detail: "limit must be between 1 and 100" }, 422);
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT c.id AS category_id, c.name AS category_name,
      COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
      COALESCE(SUM(oi.quantity::numeric * oi.unit_price::numeric), 0) AS gross_sales
    FROM categories c
    JOIN products p ON p.tenant_id = c.tenant_id AND p.category_id = c.id
    JOIN order_items oi ON oi.tenant_id = p.tenant_id AND oi.product_id = p.id
    JOIN orders o ON o.tenant_id = oi.tenant_id AND o.id = oi.order_id
    WHERE c.tenant_id = ${tenantId} AND o.payment_status = 'paid'
    GROUP BY c.id, c.name
    ORDER BY SUM(oi.quantity) DESC, c.id DESC
    LIMIT ${limit}
  `);
  return c.json({
    basis: "all-time paid order items",
    categories: rows.map(row => ({
      category_id: Number(row.category_id),
      category_name: row.category_name,
      units_sold: Number(row.units_sold ?? 0),
      gross_sales: round(Number(row.gross_sales ?? 0)),
    })),
  });
}

export async function inventoryDepletionForecast(c: Ctx) {
  const historyDays = integerParam(c, "history_days", 30, 7, 365);
  if (historyDays === null) return c.json({ detail: "history_days must be between 7 and 365" }, 422);
  const now = new Date();
  const start = utcDayStart(addUtcDays(now, -(historyDays - 1)));
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT sm.product_id, p.name AS product_name, p.quantity AS current_stock,
      SUM(-sm.quantity_change)::int AS units_reserved
    FROM stock_movements sm
    JOIN products p ON p.tenant_id = sm.tenant_id AND p.id = sm.product_id
    JOIN orders o ON o.tenant_id = sm.tenant_id AND o.id = sm.reference_id
    WHERE sm.tenant_id = ${tenantId}
      AND sm.movement_type = 'order_reservation'
      AND sm.reference_type = 'order'
      AND sm.quantity_change < 0
      AND sm.created_at >= ${start.toISOString()}::timestamptz
      AND o.payment_status = 'paid'
      AND o.status <> 'cancelled'
    GROUP BY sm.product_id, p.name, p.quantity
  `);
  const products = rows.map(row => {
    const unitsSold = Number(row.units_reserved ?? 0);
    const currentStock = Number(row.current_stock ?? 0);
    const averageDailyDemand = unitsSold / historyDays;
    const daysRemaining = averageDailyDemand > 0 ? currentStock / averageDailyDemand : null;
    const stockoutDate = daysRemaining === null
      ? null
      : utcDate(addUtcDays(utcDayStart(now), Math.max(0, Math.trunc(daysRemaining))));
    return {
      product_id: Number(row.product_id),
      product_name: row.product_name,
      current_stock: currentStock,
      units_sold_in_history: unitsSold,
      average_daily_demand: round(averageDailyDemand, 3),
      estimated_days_until_stockout: daysRemaining === null ? null : round(daysRemaining, 1),
      estimated_stockout_date: stockoutDate,
      confidence: unitsSold < 7 ? "low" : "directional",
    };
  }).sort((a, b) =>
    (a.estimated_days_until_stockout ?? Number.POSITIVE_INFINITY) -
    (b.estimated_days_until_stockout ?? Number.POSITIVE_INFINITY)
  );
  return c.json({
    status: products.length ? "directional_estimates" : "insufficient_data",
    history_days: historyDays,
    products,
    limitations: [
      "Demand uses paid orders with recorded stock reservations; unrecorded historical movements are unavailable before the migration opening balance.",
      "The estimate assumes recent average demand continues and does not model seasonality or supplier lead times.",
      "Products without enough paid reservation history are not forecast.",
    ],
  });
}

export async function analyticsStockMovements(c: Ctx) {
  const rawProductId = c.req.query("product_id");
  const productId = rawProductId === undefined ? null : Number(rawProductId);
  if (productId !== null && (!Number.isSafeInteger(productId) || productId <= 0)) {
    return c.json({ detail: "product_id must be a positive integer" }, 422);
  }
  const skip = integerParam(c, "skip", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = integerParam(c, "limit", 100, 1, 500);
  if (skip === null || limit === null) {
    return c.json({ detail: "skip must be non-negative and limit must be between 1 and 500" }, 422);
  }
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT id, product_id, product_name, movement_type, quantity_change,
      reference_type, reference_id, note, created_at
    FROM stock_movements
    WHERE tenant_id = ${tenantId}
      AND (${productId}::bigint IS NULL OR product_id = ${productId})
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit} OFFSET ${skip}
  `);
  return c.json({
    count: rows.length,
    skip,
    limit,
    movements: rows.map(row => ({
      ...row,
      id: Number(row.id),
      product_id: Number(row.product_id),
      quantity_change: Number(row.quantity_change),
      reference_id: row.reference_id === null ? null : Number(row.reference_id),
      created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    })),
  });
}

export async function salesForecast(c: Ctx) {
  const horizonDays = integerParam(c, "horizon_days", 7, 1, 30);
  const historyDays = integerParam(c, "history_days", 30, 14, 365);
  if (horizonDays === null || historyDays === null) {
    return c.json({ detail: "horizon_days must be 1-30 and history_days must be 14-365" }, 422);
  }
  const today = utcDayStart(new Date());
  const start = addUtcDays(today, -(historyDays - 1));
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS sales_day,
      COALESCE(SUM(amount), 0) AS daily_revenue
    FROM payment_transactions
    WHERE tenant_id = ${tenantId} AND status = 'success'
      AND created_at >= ${start.toISOString()}::timestamptz
    GROUP BY 1
  `);
  const revenueByDay = new Map<string, number>(
    rows.map(row => [String(row.sales_day), Number(row.daily_revenue ?? 0)])
  );
  const dailyValues = Array.from({ length: historyDays }, (_, offset) =>
    revenueByDay.get(utcDate(addUtcDays(start, offset))) ?? 0
  );
  const activeDays = dailyValues.filter(value => value > 0).length;
  if (activeDays < 7) {
    return c.json({
      status: "insufficient_data",
      horizon_days: horizonDays,
      history_days: historyDays,
      active_sales_days: activeDays,
      forecast: null,
      explanation: "At least seven days with successful paid sales are required for a directional revenue estimate.",
    });
  }

  const dailyAverage = average(dailyValues);
  const dailyDeviation = sampleDeviation(dailyValues);
  const weekdayValues = new Map<number, number[]>();
  for (let offset = 0; offset < dailyValues.length; offset += 1) {
    const date = addUtcDays(start, offset);
    const mondayBasedDay = (date.getUTCDay() + 6) % 7;
    const values = weekdayValues.get(mondayBasedDay) ?? [];
    values.push(dailyValues[offset]);
    weekdayValues.set(mondayBasedDay, values);
  }
  const useWeekdayPattern = historyDays >= 28 &&
    Array.from({ length: 7 }, (_, weekday) => weekdayValues.get(weekday)?.length ?? 0).every(count => count >= 3);

  const forecast = Array.from({ length: horizonDays }, (_, index) => {
    const forecastDate = addUtcDays(today, index + 1);
    const weekday = (forecastDate.getUTCDay() + 6) % 7;
    const sample = useWeekdayPattern ? weekdayValues.get(weekday) ?? [] : dailyValues;
    const expected = sample.length ? average(sample) : dailyAverage;
    const deviation = sample.length > 1 ? sampleDeviation(sample) : dailyDeviation;
    const margin = 1.96 * deviation;
    return {
      date: utcDate(forecastDate),
      expected_revenue: round(expected),
      lower_estimate: round(Math.max(0, expected - margin)),
      upper_estimate: round(expected + margin),
    };
  });
  return c.json({
    status: "directional_estimate",
    method: useWeekdayPattern
      ? "weekday seasonal average with historical variability band"
      : "historical daily mean with a wide variability band",
    confidence: activeDays < 14 ? "low" : "moderate",
    history_days: historyDays,
    active_sales_days: activeDays,
    horizon_days: horizonDays,
    forecast,
    limitations: [
      "This is a simple baseline, not a seasonality-aware machine-learning model.",
      "It does not account for promotions, holidays, stockouts, price changes, or business growth.",
      "The estimate is only as reliable as the available successful-payment history.",
    ],
  });
}
