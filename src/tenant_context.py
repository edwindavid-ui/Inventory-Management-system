"""Request-scoped tenant isolation for SQLAlchemy ORM operations.

The tenant ID is populated only after the bearer token has been checked against
an active user, membership, and tenant. Never set it from request data.
"""
from contextvars import ContextVar
from sqlalchemy import event, text
from sqlalchemy.orm import Session, with_loader_criteria

import models

_current_tenant_id: ContextVar[int | None] = ContextVar("current_tenant_id", default=None)
_current_user_id: ContextVar[int | None] = ContextVar("current_user_id", default=None)
_current_role: ContextVar[str | None] = ContextVar("current_role", default=None)

TENANT_MODELS = (
    models.ProductModel,
    models.CategoryModel,
    models.SupplierModel,
    models.CustomerModel,
    models.OrderModel,
    models.OrderItemModel,
    models.PaymentTransactionModel,
    models.BusinessSubscriptionModel,
    models.BusinessSubscriptionPaymentModel,
    models.StockMovementModel,
)


def set_request_identity(*, tenant_id: int, user_id: int, role: str):
    return (
        _current_tenant_id.set(tenant_id),
        _current_user_id.set(user_id),
        _current_role.set(role),
    )


def reset_request_identity(tokens) -> None:
    tenant_token, user_token, role_token = tokens
    _current_tenant_id.reset(tenant_token)
    _current_user_id.reset(user_token)
    _current_role.reset(role_token)


def get_current_tenant_id() -> int | None:
    return _current_tenant_id.get()


def get_current_user_id() -> int | None:
    return _current_user_id.get()


def get_current_role() -> str | None:
    return _current_role.get()


@event.listens_for(Session, "after_begin")
def set_postgres_tenant_context(session, transaction, connection):
    """Set transaction-local PostgreSQL RLS context on every pooled connection.

    Empty context deliberately fails closed: RLS policies compare tenant_id
    with NULLIF(current_setting(...), '')::bigint, which matches no rows.
    SET LOCAL semantics prevent tenant identity leaking across pooled requests.
    """
    if connection.dialect.name != "postgresql":
        return
    tenant_id = _current_tenant_id.get()
    connection.execute(
        text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
        {"tenant_id": str(tenant_id) if tenant_id is not None else ""},
    )


@event.listens_for(Session, "do_orm_execute")
def apply_tenant_query_filters(execute_state):
    tenant_id = _current_tenant_id.get()
    if tenant_id is None or not execute_state.is_orm_statement:
        return

    statement = execute_state.statement
    # Apply ORM defense-in-depth only to mapped models involved in this
    # statement. Adding ten unrelated loader criteria to every query bloats
    # SQL compilation and cache keys; PostgreSQL RLS remains authoritative.
    statement_models = {
        mapper.class_
        for mapper in execute_state.all_mappers
    }
    for model in TENANT_MODELS:
        if model in statement_models:
            statement = statement.options(
                with_loader_criteria(
                    model,
                    lambda entity: entity.tenant_id == tenant_id,
                    include_aliases=True,
                )
            )
    execute_state.statement = statement


@event.listens_for(Session, "before_flush")
def enforce_tenant_on_flush(session, flush_context, instances):
    tenant_id = _current_tenant_id.get()

    if tenant_id is not None:
        changed = session.new.union(session.dirty).union(session.deleted)
        if any(isinstance(instance, TENANT_MODELS) for instance in changed):
            session.info["analytics_cache_tenant_id"] = tenant_id

    for instance in session.new:
        if isinstance(instance, TENANT_MODELS):
            if tenant_id is None:
                raise PermissionError("Tenant context is required to create business records")
            if instance.tenant_id is not None and instance.tenant_id != tenant_id:
                raise PermissionError("Cannot create a record for another tenant")
            instance.tenant_id = tenant_id

    if tenant_id is not None:
        for instance in session.dirty:
            if isinstance(instance, TENANT_MODELS) and instance.tenant_id != tenant_id:
                raise PermissionError("Cannot modify a record owned by another tenant")
        for instance in session.deleted:
            if isinstance(instance, TENANT_MODELS) and instance.tenant_id != tenant_id:
                raise PermissionError("Cannot delete a record owned by another tenant")


@event.listens_for(Session, "after_commit")
def invalidate_analytics_after_commit(session):
    tenant_id = session.info.pop("analytics_cache_tenant_id", None)
    if tenant_id is not None:
        from analytics_cache import invalidate_tenant_analytics
        invalidate_tenant_analytics(tenant_id)


@event.listens_for(Session, "after_rollback")
def clear_pending_analytics_invalidation(session):
    session.info.pop("analytics_cache_tenant_id", None)
