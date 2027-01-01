from fastapi import FastAPI, HTTPException, Depends, Query
from pydantic import BaseModel, Field, EmailStr, field_validator
from sqlalchemy.orm import Session
from sqlalchemy import text, func
try:
    from redis import Redis
except ImportError:  # Redis is omitted from the Cloudflare Worker staging bundle.
    Redis = None
from sqlalchemy.exc import IntegrityError
from database import SessionLocal
from typing import Literal
import models
import os
import uuid
from fastapi import Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.middleware.cors import CORSMiddleware
from decimal import Decimal, ROUND_HALF_UP
from paystack_security import verify_paystack_signature, verify_legacy_paystack_signature
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from auth_security import decode_access_token
from tenant_context import set_request_identity, reset_request_identity
from auth_api import router as auth_router
from rate_limit import enforce_rate_limit, get_client_ip
from analytics_api import router as analytics_router
try:
    import asyncpg
except ImportError:  # Local/test installs may not include the Worker-only driver.
    asyncpg = None


PAYSTACK_SECRET_KEY = os.getenv("PAYSTACK_SECRET_KEY")
PAYSTACK_BASE_URL = "https://api.paystack.co"
PAYSTACK_WEBHOOK_SECRET = os.getenv("PAYSTACK_WEBHOOK_SECRET")

app = FastAPI()
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=5)

_configured_origins = os.getenv("CORS_ALLOWED_ORIGINS", "")
if _configured_origins.strip():
    cors_origins = [origin.strip() for origin in _configured_origins.split(",") if origin.strip()]
elif os.getenv("APP_ENV", "development").lower() != "production":
    cors_origins = ["http://localhost:3000", "http://localhost:5173"]
else:
    cors_origins = []

app.include_router(auth_router)
app.include_router(analytics_router)


def _authenticate_request_identity(claims):
    """Load active user, tenant and membership in one indexed query."""
    auth_db = SessionLocal()
    try:
        identity_row = auth_db.query(
            models.MembershipModel.tenant_id,
            models.MembershipModel.user_id,
            models.MembershipModel.role,
        ).join(
            models.UserModel,
            models.UserModel.id == models.MembershipModel.user_id,
        ).join(
            models.TenantModel,
            models.TenantModel.id == models.MembershipModel.tenant_id,
        ).filter(
            models.MembershipModel.user_id == claims["sub"],
            models.MembershipModel.tenant_id == claims["tenant_id"],
            models.MembershipModel.is_active.is_(True),
            models.UserModel.is_active.is_(True),
            models.TenantModel.is_active.is_(True),
        ).first()

        if identity_row is None:
            return {"error": "inactive"}
        if identity_row.role != claims["role"]:
            return {"error": "role_changed"}

        # Return only scalar identity data; no ORM instance or session escapes.
        return {
            "tenant_id": identity_row.tenant_id,
            "user_id": identity_row.user_id,
            "role": identity_row.role,
        }
    finally:
        auth_db.close()


@app.middleware("http")
async def tenant_authentication_middleware(request: Request, call_next):
    public_paths = {
        "/", "/health", "/ready", "/docs", "/redoc", "/openapi.json",
        "/payments/webhook",
        "/auth/register", "/auth/login", "/auth/refresh",
        "/auth/claim-legacy",
    }
    path = request.url.path
    db_lock = request.scope.get("db_operation_lock")

    async def call_next_with_db_lock():
        # Serialize only the synchronous SQLAlchemy portion of a request.
        # Authentication/rate-limit work and response transmission stay outside
        # the lock, so slow non-database work cannot block other tenants.
        if db_lock is None:
            return await call_next(request)
        async with db_lock:
            return await call_next(request)

    if request.method == "OPTIONS":
        return await call_next(request)
    if path.startswith(("/docs/", "/redoc/")):
        return await call_next(request)

    public_limits = {
        "/auth/register": (5, 3600),
        "/auth/login": (10, 60),
        "/auth/refresh": (30, 60),
        "/auth/claim-legacy": (5, 3600),
        "/payments/webhook": (120, 60),
    }
    if path in public_limits:
        limit, window = public_limits[path]
        client_ip = get_client_ip(request)
        allowed, retry_after = await enforce_rate_limit(
            f"rate:{os.getenv('APP_ENV', 'development').lower()}:public:{path}:{client_ip}",
            limit=limit,
            window_seconds=window,
        )
        if not allowed:
            status = 503 if os.getenv("APP_ENV", "development").lower() == "production" and not os.getenv("REDIS_URL") else 429
            return JSONResponse(
                status_code=status,
                content={"detail": "Rate limit service unavailable" if status == 503 else "Too many requests"},
                headers={"Retry-After": str(retry_after)},
            )

    if path in public_paths:
        if path in {"/", "/health", "/docs", "/redoc", "/openapi.json"}:
            return await call_next(request)
        return await call_next_with_db_lock()

    authorization = request.headers.get("Authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        return JSONResponse(
            status_code=401,
            content={"detail": "A valid bearer access token is required"},
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        claims = decode_access_token(token)
    except (ValueError, RuntimeError):
        return JSONResponse(
            status_code=401,
            content={"detail": "Invalid or expired access token"},
            headers={"WWW-Authenticate": "Bearer"},
        )

    # SQLAlchemy is synchronous in this application. Run membership lookups
    # off the event loop, and close their session before entering the endpoint.
    if os.getenv("CLOUDFLARE_WORKERS") == "1":
        # Cloudflare requires synchronous SQLAlchemy operations to be serialized.
        # Lock only this lookup, not the later rate-limit wait or whole request.
        if db_lock is None:
            identity = _authenticate_request_identity(claims)
        else:
            async with db_lock:
                identity = _authenticate_request_identity(claims)
    else:
        identity = await run_in_threadpool(_authenticate_request_identity, claims)
    if identity.get("error") == "inactive":
        return JSONResponse(
            status_code=401,
            content={"detail": "Account, membership, or business access is inactive"},
        )
    if identity.get("error") == "role_changed":
        return JSONResponse(
            status_code=401,
            content={"detail": "Your role changed; sign in again"},
        )

    tenant_id = identity["tenant_id"]
    user_id = identity["user_id"]
    role = identity["role"]

    # Conservative role policy: staff can read and create orders/payments;
    # managers can perform operational writes but cannot delete records.
    method = request.method.upper()
    if role == "staff" and method not in {"GET", "HEAD"}:
        allowed_staff_write = (
            (path == "/orders" and method == "POST")
            or (path.endswith("/items") and path.startswith("/orders/") and method == "POST")
            or (path == "/payments/initialize" and method == "POST")
        )
        if not allowed_staff_write:
            return JSONResponse(status_code=403, content={"detail": "Insufficient role permissions"})
    if role == "manager" and method == "DELETE":
        return JSONResponse(status_code=403, content={"detail": "Managers cannot delete records"})

    identity_tokens = set_request_identity(
        tenant_id=tenant_id,
        user_id=user_id,
        role=role,
    )
    request.state.tenant_id = tenant_id
    request.state.user_id = user_id
    request.state.role = role
    try:
        allowed, retry_after = await enforce_rate_limit(
            f"rate:{os.getenv('APP_ENV', 'development').lower()}:tenant:{tenant_id}:user:{user_id}",
            limit=120,
            window_seconds=60,
        )
        if not allowed:
            status = 503 if os.getenv("APP_ENV", "development").lower() == "production" and not os.getenv("REDIS_URL") else 429
            return JSONResponse(
                status_code=status,
                content={"detail": "Rate limit service unavailable" if status == 503 else "Too many requests"},
                headers={"Retry-After": str(retry_after)},
            )
        return await call_next_with_db_lock()
    finally:
        reset_request_identity(identity_tokens)


# Register CORS after the authentication middleware so CORS headers are present
# even on 401/403 responses from the authentication layer.
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Idempotency-Key"],
    expose_headers=["Retry-After"],
    max_age=600,
)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


