"""Tenant-scoped business analytics and cautious sales forecasting."""
from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from statistics import mean, stdev
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, literal_column
from sqlalchemy.orm import Session

import models
from database import SessionLocal
from analytics_cache import get_cached_analytics, set_cached_analytics
from tenant_context import get_current_tenant_id

router = APIRouter(prefix="/analytics", tags=["analytics"])


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _utc_day_start(day: date) -> datetime:
    return datetime.combine(day, time.min, tzinfo=timezone.utc)


def _period_key(value: datetime, period: str) -> str:
    current = value.date()
    if period == "day":
        return current.isoformat()
    if period == "week":
        return (current - timedelta(days=current.weekday())).isoformat()
    if period == "month":
        return current.replace(day=1).isoformat()
    return f"{current.year}-01-01"


@router.get("/dashboard")
def analytics_dashboard(
    low_stock_threshold: int = Query(default=5, ge=1, le=100),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"low_stock_threshold": low_stock_threshold}
    cached = get_cached_analytics("dashboard", tenant_id, cache_params)
    if cached is not None:
        return cached

    today = datetime.now(timezone.utc).date()
    today_start = _utc_day_start(today)
    tomorrow_start = _utc_day_start(today + timedelta(days=1))

    # Keep dashboard reads set-based: one product aggregate, one customer count,
    # one grouped order/payment-status aggregate, and one payment aggregate.
    # Combine product and customer aggregates into one database round trip.
    # Hyperdrive/Worker request latency is dominated by connection/query
    # round trips rather than PostgreSQL execution time, so avoid issuing
    # independent scalar queries for metrics that can safely share a SELECT.
    customer_count_subquery = db.query(
        func.count(models.CustomerModel.id)
    ).scalar_subquery()
    product_metrics = db.query(
        func.count(models.ProductModel.id),
        func.coalesce(
            func.sum(models.ProductModel.quantity * models.ProductModel.price), 0
        ),
        func.count(models.ProductModel.id).filter(
            models.ProductModel.quantity <= low_stock_threshold,
            models.ProductModel.quantity > 0,
        ),
        func.count(models.ProductModel.id).filter(
            models.ProductModel.quantity <= 0,
        ),
        customer_count_subquery,
    ).one()
    customer_count = int(product_metrics[4] or 0)

    order_rows = db.query(
        models.OrderModel.status,
        models.OrderModel.payment_status,
        func.count(models.OrderModel.id),
    ).group_by(
        models.OrderModel.status,
        models.OrderModel.payment_status,
    ).all()

    orders_by_status = defaultdict(int)
    outstanding_orders = 0
    cancelled_orders = 0
    cancelled_paid_orders = 0
    for status, payment_status, count in order_rows:
        orders_by_status[status] += int(count)
        if payment_status != "paid" and status != "cancelled":
            outstanding_orders += int(count)
        if status == "cancelled":
            cancelled_orders += int(count)
            if payment_status == "paid":
                cancelled_paid_orders += int(count)

    # Keep the duplicate-payment aggregate as a scalar subquery in the
    # payment metrics SELECT instead of opening a separate DB round trip.
    duplicate_successful_orders = db.query(
        models.PaymentTransactionModel.order_id
    ).filter(
        models.PaymentTransactionModel.status == "success"
    ).group_by(
        models.PaymentTransactionModel.order_id
    ).having(
        func.count(models.PaymentTransactionModel.id) > 1
    ).subquery()
    duplicate_successful_order_count = db.query(
        func.count()
    ).select_from(duplicate_successful_orders).scalar_subquery()

    payment_metrics = db.query(
        func.coalesce(
            func.sum(models.PaymentTransactionModel.amount).filter(
                models.PaymentTransactionModel.status == "success",
                models.PaymentTransactionModel.created_at >= today_start,
                models.PaymentTransactionModel.created_at < tomorrow_start,
            ),
            0,
        ),
        func.count(models.PaymentTransactionModel.id).filter(
            models.PaymentTransactionModel.status == "success",
            models.PaymentTransactionModel.created_at >= today_start,
            models.PaymentTransactionModel.created_at < tomorrow_start,
        ),
        func.count(models.PaymentTransactionModel.id).filter(
            models.PaymentTransactionModel.status == "failed",
        ),
        duplicate_successful_order_count,
    ).one()

    result = {
        "as_of": datetime.now(timezone.utc).isoformat(),
        "today": {
            "revenue": float(payment_metrics[0] or 0),
            "successful_payment_transactions": int(payment_metrics[1] or 0),
        },
        "inventory": {
            "product_count": int(product_metrics[0] or 0),
            "inventory_valuation_at_current_sale_prices": float(product_metrics[1] or 0),
            "low_stock_count": int(product_metrics[2] or 0),
            "out_of_stock_count": int(product_metrics[3] or 0),
            "low_stock_threshold": low_stock_threshold,
        },
        "customers": {"total": int(customer_count)},
        "orders": {
            "by_status": dict(orders_by_status),
            "outstanding_payment_orders": int(outstanding_orders),
            "cancelled_orders": int(cancelled_orders),
            "cancelled_paid_orders_requiring_refund_review": int(cancelled_paid_orders),
            "failed_payment_transactions": int(payment_metrics[2] or 0),
            "orders_with_multiple_successful_payments": int(payment_metrics[3] or 0),
        },
        "notes": [
            "Inventory valuation uses current product selling prices, not purchase cost.",
            "Revenue is based only on successful Paystack order-payment transactions.",
        ],
    }
    set_cached_analytics("dashboard", tenant_id, cache_params, result, ttl_seconds=20)
    return result


