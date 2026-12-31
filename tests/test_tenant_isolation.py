import os

os.environ.setdefault("DATABASE_URL", "sqlite://")

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import models
from tenant_context import set_request_identity, reset_request_identity


def test_tenant_context_filters_reads_and_rejects_cross_tenant_inserts():
    engine = create_engine("sqlite://")
    models.Base.metadata.create_all(bind=engine)
    SessionForTest = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    db = SessionForTest()
    tokens = None
    try:
        first = models.TenantModel(name="Tenant One", slug="tenant-one")
        second = models.TenantModel(name="Tenant Two", slug="tenant-two")
        db.add_all([first, second])
        db.commit()

        tokens = set_request_identity(
            tenant_id=first.id,
            user_id=100,
            role="owner",
        )
        db.add(models.ProductModel(name="Visible Product", quantity=5, price=10.0))
        db.commit()

        tokens_b = set_request_identity(
            tenant_id=second.id,
            user_id=200,
            role="owner",
        )
        db.add(models.ProductModel(name="Other Product", quantity=8, price=20.0))
        db.commit()
        reset_request_identity(tokens_b)

        tokens = set_request_identity(
            tenant_id=first.id,
            user_id=100,
            role="owner",
        )
        visible = db.query(models.ProductModel).all()
        assert [item.name for item in visible] == ["Visible Product"]
        assert db.query(models.ProductModel).filter(
            models.ProductModel.name == "Other Product"
        ).first() is None

        db.add(models.ProductModel(
            tenant_id=second.id,
            name="Cross Tenant Insert",
            quantity=1,
            price=1.0,
        ))
        try:
            db.commit()
            assert False, "Cross-tenant insert should be rejected"
        except PermissionError:
            db.rollback()
    finally:
        if tokens is not None:
            reset_request_identity(tokens)
        db.close()
        models.Base.metadata.drop_all(bind=engine)
        engine.dispose()