@app.get("/")
def home():
    return {"message": "Inventory Management API is running"}

@app.get("/health")
def health_check():
    return {"status": "ok"}


@app.get("/ready")
async def readiness_check(request: Request):
    # Keep SQLAlchemy synchronous for all application ORM work and tenant/RLS
    # enforcement. The Cloudflare health probe uses asyncpg directly so several
    # simultaneous probes do not contend on the synchronous Worker DB lock.
    if os.getenv("CLOUDFLARE_WORKERS") == "1":
        binding = request.scope.get("hyperdrive")
        if binding is None or asyncpg is None:
            raise HTTPException(status_code=503, detail="Database readiness driver is unavailable")
        connection = None
        try:
            connection = await asyncpg.connect(
                host=str(binding.host),
                port=int(binding.port),
                user=str(binding.user),
                password=str(binding.password),
                database=str(binding.database),
                ssl=False,
                timeout=5,
                command_timeout=5,
            )
            await connection.fetchval("SELECT 1")
        except Exception:
            raise HTTPException(status_code=503, detail="Database is not ready")
        finally:
            if connection is not None:
                await connection.close()
    else:
        db = SessionLocal()
        try:
            db.execute(text("SELECT 1"))
        except Exception:
            raise HTTPException(status_code=503, detail="Database is not ready")
        finally:
            db.close()

    if os.getenv("APP_ENV", "development").lower() == "production":
        redis_url = os.getenv("REDIS_URL")
        if not redis_url:
            raise HTTPException(status_code=503, detail="Redis is required in production")
        if Redis is None:
            raise HTTPException(status_code=503, detail="Redis client is unavailable in this runtime")
        client = Redis.from_url(redis_url, socket_connect_timeout=1, socket_timeout=1)
        try:
            client.ping()
        except Exception:
            raise HTTPException(status_code=503, detail="Redis is not ready")
        finally:
            client.close()

    return {"status": "ready"}


def record_stock_movement(
    db: Session,
    product: models.ProductModel,
    movement_type: str,
    quantity_change: int,
    *,
    reference_type: str | None = None,
    reference_id: int | None = None,
    note: str | None = None,
) -> None:
    if quantity_change == 0:
        return
    db.add(models.StockMovementModel(
        product_id=product.id,
        product_name=product.name,
        movement_type=movement_type,
        quantity_change=quantity_change,
        reference_type=reference_type,
        reference_id=reference_id,
        note=note,
    ))


def has_other_successful_payment(
    db: Session,
    order_id: int,
    current_transaction_id: int,
) -> bool:
    return db.query(models.PaymentTransactionModel.id).filter(
        models.PaymentTransactionModel.order_id == order_id,
        models.PaymentTransactionModel.status == "success",
        models.PaymentTransactionModel.id != current_transaction_id,
    ).first() is not None
    
from pydantic import BaseModel, Field

class Product(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    quantity: int = Field(ge=0)
    price: float = Field(gt=0)
    category_id: int
    supplier_id: int | None = None

class ProductUpdate(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    quantity: int = Field(ge=0)
    price: float = Field(gt=0)
    category_id: int
    supplier_id: int | None = None

class StockAdjustment(BaseModel):
    quantity_change: int = Field(ge=-1000, le=1000)

    @field_validator("quantity_change")
    @classmethod
    def quantity_change_must_not_be_zero(cls, value: int) -> int:
        if value == 0:
            raise ValueError("quantity_change must not be zero")
        return value

class CategoryCreate(BaseModel):
    name: str = Field(min_length=2, max_length=100)

class SupplierCreate(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    email: EmailStr
    phone: str
    address: str | None = None

class CustomerCreate(BaseModel):
    full_name: str = Field(min_length=2, max_length=100)
    email: EmailStr
    phone: str | None = None
    address: str | None = None

class CustomerUpdate(BaseModel):
    full_name: str = Field(min_length=2, max_length=100)
    email: EmailStr
    phone: str | None = None
    address: str | None = None

class OrderCreate(BaseModel):
    customer_id: int = Field(gt=0)

class OrderItemUpdate(BaseModel):
    quantity: int = Field(gt=0, le=1000)

class OrderItemCreate(BaseModel):
    product_id: int
    quantity: int = Field(gt=0, le=1000)

class OrderStatusUpdate(BaseModel):
    status: Literal["processing", "shipped", "delivered", "cancelled"]

class PaymentStatusUpdate(BaseModel):
    payment_status: Literal["unpaid", "paid", "failed", "refunded"]

class PaymentTransactionCreate(BaseModel):
    order_id: int = Field(gt=0)
    reference: str = Field(min_length=5, max_length=100)
    amount: float = Field(gt=0)
    provider: Literal["paystack"]

class PaymentInitializeRequest(BaseModel):
    order_id: int = Field(gt=0)


@app.get("/products")
def get_products(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db),
):
    return db.query(models.ProductModel).order_by(
        models.ProductModel.id.asc()
    ).offset(skip).limit(limit).all()

@app.post("/products", status_code=201)
def add_product(product: Product, db: Session = Depends(get_db)):
        
    existing_product = db.query(models.ProductModel).filter(
        models.ProductModel.name.ilike(product.name)
    ).first()
    
    
    if existing_product:
        raise HTTPException(
            status_code=400,
            detail="A product with this name already exists"
        )
    category = db.query(models.CategoryModel).filter(
        models.CategoryModel.id == product.category_id
    ).first()

    if category is None:
        raise HTTPException(
            status_code=404,
            detail="Category not found"
        )
    if product.supplier_id is not None:
        supplier = db.query(models.SupplierModel).filter(
            models.SupplierModel.id == product.supplier_id
        ).first()

        if supplier is None:
            raise HTTPException(
                status_code=404,
                detail="Supplier not found"
            )

    db_product = models.ProductModel(
        name=product.name,
        quantity=product.quantity,
        price=product.price,
        category_id=product.category_id,
        supplier_id=product.supplier_id
    )

    db.add(db_product)
    db.flush()
    if db_product.quantity > 0:
        record_stock_movement(
            db, db_product, "opening_stock", db_product.quantity,
            reference_type="product", reference_id=db_product.id,
            note="Initial stock entered when the product was created",
        )
    db.commit()
    db.refresh(db_product)

    return db_product



@app.get("/products/{product_id}")
def get_product(product_id: int, db: Session = Depends(get_db)):
    product = db.query(models.ProductModel).filter(
        models.ProductModel.id == product_id
    ).first()

    if product is None:
        raise HTTPException(
            status_code=404,
            detail="Product not found"
        )

    return product

@app.delete("/products/{product_id}")
def delete_product(product_id: int, db: Session = Depends(get_db)):
    db_product = db.query(models.ProductModel).filter(
        models.ProductModel.id == product_id
    ).with_for_update().first()

    if db_product is None:
        raise HTTPException(
            status_code=404,
            detail="Product not found"
        )

    existing_stock_movements = db.query(models.StockMovementModel.id).filter(
        models.StockMovementModel.product_id == product_id
    ).first()
    if existing_stock_movements:
        raise HTTPException(
            status_code=400,
            detail="Cannot delete a product with stock movement history"
        )

    existing_order_items = db.query(models.OrderItemModel).filter(
    models.OrderItemModel.product_id == product_id
).first()

    if existing_order_items:
        raise HTTPException(
        status_code=400,
        detail="Cannot delete a product that appears in existing orders"
    )

    db.delete(db_product)
    db.commit()

    return {"message": "Product deleted successfully"}

@app.get("/categories")
def get_categories(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db),
):
    return db.query(models.CategoryModel).order_by(
        models.CategoryModel.id.asc()
    ).offset(skip).limit(limit).all()


@app.post("/categories")
def create_category(
    category: CategoryCreate,
    db: Session = Depends(get_db)
):
    existing_category = db.query(models.CategoryModel).filter(
        models.CategoryModel.name == category.name
    ).first()

    if existing_category:
        raise HTTPException(
            status_code=400,
            detail="Category already exists"
        )

    new_category = models.CategoryModel(
        name=category.name
    )

    db.add(new_category)
    db.commit()
    db.refresh(new_category)

    return new_category

@app.post("/suppliers", status_code=201)
def create_supplier(
    supplier: SupplierCreate,
    db: Session = Depends(get_db)
):
    existing_supplier = db.query(models.SupplierModel).filter(
        models.SupplierModel.email == supplier.email
    ).first()

    if existing_supplier:
        raise HTTPException(
            status_code=400,
            detail="Supplier already exists"
        )

    new_supplier = models.SupplierModel(
        name=supplier.name,
        email=supplier.email,
        phone=supplier.phone,
        address=supplier.address
    )

    db.add(new_supplier)
    db.commit()
    db.refresh(new_supplier)

    return new_supplier

@app.get("/customers")
def get_customers(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db),
):
    return db.query(models.CustomerModel).order_by(
        models.CustomerModel.id.asc()
    ).offset(skip).limit(limit).all()