@router.get("/sales")
def sales_history(
    period: Literal["day", "week", "month", "year"] = "day",
    days: int = Query(default=30, ge=1, le=730),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"period": period, "days": days}
    cached = get_cached_analytics("sales", tenant_id, cache_params)
    if cached is not None:
        return cached

    now = datetime.now(timezone.utc)
    start = _utc_day_start(now.date() - timedelta(days=days - 1))
    if db.bind.dialect.name == "postgresql":
        # Aggregate in PostgreSQL so response size and Python memory stay bounded
        # by the number of periods, not the number of payment transactions.
        # Use a whitelisted SQL literal for the date_trunc unit. A bound
        # parameter is emitted separately in SELECT and GROUP BY by SQLAlchemy;
        # PostgreSQL then treats date_trunc($1, created_at) and
        # date_trunc($6, created_at) as different expressions and raises 42803.
        # period is constrained by FastAPI's Literal enum; the explicit map
        # keeps SQL construction injection-safe even if called internally.
        period_sql = literal_column({
            "day": "'day'",
            "week": "'week'",
            "month": "'month'",
            "year": "'year'",
        }[period])
        bucket_start = func.date_trunc(period_sql, models.PaymentTransactionModel.created_at).label("period_start")
        rows = db.query(
            bucket_start,
            func.coalesce(func.sum(models.PaymentTransactionModel.amount), 0).label("revenue"),
            func.count(models.PaymentTransactionModel.id).label("successful_transactions"),
            func.count(func.distinct(models.PaymentTransactionModel.order_id)).label("paid_orders"),
        ).filter(
            models.PaymentTransactionModel.status == "success",
            models.PaymentTransactionModel.created_at >= start,
            models.PaymentTransactionModel.created_at <= now,
        ).group_by(literal_column("1")).order_by(literal_column("1")).all()
        results = [
            {
                "period_start": row.period_start.date().isoformat(),
                "revenue": round(float(row.revenue or 0), 2),
                "successful_transactions": int(row.successful_transactions),
                "paid_orders": int(row.paid_orders),
            }
            for row in rows
        ]
    else:
        # Keep SQLite-compatible behavior for lightweight unit tests.
        transactions = db.query(models.PaymentTransactionModel).filter(
            models.PaymentTransactionModel.status == "success",
            models.PaymentTransactionModel.created_at >= start,
            models.PaymentTransactionModel.created_at <= now,
        ).order_by(models.PaymentTransactionModel.created_at.asc()).all()

        buckets = defaultdict(lambda: {"revenue": 0.0, "successful_transactions": 0, "order_ids": set()})
        for transaction in transactions:
            key = _period_key(transaction.created_at, period)
            bucket = buckets[key]
            bucket["revenue"] += float(transaction.amount)
            bucket["successful_transactions"] += 1
            bucket["order_ids"].add(transaction.order_id)

        results = []
        for key in sorted(buckets):
            bucket = buckets[key]
            results.append({
                "period_start": key,
                "revenue": round(bucket["revenue"], 2),
                "successful_transactions": bucket["successful_transactions"],
                "paid_orders": len(bucket["order_ids"]),
            })

    result = {
        "period": period,
        "requested_days": days,
        "from": start.date().isoformat(),
        "to": now.date().isoformat(),
        "results": results,
        "total_revenue": round(sum(item["revenue"] for item in results), 2),
        "data_points": len(results),
    }
    set_cached_analytics("sales", tenant_id, cache_params, result, ttl_seconds=60)
    return result


