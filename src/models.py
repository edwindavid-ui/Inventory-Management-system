from sqlalchemy import Column, Integer, String, Float, ForeignKey
from sqlalchemy.orm import relationship
from database import Base
from sqlalchemy import Column, Integer, String, Float, Numeric, ForeignKey, DateTime, func, CheckConstraint
from sqlalchemy import Boolean, UniqueConstraint, ForeignKeyConstraint, Index, true, false, text

class TenantModel(Base):
    __tablename__ = "tenants"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(160), nullable=False)
    slug = Column(String(180), unique=True, nullable=False, index=True)
    is_active = Column(Boolean, nullable=False, default=True, server_default=true())
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class UserModel(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    email = Column(String(255), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    is_active = Column(Boolean, nullable=False, default=True, server_default=true())
    is_platform_admin = Column(Boolean, nullable=False, default=False, server_default=false())
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class MembershipModel(Base):
    __tablename__ = "memberships"
    __table_args__ = (
        UniqueConstraint("user_id", "tenant_id", name="uq_membership_user_tenant"),
        CheckConstraint("role IN ('owner', 'admin', 'manager', 'staff')", name="ck_membership_role"),
        Index("ix_memberships_tenant_user", "tenant_id", "user_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False)
    role = Column(String(20), nullable=False, default="staff", server_default="staff")
    is_active = Column(Boolean, nullable=False, default=True, server_default=true())
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class RefreshTokenSessionModel(Base):
    __tablename__ = "refresh_token_sessions"
    __table_args__ = (Index("ix_refresh_sessions_user_tenant", "user_id", "tenant_id"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False)
    token_hash = Column(String(64), unique=True, nullable=False, index=True)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    replaced_by_hash = Column(String(64), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class BusinessSubscriptionModel(Base):
    __tablename__ = "business_subscriptions"
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_business_subscriptions_tenant_id_id"),
        CheckConstraint(
            "status IN ('inactive', 'trialing', 'active', 'past_due', 'cancelled')",
            name="ck_business_subscription_status",
        ),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, unique=True, index=True)
    plan_code = Column(String(50), nullable=False)
    status = Column(String(20), nullable=False, default="inactive", server_default="inactive")
    provider = Column(String(20), nullable=False, default="paystack", server_default="paystack")
    provider_customer_code = Column(String(120), nullable=True)
    provider_subscription_code = Column(String(120), nullable=True)
    next_payment_date = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)


class BusinessSubscriptionPaymentModel(Base):
    __tablename__ = "business_subscription_payments"
    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "subscription_id"], ["business_subscriptions.tenant_id", "business_subscriptions.id"], name="fk_subscription_payments_tenant_subscription", ondelete="RESTRICT"),
        CheckConstraint(
            "status IN ('pending', 'success', 'failed')",
            name="ck_business_subscription_payment_status",
        ),
        Index("ix_subscription_payments_tenant_created", "tenant_id", "created_at"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True)
    subscription_id = Column(Integer, nullable=False)
    reference = Column(String(100), unique=True, nullable=False, index=True)
    amount = Column(Numeric(12, 2), nullable=False)
    currency = Column(String(3), nullable=False, default="NGN", server_default="NGN")
    status = Column(String(20), nullable=False, default="pending", server_default="pending")
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    paid_at = Column(DateTime(timezone=True), nullable=True)


class StockMovementModel(Base):
    __tablename__ = "stock_movements"
    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "product_id"], ["products.tenant_id", "products.id"], name="fk_stock_movements_tenant_product", ondelete="RESTRICT"),
        CheckConstraint("quantity_change <> 0", name="ck_stock_movement_nonzero"),
        Index("ix_stock_movements_tenant_product_created", "tenant_id", "product_id", "created_at"),
        Index("ix_stock_movements_tenant_created", "tenant_id", "created_at"),
        Index("ix_stock_movements_tenant_type_reference_created", "tenant_id", "movement_type", "reference_type", "created_at"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True)
    product_id = Column(Integer, nullable=False, index=True)
    product_name = Column(String, nullable=False)
    movement_type = Column(String(40), nullable=False)
    quantity_change = Column(Integer, nullable=False)
    reference_type = Column(String(40), nullable=True)
    reference_id = Column(Integer, nullable=True)
    note = Column(String(255), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class ProductModel(Base):
    __tablename__ = "products"
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_products_tenant_id_id"),
        ForeignKeyConstraint(["tenant_id", "category_id"], ["categories.tenant_id", "categories.id"], name="fk_products_tenant_category", ondelete="RESTRICT"),
        ForeignKeyConstraint(["tenant_id", "supplier_id"], ["suppliers.tenant_id", "suppliers.id"], name="fk_products_tenant_supplier", ondelete="RESTRICT"),
        Index("ix_products_tenant_category", "tenant_id", "category_id"),
        Index("ix_products_tenant_supplier", "tenant_id", "supplier_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    name = Column(String, nullable=False)
    quantity = Column(Integer, nullable=False)
    price = Column(Float, nullable=False)
    category_id = Column(Integer, nullable=True)
    category = relationship("CategoryModel", back_populates="products")
    supplier_id = Column(Integer, nullable=True)
    supplier = relationship("SupplierModel", back_populates="products", overlaps="category")

    order_items = relationship("OrderItemModel", back_populates="product")


class CategoryModel(Base):
    __tablename__ = "categories"
    __table_args__ = (
        UniqueConstraint("tenant_id", "name", name="uq_categories_tenant_name"),
        UniqueConstraint("tenant_id", "id", name="uq_categories_tenant_id_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    name = Column(String, nullable=False)
    products = relationship("ProductModel", back_populates="category", overlaps="supplier")

class SupplierModel(Base):
    __tablename__ = "suppliers"
    __table_args__ = (
        UniqueConstraint("tenant_id", "email", name="uq_suppliers_tenant_email"),
        UniqueConstraint("tenant_id", "id", name="uq_suppliers_tenant_id_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    name = Column(String, nullable=False)
    email = Column(String, nullable=False)
    phone = Column(String, nullable=False)
    address = Column(String, nullable=True)
    products = relationship("ProductModel", back_populates="supplier", overlaps="category,products")

class OrderModel(Base):
    __tablename__ = "orders"
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_orders_tenant_id_id"),
        ForeignKeyConstraint(["tenant_id", "customer_id"], ["customers.tenant_id", "customers.id"], name="fk_orders_tenant_customer", ondelete="RESTRICT"),
        Index("ix_orders_tenant_status", "tenant_id", "status"),
        Index("ix_orders_tenant_payment_status", "tenant_id", "payment_status"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    customer_id = Column(Integer, nullable=False)
    customer_name = Column(String, nullable=False)
    customer_email = Column(String, nullable=False)
    status = Column(String, default="pending", nullable=False)
    payment_status = Column(String, default="unpaid", nullable=False)
    customer = relationship("CustomerModel", back_populates="orders")


class OrderItemModel(Base):
    __tablename__ = "order_items"
    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "order_id"], ["orders.tenant_id", "orders.id"], name="fk_order_items_tenant_order", ondelete="CASCADE"),
        ForeignKeyConstraint(["tenant_id", "product_id"], ["products.tenant_id", "products.id"], name="fk_order_items_tenant_product", ondelete="RESTRICT"),
        UniqueConstraint("tenant_id", "order_id", "product_id", name="uq_order_items_tenant_order_product"),
        Index("ix_order_items_tenant_order", "tenant_id", "order_id"),
        Index("ix_order_items_tenant_product", "tenant_id", "product_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    order_id = Column(Integer, nullable=False)
    product_id = Column(Integer, nullable=False)
    quantity = Column(Integer, nullable=False)
    unit_price = Column(Float, nullable=False)

    order = relationship("OrderModel", overlaps="order_items")
    product = relationship("ProductModel", back_populates="order_items", overlaps="order")

class CustomerModel(Base):
    __tablename__ = "customers"
    __table_args__ = (
        UniqueConstraint("tenant_id", "email", name="uq_customers_tenant_email"),
        UniqueConstraint("tenant_id", "id", name="uq_customers_tenant_id_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)
    full_name = Column(String(100), nullable=False)
    email = Column(String(255), nullable=False)
    phone = Column(String(20), nullable=True)
    address = Column(String(255), nullable=True)
    
    orders = relationship("OrderModel", back_populates="customer")

class PaymentTransactionModel(Base):
    __tablename__ = "payment_transactions"

    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "order_id"], ["orders.tenant_id", "orders.id"], name="fk_payment_transactions_tenant_order", ondelete="RESTRICT"),
        CheckConstraint(
            "status IN ('pending', 'success', 'failed')",
            name="check_payment_transaction_status"
        ),
        Index("ix_payment_transactions_tenant_created", "tenant_id", "created_at"),
        Index("ix_payment_transactions_tenant_status", "tenant_id", "status"),
        Index("ix_payment_transactions_tenant_status_created", "tenant_id", "status", "created_at"),
        Index("ix_payment_transactions_tenant_order", "tenant_id", "order_id"),
        Index("uq_payment_transactions_one_pending_per_order", "tenant_id", "order_id", unique=True, postgresql_where=text("status = 'pending'")),
    )

    id = Column(Integer, primary_key=True, index=True)
    tenant_id = Column(Integer, ForeignKey("tenants.id", ondelete="RESTRICT"), nullable=False, index=True)

    order_id = Column(Integer, nullable=False)

    reference = Column(
        String,
        unique=True,
        nullable=False
    )

    amount = Column(Numeric(12, 2), nullable=False)

    provider = Column(
        String,
        nullable=False
    )

    status = Column(
        String,
        default="pending",
        nullable=False
    )

    created_at = Column(
        DateTime(timezone=True),
        server_default=func.now(),
        nullable=False
    )

    order = relationship("OrderModel")