@app.post("/customers", status_code=201)
def create_customer(
    customer: CustomerCreate,
    db: Session = Depends(get_db)
):
    existing_customer = db.query(models.CustomerModel).filter(
        models.CustomerModel.email == customer.email
    ).first()

    if existing_customer:
        raise HTTPException(
            status_code=400,
            detail="Customer already exists"
        )

    new_customer = models.CustomerModel(
        full_name=customer.full_name,
        email=customer.email,
        phone=customer.phone,
        address=customer.address
    )

    db.add(new_customer)
    db.commit()
    db.refresh(new_customer)

    return new_customer

@app.post("/orders", status_code=201)
def create_order(
    order: OrderCreate,
    db: Session = Depends(get_db)
):
    customer = db.query(models.CustomerModel).filter(
        models.CustomerModel.id == order.customer_id
    ).first()

    if customer is None:
        raise HTTPException(
            status_code=404,
            detail="Customer not found"
        )

    new_order = models.OrderModel(
        customer_id=customer.id,
        customer_name=customer.full_name,
        customer_email=customer.email
    )

    db.add(new_order)
    db.commit()
    db.refresh(new_order)

    return new_order

@app.post("/orders/{order_id}/items", status_code=201)
def add_order_item(
    order_id: int,
    item: OrderItemCreate,
    db: Session = Depends(get_db)
):
    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == order_id
    ).with_for_update().first()

    if order is None:
        raise HTTPException(
            status_code=404,
            detail="Order not found"
        )

    if order.status != "pending":
        raise HTTPException(
            status_code=400,
            detail="Cannot add items to an order that is not pending"
        )
    pending_payment = db.query(models.PaymentTransactionModel.id).filter(
        models.PaymentTransactionModel.order_id == order_id,
        models.PaymentTransactionModel.status == "pending",
    ).first()
    if pending_payment:
        raise HTTPException(
            status_code=409,
            detail="Cannot modify an order while a payment attempt is pending"
        )

    product = db.query(models.ProductModel).filter(
        models.ProductModel.id == item.product_id
    ).first()

    if product is None:
        raise HTTPException(
            status_code=404,
            detail="Product not found"
        )

    existing_item = db.query(models.OrderItemModel).filter(
        models.OrderItemModel.order_id == order_id,
        models.OrderItemModel.product_id == item.product_id
    ).first()

    if existing_item:
        raise HTTPException(
            status_code=400,
            detail="This product is already in the order"
        )

    try:
        stock_updated = db.query(models.ProductModel).filter(
            models.ProductModel.id == item.product_id,
            models.ProductModel.quantity >= item.quantity
        ).update(
            {
                models.ProductModel.quantity:
                models.ProductModel.quantity - item.quantity
            },
            synchronize_session=False
        )

        if stock_updated == 0:
            raise HTTPException(
                status_code=400,
                detail="Insufficient stock"
            )

        new_item = models.OrderItemModel(
            order_id=order_id,
            product_id=item.product_id,
            quantity=item.quantity,
            unit_price=product.price
        )

        db.add(new_item)
        db.flush()
        record_stock_movement(
            db, product, "order_reservation", -item.quantity,
            reference_type="order", reference_id=order_id,
            note="Stock reserved for an order item",
        )
        db.commit()
        db.refresh(new_item)

    except HTTPException:
        db.rollback()
        raise
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="This product was added to the order concurrently; refresh the order"
        )
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Failed to process order item"
        )

    return new_item