@router.get("/products/performance")
def product_performance(
    limit: int = Query(default=10, ge=1, le=100),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"limit": limit}
    cached = get_cached_analytics("product-performance", tenant_id, cache_params)
    if cached is not None:
        return cached

    rows = db.query(
        models.OrderItemModel.product_id,
        models.ProductModel.name,
        func.coalesce(func.sum(models.OrderItemModel.quantity), 0).label("units_sold"),
        func.coalesce(
            func.sum(models.OrderItemModel.quantity * models.OrderItemModel.unit_price), 0
        ).label("gross_sales"),
    ).join(
        models.OrderModel,
        models.OrderModel.id == models.OrderItemModel.order_id,
    ).join(
        models.ProductModel,
        models.ProductModel.id == models.OrderItemModel.product_id,
    ).filter(
        models.OrderModel.payment_status == "paid",
    ).group_by(
        models.OrderItemModel.product_id,
        models.ProductModel.name,
    ).order_by(
        func.sum(models.OrderItemModel.quantity).desc(),
    ).limit(limit).all()

    result = {
        "basis": "all-time paid order items",
        "products": [
            {
                "product_id": row.product_id,
                "product_name": row.name,
                "units_sold": int(row.units_sold or 0),
                "gross_sales": round(float(row.gross_sales or 0), 2),
            }
            for row in rows
        ],
    }
    set_cached_analytics("product-performance", tenant_id, cache_params, result, ttl_seconds=60)
    return result