@app.patch("/orders/{order_id}/items/{item_id}")
def update_order_item(
    order_id: int,
    item_id: int,
    update: OrderItemUpdate,
    db: Session = Depends(get_db)
):
    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == order_id
    ).with_for_update().first()

    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.status != "pending":
        raise HTTPException(
            status_code=400,
            detail="Cannot update items in an order that is not pending"
        )
    pending_payment = db.query(models.PaymentTransactionModel.id).filter(
        models.PaymentTransactionModel.order_id == order_id,
        models.PaymentTransactionModel.status == "pending",
    ).first()
    if pending_payment:
        raise HTTPException(
            status_code=409,
            detail="Cannot modify an order while a payment attempt is pending"
        )

    order_item = db.query(models.OrderItemModel).filter(
        models.OrderItemModel.id == item_id,
        models.OrderItemModel.order_id == order_id
    ).with_for_update().first()

    if order_item is None:
        raise HTTPException(status_code=404, detail="Order item not found")

    difference = update.quantity - order_item.quantity
    try:
        if difference > 0:
            stock_updated = db.query(models.ProductModel).filter(
                models.ProductModel.id == order_item.product_id,
                models.ProductModel.quantity >= difference
            ).update(
                {
                    models.ProductModel.quantity:
                    models.ProductModel.quantity - difference
                },
                synchronize_session=False
            )
            if stock_updated != 1:
                raise HTTPException(status_code=400, detail="Insufficient stock")
        elif difference < 0:
            db.query(models.ProductModel).filter(
                models.ProductModel.id == order_item.product_id
            ).update(
                {
                    models.ProductModel.quantity:
                    models.ProductModel.quantity + abs(difference)
                },
                synchronize_session=False
            )

        order_item.quantity = update.quantity
        product = db.query(models.ProductModel).filter(
            models.ProductModel.id == order_item.product_id
        ).first()
        if product is not None and difference:
            record_stock_movement(
                db, product, "order_item_adjustment", -difference,
                reference_type="order", reference_id=order_id,
                note="Stock adjusted after changing order item quantity",
            )
        db.commit()
        db.refresh(order_item)
        return order_item
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise HTTPException(status_code=500, detail="Failed to update order item")


@app.patch("/orders/{order_id}/status")
def update_order_status(
    order_id: int,
    update: OrderStatusUpdate,
    db: Session = Depends(get_db)
):
    allowed_transitions = {
        "pending": ["processing", "cancelled"],
        "processing": ["shipped", "cancelled"],
        "shipped": ["delivered"],
        "delivered": [],
        "cancelled": []
    }
    new_status = update.status.strip().lower()
    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == order_id
    ).with_for_update().first()

    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    if new_status not in allowed_transitions.get(order.status, []):
        raise HTTPException(
            status_code=400,
            detail=f"Cannot change order from {order.status} to {new_status}"
        )

    if new_status == "cancelled":
        if order.payment_status == "paid":
            raise HTTPException(
                status_code=409,
                detail="Paid orders require a refund workflow before cancellation"
            )
        pending_payment = db.query(models.PaymentTransactionModel.id).filter(
            models.PaymentTransactionModel.order_id == order_id,
            models.PaymentTransactionModel.status == "pending",
        ).first()
        if pending_payment:
            raise HTTPException(
                status_code=409,
                detail="Wait for the pending payment attempt to resolve before cancelling this order"
            )

    if new_status == "processing":
        if order.payment_status != "paid":
            raise HTTPException(
                status_code=400,
                detail="An order must be paid before processing"
            )
        has_items = db.query(models.OrderItemModel.id).filter(
            models.OrderItemModel.order_id == order_id
        ).first()
        if has_items is None:
            raise HTTPException(
                status_code=400,
                detail="Cannot process an empty order"
            )

    try:
        if new_status == "cancelled":
            items = db.query(models.OrderItemModel).filter(
                models.OrderItemModel.order_id == order_id
            ).all()
            for item in items:
                product = db.query(models.ProductModel).filter(
                    models.ProductModel.id == item.product_id
                ).first()
                db.query(models.ProductModel).filter(
                    models.ProductModel.id == item.product_id
                ).update(
                    {
                        models.ProductModel.quantity:
                        models.ProductModel.quantity + item.quantity
                    },
                    synchronize_session=False
                )
                if product is not None:
                    record_stock_movement(
                        db, product, "order_cancellation", item.quantity,
                        reference_type="order", reference_id=order_id,
                        note="Reserved stock restored after order cancellation",
                    )

        order.status = new_status
        db.commit()
        db.refresh(order)
        return order
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Failed to update order status"
        )


@app.patch("/orders/{order_id}/payment", include_in_schema=False)
def reject_client_payment_status_changes():
    raise HTTPException(
        status_code=410,
        detail="Payment status is controlled exclusively by verified payment-provider webhooks"
    )


@app.post("/payments", status_code=410, include_in_schema=False)
def reject_client_created_payment_transactions():
    raise HTTPException(
        status_code=410,
        detail="Payment transactions can only be created by the verified Paystack initialization flow"
    )


@app.post("/payments/initialize")
def initialize_payment(
    payment: PaymentInitializeRequest,
    db: Session = Depends(get_db)
):
    if not PAYSTACK_SECRET_KEY:
        raise HTTPException(status_code=503, detail="Paystack payments are not configured")

    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == payment.order_id
    ).with_for_update().first()
    if order is None:
        raise HTTPException(
            status_code=404,
            detail="Order not found"
        )
    if order.status != "pending":
        raise HTTPException(
            status_code=400,
            detail="Only pending orders can be paid for"
        )
    if order.payment_status != "unpaid":
        raise HTTPException(
            status_code=400,
            detail="Order is not eligible for payment"
        )
    existing_pending = db.query(models.PaymentTransactionModel.id).filter(
        models.PaymentTransactionModel.order_id == order.id,
        models.PaymentTransactionModel.status == "pending",
    ).first()
    if existing_pending:
        raise HTTPException(
            status_code=409,
            detail="A payment attempt is already pending for this order"
        )
    items = db.query(models.OrderItemModel).filter(
        models.OrderItemModel.order_id == order.id
    ).all()
    if not items:
        raise HTTPException(
            status_code=400,
            detail="Cannot pay for an empty order"
        )
    # Calculate the order total using Decimal
    total_amount = sum(
        (
            Decimal(str(item.unit_price)) * item.quantity
            for item in items
        ),
        Decimal("0.00")
    )
    # Round to two decimal places
    payment_amount = total_amount.quantize(
        Decimal("0.01"),
        rounding=ROUND_HALF_UP
    )
    # Convert naira to kobo for Paystack
    amount_in_kobo = int(payment_amount * 100)
    reference = f"PAY-{uuid.uuid4().hex}"
    payload = {
        "email": order.customer_email,
        "amount": amount_in_kobo,
        "reference": reference
    }
    headers = {
        "Authorization": f"Bearer {PAYSTACK_SECRET_KEY}",
        "Content-Type": "application/json"
    }
    transaction = models.PaymentTransactionModel(
        order_id=order.id,
        reference=reference,
        amount=payment_amount,
        provider="paystack",
        status="pending"
    )
    db.add(transaction)
    db.commit()
    db.refresh(transaction)

    # Persist the reference before calling Paystack. If the network times out
    # after Paystack accepts the request, the webhook can still find this row.
    import httpx  # Load the HTTP client only for Paystack requests.
    try:
        response = httpx.post(
            f"{PAYSTACK_BASE_URL}/transaction/initialize",
            json=payload,
            headers=headers,
            timeout=15.0
        )
        response.raise_for_status()
        result = response.json()
    except httpx.HTTPStatusError as exc:
        if 400 <= exc.response.status_code < 500:
            transaction.status = "failed"
            db.commit()
        raise HTTPException(
            status_code=502,
            detail={
                "message": "Paystack returned an HTTP error; use the reference to reconcile the attempt",
                "reference": reference,
            },
        )
    except httpx.RequestError:
        # Do not mark this failed: Paystack may have accepted the request before
        # the connection timed out. Keep it pending for webhook/verify recovery.
        raise HTTPException(
            status_code=504,
            detail={
                "message": "Paystack response timed out; the attempt remains pending for reconciliation",
                "reference": reference,
            },
        )
    except ValueError:
        raise HTTPException(
            status_code=502,
            detail={
                "message": "Paystack returned an unreadable response; the attempt remains pending",
                "reference": reference,
            },
        )

    if not isinstance(result, dict) or not result.get("status"):
        transaction.status = "failed"
        db.commit()
        raise HTTPException(
            status_code=502,
            detail={
                "message": "Paystack could not initialize the transaction",
                "reference": reference,
            },
        )

    provider_data = result.get("data")
    if not isinstance(provider_data, dict) or not provider_data.get("authorization_url") or not provider_data.get("access_code"):
        raise HTTPException(
            status_code=502,
            detail={
                "message": "Paystack response was incomplete; the attempt remains pending for reconciliation",
                "reference": reference,
            },
        )
    return {
        "message": "Payment initialized successfully",
        "authorization_url": provider_data["authorization_url"],
        "access_code": provider_data["access_code"],
        "reference": reference
    }

@app.post("/payments/reference/{reference}/verify")
def reconcile_payment_reference(reference: str, db: Session = Depends(get_db)):
    """Reconcile an uncertain payment without holding DB locks during provider I/O."""
    if not PAYSTACK_SECRET_KEY:
        raise HTTPException(status_code=503, detail="Paystack payments are not configured")

    # Read only the immutable identifiers needed for the provider request, then
    # release the transaction/connection before making the external HTTP call.
    snapshot = db.query(
        models.PaymentTransactionModel.id,
        models.PaymentTransactionModel.status,
    ).filter(
        models.PaymentTransactionModel.reference == reference
    ).first()
    if snapshot is None:
        raise HTTPException(status_code=404, detail="Payment transaction not found")
    if snapshot.status == "success":
        return {"reference": reference, "status": "success", "message": "Payment already verified"}
    transaction_id = snapshot.id
    db.rollback()

    import httpx  # Load the HTTP client only for Paystack requests.
    try:
        response = httpx.get(
            f"{PAYSTACK_BASE_URL}/transaction/verify/{reference}",
            headers={"Authorization": f"Bearer {PAYSTACK_SECRET_KEY}"},
            timeout=10.0,
        )
        response.raise_for_status()
        result = response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(status_code=502, detail="Unable to verify payment with Paystack")

    if not isinstance(result, dict) or not result.get("status"):
        raise HTTPException(status_code=502, detail="Paystack could not verify this reference")

    data = result.get("data") or {}
    if not isinstance(data, dict):
        raise HTTPException(status_code=502, detail="Paystack returned an invalid verification response")
    if data.get("reference") != reference:
        raise HTTPException(status_code=502, detail="Paystack returned a mismatched payment reference")

    # Reacquire the row lock only after provider I/O. A webhook or another
    # verifier may have completed the transaction while the request was away.
    transaction = db.query(models.PaymentTransactionModel).filter(
        models.PaymentTransactionModel.id == transaction_id,
        models.PaymentTransactionModel.reference == reference,
    ).with_for_update().first()
    if transaction is None:
        raise HTTPException(status_code=404, detail="Payment transaction not found")
    if transaction.status == "success":
        return {"reference": reference, "status": "success", "message": "Payment already verified"}

    provider_status = data.get("status")
    if provider_status == "success":
        expected_kobo = int((Decimal(str(transaction.amount)) * 100).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP
        ))
        try:
            actual_kobo = int(data.get("amount", -1))
        except (TypeError, ValueError):
            actual_kobo = -1
        if actual_kobo != expected_kobo or data.get("currency") != "NGN":
            raise HTTPException(status_code=409, detail="Verified payment amount or currency does not match")

        order = db.query(models.OrderModel).filter(
            models.OrderModel.id == transaction.order_id
        ).with_for_update().first()
        if order is None:
            raise HTTPException(status_code=404, detail="Order not found for this payment")

        duplicate_charge = has_other_successful_payment(db, order.id, transaction.id)
        transaction.status = "success"
        order.payment_status = "paid"
        db.info["analytics_cache_tenant_id"] = order.tenant_id
        db.commit()

        if order.status == "cancelled" or duplicate_charge:
            return {
                "reference": reference,
                "status": "success",
                "requires_refund": True,
                "reason": "cancelled_order" if order.status == "cancelled" else "duplicate_successful_payment",
                "message": "Payment verified; refund reconciliation is required",
            }
        return {
            "reference": reference,
            "status": "success",
            "order_id": order.id,
            "payment_status": order.payment_status,
        }

    if provider_status in {"failed", "abandoned"} and transaction.status == "pending":
        transaction.status = "failed"
        db.info["analytics_cache_tenant_id"] = transaction.tenant_id
        db.commit()
        return {"reference": reference, "status": "failed"}

    return {
        "reference": reference,
        "status": transaction.status if transaction.status != "pending" else "pending",
        "provider_status": provider_status,
    }