@router.get("/recommendations")
def business_recommendations(
    low_stock_threshold: int = Query(default=5, ge=1, le=100),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"low_stock_threshold": low_stock_threshold}
    cached = get_cached_analytics("recommendations", tenant_id, cache_params)
    if cached is not None:
        return cached

    recommendations = []
    low_stock = db.query(models.ProductModel).filter(
        models.ProductModel.quantity <= low_stock_threshold
    ).order_by(models.ProductModel.quantity.asc()).limit(20).all()

    for product in low_stock:
        recommendations.append({
            "type": "restock",
            "priority": "high" if product.quantity <= 0 else "medium",
            "product_id": product.id,
            "product_name": product.name,
            "current_quantity": product.quantity,
            "reason": (
                "No stock is currently available."
                if product.quantity <= 0
                else f"Stock is at or below the configured threshold of {low_stock_threshold}."
            ),
        })

    duplicate_successful_orders = db.query(
        models.PaymentTransactionModel.order_id
    ).filter(
        models.PaymentTransactionModel.status == "success"
    ).group_by(
        models.PaymentTransactionModel.order_id
    ).having(
        func.count(models.PaymentTransactionModel.id) > 1
    ).subquery()
    duplicate_success_count = db.query(
        func.count()
    ).select_from(duplicate_successful_orders).scalar() or 0
    if duplicate_success_count:
        recommendations.append({
            "type": "duplicate_payment_review",
            "priority": "critical",
            "count": int(duplicate_success_count),
            "reason": "Multiple successful payment transactions exist for the same order; reconcile duplicate charges and refunds.",
        })

    cancelled_paid, outstanding = db.query(
        func.count(models.OrderModel.id).filter(
            models.OrderModel.status == "cancelled",
            models.OrderModel.payment_status == "paid",
        ),
        func.count(models.OrderModel.id).filter(
            models.OrderModel.payment_status != "paid",
            models.OrderModel.status != "cancelled",
        ),
    ).one()
    if cancelled_paid:
        recommendations.append({
            "type": "refund_review",
            "priority": "high",
            "count": int(cancelled_paid),
            "reason": "These cancelled orders have successful payments and require refund reconciliation.",
        })

    if outstanding:
        recommendations.append({
            "type": "payment_follow_up",
            "priority": "medium",
            "count": int(outstanding),
            "reason": "These non-cancelled orders are not marked as paid; confirm payment status before fulfilment.",
        })

    if not recommendations:
        recommendations.append({
            "type": "maintain",
            "priority": "low",
            "reason": "No low-stock products or outstanding non-cancelled orders were found in the current tenant data.",
        })

    result = {"recommendations": recommendations}
    set_cached_analytics("recommendations", tenant_id, cache_params, result, ttl_seconds=30)
    return result


@router.get("/customers/performance")
def customer_performance(
    limit: int = Query(default=20, ge=1, le=100),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"limit": limit}
    cached = get_cached_analytics("customer-performance", tenant_id, cache_params)
    if cached is not None:
        return cached

    rows = db.query(
        models.OrderModel.customer_id,
        models.OrderModel.customer_name,
        models.OrderModel.customer_email,
        func.count(func.distinct(models.OrderModel.id)).label("paid_orders"),
        func.coalesce(func.sum(models.PaymentTransactionModel.amount), 0).label("total_revenue"),
    ).join(
        models.PaymentTransactionModel,
        models.PaymentTransactionModel.order_id == models.OrderModel.id,
    ).filter(
        models.PaymentTransactionModel.status == "success",
        models.OrderModel.payment_status == "paid",
    ).group_by(
        models.OrderModel.customer_id,
        models.OrderModel.customer_name,
        models.OrderModel.customer_email,
    ).order_by(
        func.sum(models.PaymentTransactionModel.amount).desc(),
    ).limit(limit).all()

    customers = [
        {
            "customer_id": row.customer_id,
            "customer_name": row.customer_name,
            "customer_email": row.customer_email,
            "paid_orders": int(row.paid_orders or 0),
            "total_revenue": round(float(row.total_revenue or 0), 2),
            "customer_type": "repeat" if row.paid_orders >= 2 else "one_time",
        }
        for row in rows
    ]
    result = {
        "basis": "successful order-payment transactions",
        "top_customers": customers,
        "repeat_customers_in_result": sum(1 for item in customers if item["customer_type"] == "repeat"),
    }
    set_cached_analytics("customer-performance", tenant_id, cache_params, result, ttl_seconds=120)
    return result


@router.get("/categories/performance")
def category_performance(
    limit: int = Query(default=20, ge=1, le=100),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"limit": limit}
    cached = get_cached_analytics("category-performance", tenant_id, cache_params)
    if cached is not None:
        return cached

    rows = db.query(
        models.CategoryModel.id,
        models.CategoryModel.name,
        func.coalesce(func.sum(models.OrderItemModel.quantity), 0).label("units_sold"),
        func.coalesce(
            func.sum(models.OrderItemModel.quantity * models.OrderItemModel.unit_price), 0
        ).label("gross_sales"),
    ).join(
        models.ProductModel,
        models.ProductModel.category_id == models.CategoryModel.id,
    ).join(
        models.OrderItemModel,
        models.OrderItemModel.product_id == models.ProductModel.id,
    ).join(
        models.OrderModel,
        models.OrderModel.id == models.OrderItemModel.order_id,
    ).filter(
        models.OrderModel.payment_status == "paid",
    ).group_by(
        models.CategoryModel.id,
        models.CategoryModel.name,
    ).order_by(
        func.sum(models.OrderItemModel.quantity).desc(),
    ).limit(limit).all()

    result = {
        "basis": "all-time paid order items",
        "categories": [
            {
                "category_id": row.id,
                "category_name": row.name,
                "units_sold": int(row.units_sold or 0),
                "gross_sales": round(float(row.gross_sales or 0), 2),
            }
            for row in rows
        ],
    }
    set_cached_analytics("category-performance", tenant_id, cache_params, result, ttl_seconds=120)
    return result


@router.get("/inventory/depletion-forecast")
def inventory_depletion_forecast(
    history_days: int = Query(default=30, ge=7, le=365),
    db: Session = Depends(get_db),
):
    tenant_id = get_current_tenant_id()
    cache_params = {"history_days": history_days}
    cached = get_cached_analytics("inventory-depletion", tenant_id, cache_params)
    if cached is not None:
        return cached

    now = datetime.now(timezone.utc)
    start = _utc_day_start(now.date() - timedelta(days=history_days - 1))
    rows = db.query(
        models.StockMovementModel.product_id,
        models.ProductModel.name,
        models.ProductModel.quantity.label("current_stock"),
        func.sum(-models.StockMovementModel.quantity_change).label("units_reserved"),
    ).join(
        models.ProductModel,
        models.ProductModel.id == models.StockMovementModel.product_id,
    ).join(
        models.OrderModel,
        models.OrderModel.id == models.StockMovementModel.reference_id,
    ).filter(
        models.StockMovementModel.movement_type == "order_reservation",
        models.StockMovementModel.reference_type == "order",
        models.StockMovementModel.quantity_change < 0,
        models.StockMovementModel.created_at >= start,
        models.OrderModel.payment_status == "paid",
        models.OrderModel.status != "cancelled",
    ).group_by(
        models.StockMovementModel.product_id,
        models.ProductModel.name,
        models.ProductModel.quantity,
    ).all()

    forecast_rows = []
    for row in rows:
        units_sold = int(row.units_reserved or 0)
        average_daily_demand = units_sold / history_days
        days_remaining = (
            row.current_stock / average_daily_demand
            if average_daily_demand > 0 else None
        )
        depletion_date = (
            (now.date() + timedelta(days=max(0, int(days_remaining))))
            .isoformat()
            if days_remaining is not None else None
        )
        forecast_rows.append({
            "product_id": row.product_id,
            "product_name": row.name,
            "current_stock": row.current_stock,
            "units_sold_in_history": units_sold,
            "average_daily_demand": round(average_daily_demand, 3),
            "estimated_days_until_stockout": round(days_remaining, 1) if days_remaining is not None else None,
            "estimated_stockout_date": depletion_date,
            "confidence": "low" if units_sold < 7 else "directional",
        })

    result = {
        "status": "directional_estimates" if forecast_rows else "insufficient_data",
        "history_days": history_days,
        "products": sorted(
            forecast_rows,
            key=lambda item: item["estimated_days_until_stockout"]
            if item["estimated_days_until_stockout"] is not None else float("inf"),
        ),
        "limitations": [
            "Demand uses paid orders with recorded stock reservations; unrecorded historical movements are unavailable before the migration opening balance.",
            "The estimate assumes recent average demand continues and does not model seasonality or supplier lead times.",
            "Products without enough paid reservation history are not forecast.",
        ],
    }
    set_cached_analytics("inventory-depletion", tenant_id, cache_params, result, ttl_seconds=120)
    return result