@app.post("/payments/webhook")
async def paystack_webhook(
    request: Request,
    db: Session = Depends(get_db)
):
    # 1. Read the original request body
    payload = await request.body()

    # 2. Prefer Paystack's timestamped signing-secret header. During rollout,
    # accept the deprecated X-Paystack-Signature only when the new header is absent.
    signature = request.headers.get("Paystack-Signature")
    if signature:
        if not PAYSTACK_WEBHOOK_SECRET:
            raise HTTPException(
                status_code=503,
                detail="Paystack webhook signing secret is not configured",
            )
        signature_valid = verify_paystack_signature(
            payload,
            signature,
            [
                PAYSTACK_WEBHOOK_SECRET,
                os.getenv("PAYSTACK_WEBHOOK_SECRET_PREVIOUS"),
            ],
        )
    else:
        if not PAYSTACK_SECRET_KEY:
            raise HTTPException(
                status_code=503,
                detail="Paystack legacy webhook verification is not configured",
            )
        legacy_signature = request.headers.get("x-paystack-signature", "")
        signature_valid = verify_legacy_paystack_signature(
            payload, legacy_signature, PAYSTACK_SECRET_KEY
        )

    if not signature_valid:
        raise HTTPException(
            status_code=401,
            detail="Invalid webhook signature"
        )

    # 3. Read the event data
    try:
        event = await request.json()
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="Invalid webhook payload"
        )

    # 4. Process only payment events relevant to an order transaction.
    if not isinstance(event, dict):
        raise HTTPException(status_code=400, detail="Invalid webhook event")
    event_name = event.get("event")
    if event_name not in {"charge.success", "charge.failed"}:
        return {"message": "Event received"}

    data = event.get("data", {})
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="Invalid webhook event data")
    reference = data.get("reference")

    if not reference:
        return {"message": "Payment reference missing"}

    # 5. Find the transaction in our database
    # Resolve the tenant from the signed, high-entropy provider reference
    # through a narrowly scoped SECURITY DEFINER function. Once identified,
    # establish transaction-local RLS context before touching tenant rows.
    if db.get_bind().dialect.name == "postgresql":
        lookup = db.execute(
            text("SELECT payment_id, tenant_id FROM public.lookup_payment_webhook_reference(:reference)"),
            {"reference": reference},
        ).first()
    else:
        # SQLite is used by the lightweight API test suite and does not support
        # PostgreSQL SECURITY DEFINER functions. Keep the test adapter behavior
        # equivalent without weakening the production PostgreSQL lookup path.
        lookup = db.query(
            models.PaymentTransactionModel.id.label("payment_id"),
            models.PaymentTransactionModel.tenant_id.label("tenant_id"),
        ).filter(
            models.PaymentTransactionModel.reference == reference
        ).first()

    if lookup is None:
        return {"message": "Unknown payment reference"}

    if db.get_bind().dialect.name == "postgresql":
        db.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(lookup.tenant_id)},
        )
    transaction = db.query(
        models.PaymentTransactionModel
    ).filter(
        models.PaymentTransactionModel.id == lookup.payment_id,
        models.PaymentTransactionModel.tenant_id == lookup.tenant_id,
    ).with_for_update().first()

    if transaction is None:
        return {"message": "Unknown payment reference"}

    if event_name == "charge.failed":
        if transaction.status == "pending":
            transaction.status = "failed"
            db.info["analytics_cache_tenant_id"] = transaction.tenant_id
            db.commit()
        return {"message": "Failed payment event recorded"}

    # 6. Prevent duplicate payment processing
    if transaction.status == "success":
        return {"message": "Payment already processed"}

    # 7. The signed webhook payload is the payment event source. Validate
    # its status, reference, amount and currency locally to acknowledge quickly.
    if data.get("status") != "success":
        return {"message": "Payment event is not marked successful"}

    expected_amount = int(
        (Decimal(str(transaction.amount)) * 100).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP
        )
    )
    try:
        actual_amount = int(data.get("amount", -1))
    except (TypeError, ValueError):
        actual_amount = -1

    if (
        data.get("reference") != reference
        or actual_amount != expected_amount
        or data.get("currency") != "NGN"
    ):
        return {"message": "Signed payment event details do not match the transaction"}

    # 9. Find and lock the associated order
    order = db.query(
        models.OrderModel
    ).filter(
        models.OrderModel.id == transaction.order_id
    ).with_for_update().first()

    if order is None:
        return {"message": "Associated order not found"}

    duplicate_charge = has_other_successful_payment(
        db, order.id, transaction.id
    )
    if order.status == "cancelled" or duplicate_charge:
        transaction.status = "success"
        order.payment_status = "paid"
        response_order_id = order.id
        response_reason = (
            "cancelled_order"
            if order.status == "cancelled"
            else "duplicate_successful_payment"
        )
        db.info["analytics_cache_tenant_id"] = order.tenant_id
        db.commit()
        return {
            "message": "Payment received; refund reconciliation is required",
            "requires_refund": True,
            "reason": response_reason,
            "reference": reference,
            "order_id": response_order_id,
        }

    if order.payment_status == "paid":
        transaction.status = "success"
        db.info["analytics_cache_tenant_id"] = transaction.tenant_id
        db.commit()

        return {"message": "Order payment already recorded"}

    # 10. Update payment and order together
    response_order_id = order.id
    response_payment_status = "paid"
    try:
        transaction.status = "success"
        order.payment_status = response_payment_status
        db.info["analytics_cache_tenant_id"] = order.tenant_id

        db.commit()

    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Unable to update payment records"
        )

    return {
        "message": "Payment verified and recorded successfully",
        "reference": reference,
        "order_id": response_order_id,
        "payment_status": response_payment_status
    }

@app.get("/payments")
def get_all_payment_transactions(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=10, ge=1, le=100),
    db: Session = Depends(get_db)
):
    transactions = db.query(
        models.PaymentTransactionModel
    ).order_by(
        models.PaymentTransactionModel.created_at.desc(),
        models.PaymentTransactionModel.id.desc(),
    ).offset(skip).limit(limit).all()

    return transactions

@app.get("/payments/{transaction_id}")
def get_payment_transaction(
    transaction_id: int,
    db: Session = Depends(get_db)
):
    transaction = db.query(
        models.PaymentTransactionModel
    ).filter(
        models.PaymentTransactionModel.id == transaction_id
    ).first()

    if transaction is None:
        raise HTTPException(
            status_code=404,
            detail="Payment transaction not found"
        )

    return transaction

@app.delete("/orders/{order_id}")
def delete_order(
    order_id: int,
    db: Session = Depends(get_db)
):
    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == order_id
    ).first()

    if order is None:
        raise HTTPException(
            status_code=404,
            detail="Order not found"
        )

    if order.status != "pending":
        raise HTTPException(
            status_code=400,
            detail="Cannot delete an order that is not pending"
        )

    order_items = db.query(models.OrderItemModel).filter(
        models.OrderItemModel.order_id == order_id
    ).first()

    if order_items is not None:
        raise HTTPException(
            status_code=400,
            detail="Cannot delete an order containing items"
        )

    db.delete(order)
    db.commit()

    return {"message": "Order deleted successfully"}

@app.get("/orders")
def get_orders(
    status: str | None = None,
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=10, ge=1, le=100),
    db: Session = Depends(get_db)
):
    query = db.query(models.OrderModel)

    if status:
        query = query.filter(models.OrderModel.status == status.lower())

    # Stable ordering prevents rows from shifting unpredictably between pages.
    return query.order_by(
        models.OrderModel.id.desc()
    ).offset(skip).limit(limit).all()