@router.get("/stock-movements")
def stock_movement_history(
    product_id: int | None = Query(default=None, gt=0),
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    db: Session = Depends(get_db),
):
    query = db.query(models.StockMovementModel)
    if product_id is not None:
        query = query.filter(models.StockMovementModel.product_id == product_id)
    movements = query.order_by(
        models.StockMovementModel.created_at.desc(),
        models.StockMovementModel.id.desc(),
    ).offset(skip).limit(limit).all()

    return {
        "count": len(movements),
        "skip": skip,
        "limit": limit,
        "movements": [
            {
                "id": item.id,
                "product_id": item.product_id,
                "product_name": item.product_name,
                "movement_type": item.movement_type,
                "quantity_change": item.quantity_change,
                "reference_type": item.reference_type,
                "reference_id": item.reference_id,
                "note": item.note,
                "created_at": item.created_at.isoformat() if item.created_at else None,
            }
            for item in movements
        ],
    }


@router.get("/forecast")
def sales_forecast(
    horizon_days: int = Query(default=7, ge=1, le=30),
    history_days: int = Query(default=30, ge=14, le=365),
    db: Session = Depends(get_db),
):
    today = datetime.now(timezone.utc).date()
    start_date = today - timedelta(days=history_days - 1)
    # Aggregate in PostgreSQL instead of loading every payment row into Worker memory.
    daily_rows = db.query(
        func.date(models.PaymentTransactionModel.created_at).label("sales_day"),
        func.coalesce(func.sum(models.PaymentTransactionModel.amount), 0).label("daily_revenue"),
    ).filter(
        models.PaymentTransactionModel.status == "success",
        models.PaymentTransactionModel.created_at >= _utc_day_start(start_date),
    ).group_by(
        func.date(models.PaymentTransactionModel.created_at),
    ).all()

    revenue_by_day = {
        row.sales_day: float(row.daily_revenue or 0)
        for row in daily_rows
    }

    daily_values = [
        revenue_by_day.get(start_date + timedelta(days=offset), 0.0)
        for offset in range(history_days)
    ]
    active_days = sum(1 for value in daily_values if value > 0)
    if active_days < 7:
        return {
            "status": "insufficient_data",
            "horizon_days": horizon_days,
            "history_days": history_days,
            "active_sales_days": active_days,
            "forecast": None,
            "explanation": "At least seven days with successful paid sales are required for a directional revenue estimate.",
        }

    daily_average = mean(daily_values)
    daily_deviation = stdev(daily_values) if len(daily_values) > 1 else 0.0
    weekday_values = defaultdict(list)
    for offset, value in enumerate(daily_values):
        historical_date = start_date + timedelta(days=offset)
        weekday_values[historical_date.weekday()].append(value)

    use_weekday_pattern = (
        history_days >= 28
        and all(len(weekday_values[weekday]) >= 3 for weekday in range(7))
    )
    forecast = []
    for offset in range(1, horizon_days + 1):
        forecast_date = today + timedelta(days=offset)
        sample = (
            weekday_values[forecast_date.weekday()]
            if use_weekday_pattern else daily_values
        )
        expected = mean(sample) if sample else daily_average
        deviation = stdev(sample) if len(sample) > 1 else daily_deviation
        margin = 1.96 * deviation
        forecast.append({
            "date": forecast_date.isoformat(),
            "expected_revenue": round(expected, 2),
            "lower_estimate": round(max(0.0, expected - margin), 2),
            "upper_estimate": round(expected + margin, 2),
        })

    confidence = "low" if active_days < 14 else "moderate"
    method = (
        "weekday seasonal average with historical variability band"
        if use_weekday_pattern
        else "historical daily mean with a wide variability band"
    )
    return {
        "status": "directional_estimate",
        "method": method,
        "confidence": confidence,
        "history_days": history_days,
        "active_sales_days": active_days,
        "horizon_days": horizon_days,
        "forecast": forecast,
        "limitations": [
            "This is a simple baseline, not a seasonality-aware machine-learning model.",
            "It does not account for promotions, holidays, stockouts, price changes, or business growth.",
            "The estimate is only as reliable as the available successful-payment history.",
        ],
    }