@app.get("/orders/{order_id}")
def get_order(
    order_id: int,
    db: Session = Depends(get_db)
):
    order = db.query(models.OrderModel).filter(
        models.OrderModel.id == order_id
    ).first()

    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")

    # One joined query replaces the previous per-item product lookup (N+1).
    rows = db.query(
        models.OrderItemModel.product_id,
        models.ProductModel.name.label("product_name"),
        models.OrderItemModel.unit_price,
        models.OrderItemModel.quantity,
    ).join(
        models.ProductModel,
        models.ProductModel.id == models.OrderItemModel.product_id,
    ).filter(
        models.OrderItemModel.order_id == order_id,
    ).order_by(
        models.OrderItemModel.id.asc(),
    ).all()

    order_items = [
        {
            "product_id": row.product_id,
            "product_name": row.product_name,
            "unit_price": row.unit_price,
            "quantity": row.quantity,
            "subtotal": row.unit_price * row.quantity,
        }
        for row in rows
    ]
    total_amount = sum(item["subtotal"] for item in order_items)
    return {
        "order_id": order.id,
        "customer_name": order.customer_name,
        "customer_email": order.customer_email,
        "status": order.status,
        "payment_status": order.payment_status,
        "items": order_items,
        "total_amount": total_amount
    }



@app.get("/suppliers/{supplier_id}/products")
def get_supplier_products(
    supplier_id: int,
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db)
):
    supplier_exists = db.query(models.SupplierModel.id).filter(
        models.SupplierModel.id == supplier_id
    ).first()
    if supplier_exists is None:
        raise HTTPException(status_code=404, detail="Supplier not found")

    return db.query(models.ProductModel).filter(
        models.ProductModel.supplier_id == supplier_id
    ).order_by(
        models.ProductModel.id.asc()
    ).offset(skip).limit(limit).all()

@app.get("/suppliers")
def get_suppliers(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db),
):
    return db.query(models.SupplierModel).order_by(
        models.SupplierModel.id.asc()
    ).offset(skip).limit(limit).all()

@app.delete("/categories/{category_id}")
def delete_category(
    category_id: int,
    db: Session = Depends(get_db)
):
    category = db.query(models.CategoryModel).filter(
        models.CategoryModel.id == category_id
    ).first()

    if category is None:
        raise HTTPException(
            status_code=404,
            detail="Category not found"
        )

    existing_products = db.query(models.ProductModel).filter(
        models.ProductModel.category_id == category_id
    ).first()

    if existing_products:
        raise HTTPException(
            status_code=400,
            detail="Cannot delete a category that has products assigned to it"
        )

    db.delete(category)
    db.commit()

    return {
        "message": "Category deleted successfully"
    }

@app.delete("/suppliers/{supplier_id}")
def delete_supplier(
    supplier_id: int,
    db: Session = Depends(get_db)
):
    supplier = db.query(models.SupplierModel).filter(
        models.SupplierModel.id == supplier_id
    ).first()

    if supplier is None:
        raise HTTPException(
            status_code=404,
            detail="Supplier not found"
        )

    existing_products = db.query(models.ProductModel).filter(
        models.ProductModel.supplier_id == supplier_id
    ).first()

    if existing_products:
        raise HTTPException(
            status_code=400,
            detail="Cannot delete a supplier that has products assigned to it"
        )

    db.delete(supplier)
    db.commit()

    return {
        "message": "Supplier deleted successfully"
    }

@app.get("/categories/{category_id}/products")
def get_products_by_category(
    category_id: int,
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db)
):
    category_exists = db.query(models.CategoryModel.id).filter(
        models.CategoryModel.id == category_id
    ).first()
    if category_exists is None:
        raise HTTPException(status_code=404, detail="Category not found")

    return db.query(models.ProductModel).filter(
        models.ProductModel.category_id == category_id
    ).order_by(
        models.ProductModel.id.asc()
    ).offset(skip).limit(limit).all()

@app.patch("/products/{product_id}/stock")
def adjust_stock(
    product_id: int,
    adjustment: StockAdjustment,
    db: Session = Depends(get_db)
):
    product = db.query(models.ProductModel).filter(
        models.ProductModel.id == product_id
    ).with_for_update().first()

    if product is None:
        raise HTTPException(
            status_code=404,
            detail="Product not found"
        )

    new_quantity = product.quantity + adjustment.quantity_change

    if new_quantity < 0:
        raise HTTPException(
            status_code=400,
            detail="Insufficient stock"
        )

    product.quantity = new_quantity
    record_stock_movement(
        db, product, "manual_adjustment", adjustment.quantity_change,
        reference_type="product", reference_id=product.id,
        note="Manual stock adjustment",
    )

    db.commit()
    db.refresh(product)

    return {
        "message": "Stock updated successfully",
        "product": product
    }


@app.put("/products/{product_id}")
def update_product(
    product_id: int,
    updated_product: ProductUpdate,
    db: Session = Depends(get_db)
):
    db_product = db.query(models.ProductModel).filter(
        models.ProductModel.id == product_id
    ).with_for_update().first()

    if db_product is None:
        raise HTTPException(
            status_code=404,
            detail="Product not found"
        )
    existing_product = db.query(models.ProductModel).filter(
        models.ProductModel.name.ilike(updated_product.name),
        models.ProductModel.id != product_id
    ).first()

    if existing_product:
        raise HTTPException(
            status_code=400,
            detail="A product with this name already exists"
        )
    
    category = db.query(models.CategoryModel).filter(
        models.CategoryModel.id == updated_product.category_id
    ).first()

    if category is None:
        raise HTTPException(
            status_code=404,
            detail="Category not found"
        )

    if updated_product.supplier_id is not None:
        supplier = db.query(models.SupplierModel).filter(
            models.SupplierModel.id == updated_product.supplier_id
        ).first()

        if supplier is None:
            raise HTTPException(
                status_code=404,
                detail="Supplier not found"
            )

    previous_quantity = db_product.quantity
    db_product.name = updated_product.name
    db_product.quantity = updated_product.quantity
    quantity_difference = updated_product.quantity - previous_quantity
    if quantity_difference:
        record_stock_movement(
            db, db_product, "product_edit_adjustment", quantity_difference,
            reference_type="product", reference_id=db_product.id,
            note="Stock quantity changed through product editing",
        )
    db_product.price = updated_product.price
    db_product.category_id = updated_product.category_id
    db_product.supplier_id = updated_product.supplier_id

    db.commit()
    db.refresh(db_product)

    return {
        "message": "Product updated successfully",
        "product": db_product
    }

@app.get("/reports/low-stock")
def get_low_stock_products(
    threshold: int = Query(default=5, ge=0, le=1000000),
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    db: Session = Depends(get_db)
):
    low_stock_query = db.query(models.ProductModel).filter(
        models.ProductModel.quantity <= threshold
    )
    total = low_stock_query.count()
    products = low_stock_query.order_by(
        models.ProductModel.quantity.asc(),
        models.ProductModel.id.asc(),
    ).offset(skip).limit(limit).all()

    return {
        "threshold": threshold,
        "low_stock_count": total,
        "skip": skip,
        "limit": limit,
        "products": products
    }

@app.get("/reports/inventory-value")
def get_inventory_value(
    db: Session = Depends(get_db)
):
    total_products, total_value = db.query(
        func.count(models.ProductModel.id),
        func.coalesce(func.sum(models.ProductModel.quantity * models.ProductModel.price), 0),
    ).one()

    return {
        "total_products": int(total_products or 0),
        "total_inventory_value": round(float(total_value or 0), 2)
    }

@app.get("/reports/stock-overview")
def get_stock_overview(
    db: Session = Depends(get_db)
):
    row = db.query(
        func.count(models.ProductModel.id),
        func.coalesce(func.sum(models.ProductModel.quantity), 0),
        func.count(models.ProductModel.id).filter(models.ProductModel.quantity == 0),
        func.count(models.ProductModel.id).filter(models.ProductModel.quantity > 0),
        func.coalesce(func.sum(models.ProductModel.quantity * models.ProductModel.price), 0),
    ).one()

    return {
        "total_products": int(row[0] or 0),
        "total_units": int(row[1] or 0),
        "out_of_stock_products": int(row[2] or 0),
        "available_products": int(row[3] or 0),
        "total_inventory_value": round(float(row[4] or 0), 2)
    }

@app.get("/reports/orders")
def get_order_report(
    db: Session = Depends(get_db)
):
    counts = dict(db.query(
        models.OrderModel.status,
        func.count(models.OrderModel.id),
    ).group_by(models.OrderModel.status).all())

    return {
        "total_orders": sum(counts.values()),
        "pending_orders": int(counts.get("pending", 0)),
        "processing_orders": int(counts.get("processing", 0)),
        "shipped_orders": int(counts.get("shipped", 0)),
        "delivered_orders": int(counts.get("delivered", 0)),
        "cancelled_orders": int(counts.get("cancelled", 0))
    }

@app.get("/reports/revenue")
def get_revenue_report(
    db: Session = Depends(get_db)
):
    delivered_orders, total_units_sold, total_revenue = db.query(
        func.count(func.distinct(models.OrderModel.id)),
        func.coalesce(func.sum(models.OrderItemModel.quantity), 0),
        func.coalesce(func.sum(models.OrderItemModel.quantity * models.OrderItemModel.unit_price), 0),
    ).outerjoin(
        models.OrderItemModel,
        models.OrderItemModel.order_id == models.OrderModel.id,
    ).filter(
        models.OrderModel.status == "delivered",
    ).one()

    return {
        "delivered_orders": int(delivered_orders or 0),
        "total_units_sold": int(total_units_sold or 0),
        "total_revenue": round(float(total_revenue or 0), 2)
    }

@app.get("/customers/{customer_id}/orders")
def get_customer_orders(
    customer_id: int,
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=10, ge=1, le=100),
    db: Session = Depends(get_db)
):
    orders = db.query(models.OrderModel).filter(
        models.OrderModel.customer_id == customer_id
    ).order_by(
        models.OrderModel.id.desc()
    ).offset(skip).limit(limit).all()

    if not orders:
        raise HTTPException(status_code=404, detail="No orders found for this customer")

    order_ids = [order.id for order in orders]
    # Fetch all page items and product names in one joined query, not 2 queries per order/item.
    rows = db.query(
        models.OrderItemModel.order_id,
        models.OrderItemModel.product_id,
        models.ProductModel.name.label("product_name"),
        models.OrderItemModel.quantity,
        models.OrderItemModel.unit_price,
    ).join(
        models.ProductModel,
        models.ProductModel.id == models.OrderItemModel.product_id,
    ).filter(
        models.OrderItemModel.order_id.in_(order_ids),
    ).order_by(
        models.OrderItemModel.order_id.asc(),
        models.OrderItemModel.id.asc(),
    ).all()

    items_by_order = {order_id: [] for order_id in order_ids}
    for row in rows:
        subtotal = row.unit_price * row.quantity
        items_by_order[row.order_id].append({
            "product_id": row.product_id,
            "product_name": row.product_name,
            "quantity": row.quantity,
            "unit_price": row.unit_price,
            "subtotal": subtotal,
        })

    return [
        {
            "order_id": order.id,
            "customer_name": order.customer_name,
            "customer_email": order.customer_email,
            "status": order.status,
            "payment_status": order.payment_status,
            "items": items_by_order[order.id],
            "total_amount": round(sum(item["subtotal"] for item in items_by_order[order.id]), 2),
        }
        for order in orders
    ]

@app.get("/customers/{customer_id}")
def get_customer(
    customer_id: int,
    db: Session = Depends(get_db)
):
    customer = db.query(models.CustomerModel).filter(
        models.CustomerModel.id == customer_id
    ).first()

    if customer is None:
        raise HTTPException(
            status_code=404,
            detail="Customer not found"
        )

    order_count = db.query(models.OrderModel).filter(
        models.OrderModel.customer_id == customer_id
    ).count()

    return {
        "id": customer.id,
        "full_name": customer.full_name,
        "email": customer.email,
        "phone": customer.phone,
        "address": customer.address,
        "order_count": order_count
    }

@app.put("/customers/{customer_id}")
def update_customer(
    customer_id: int,
    customer: CustomerUpdate,
    db: Session = Depends(get_db)
):
    existing_customer = db.query(models.CustomerModel).filter(
        models.CustomerModel.id == customer_id
    ).first()

    if existing_customer is None:
        raise HTTPException(
            status_code=404,
            detail="Customer not found"
        )

    duplicate_email = db.query(models.CustomerModel).filter(
        models.CustomerModel.email == customer.email,
        models.CustomerModel.id != customer_id
    ).first()

    if duplicate_email:
        raise HTTPException(
            status_code=400,
            detail="Email already belongs to another customer"
        )

    existing_customer.full_name = customer.full_name
    existing_customer.email = customer.email
    existing_customer.phone = customer.phone
    existing_customer.address = customer.address

    db.commit()
    db.refresh(existing_customer)

    return existing_customer

@app.delete("/customers/{customer_id}")
def delete_customer(
    customer_id: int,
    db: Session = Depends(get_db)
):
    customer = db.query(models.CustomerModel).filter(
        models.CustomerModel.id == customer_id
    ).first()

    if customer is None:
        raise HTTPException(
            status_code=404,
            detail="Customer not found"
        )

    existing_orders = db.query(models.OrderModel).filter(
        models.OrderModel.customer_id == customer_id
   ).first()

    if existing_orders:
        raise HTTPException(
            status_code=400,
            detail="Cannot delete a customer with existing orders"
        )

    db.delete(customer)
    db.commit()

    return {
        "message": "Customer deleted successfully"
    }



# FastAPI 0.137+ defers included-router dependency and Pydantic schema
# construction until the first request that matches each route. On Cloudflare
# Python Workers that first-hit work can exceed the free-tier per-invocation CPU
# budget and terminate an otherwise valid request. Resolve every included route
# context during module initialization instead; startup work is outside the
# request CPU budget and subsequent requests reuse the prepared contexts.
try:
    from fastapi.routing import iter_route_contexts
except ImportError:  # FastAPI < 0.137 resolves included routes eagerly.
    iter_route_contexts = None

if iter_route_contexts is not None:
    for _prepared_route_context in iter_route_contexts(app.router.routes):
        pass
    del _prepared_route_context
